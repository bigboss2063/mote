import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

// vm 上下文里没有 Node 的 btoa/atob，用 Buffer 版本塞进去
const btoa = (binary) => Buffer.from(binary, "binary").toString("base64");
const atob = (text) => Buffer.from(text, "base64").toString("binary");

async function load(entry, obsidianOverrides = {}) {
  const bundle = await build({
    entryPoints: [entry], bundle: true, write: false,
    platform: "node", format: "cjs", external: ["obsidian"],
  });
  const module = {exports: {}};
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require: () => obsidianStub(obsidianOverrides),
    btoa,
    atob,
    console,
    setTimeout,
    clearTimeout,
    window: {setTimeout, clearTimeout},
  });
  return module.exports;
}

const related = await load("src/ai/related.ts");
const embedding = await load("src/ai/embedding.ts");

const memo = (file, content, {tags = [], date = "2026-11-06"} = {}) => ({
  file,
  date,
  datetime: new Date(`${date}T10:00:00`),
  content,
  tags,
});

test("BM25 sees the whole memo, not just its first 900 chars", () => {
  const seed = memo("Mote/seed.md", "最近在读量子计算的书");
  const tail = memo("Mote/tail.md", `${"铺垫".repeat(600)} 量子计算`);
  const index = related.buildLexicalIndex([seed, tail]);
  const items = related.findRelated(seed, index);
  assert.equal(items[0].memo.file, "Mote/tail.md");
});

test("a `[[link]]` alone is enough to surface the target", () => {
  const seed = memo("Mote/seed.md", "这条引用了 [[Mote/target.md]]");
  const target = memo("Mote/target.md", "完全不同的内容");
  const index = related.buildLexicalIndex([seed, target]);
  const links = new Map([["Mote/seed.md", new Set(["Mote/target.md"])]]);
  const items = related.findRelated(seed, index, {links});
  assert.equal(items.length, 1);
  assert.equal(items[0].reasons.link, "out");
  assert.ok(items[0].score > 0);
});

test("shared nested tags become a reason", () => {
  const seed = memo("Mote/seed.md", "写了一篇关于灵感的记录", {tags: ["产品/灵感"]});
  const other = memo("Mote/other.md", "另一个角度", {tags: ["产品/灵感"]});
  const index = related.buildLexicalIndex([seed, other]);
  const items = related.findRelated(seed, index);
  assert.equal(items[0].memo.file, "Mote/other.md");
  assert.equal(items[0].reasons.tags[0], "产品/灵感");
});

test("vectors work as a fallback when no words or tags overlap", () => {
  const seed = memo("Mote/s.md", "alpha beta");
  const near = memo("Mote/n.md", "gamma delta");
  const far = memo("Mote/f.md", "epsilon zeta");
  const index = related.buildLexicalIndex([seed, near, far]);
  const vectors = new Map([
    ["Mote/s.md", Float32Array.from([1, 0])],
    ["Mote/n.md", Float32Array.from([1, 0])],
    ["Mote/f.md", Float32Array.from([0, 1])],
  ]);
  const items = related.findRelated(seed, index, {vectors});
  assert.deepEqual([...items.map((item) => item.memo.file)], ["Mote/n.md"]);
  assert.equal(items[0].reasons.semantic, true);
});

test("limit is respected and the seed never recommends itself", () => {
  const seed = memo("Mote/seed.md", "共同 主题");
  const others = Array.from({length: 8}, (_, i) =>
    memo(`Mote/o${i}.md`, "共同 主题", {date: "2026-11-06"})
  );
  const index = related.buildLexicalIndex([seed, ...others]);
  const items = related.findRelated(seed, index, {limit: 3});
  assert.equal(items.length, 3);
  assert.ok(items.every((item) => item.memo.file !== seed.file));
  assert.equal(new Set(items.map((item) => item.memo.file)).size, 3);
});

