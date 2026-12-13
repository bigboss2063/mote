import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

const btoa = (binary) => Buffer.from(binary, "binary").toString("base64");
const atob = (text) => Buffer.from(text, "base64").toString("binary");

/** 可控时钟：debounce 必须能在测试里确定性地推进。 */
function createTimers() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    setTimeout(callback, delay = 0) {
      const id = ++nextId;
      timers.set(id, {callback, at: now + delay});
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) return;
        timers.delete(due[0]);
        due[1].callback();
      }
    },
    reset() {
      now = 0;
      nextId = 0;
      timers.clear();
    },
  };
}

const timers = createTimers();

async function load(entry) {
  const bundle = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["obsidian"],
  });
  const module = {exports: {}};
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require: () => obsidianStub(),
    btoa,
    atob,
    console,
    setTimeout,
    clearTimeout,
    window: {setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout},
  });
  return module.exports;
}

const search = await load("src/semantic-search.ts");
const related = await load("src/ai/related.ts");

const memo = (file, content, {tags = [], date = "2026-11-06"} = {}) => ({
  file,
  date,
  time: "10:00",
  datetime: new Date(`${date}T10:00:00`),
  content,
  tags,
  hasImage: false,
  hasLink: false,
  isPinned: false,
  isStarred: false,
  hasOpenTask: false,
  hasClosedTask: false,
});

/** 与检索词毫无关系的陪跑笔记，让语料规模越过小语料门槛（12 条）。 */
const filler = Array.from({length: 18}, (_, i) =>
  memo(
    `Mote/2026/filler-${String(i).padStart(2, "0")}.md`,
    `晨跑第${i}天，配速稳定在六分钟，呼吸节奏很稳。`,
    {tags: ["随想"], date: `2026-10-${String((i % 28) + 1).padStart(2, "0")}`}
  )
);

// 模块跑在 vm 上下文里，数组原型与测试文件不同源；先拍平再断言。
const filesOf = (memos) => Array.from(memos, (memo) => memo.file);
const smartFiles = (result) => Array.from(result.smart, (hit) => hit.memo.file);

// ================= 结构化过滤 =================

test("结构化过滤对精确层与模糊层都是硬门槛", () => {
  const memos = [
    memo("keep-exact.md", "量子计算入门笔记", {tags: ["工作/研究"], date: "2026-11-01"}),
    memo("keep-smart.md", "量子与计算是两回事", {tags: ["工作"], date: "2026-11-02"}),
    memo("no-tag.md", "量子计算与量子力学", {tags: [], date: "2026-11-03"}),
    memo("excluded-tag.md", "量子计算笔记", {tags: ["工作", "随想"], date: "2026-11-04"}),
    memo("excluded-word.md", "量子计算与咖啡", {tags: ["工作"], date: "2026-11-05"}),
    memo("too-early.md", "量子计算", {tags: ["工作"], date: "2025-12-31"}),
    memo("too-late.md", "量子计算", {tags: ["工作"], date: "2027-01-01"}),
  ];

  const result = search.runHybridSearch(
    "#工作 量子计算 -#随想 -咖啡 after:2026-01-01 before:2026-12-31",
    memos
  );

  assert.deepEqual(filesOf(result.exact), ["keep-exact.md"]);
  assert.deepEqual(smartFiles(result), ["keep-smart.md"]);
  assert.deepEqual(filesOf(result.all), ["keep-exact.md", "keep-smart.md"]);
});

test("date: 精确日期与整月都只放行区间内的笔记", () => {
  const memos = [
    memo("nov-a.md", "量子计算", {date: "2026-11-01"}),
    memo("nov-b.md", "量子与计算分属两门学科", {date: "2026-11-30"}),
    memo("oct.md", "量子计算", {date: "2026-10-31"}),
    memo("dec.md", "量子计算", {date: "2026-12-01"}),
  ];

  const month = search.runHybridSearch("date:2026-11 量子计算", memos);
  assert.deepEqual(filesOf(month.exact), ["nov-a.md"]);
  assert.deepEqual(smartFiles(month), ["nov-b.md"]);

  const day = search.runHybridSearch("date:2026-11-01 量子计算", memos);
  assert.deepEqual(filesOf(day.exact), ["nov-a.md"]);
  assert.deepEqual(smartFiles(day), []);
});

