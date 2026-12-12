import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

/** 可控时钟：回响的两拍 debounce 必须能在测试里确定性地推进。 */
function createTimers() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    setTimeout(callback, delay = 0) {
      const id = ++nextId;
      timers.set(id, { callback, at: now + delay });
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
    entryPoints: [entry], bundle: true, write: false,
    platform: "node", format: "cjs", external: ["obsidian"],
  });
  const module = {exports: {}};
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require: () => obsidianStub({setIcon() {}}),
    console,
    setTimeout,
    clearTimeout,
    window: {setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout},
  });
  return module.exports;
}

const echo = await load("src/writing-echo.ts");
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

/** 与"量子计算"毫无关系的陪跑笔记，让语料规模越过小语料门槛（15 条）。 */
const filler = Array.from({length: 18}, (_, i) =>
  memo(
    `Mote/2026/filler-${String(i).padStart(2, "0")}.md`,
    `晨跑第${i}天，配速稳定在六分钟，呼吸节奏很稳。`,
    {tags: ["随想"], date: `2026-10-${String((i % 28) + 1).padStart(2, "0")}`}
  )
);

test("drafts below the character floor never echo", () => {
  const index = related.buildLexicalIndex([
    ...filler,
    memo("Mote/2026/quantum.md", "量子计算的叠加态与纠缠入门笔记"),
  ]);
  assert.equal(echo.ECHO_MIN_CHARS, 10);
  assert.equal(echo.findWritingEchoes("太短了", index).length, 0);
  // 标签与链接被剥掉之后正文为空，同样不该触发召回。
  assert.equal(
    echo.findWritingEchoes("#随想 https://example.com/a/very/long/path?query=1", index).length,
    0
  );
  // 正文只有 8 个字、又没有标签/双链：仍然不够。
  assert.equal(echo.findWritingEchoes("今天复盘一下结论", index).length, 0);
});

test("a short draft with an explicit tag or wikilink already echoes", () => {
  const tagged = memo("Mote/2026/idea.md", "把周报改成一句话摘要", {tags: ["项目/灵感"]});
  const linked = memo("Mote/2026/linked.md", "完全不同的字面内容");
  const index = related.buildLexicalIndex([...filler, tagged, linked]);

  const withTag = echo.findWritingEchoes("今天复盘一下结论 #项目/灵感", index);
  assert.equal(withTag.length, 1);
  assert.equal(withTag[0].memo.file, "Mote/2026/idea.md");

  const withLink = echo.findWritingEchoes("今天复盘一下结论 [[linked]]", index, {
    links: new Map([[echo.DRAFT_FILE, new Set(["Mote/2026/linked.md"])]]),
  });
  assert.equal(withLink.length, 1);
  assert.equal(withLink[0].memo.file, "Mote/2026/linked.md");
  assert.equal(withLink[0].reasons.link, "out");
});

test("a draft made of stopwords only echoes nothing", () => {
  const index = related.buildLexicalIndex([
    ...filler,
    memo("Mote/2026/quantum.md", "量子计算的叠加态与纠缠入门笔记"),
  ]);
  const draft = "the and for that this with from have has had was were are";
  assert.equal(echo.findWritingEchoes(draft, index).length, 0);
});

test("a broad catch-all tag alone does not echo", () => {
  // 19 条笔记里 18 条都带 #随想：df/total 远高于 0.15，泛标签不该单独把笔记推出来。
  const index = related.buildLexicalIndex([
    ...filler,
    memo("Mote/2026/quantum.md", "量子计算的叠加态与纠缠入门笔记", {tags: ["随想"]}),
  ]);
  const draft = "今天天气不错，适合出门散步喝茶聊天 #随想";
  assert.equal(echo.findWritingEchoes(draft, index).length, 0);
});

test("a meaningful draft surfaces the top one or two matches", () => {
  const near = memo("Mote/2026/near.md", "量子计算的叠加态与纠缠入门笔记", {date: "2026-11-01"});
  const second = memo("Mote/2026/second.md", "读书摘录：量子计算导论与量子比特", {date: "2026-11-02"});
  const index = related.buildLexicalIndex([...filler, near, second]);
  const items = echo.findWritingEchoes(
    "这周在读量子计算的书，叠加态和纠缠很有意思",
    index
  );
  assert.ok(items.length >= 1 && items.length <= 2, `got ${items.length} items`);
  assert.equal(items[0].memo.file, "Mote/2026/near.md");
  assert.ok(items.every((item) => item.memo.file !== "__mote_draft__"));
});