test("embedding endpoints are derived from the chat base URL", () => {
  assert.equal(
    embedding.resolveEmbeddingEndpoint("https://api.example.com/v1"),
    "https://api.example.com/v1/embeddings"
  );
  assert.equal(
    embedding.resolveEmbeddingEndpoint("https://api.example.com/v1/"),
    "https://api.example.com/v1/embeddings"
  );
  assert.equal(
    embedding.resolveEmbeddingEndpoint("https://api.example.com/v1/embeddings"),
    "https://api.example.com/v1/embeddings"
  );
  assert.equal(
    embedding.resolveEmbeddingEndpoint("https://api.example.com/v1/chat/completions"),
    "https://api.example.com/v1/embeddings"
  );
  assert.equal(embedding.resolveEmbeddingEndpoint("  "), null);
});

test("embedding settings are separate from the chat endpoint", () => {
  const base = {
    aiEnabled: true, aiConsent: true,
    aiBaseUrl: "https://api.deepseek.com/v1", aiApiKey: "sk-chat",
    aiEmbeddingBaseUrl: "", aiEmbeddingApiKey: "", aiEmbeddingModel: "text-embedding-3-small",
  };
  // 对话地址存在但没有 embedding 地址：不启用，避免把请求打到没有 /embeddings 的服务
  assert.equal(embedding.embeddingConfig(base), null);
  const filled = embedding.embeddingConfig({
    ...base,
    aiEmbeddingBaseUrl: "https://api.openai.com/v1",
    aiEmbeddingApiKey: "sk-emb",
  });
  assert.equal(filled.baseUrl, "https://api.openai.com/v1");
  assert.equal(filled.apiKey, "sk-emb");
  assert.equal(filled.model, "text-embedding-3-small");
  // 没勾隐私同意仍然关闭
  assert.equal(
    embedding.embeddingConfig({
      ...base,
      aiEmbeddingBaseUrl: "https://api.openai.com/v1",
      aiConsent: false,
    }),
    null
  );
});

test("vectors round-trip through the cache file", () => {
  const entries = new Map([["Mote/a.md", {hash: "abc", vec: Float32Array.from([0.25, -0.5, 1])}]]);
  const raw = embedding.encodeCache("text-embedding-3-small", entries);
  const decoded = embedding.decodeCache(raw);
  assert.equal(decoded.model, "text-embedding-3-small");
  assert.equal(decoded.dims, 3);
  assert.deepEqual([...decoded.entries.get("Mote/a.md").vec], [0.25, -0.5, 1]);
  assert.equal(decoded.entries.get("Mote/a.md").hash, "abc");
});

test("cache rejects stale versions and corrupt JSON", () => {
  const raw = JSON.parse(embedding.encodeCache("m", new Map([["a", {hash: "h", vec: Float32Array.from([1])}]])));
  raw.version = 0;
  assert.equal(embedding.decodeCache(JSON.stringify(raw)), null);
  assert.equal(embedding.decodeCache("not json"), null);
  assert.equal(embedding.decodeCache(JSON.stringify({version: 1, model: "m", items: {}})).entries.size, 0);
});

test("content hash is stable, hex, and changes with the text", () => {
  const a = embedding.memoHash("同样的内容");
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(a, embedding.memoHash("同样的内容"));
  assert.notEqual(a, embedding.memoHash("同样的内容改一个字"));
});

test("cosine is 1 for identical vectors and 0 for orthogonal ones", () => {
  assert.equal(embedding.cosine(Float32Array.from([1, 2]), Float32Array.from([1, 2])), 1);
  assert.equal(embedding.cosine(Float32Array.from([1, 0]), Float32Array.from([0, 1])), 0);
  assert.equal(embedding.cosine(Float32Array.from([1, 0]), Float32Array.from([1, 0, 0])), 0);
});