test("matchesStructuredFilters 覆盖标签前缀、排除词与日期边界", () => {
  const q = search.runHybridSearch("#工作 -coffee after:2026-01-01 before:2026-12-31", []).query;
  const cases = [
    [memo("a.md", "量子计算", {tags: ["工作"], date: "2026-11-01"}), true],
    [memo("b.md", "量子计算与 coffee", {tags: ["工作"], date: "2026-11-01"}), false],
    [memo("c.md", "量子计算", {tags: ["随想"], date: "2026-11-01"}), false],
    [memo("d.md", "量子计算", {tags: ["工作"], date: "2025-12-31"}), false],
    [memo("e.md", "量子计算", {tags: ["工作"], date: "2027-01-01"}), false],
    // #工作 前缀命中 #工作/研究
    [memo("f.md", "量子计算", {tags: ["工作/研究"], date: "2026-11-01"}), true],
    // 排除词大小写不敏感
    [memo("g.md", "量子计算与 COFFEE", {tags: ["工作"], date: "2026-11-01"}), false],
  ];
  assert.deepEqual(
    cases.map(([item]) => search.matchesStructuredFilters(item, q)),
    cases.map(([, expected]) => expected)
  );
});

test("没有关键词时全部命中都算精确命中，模糊层为空", () => {
  const memos = [
    memo("a.md", "量子计算", {tags: ["工作"]}),
    memo("b.md", "完全无关", {tags: ["工作"]}),
    memo("c.md", "量子计算", {tags: ["随想"]}),
  ];
  const result = search.runHybridSearch("#工作", memos);
  assert.deepEqual(filesOf(result.exact), ["a.md", "b.md"]);
  assert.deepEqual(smartFiles(result), []);
  assert.deepEqual(filesOf(result.all), ["a.md", "b.md"]);
  assert.equal(result.query.includeTerms.length, 0);
});

// ================= 词法召回 =================

test("BM25 能召回精确子串搜不到的近义笔记（中文 bigram 重叠）", () => {
  const exact = memo("Mote/2026/exact.md", "量子计算的叠加态与纠缠入门笔记", {date: "2026-11-01"});
  const fuzzy = memo("Mote/2026/fuzzy.md", "量子力学和计算科学是两门学科", {date: "2026-11-02"});
  const corpus = [...filler, exact, fuzzy];

  const result = search.runHybridSearch("量子计算", corpus);
  assert.deepEqual(filesOf(result.exact), [exact.file]);
  assert.ok(smartFiles(result).includes(fuzzy.file), "模糊层应该带上 bigram 重叠的笔记");

  const hit = result.smart.find((item) => item.memo.file === fuzzy.file);
  assert.equal(hit.kind, "lexical");
  assert.ok(hit.score > 0);
  assert.ok(hit.matchedTerms.length > 0);
});

test("敲了三个词只命中两个也能召回", () => {
  const partial = memo("Mote/2026/partial.md", "量子与计算分属两门学科", {date: "2026-11-02"});
  const corpus = [...filler, partial];

  const result = search.runHybridSearch("量子 计算 咖啡", corpus);
  assert.deepEqual(filesOf(result.exact), []);
  assert.deepEqual(smartFiles(result), [partial.file]);
});

test("精确命中永远不会在模糊层里重复出现", () => {
  const exact = memo("Mote/2026/exact.md", "量子计算的叠加态与纠缠入门笔记", {date: "2026-11-01"});
  const fuzzy = memo("Mote/2026/fuzzy.md", "量子力学和计算科学", {date: "2026-11-02"});
  const corpus = [...filler, exact, fuzzy];

  const result = search.runHybridSearch("量子计算", corpus);
  const exactFiles = new Set(filesOf(result.exact));
  assert.ok(exactFiles.size > 0);
  for (const hit of result.smart) {
    assert.equal(exactFiles.has(hit.memo.file), false, `${hit.memo.file} 不该重复出现`);
  }
  assert.equal(new Set(filesOf(result.all)).size, result.all.length);
});