test("a specific tag alone is enough to echo", () => {
  // #项目/灵感 只出现在 1/19 条笔记上，够具体（df/total ≈ 0.05）。
  const tagged = memo("Mote/2026/idea.md", "把周报改成一句话摘要", {tags: ["项目/灵感"]});
  const index = related.buildLexicalIndex([...filler, tagged]);
  const items = echo.findWritingEchoes(
    "整理一下这个季度的复盘，把关键结论沉淀下来 #项目/灵感",
    index
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].memo.file, "Mote/2026/idea.md");
  assert.ok(items[0].reasons.tags.includes("项目/灵感"));
});

test("a vector hit echoes even without shared words", () => {
  const near = memo("Mote/2026/near.md", "完全不同的字面内容");
  const index = related.buildLexicalIndex([...filler, near]);
  const vectors = new Map([
    ["__mote_draft__", Float32Array.from([1, 0])],
    ["Mote/2026/near.md", Float32Array.from([0.98, 0.2])],
  ]);
  const items = echo.findWritingEchoes(
    "今天想把那件一直没动手的事情推进一下",
    index,
    {vectors}
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].memo.file, "Mote/2026/near.md");
  assert.equal(items[0].reasons.semantic, true);
});

test("an explicit seedVector drives the semantic recall for an unsaved draft", () => {
  const lexical = memo("Mote/2026/near.md", "量子计算的叠加态与纠缠入门笔记", {date: "2026-11-01"});
  const semantic = memo("Mote/2026/semantic.md", "完全不同的字面内容", {date: "2026-11-02"});
  const index = related.buildLexicalIndex([...filler, lexical, semantic]);
  const vectors = new Map([
    ["Mote/2026/near.md", Float32Array.from([0, 1])],
    ["Mote/2026/semantic.md", Float32Array.from([1, 0])],
  ]);
  const draft = "这周在读量子计算的书，叠加态和纠缠很有意思";

  // 草稿还没落盘，vectors 里没有它的条目：没有 seedVector 就没有语义路。
  const local = echo.findWritingEchoes(draft, index, {vectors});
  assert.equal(local.length, 1);
  assert.equal(local[0].memo.file, "Mote/2026/near.md");

  const withSeed = echo.findWritingEchoes(draft, index, {
    vectors,
    seedVector: Float32Array.from([1, 0]),
  });
  assert.equal(withSeed.length, 2);
  assert.equal(withSeed[0].memo.file, "Mote/2026/semantic.md");
  assert.equal(withSeed[0].reasons.semantic, true);
});

test("echo mode drops a single low-value Chinese bigram while keeping strong matches", () => {
  const noise = Array.from({length: 55}, (_, i) =>
    memo(`Mote/2026/noise-${i}.md`, `晨跑配速呼吸节奏第${i}天`, {date: "2026-10-01"})
  );
  // 4 条笔记共享同一个 bigram「稳定」：df/total ≈ 0.065，卡片模式放行、回响模式拦掉。
  const singleBigram = Array.from({length: 4}, (_, i) =>
    memo(`Mote/2026/bigram-${i}.md`, `今天股票走势稳定吗第${i}版`, {date: "2026-10-02"})
  );
  const strong = memo("Mote/2026/strong.md", "量子计算导论与叠加态", {date: "2026-10-03"});
  const rare = memo("Mote/2026/rare.md", "重读纠缠的统计解释", {date: "2026-10-04"});
  const draft = "最近在读量子计算，叠加态与纠缠很稳定";
  const index = related.buildLexicalIndex([...noise, ...singleBigram, strong, rare]);

  const cardItems = related.findRelated(memo(echo.DRAFT_FILE, draft), index, {
    mode: "card",
    limit: 6,
  });
  assert.ok(
    cardItems.some((item) => item.memo.file === singleBigram[0].file),
    "卡片模式默认会放过单个常见 bigram"
  );

  const echoItems = echo.findWritingEchoes(draft, index, {limit: 6});
  assert.equal(echoItems.some((item) => item.memo.file === singleBigram[0].file), false);
  const files = echoItems.map((item) => item.memo.file);
  assert.ok(files.includes(strong.file), "多个稀缺词命中要留下");
  assert.ok(files.includes(rare.file), "单个高 IDF 稀缺词命中要留下");
});

test("the memo being edited never echoes itself", () => {
  const edited = memo("Mote/2026/edited.md", "量子计算的叠加态与纠缠入门笔记");
  const other = memo("Mote/2026/other.md", "量子计算读书会纪要：叠加态与纠缠");
  const index = related.buildLexicalIndex([...filler, edited, other]);
  const draft = "量子计算的叠加态与纠缠入门笔记，真的很有意思";
  const withoutExclusion = echo.findWritingEchoes(draft, index);
  assert.ok(
    withoutExclusion.some((item) => item.memo.file === "Mote/2026/edited.md"),
    "the edited memo is the obvious match when nothing is excluded"
  );
  const items = echo.findWritingEchoes(draft, index, {excludeFile: "Mote/2026/edited.md"});
  assert.ok(items.length >= 1 && items.length <= 2, `got ${items.length} items`);
  assert.ok(items.every((item) => item.memo.file !== "Mote/2026/edited.md"));
});