test("broad catch-all tags are filtered in insight mode while specific tags still surface", () => {
  const seed = memo("Mote/seed.md", "完全无关主题甲", {tags: ["随想", "专项/深思"]});
  const broadMatch = memo("Mote/broad.md", "今天吃什么水果", {tags: ["随想"]});
  const specificMatch = memo("Mote/specific.md", "关于架构边界的记录", {tags: ["专项/深思"]});
  const filler = Array.from({length: 18}, (_, i) =>
    memo(`Mote/fill-${i}.md`, `日常流水账记录第 ${i} 篇`, {tags: i < 5 ? ["随想"] : ["生活"]})
  );
  const index = related.buildLexicalIndex([seed, broadMatch, specificMatch, ...filler]);

  const insightItems = related.findRelated(seed, index, {mode: "insight"});
  assert.equal(insightItems.some((item) => item.memo.file === broadMatch.file), false);
  assert.equal(insightItems[0].memo.file, specificMatch.file);

  // When a broad-tagged note also shares real lexical content, the broad tag still helps score it.
  const broadWithLexical = memo("Mote/broad-lex.md", "主题甲 的进一步推演与落地实践", {tags: ["随想"]});
  const index2 = related.buildLexicalIndex([seed, broadMatch, broadWithLexical, ...filler]);
  const insightItems2 = related.findRelated(seed, index2, {mode: "insight"});
  assert.equal(insightItems2.some((item) => item.memo.file === broadWithLexical.file), true);
  assert.equal(insightItems2.some((item) => item.memo.file === broadMatch.file), false);
});

test("stopword and single-bigram noise is blocked in insight mode while rare terms pass", () => {
  const filler = Array.from({length: 18}, (_, i) =>
    memo(`Mote/noise-${i}.md`, `其实我觉得一个普通的问题就是这样 ${i}`)
  );
  const seed = memo("Mote/seed.md", "其实我觉得一个关于布朗运动的问题");
  const stopwordOnly = memo("Mote/stopword.md", "我觉得一个完全不相干的下午茶");
  const rareTermMatch = memo("Mote/rare.md", "重读布朗运动的统计解释");
  const index = related.buildLexicalIndex([seed, stopwordOnly, rareTermMatch, ...filler]);

  const items = related.findRelated(seed, index, {mode: "insight"});
  assert.equal(items.some((item) => item.memo.file === stopwordOnly.file), false);
  assert.equal(items[0].memo.file, rareTermMatch.file);
});

test("adaptive cosine threshold suppresses high-baseline noise while keeping 0.35 floor", () => {
  const seed = memo("Mote/seed.md", "种子甲");
  const noiseNotes = Array.from({length: 22}, (_, i) =>
    memo(`Mote/n-${i}.md`, `不相关记录 ${i}`)
  );
  const trueHit = memo("Mote/hit.md", "语义核心共鸣");
  const index = related.buildLexicalIndex([seed, trueHit, ...noiseNotes]);

  // High-baseline embedding space: background vectors cluster around ~0.50-0.55 cosine with seed.
  // With unit vector [1, 0], [c, sqrt(1-c^2)] gives exact cosine c.
  const vecForCos = (c) => Float32Array.from([c, Math.sqrt(Math.max(0, 1 - c * c))]);
  const highBaselineVectors = new Map([
    [seed.file, Float32Array.from([1, 0])],
    [trueHit.file, vecForCos(0.82)],
    ...noiseNotes.map((n, i) => [n.file, vecForCos(0.49 + (i % 6) * 0.01)]),
  ]);
  const highItems = related.findRelated(seed, index, {
    mode: "insight",
    vectors: highBaselineVectors,
  });
  assert.deepEqual([...highItems.map((item) => item.memo.file)], [trueHit.file]);
  assert.equal(highItems[0].reasons.semantic, true);

  // Normal distribution with low background (~0.10): 0.35 floor still applies.
  const lowHit = memo("Mote/low-hit.md", "刚好过线记录");
  const indexLow = related.buildLexicalIndex([seed, lowHit, ...noiseNotes]);
  const normalVectors = new Map([
    [seed.file, Float32Array.from([1, 0])],
    [lowHit.file, vecForCos(0.42)],
    ...noiseNotes.map((n, i) => [n.file, vecForCos(0.05 + (i % 5) * 0.02)]),
  ]);
  const normalItems = related.findRelated(seed, indexLow, {
    mode: "insight",
    vectors: normalVectors,
  });
  assert.deepEqual([...normalItems.map((item) => item.memo.file)], [lowHit.file]);
});