test("单个泛化 bigram 不会把结果灌满", () => {
  const today = Array.from({length: 16}, (_, i) =>
    memo(`Mote/2026/today-${i}.md`, `今天也要好好生活第${i}天`, {date: "2026-10-05"})
  );
  const noise = memo("Mote/2026/noise.md", "今天天气不错，适合出门散步", {date: "2026-10-06"});
  const strong = memo("Mote/2026/strong.md", "股票走势分析笔记", {date: "2026-10-07"});
  const corpus = [...today, noise, strong];

  const result = search.runHybridSearch("今天股票走势", corpus);
  assert.deepEqual(filesOf(result.exact), []);
  assert.deepEqual(smartFiles(result), [strong.file]);
});

test("纯虚词与孤立单字不会产生模糊命中", () => {
  const corpus = [...filler, memo("Mote/2026/quantum.md", "量子计算的叠加态与纠缠入门笔记")];

  const stopwords = search.runHybridSearch("the and for", corpus);
  assert.deepEqual(filesOf(stopwords.exact), []);
  assert.deepEqual(smartFiles(stopwords), []);

  // 单字只走精确层：模糊层没有可用检索词。
  const single = search.runHybridSearch("量", corpus);
  assert.deepEqual(filesOf(single.exact), ["Mote/2026/quantum.md"]);
  assert.deepEqual(smartFiles(single), []);
});

test("传入已有词法索引与现建索引结果一致", () => {
  const corpus = [
    ...filler,
    memo("Mote/2026/exact.md", "量子计算的叠加态与纠缠入门笔记", {date: "2026-11-01"}),
    memo("Mote/2026/fuzzy.md", "量子力学和计算科学", {date: "2026-11-02"}),
  ];
  const withIndex = search.runHybridSearch("量子计算", corpus, {
    index: related.buildLexicalIndex(corpus),
  });
  const withoutIndex = search.runHybridSearch("量子计算", corpus);
  assert.deepEqual(smartFiles(withIndex), smartFiles(withoutIndex));
  assert.deepEqual(filesOf(withIndex.exact), filesOf(withoutIndex.exact));
});

// ================= 语义召回与融合 =================

test("语义向量能召回零关键词重叠的笔记", () => {
  const exact = memo("Mote/2026/exact.md", "量子计算的叠加态与纠缠入门笔记", {date: "2026-11-01"});
  const semantic = memo("Mote/2026/semantic.md", "完全不同的字面内容", {date: "2026-11-02"});
  const corpus = [...filler, exact, semantic];
  const vectors = new Map([
    [exact.file, Float32Array.from([0, 1])],
    [semantic.file, Float32Array.from([1, 0])],
  ]);

  const result = search.runHybridSearch("量子计算", corpus, {
    queryVector: Float32Array.from([1, 0]),
    vectors,
  });

  assert.deepEqual(filesOf(result.exact), [exact.file]);
  assert.deepEqual(smartFiles(result), [semantic.file]);
  const hit = result.smart[0];
  assert.equal(hit.kind, "semantic");
  assert.deepEqual(Array.from(hit.matchedTerms), []);
  assert.ok(hit.cosine > 0.9);
});

test("没有查询向量或没有库内向量时自动降级为纯词法", () => {
  const fuzzy = memo("Mote/2026/fuzzy.md", "量子力学和计算科学", {date: "2026-11-02"});
  const corpus = [...filler, fuzzy];
  const vectors = new Map([[fuzzy.file, Float32Array.from([1, 0])]]);

  const noQueryVector = search.runHybridSearch("量子计算", corpus, {vectors});
  assert.deepEqual(smartFiles(noQueryVector), [fuzzy.file]);
  assert.equal(noQueryVector.smart[0].kind, "lexical");

  const noVectors = search.runHybridSearch("量子计算", corpus, {
    queryVector: Float32Array.from([1, 0]),
  });
  assert.deepEqual(smartFiles(noVectors), [fuzzy.file]);
  assert.equal(noVectors.smart[0].kind, "lexical");
});

test("RRF 让词法与语义双路命中的笔记排到单路命中前面", () => {
  const lexicalOnly = memo("Mote/2026/lexical.md", "量子与计算，量子与计算", {date: "2026-11-04"});
  const both = memo("Mote/2026/both.md", "量子与计算分属两门学科", {date: "2026-11-03"});
  const corpus = [...filler, lexicalOnly, both];
  const vectors = new Map([[both.file, Float32Array.from([0.95, 0.3])]]);

  const result = search.runHybridSearch("量子计算", corpus, {
    queryVector: Float32Array.from([1, 0]),
    vectors,
  });

  assert.deepEqual(filesOf(result.exact), []);
  assert.deepEqual(smartFiles(result), [both.file, lexicalOnly.file]);
  assert.equal(result.smart[0].kind, "hybrid");
  assert.equal(result.smart[1].kind, "lexical");
  assert.ok(result.smart[0].score > result.smart[1].score);
  assert.ok(result.smart[0].matchedTerms.length > 0);
});