// ================= 控制器 =================

function createElement(tag) {
  const classes = new Set();
  const handlers = new Map();
  const children = [];
  const element = {
    tagName: tag,
    children,
    text: "",
    addClass(cls) {
      for (const name of cls.split(/\s+/).filter(Boolean)) classes.add(name);
      return element;
    },
    removeClass(cls) {
      for (const name of cls.split(/\s+/).filter(Boolean)) classes.delete(name);
      return element;
    },
    hasClass(cls) {
      return classes.has(cls);
    },
    empty() {
      children.length = 0;
    },
    addEventListener(type, callback) {
      const list = handlers.get(type) ?? [];
      list.push(callback);
      handlers.set(type, list);
    },
    removeEventListener(type, callback) {
      const list = handlers.get(type) ?? [];
      const at = list.indexOf(callback);
      if (at >= 0) list.splice(at, 1);
    },
    fire(type, event = {}) {
      for (const callback of [...(handlers.get(type) ?? [])]) {
        callback({preventDefault() {}, ...event});
      }
    },
    createDiv(options) {
      return adopt(element, createElement("div"), options);
    },
    createSpan(options) {
      return adopt(element, createElement("span"), options);
    },
    createEl(name, options) {
      return adopt(element, createElement(name), options);
    },
  };
  return element;
}

function adopt(parent, child, options = {}) {
  if (options.cls) child.addClass(options.cls);
  if (typeof options.text === "string") child.text = options.text;
  parent.children.push(child);
  return child;
}

function textOf(element) {
  return [element.text, ...element.children.map(textOf)].filter(Boolean).join(" ");
}