test("links rank both ahead of single links and bypass diversity caps in pass 1", () => {
  const seed = memo("Mote/seed.md", "核心思考", {date: "2026-11-06"});
  const mutual = memo("Mote/mutual.md", "内容甲", {date: "2026-11-01", tags: ["工作"]});
  const out1 = memo("Mote/out1.md", "内容乙", {date: "2026-11-01", tags: ["工作"]});
  const in1 = memo("Mote/in1.md", "内容丙", {date: "2026-11-01", tags: ["工作"]});
  const unlinked = memo("Mote/unlinked.md", "内容丁", {date: "2026-11-02", tags: ["工作"]});
  const index = related.buildLexicalIndex([seed, mutual, out1, in1, unlinked]);
  const links = new Map([
    [seed.file, new Set([mutual.file, out1.file])],
    [mutual.file, new Set([seed.file])],
    [in1.file, new Set([seed.file])],
  ]);

  const items = related.findRelated(seed, index, {
    mode: "insight",
    limit: 3,
    maxPerDate: 1,
    maxPerTopTag: 1,
    links,
  });
  assert.equal(items.length, 3);
  assert.equal(items[0].memo.file, mutual.file);
  assert.equal(items[0].reasons.link, "both");
  assert.ok(items.every((item) => item.reasons.link !== null));
});

test("excludeFiles removes already-linked memos in card mode, while insight mode keeps them on top", () => {
  const seed = memo("Mote/seed.md", "关于架构边界的核心思考", {date: "2026-11-06", tags: ["架构"]});
  const linked = memo("Mote/linked.md", "架构边界的进一步推演与落地", {date: "2026-11-01", tags: ["架构"]});
  const unlinked = memo("Mote/unlinked.md", "架构边界在数据层的另一种切法", {date: "2026-11-02", tags: ["架构"]});
  const filler = Array.from({length: 18}, (_, i) =>
    memo(`Mote/fill-${i}.md`, `日常流水账记录第 ${i} 篇`, {date: "2026-10-01"})
  );
  const index = related.buildLexicalIndex([seed, linked, unlinked, ...filler]);
  const links = new Map([
    [seed.file, new Set([linked.file])],
    [linked.file, new Set([seed.file])],
  ]);

  // AI 洞察不传 excludeFiles：显式双链仍然是第一信号。
  const insightItems = related.findRelated(seed, index, {mode: "insight", links});
  assert.equal(insightItems[0].memo.file, linked.file);
  assert.equal(insightItems[0].reasons.link, "both");

  // 卡片「发现」排除已经连上的笔记，只留还没连接的候选。
  const cardItems = related.findRelated(seed, index, {
    mode: "card",
    links,
    excludeFiles: new Set([linked.file]),
  });
  assert.equal(cardItems.some((item) => item.memo.file === linked.file), false);
  assert.equal(cardItems.some((item) => item.memo.file === unlinked.file), true);
});

test("wikilink normalization drops Mote timestamp noise while keeping note titles and aliases", () => {
  const seed = memo(
    "Mote/2026/2026-04-25 12.43.md",
    "延伸自 [[Mote/2026/2026-04-24 09.10]]，也涉及 [[认知偏差#确认偏误]] 和 [[Books/思考快与慢|系统一]]"
  );
  const dateOnlyNoise = memo(
    "Mote/2026/2026-04-26 10.00.md",
    "昨天看了 [[Mote/2026/2026-04-24 09.10]] 这条旧记录"
  );
  const conceptMatch = memo(
    "Mote/2026/2026-04-27 10.00.md",
    "今天又重新梳理了一次认知偏差和系统一的直觉判断"
  );
  const index = related.buildLexicalIndex([seed, dateOnlyNoise, conceptMatch]);
  const items = related.findRelated(seed, index, {mode: "card"});
  assert.equal(items[0].memo.file, conceptMatch.file);
  assert.equal(items.some((item) => item.memo.file === dateOnlyNoise.file), false);
});