test("语义路同样受结构化过滤约束", () => {
  const semantic = memo("Mote/2026/semantic.md", "完全不同的字面内容", {
    tags: ["随想"],
    date: "2026-11-02",
  });
  const corpus = [...filler, semantic];
  const vectors = new Map([[semantic.file, Float32Array.from([1, 0])]]);

  const result = search.runHybridSearch("量子计算 -#随想", corpus, {
    queryVector: Float32Array.from([1, 0]),
    vectors,
  });
  assert.deepEqual(filesOf(result.exact), []);
  assert.deepEqual(smartFiles(result), []);
});

test("enableSmart=false 只留精确层，smartLimit 截断模糊层", () => {
  const fuzzy = Array.from({length: 4}, (_, i) =>
    memo(`Mote/2026/fuzzy-${i}.md`, `量子与计算第${i}版`, {date: `2026-11-0${i + 1}`})
  );
  const corpus = [...filler, ...fuzzy];

  const disabled = search.runHybridSearch("量子计算", corpus, {enableSmart: false});
  assert.deepEqual(smartFiles(disabled), []);
  assert.deepEqual(filesOf(disabled.all), filesOf(disabled.exact));

  const limited = search.runHybridSearch("量子计算", corpus, {smartLimit: 2});
  assert.equal(limited.smart.length, 2);
});

// ================= 控制器 =================

const NEAR_TEXT = "量子计算的叠加态与纠缠入门笔记";
const SEMANTIC_TEXT = "完全不同的字面内容";
const QUERY_A = "量子";
const QUERY_B = "量子计算";
const SEED_VECTOR = Float32Array.from([1, 0]);

function controllerFixture(overrides = {}) {
  timers.reset();
  const near = memo("Mote/2026/near.md", NEAR_TEXT, {date: "2026-11-01"});
  const semantic = memo("Mote/2026/semantic.md", SEMANTIC_TEXT, {date: "2026-11-02"});
  const corpus = [...filler, near, semantic];
  const index = related.buildLexicalIndex(corpus);
  const state = {
    smart: true,
    semantic: true,
    vectors: new Map([
      [near.file, Float32Array.from([0, 1])],
      [semantic.file, Float32Array.from([1, 0])],
    ]),
    preloads: 0,
  };
  const pending = [];
  const deps = {
    isSmartEnabled: () => state.smart,
    isSemanticEnabled: () => state.semantic,
    getLexicalIndex: () => index,
    getVectors: () => state.vectors,
    ensureSemanticLoaded: async () => {
      state.preloads++;
    },
    embedQuery: (text) =>
      new Promise((resolve) => {
        pending.push({text, resolve});
      }),
    ...overrides,
  };
  const controller = new search.HybridSearchController(deps);
  const updates = [];
  const onUpdate = (result) => updates.push(result);
  return {controller, deps, state, pending, corpus, updates, onUpdate};
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

test("同步搜索先给词法结果，语义补召回在向量回来后回调", async () => {
  const {controller, corpus, pending, updates, onUpdate} = controllerFixture();

  const sync = controller.searchSync(QUERY_B, corpus);
  assert.deepEqual(smartFiles(sync), []);
  assert.deepEqual(filesOf(sync.exact), ["Mote/2026/near.md"]);

  controller.scheduleSemantic(QUERY_B, corpus, onUpdate);
  timers.advance(2000);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].text, QUERY_B);

  pending[0].resolve(SEED_VECTOR);
  await flush();
  assert.equal(updates.length, 1);
  assert.deepEqual(smartFiles(updates[0]), ["Mote/2026/semantic.md"]);
});