function findByClass(element, cls, found = []) {
  if (element.hasClass(cls)) found.push(element);
  for (const child of element.children) findByClass(child, cls, found);
  return found;
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

const NEAR_TEXT = "量子计算的叠加态与纠缠入门笔记";
const SEMANTIC_TEXT = "完全不同的字面内容";
const DRAFT_A = "这周在读量子计算的书，叠加态和纠缠很有意思";
const DRAFT_B = "这周在读量子计算的书，叠加态和纠缠很有意思，周末打算把笔记重新整理一遍";
const SEED_VECTOR = Float32Array.from([1, 0]);

function controllerFixture(overrides = {}) {
  timers.reset();
  const near = memo("Mote/2026/near.md", NEAR_TEXT, {date: "2026-11-01"});
  const semantic = memo("Mote/2026/semantic.md", SEMANTIC_TEXT, {date: "2026-11-02"});
  const index = related.buildLexicalIndex([...filler, near, semantic]);
  const vectors = new Map([
    ["Mote/2026/near.md", Float32Array.from([0, 1])],
    ["Mote/2026/semantic.md", Float32Array.from([1, 0])],
  ]);
  const pending = [];
  const state = {enabled: true, semantic: true, index, vectors, revealed: [], quoted: []};
  const deps = {
    isEnabled: () => state.enabled,
    getEditingFile: () => undefined,
    getLexicalIndex: () => state.index,
    getVectors: () => state.vectors,
    onReveal: (file) => state.revealed.push(file),
    onQuote: (quoted) => state.quoted.push(quoted),
    isSemanticEnabled: () => state.semantic,
    ensureSemanticLoaded: async () => {},
    embedDraft: (text) =>
      new Promise((resolve) => {
        pending.push({text, resolve});
      }),
    resolveDraftLinks: () => new Map(),
    ...overrides,
  };
  const inputCard = createElement("div");
  const textarea = createElement("textarea");
  const controller = new echo.WritingEchoController(inputCard, textarea, deps);
  return {controller, strip: inputCard.children[0], textarea, deps, state, pending};
}

test("IME composition never hides an already visible echo strip", () => {
  const {controller, strip, textarea} = controllerFixture();
  textarea.value = DRAFT_A;
  controller.refreshNow();
  assert.equal(strip.hasClass("is-hidden"), false);

  textarea.fire("compositionstart");
  controller.schedule();
  timers.advance(5000);
  assert.equal(strip.hasClass("is-hidden"), false, "组字期间不能把已显示的条目收起来");

  textarea.fire("compositionend");
  timers.advance(5000);
  assert.equal(strip.hasClass("is-hidden"), false);
});

test("syncState hides the strip when disabled and re-evaluates while visible", () => {
  const {controller, strip, textarea, state} = controllerFixture();
  textarea.value = DRAFT_A;
  controller.refreshNow();
  assert.ok(textOf(strip).includes(NEAR_TEXT));

  state.enabled = false;
  controller.syncState();
  assert.equal(strip.hasClass("is-hidden"), true);

  // 关着的时候不会因为草稿还在就自己冒出来。
  state.enabled = true;
  controller.syncState();
  assert.equal(strip.hasClass("is-hidden"), true);

  controller.refreshNow();
  assert.ok(textOf(strip).includes(NEAR_TEXT));

  // 笔记库更新后同步一次，条目要跟着重算。
  state.index = related.buildLexicalIndex([
    ...filler,
    memo("Mote/2026/other.md", NEAR_TEXT, {date: "2026-11-05"}),
  ]);
  controller.syncState();
  assert.equal(findByClass(strip, "memoria-echo-date")[0].text, "2026-11-05");
});

test("a stale draft embedding is discarded after a newer keystroke", async () => {
  const {controller, strip, textarea, pending} = controllerFixture();
  textarea.value = DRAFT_A;
  controller.schedule();
  timers.advance(2000);
  assert.equal(pending.length, 1);

  textarea.value = DRAFT_B;
  controller.schedule();
  timers.advance(2000);
  assert.equal(pending.length, 2);

  pending[0].resolve(SEED_VECTOR);
  await flush();
  assert.equal(textOf(strip).includes(SEMANTIC_TEXT), false, "过期的向量结果不能覆盖新草稿");

  pending[1].resolve(SEED_VECTOR);
  await flush();
  assert.ok(textOf(strip).includes(SEMANTIC_TEXT));
});

test("reset, dismiss and destroy all discard an in-flight draft embedding", async () => {
  const resetCase = controllerFixture();
  resetCase.textarea.value = DRAFT_A;
  resetCase.controller.schedule();
  timers.advance(2000);
  resetCase.controller.reset();
  resetCase.pending[0].resolve(SEED_VECTOR);
  await flush();
  assert.equal(resetCase.strip.hasClass("is-hidden"), true);
  assert.equal(resetCase.strip.children.length, 0);

  const dismissCase = controllerFixture();
  dismissCase.textarea.value = DRAFT_A;
  dismissCase.controller.schedule();
  timers.advance(2000);
  findByClass(dismissCase.strip, "memoria-echo-dismiss")[0].fire("click");
  assert.equal(dismissCase.strip.hasClass("is-hidden"), true);
  dismissCase.pending[0].resolve(SEED_VECTOR);
  await flush();
  assert.equal(dismissCase.strip.hasClass("is-hidden"), true);

  const destroyCase = controllerFixture();
  destroyCase.textarea.value = DRAFT_A;
  destroyCase.controller.schedule();
  timers.advance(2000);
  destroyCase.controller.destroy();
  destroyCase.pending[0].resolve(SEED_VECTOR);
  await flush();
  assert.equal(textOf(destroyCase.strip).includes(SEMANTIC_TEXT), false);
});

test("async semantic results wait for the pointer to leave the strip", async () => {
  const {controller, strip, textarea, pending} = controllerFixture();
  textarea.value = DRAFT_A;
  controller.schedule();
  timers.advance(2000);
  assert.ok(textOf(strip).includes(NEAR_TEXT));

  strip.fire("mouseenter");
  pending[0].resolve(SEED_VECTOR);
  await flush();
  assert.equal(textOf(strip).includes(SEMANTIC_TEXT), false, "鼠标停在条目上时不能换内容");

  strip.fire("mouseleave");
  await flush();
  assert.ok(textOf(strip).includes(SEMANTIC_TEXT));
});

test("a deferred result is dropped when the draft changed before the pointer left", async () => {
  const {controller, strip, textarea, pending} = controllerFixture();
  textarea.value = DRAFT_A;
  controller.schedule();
  timers.advance(2000);

  strip.fire("mouseenter");
  pending[0].resolve(SEED_VECTOR);
  await flush();

  textarea.value = DRAFT_B;
  controller.schedule();
  timers.advance(2000);
  strip.fire("mouseleave");
  await flush();
  assert.equal(textOf(strip).includes(SEMANTIC_TEXT), false);
});

test("the local vector cache is preloaded once and a small edit does not re-embed", async () => {
  let preloads = 0;
  const {controller, textarea, pending} = controllerFixture({
    ensureSemanticLoaded: async () => {
      preloads++;
    },
  });
  textarea.value = DRAFT_A;
  controller.schedule();
  timers.advance(2000);
  assert.equal(preloads, 1);
  assert.equal(pending.length, 1);

  // 只改了一个字：向量请求不该再来一次。
  textarea.value = `${DRAFT_A}。`;
  controller.schedule();
  timers.advance(2000);
  assert.equal(pending.length, 1);

  // 草稿明显变长才重新发请求。
  textarea.value = DRAFT_B;
  controller.schedule();
  timers.advance(2000);
  assert.equal(pending.length, 2);
});