test("SemanticIndex.syncForSeed prioritizes seed into Batch 1 and respects budgetMs", async () => {
  const requestedBatches = [];
  let releaseSlowBatch;
  let slowMode = false;

  const mockedEmbedding = await load("src/ai/embedding.ts", {
    requestUrl: async (req) => {
      const body = JSON.parse(req.body);
      requestedBatches.push(body.input);
      if (slowMode) {
        await new Promise((resolve) => {
          releaseSlowBatch = resolve;
        });
      }
      return {
        status: 200,
        text: JSON.stringify({
          data: body.input.map((_, index) => ({index, embedding: [1, index]})),
        }),
      };
    },
  });

  const memos = Array.from({length: 26}, (_, i) =>
    memo(`Mote/m-${i}.md`, `第 ${i} 条笔记内容`)
  );
  const seed = memos[25];

  const idx = new mockedEmbedding.SemanticIndex({
    config: () => ({baseUrl: "https://api.example.com/v1", apiKey: "sk", model: "text-embedding-3-small"}),
    load: async () => null,
    save: async () => {},
  });

  // First batch size is 24, yet seed at index 25 must be placed at Batch 1 index 0.
  await idx.syncForSeed(seed, memos, 2000);
  assert.equal(requestedBatches.length, 2);
  assert.equal(requestedBatches[0][0], "第 25 条笔记内容");
  assert.ok(idx.vectors()?.has(seed.file));

  // Slow embedding endpoint: syncForSeed must return within budgetMs without throwing.
  slowMode = true;
  const freshSeed = memo("Mote/fresh.md", "全新未向量化笔记");
  const idxSlow = new mockedEmbedding.SemanticIndex({
    config: () => ({baseUrl: "https://api.example.com/v1", apiKey: "sk", model: "text-embedding-3-small"}),
    load: async () => null,
    save: async () => {},
  });
  const started = Date.now();
  await idxSlow.syncForSeed(freshSeed, [freshSeed], 30);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 500);
  releaseSlowBatch?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
});

test("SemanticIndex.vectors() returns undefined once the configured model no longer matches", async () => {
  const raw = embedding.encodeCache(
    "text-embedding-3-small",
    new Map([["Mote/a.md", {hash: "h", vec: Float32Array.from([1, 0])}]])
  );
  let model = "text-embedding-3-small";
  const idx = new embedding.SemanticIndex({
    config: () => ({baseUrl: "https://api.example.com/v1", apiKey: "sk", model}),
    load: async () => raw,
    save: async () => {},
  });
  await idx.ensureLoaded();
  assert.equal(idx.vectors()?.size, 1);

  model = "text-embedding-3-large";
  assert.equal(idx.vectors(), undefined, "旧模型的向量不能拿去和新模型比");
});

test("fetchEmbeddings reorders a shuffled response by item.index", async () => {
  const mocked = await load("src/ai/embedding.ts", {
    requestUrl: async () => ({
      status: 200,
      text: JSON.stringify({
        data: [
          {index: 2, embedding: [3, 0]},
          {index: 0, embedding: [1, 0]},
          {index: 1, embedding: [2, 0]},
        ],
      }),
    }),
  });
  const vectors = await mocked.fetchEmbeddings(
    {baseUrl: "https://api.example.com/v1", apiKey: "", model: "m"},
    ["a", "b", "c"]
  );
  assert.deepEqual([...vectors.map((vec) => [...vec])], [[1, 0], [2, 0], [3, 0]]);
});

test("fetchEmbeddings keeps positional order when the response carries no index", async () => {
  const mocked = await load("src/ai/embedding.ts", {
    requestUrl: async () => ({
      status: 200,
      text: JSON.stringify({data: [{embedding: [1, 0]}, {embedding: [2, 0]}]}),
    }),
  });
  const vectors = await mocked.fetchEmbeddings(
    {baseUrl: "https://api.example.com/v1", apiKey: "", model: "m"},
    ["a", "b"]
  );
  assert.deepEqual([...vectors.map((vec) => [...vec])], [[1, 0], [2, 0]]);
});