test("过期的向量结果会被丢弃，不会盖掉更新的输入", async () => {
  const {controller, corpus, pending, updates, onUpdate} = controllerFixture();

  controller.scheduleSemantic(QUERY_A, corpus, onUpdate);
  timers.advance(2000);
  assert.equal(pending.length, 1);

  controller.scheduleSemantic(QUERY_B, corpus, onUpdate);
  timers.advance(2000);
  assert.equal(pending.length, 2);

  pending[0].resolve(SEED_VECTOR);
  await flush();
  assert.equal(updates.length, 0, "旧输入的向量不能触发回调");

  pending[1].resolve(SEED_VECTOR);
  await flush();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].query.raw, QUERY_B);
});

test("查询向量有缓存：重复输入不再打 embedding 接口", async () => {
  const {controller, corpus, pending, updates, onUpdate} = controllerFixture();

  controller.scheduleSemantic(QUERY_B, corpus, onUpdate);
  timers.advance(2000);
  pending[0].resolve(SEED_VECTOR);
  await flush();
  assert.equal(pending.length, 1);
  assert.equal(updates.length, 1);

  // 同样的查询再排一次：命中缓存，直接回调，不再发请求。
  controller.scheduleSemantic(QUERY_B, corpus, onUpdate);
  timers.advance(2000);
  assert.equal(pending.length, 1, "不该再发一次 embedding 请求");
  assert.equal(updates.length, 2);

  // 缓存同样让同步搜索直接带上语义路。
  const sync = controller.searchSync(QUERY_B, corpus);
  assert.deepEqual(smartFiles(sync), ["Mote/2026/semantic.md"]);
});

test("cancel 与 destroy 都会作废挂起的向量请求", async () => {
  const cancelCase = controllerFixture();
  cancelCase.controller.scheduleSemantic(QUERY_B, cancelCase.corpus, cancelCase.onUpdate);
  timers.advance(2000);
  cancelCase.controller.cancel();
  cancelCase.pending[0].resolve(SEED_VECTOR);
  await flush();
  assert.equal(cancelCase.updates.length, 0);

  const destroyCase = controllerFixture();
  destroyCase.controller.scheduleSemantic(QUERY_B, destroyCase.corpus, destroyCase.onUpdate);
  timers.advance(2000);
  destroyCase.controller.destroy();
  destroyCase.pending[0].resolve(SEED_VECTOR);
  await flush();
  assert.equal(destroyCase.updates.length, 0);

  // destroy 之后连新的调度也不再发请求。
  destroyCase.controller.scheduleSemantic(QUERY_A, destroyCase.corpus, destroyCase.onUpdate);
  timers.advance(2000);
  assert.equal(destroyCase.pending.length, 1);
  assert.equal(destroyCase.updates.length, 0);
});

test("向量算不出来（null / 抛错）时静默保持词法结果", async () => {
  const nullCase = controllerFixture({embedQuery: async () => null});
  nullCase.controller.scheduleSemantic(QUERY_B, nullCase.corpus, nullCase.onUpdate);
  timers.advance(2000);
  await flush();
  assert.equal(nullCase.updates.length, 0);

  const throwCase = controllerFixture({
    embedQuery: async () => {
      throw new Error("接口不通");
    },
  });
  throwCase.controller.scheduleSemantic(QUERY_B, throwCase.corpus, throwCase.onUpdate);
  timers.advance(2000);
  await flush();
  assert.equal(throwCase.updates.length, 0);
  assert.deepEqual(smartFiles(throwCase.controller.searchSync(QUERY_B, throwCase.corpus)), []);
});

test("语义开关、智能开关与过短查询都不会发 embedding 请求", async () => {
  const semanticOff = controllerFixture();
  semanticOff.state.semantic = false;
  semanticOff.controller.scheduleSemantic(QUERY_B, semanticOff.corpus, semanticOff.onUpdate);
  timers.advance(2000);
  assert.equal(semanticOff.pending.length, 0);

  const smartOff = controllerFixture();
  smartOff.state.smart = false;
  smartOff.controller.scheduleSemantic(QUERY_B, smartOff.corpus, smartOff.onUpdate);
  timers.advance(2000);
  assert.equal(smartOff.pending.length, 0);
  assert.deepEqual(smartFiles(smartOff.controller.searchSync(QUERY_B, smartOff.corpus)), []);

  const tooShort = controllerFixture();
  tooShort.controller.scheduleSemantic("量", tooShort.corpus, tooShort.onUpdate);
  timers.advance(2000);
  assert.equal(tooShort.pending.length, 0);

  const noEmbed = controllerFixture({embedQuery: undefined});
  noEmbed.controller.scheduleSemantic(QUERY_B, noEmbed.corpus, noEmbed.onUpdate);
  timers.advance(2000);
  assert.equal(noEmbed.updates.length, 0);
});