test("embedQuery caches the draft vector and dedupes concurrent requests", async () => {
  let calls = 0;
  const mocked = await load("src/ai/embedding.ts", {
    requestUrl: async () => {
      calls++;
      return {status: 200, text: JSON.stringify({data: [{index: 0, embedding: [0.5, 0.5]}]})};
    },
  });
  const raw = mocked.encodeCache(
    "m",
    new Map([["Mote/a.md", {hash: "h", vec: Float32Array.from([1, 0])}]])
  );
  const idx = new mocked.SemanticIndex({
    config: () => ({baseUrl: "https://api.example.com/v1", apiKey: "sk", model: "m"}),
    load: async () => raw,
    save: async () => {},
  });

  const first = await idx.embedQuery("草稿正文甲");
  const second = await idx.embedQuery("草稿正文甲");
  assert.equal(calls, 1, "同一段草稿只该打一次接口");
  assert.equal(second, first);
  assert.deepEqual([...first], [0.5, 0.5]);

  const [concurrentA, concurrentB] = await Promise.all([
    idx.embedQuery("草稿正文乙"),
    idx.embedQuery("草稿正文乙"),
  ]);
  assert.equal(calls, 2, "并发请求合并成一次");
  assert.equal(concurrentA, concurrentB);

  // 库内还没有当前模型的向量时，连请求都不该发。
  const empty = new mocked.SemanticIndex({
    config: () => ({baseUrl: "https://api.example.com/v1", apiKey: "sk", model: "m"}),
    load: async () => null,
    save: async () => {},
  });
  assert.equal(await empty.embedQuery("草稿正文甲"), null);
  assert.equal(calls, 2);
});

test("embedQuery backs off independently of sync and resets when the config changes", async () => {
  let calls = 0;
  let failing = true;
  const mocked = await load("src/ai/embedding.ts", {
    requestUrl: async (req) => {
      calls++;
      if (failing) {
        return {status: 500, text: JSON.stringify({error: {message: "boom"}})};
      }
      const body = JSON.parse(req.body);
      return {
        status: 200,
        text: JSON.stringify({
          data: body.input.map((_, index) => ({index, embedding: [1, index]})),
        }),
      };
    },
  });
  const raw = mocked.encodeCache(
    "m",
    new Map([["Mote/a.md", {hash: "h", vec: Float32Array.from([1, 0])}]])
  );
  let baseUrl = "https://api.example.com/v1";
  const idx = new mocked.SemanticIndex({
    config: () => ({baseUrl, apiKey: "sk", model: "m"}),
    load: async () => raw,
    save: async () => {},
  });

  assert.equal(await idx.embedQuery("草稿正文甲"), null);
  assert.equal(calls, 1);
  assert.equal(await idx.embedQuery("草稿正文乙"), null);
  assert.equal(calls, 1, "查询退避期间不再打接口");

  // 整库同步走自己的退避线，不能被草稿查询的失败拦住。
  failing = false;
  await idx.sync([memo("Mote/a.md", "改过内容的笔记")]);
  assert.equal(calls, 2);

  // 同步成功也救不了查询退避：配置没变之前草稿仍然不发请求。
  assert.equal(await idx.embedQuery("草稿正文乙"), null);
  assert.equal(calls, 2);

  baseUrl = "https://other.example.com/v1";
  const vec = await idx.embedQuery("草稿正文乙");
  assert.ok(vec, "换了配置就要清掉旧的查询退避");
  assert.equal(calls, 3);
});

test("resolveDraftLinks maps unsaved [[wikilinks]] back to memo files", async () => {
  const service = await load("src/ai/related-service.ts");
  const memos = [
    memo("Mote/2026/target.md", "内容甲"),
    memo("Mote/2026/edited.md", "内容乙"),
  ];
  const store = {getAll: () => memos, getVersion: () => 0};
  const app = {
    metadataCache: {
      getFirstLinkpathDest: (link) =>
        link === "target" ? {path: "Mote/2026/target.md"} : null,
    },
    vault: {adapter: {read: async () => null, write: async () => {}}},
  };
  const svc = new service.RelatedService(app, store, {}, () => "plugins/mote");

  const links = svc.resolveDraftLinks(
    "看看 [[target|别名]]，还有 [[Mote/2026/edited.md#小节]] 和 ![[图片.png]]",
    "__mote_draft__",
    "Mote/2026/edited.md"
  );
  assert.deepEqual([...links.get("__mote_draft__")], ["Mote/2026/target.md"]);

  // 没有 metadataCache 时退回路径/文件名匹配。
  const bare = new service.RelatedService({vault: {adapter: {}}}, store, {}, () => "plugins/mote");
  const fallback = bare.resolveDraftLinks("[[Mote/2026/target.md]]", "__mote_draft__");
  assert.deepEqual([...fallback.get("__mote_draft__")], ["Mote/2026/target.md"]);
  assert.equal(bare.resolveDraftLinks("没有任何链接", "__mote_draft__").size, 0);
});