test("本地 embeddings.json 只预载一次，且不触发远端同步", async () => {
  const {controller, corpus, state, onUpdate} = controllerFixture();
  controller.scheduleSemantic(QUERY_A, corpus, onUpdate);
  timers.advance(2000);
  controller.scheduleSemantic(QUERY_B, corpus, onUpdate);
  timers.advance(2000);
  assert.equal(state.preloads, 1);
});

test("向量先到、embeddings.json 还在读盘时，等读盘落地再回调", async () => {
  const vectors = new Map([
    ["Mote/2026/near.md", Float32Array.from([0, 1])],
    ["Mote/2026/semantic.md", Float32Array.from([1, 0])],
  ]);
  let loaded = false;
  let releasePreload = () => {};
  const {controller, corpus, pending, updates, onUpdate} = controllerFixture({
    ensureSemanticLoaded: () =>
      new Promise((resolve) => {
        releasePreload = () => {
          loaded = true;
          resolve();
        };
      }),
    getVectors: () => (loaded ? vectors : undefined),
  });

  controller.scheduleSemantic(QUERY_B, corpus, onUpdate);
  timers.advance(2000);
  assert.equal(pending.length, 1);

  // 向量先回来：读盘没完成，语义结果既不能丢也不能用空向量渲染。
  pending[0].resolve(SEED_VECTOR);
  await flush();
  assert.equal(updates.length, 0);

  releasePreload();
  await flush();
  assert.equal(updates.length, 1);
  assert.deepEqual(smartFiles(updates[0]), ["Mote/2026/semantic.md"]);
});

test("等读盘期间输入变了，过期的语义结果不会回调", async () => {
  const vectors = new Map([
    ["Mote/2026/near.md", Float32Array.from([0, 1])],
    ["Mote/2026/semantic.md", Float32Array.from([1, 0])],
  ]);
  let loaded = false;
  let releasePreload = () => {};
  const {controller, corpus, pending, updates, onUpdate} = controllerFixture({
    ensureSemanticLoaded: () =>
      new Promise((resolve) => {
        releasePreload = () => {
          loaded = true;
          resolve();
        };
      }),
    getVectors: () => (loaded ? vectors : undefined),
  });

  controller.scheduleSemantic(QUERY_B, corpus, onUpdate);
  timers.advance(2000);
  pending[0].resolve(SEED_VECTOR);
  await flush();

  // 读盘还没落地，用户又敲了新词。
  controller.scheduleSemantic(QUERY_A, corpus, onUpdate);
  releasePreload();
  await flush();
  assert.equal(updates.length, 0);
});

test("预载读盘失败后，下一次输入还会重试", async () => {
  let attempts = 0;
  const {controller, corpus, onUpdate} = controllerFixture({
    ensureSemanticLoaded: async () => {
      attempts++;
      if (attempts === 1) throw new Error("读盘失败");
    },
  });

  controller.scheduleSemantic(QUERY_A, corpus, onUpdate);
  await flush();
  assert.equal(attempts, 1);

  controller.scheduleSemantic(QUERY_B, corpus, onUpdate);
  await flush();
  assert.equal(attempts, 2);
});

test("关掉语义或智能开关后 searchSync 不再使用缓存里的查询向量", async () => {
  const {controller, corpus, pending, state, onUpdate} = controllerFixture();
  controller.scheduleSemantic(QUERY_B, corpus, onUpdate);
  timers.advance(2000);
  pending[0].resolve(SEED_VECTOR);
  await flush();

  assert.deepEqual(smartFiles(controller.searchSync(QUERY_B, corpus)), [
    "Mote/2026/semantic.md",
  ]);

  state.semantic = false;
  const semanticOff = controller.searchSync(QUERY_B, corpus);
  assert.deepEqual(smartFiles(semanticOff), []);
  assert.deepEqual(filesOf(semanticOff.exact), ["Mote/2026/near.md"]);

  state.semantic = true;
  state.smart = false;
  assert.deepEqual(smartFiles(controller.searchSync(QUERY_B, corpus)), []);
});
