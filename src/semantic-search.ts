// ================= 混合搜索：精确子串 + BM25 词法 + 语义向量 =================
// 主搜索框目前只有「精确子串 AND」一层：多敲一个词就可能把结果清零。
// 这里在不改动 src/search.ts 语义的前提下补两层召回：
//   exact —— 与 matchesQuery 完全一致的精确命中，永远排在最前；
//   smart —— 结构化过滤之后、精确层之外的模糊命中，词法（BM25）与语义（向量）用 RRF 融合。
// 结构化条件（标签 / 排除词 / 日期）对两层都是硬过滤，模糊召回绕不过去。

import type { Memo } from "./types";
import { parseSearchQuery, type SearchQuery } from "./search";
import { cleanMemoText, tokenize } from "./ai/text";
import { buildLexicalIndex, SEMANTIC_MIN_COSINE, type LexicalIndex } from "./ai/related";
import { cosine } from "./ai/embedding";

/** 命中来源：exact 由精确子串层产生，其余三种由模糊层产生。 */
export type SearchMatchKind = "exact" | "lexical" | "semantic" | "hybrid";

export interface SmartSearchHit {
  memo: Memo;
  kind: Exclude<SearchMatchKind, "exact">;
  score: number;
  /** 命中的检索词（按 IDF 从高到低），语义命中为空。 */
  matchedTerms: string[];
  cosine?: number;
}

export interface HybridSearchResult {
  query: SearchQuery;
  exact: Memo[];
  smart: SmartSearchHit[];
  /** exact 在前、smart 在后的合并列表，调用方直接拿去渲染。 */
  all: Memo[];
}

export interface HybridSearchOptions {
  /** 复用调用方已有的词法索引；不传则按候选集现建一份。 */
  index?: LexicalIndex;
  /** 查询向量：没有它就没有语义路（纯词法降级）。 */
  queryVector?: Float32Array | null;
  /** memo.file -> 向量；没有它就没有语义路。 */
  vectors?: Map<string, Float32Array>;
  smartLimit?: number;
  /** 关掉后 smart 恒为空，只剩精确层。 */
  enableSmart?: boolean;
  /** 语义路的余弦下限，默认 SEMANTIC_MIN_COSINE。 */
  minCosine?: number;
}

/** RRF 平滑常数：与相关笔记引擎保持一致。 */
const RRF_K = 20;
const LEXICAL_WEIGHT = 1.1;
const SEMANTIC_WEIGHT = 1.5;
const DEFAULT_SMART_LIMIT = 30;
const MAX_MATCHED_TERMS = 3;
/** 余弦样本少于此值时不做自适应门槛，直接用固定下限。 */
const ADAPTIVE_COSINE_MIN_VECTORS = 20;
/** 语料小于这个规模时放宽词法门槛：笔记少的时候任何真实命中都值得给用户看。 */
const SMALL_CORPUS = 12;

/** 送进 embedding 接口前，关键词至少这么长才值得发一次请求。 */
const MIN_EMBED_QUERY_CHARS = 2;
const DEFAULT_DEBOUNCE_MS = 500;
const QUERY_CACHE_MAX = 32;

type LexicalEntry = LexicalIndex["entries"][number];

interface LexicalStats {
  score: number;
  matchedTerms: number;
  matchedIdf: number;
  minMatchedDf: number;
}

interface ScoredCandidate {
  memo: Memo;
  entry: LexicalEntry | undefined;
  stats: LexicalStats | null;
}

/**
 * 结构化过滤：标签 / 排除词 / 日期范围，语义与 src/search.ts 的 matchesQuery 一致。
 * 精确层与模糊层都先过这一关，所以模糊召回永远推不出被排除的笔记。
 */
export function matchesStructuredFilters(memo: Memo, q: SearchQuery): boolean {
  const content = memo.content.toLowerCase();
  for (const term of q.excludeTerms) {
    if (content.includes(term.toLowerCase())) return false;
  }
  for (const tag of q.includeTags) {
    if (!memo.tags.some((t) => t === tag || t.startsWith(`${tag}/`))) return false;
  }
  for (const tag of q.excludeTags) {
    if (memo.tags.some((t) => t === tag || t.startsWith(`${tag}/`))) return false;
  }
  if (q.afterDate && memo.date < q.afterDate) return false;
  if (q.beforeDate && memo.date > q.beforeDate) return false;
  return true;
}

function matchesAllIncludeTerms(memo: Memo, terms: string[]): boolean {
  const content = memo.content.toLowerCase();
  return terms.every((term) => content.includes(term.toLowerCase()));
}

/**
 * 查询的检索词：与建索引时同一套分词（中文 bigram + 拉丁词）。
 * 孤立单字在模糊召回里几乎全是噪声——精确层已经负责它们，这里直接丢掉。
 */
function queryTokens(q: SearchQuery): string[] {
  const text = cleanMemoText(q.includeTerms.join(" "), 0);
  const unique = [...new Set(tokenize(text))];
  return unique.filter((token) => token.length >= 2);
}

function scoreLexical(
  entry: LexicalEntry,
  terms: string[],
  index: LexicalIndex
): LexicalStats {
  const k1 = 1.2;
  const b = 0.75;
  const norm = k1 * (1 - b + (b * entry.len) / index.avgLen);
  const total = Math.max(1, index.entries.length);
  let score = 0;
  let matchedTerms = 0;
  let matchedIdf = 0;
  let minMatchedDf = total;
  for (const term of terms) {
    const tf = entry.tf.get(term);
    if (!tf) continue;
    const weight = index.idf.get(term) ?? 0;
    if (weight <= 0) continue;
    score += (weight * (tf * (k1 + 1))) / (tf + norm);
    matchedTerms++;
    matchedIdf += weight;
    const df = index.df.get(term) ?? total;
    if (df < minMatchedDf) minMatchedDf = df;
  }
  return { score, matchedTerms, matchedIdf, minMatchedDf };
}

/**
 * 词法准入门槛：搜索是用户主动敲的，比相关笔记宽松，但仍要挡住泛词。
 * 多个词命中、或单个足够稀缺的词命中才算数——所以"敲了三个词只中两个"照样能召回。
 */
function passesLexicalGate(
  stats: LexicalStats,
  queryTermCount: number,
  total: number
): boolean {
  if (stats.score <= 0 || stats.matchedTerms === 0) return false;
  if (total < SMALL_CORPUS) return true;
  const coverage = queryTermCount > 0 ? stats.matchedTerms / queryTermCount : 0;
  if (stats.matchedTerms >= 2 && stats.matchedIdf >= 1.6) return true;
  if (stats.matchedTerms >= 3 && coverage >= 0.4) return true;
  if (stats.matchedTerms === 1 && stats.minMatchedDf / total <= 0.08 && stats.matchedIdf >= 2.0) {
    return true;
  }
  return false;
}

function matchedTermsOf(
  entry: LexicalEntry,
  terms: string[],
  index: LexicalIndex
): string[] {
  const matched = terms.filter((term) => entry.tf.has(term));
  matched.sort((a, b) => (index.idf.get(b) ?? 0) - (index.idf.get(a) ?? 0));
  return matched.slice(0, MAX_MATCHED_TERMS);
}

/** 余弦分布很散时把门槛抬到四分位之上，避免弱相关把结果灌满。 */
function semanticThreshold(cosines: number[], minCosine: number): number {
  if (cosines.length < ADAPTIVE_COSINE_MIN_VECTORS) return minCosine;
  const sorted = [...cosines].sort((a, b) => a - b);
  const n = sorted.length;
  const p25 = sorted[Math.floor(0.25 * (n - 1))];
  const p75 = sorted[Math.floor(0.75 * (n - 1))];
  const iqr = p75 - p25;
  return Math.max(minCosine, p25 + Math.min(0.18, Math.max(0.1, 1.2 * iqr)));
}

function rankSmart(
  q: SearchQuery,
  candidates: Memo[],
  options: HybridSearchOptions
): SmartSearchHit[] {
  const limit = Math.max(0, options.smartLimit ?? DEFAULT_SMART_LIMIT);
  if (candidates.length === 0 || limit === 0) return [];

  const index = options.index ?? buildLexicalIndex(candidates);
  const terms = queryTokens(q);
  const total = Math.max(1, index.entries.length);

  const scored: ScoredCandidate[] = candidates.map((memo) => {
    const entry = index.byFile.get(memo.file);
    const stats = entry && terms.length > 0 ? scoreLexical(entry, terms, index) : null;
    return { memo, entry, stats };
  });

  const lexicalPassed = scored.filter(
    (c) => c.stats !== null && passesLexicalGate(c.stats, terms.length, total)
  );

  const queryVector = options.queryVector ?? null;
  const vectors = options.vectors;
  const cosByFile = new Map<string, number>();
  const cosines: number[] = [];
  if (queryVector && vectors) {
    for (const { memo } of scored) {
      const vec = vectors.get(memo.file);
      if (!vec) continue;
      const cos = cosine(queryVector, vec);
      cosByFile.set(memo.file, cos);
      cosines.push(cos);
    }
  }
  const threshold = semanticThreshold(cosines, options.minCosine ?? SEMANTIC_MIN_COSINE);
  const semanticPassed = scored.filter((c) => {
    const cos = cosByFile.get(c.memo.file);
    return cos !== undefined && cos >= threshold;
  });

  if (lexicalPassed.length === 0 && semanticPassed.length === 0) return [];

  const fused = new Map<string, number>();
  const add = (file: string, weight: number): void => {
    fused.set(file, (fused.get(file) ?? 0) + weight);
  };
  const rankCap = Math.max(limit * 3, 30);

  [...lexicalPassed]
    .sort((a, b) => (b.stats?.score ?? 0) - (a.stats?.score ?? 0))
    .slice(0, rankCap)
    .forEach((c, i) => add(c.memo.file, LEXICAL_WEIGHT / (RRF_K + i + 1)));

  [...semanticPassed]
    .sort((a, b) => (cosByFile.get(b.memo.file) ?? 0) - (cosByFile.get(a.memo.file) ?? 0))
    .slice(0, rankCap)
    .forEach((c, i) => {
      const cos = cosByFile.get(c.memo.file) ?? 0;
      const denom = Math.max(0.05, 1 - threshold);
      const bonus = 0.03 * Math.min(1, Math.max(0, (cos - threshold) / denom));
      add(c.memo.file, SEMANTIC_WEIGHT / (RRF_K + i + 1) + bonus);
    });

  const lexicalFiles = new Set(lexicalPassed.map((c) => c.memo.file));
  const semanticFiles = new Set(semanticPassed.map((c) => c.memo.file));

  const hits: SmartSearchHit[] = [];
  for (const { memo, entry } of scored) {
    const isLexical = lexicalFiles.has(memo.file);
    const isSemantic = semanticFiles.has(memo.file);
    if (!isLexical && !isSemantic) continue;
    const hit: SmartSearchHit = {
      memo,
      kind: isLexical && isSemantic ? "hybrid" : isLexical ? "lexical" : "semantic",
      score: fused.get(memo.file) ?? 0,
      matchedTerms: isLexical && entry ? matchedTermsOf(entry, terms, index) : [],
    };
    const cos = cosByFile.get(memo.file);
    if (cos !== undefined) hit.cosine = cos;
    hits.push(hit);
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const delta = b.memo.datetime.getTime() - a.memo.datetime.getTime();
    return delta !== 0 ? delta : a.memo.file.localeCompare(b.memo.file);
  });
  return hits.slice(0, limit);
}

/**
 * 两层混合搜索。
 *
 * @param query 原始搜索串或已解析的 SearchQuery
 * @param memos 候选集（调用方已经按年份/预设等筛过的列表）
 */
export function runHybridSearch(
  query: SearchQuery | string,
  memos: Memo[],
  options: HybridSearchOptions = {}
): HybridSearchResult {
  const q = typeof query === "string" ? parseSearchQuery(query) : query;
  const structured = memos.filter((memo) => matchesStructuredFilters(memo, q));

  if (q.includeTerms.length === 0) {
    return { query: q, exact: structured, smart: [], all: [...structured] };
  }

  const exact: Memo[] = [];
  const candidates: Memo[] = [];
  for (const memo of structured) {
    if (matchesAllIncludeTerms(memo, q.includeTerms)) exact.push(memo);
    else candidates.push(memo);
  }

  const smart = options.enableSmart === false ? [] : rankSmart(q, candidates, options);
  return {
    query: q,
    exact,
    smart,
    all: [...exact, ...smart.map((hit) => hit.memo)],
  };
}

export interface HybridSearchDeps {
  /** 智能搜索总开关；关掉后只剩精确层。 */
  isSmartEnabled(): boolean;
  /** 是否配好了 embedding 模型且已勾选隐私同意。 */
  isSemanticEnabled(): boolean;
  getLexicalIndex(): LexicalIndex;
  getVectors(): Map<string, Float32Array> | undefined;
  /** 只读本地 embeddings.json，不发请求。 */
  ensureSemanticLoaded?(): Promise<void>;
  /** 给查询算向量；失败返回 null。 */
  embedQuery?(text: string): Promise<Float32Array | null>;
  smartLimit?: number;
  debounceMs?: number;
}

function embedText(q: SearchQuery): string {
  return q.includeTerms.join(" ").trim();
}

/**
 * 搜索框的异步语义控制器：同步先给词法结果，停手后再用向量补一次语义召回。
 * 每次输入都会让上一次的向量请求作废（requestSeq），所以慢接口不会把旧结果盖到新输入上。
 */
export class HybridSearchController {
  private timer: number | null = null;
  /** 每次输入/取消就 +1：过期的异步向量结果据此作废。 */
  private requestSeq = 0;
  private destroyed = false;
  /** 本地 embeddings.json 的读盘 promise；失败会清空，下次输入可以重试。 */
  private preloadPromise: Promise<void> | null = null;
  private readonly cache = new Map<string, Float32Array>();

  constructor(private readonly deps: HybridSearchDeps) {}

  /** 同步结果：语义开关都开着且命中向量缓存时带上语义路，否则纯词法。 */
  searchSync(rawQuery: string, baseMemos: Memo[]): HybridSearchResult {
    const query = parseSearchQuery(rawQuery);
    const semanticOn = this.deps.isSmartEnabled() && this.deps.isSemanticEnabled();
    return this.run(query, baseMemos, semanticOn ? this.cachedVector(query) : null);
  }

  /**
   * 安排一次语义补召回。命中向量缓存时立刻回调，否则 debounce 之后才发请求。
   * 向量算不出来（null / 抛错）时静默保持词法结果，不回调。
   */
  scheduleSemantic(
    rawQuery: string,
    baseMemos: Memo[],
    onUpdate: (result: HybridSearchResult) => void
  ): void {
    this.invalidate();
    if (this.destroyed) return;
    if (!this.deps.isSmartEnabled() || !this.deps.isSemanticEnabled()) return;
    if (!this.deps.embedQuery) return;

    const query = parseSearchQuery(rawQuery);
    const text = embedText(query);
    if (text.length < MIN_EMBED_QUERY_CHARS) return;

    this.maybePreload();

    const seq = this.requestSeq;
    const cached = this.cachedVector(query);
    if (cached) {
      void this.emitAfterPreload(seq, query, baseMemos, cached, onUpdate);
      return;
    }

    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.runSemantic(seq, query, text, baseMemos, onUpdate);
    }, this.deps.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  }

  /** 放弃挂起的向量请求（清空搜索框、切换视图等）。 */
  cancel(): void {
    this.invalidate();
  }

  destroy(): void {
    this.invalidate();
    this.destroyed = true;
    this.cache.clear();
  }

  private run(
    query: SearchQuery,
    baseMemos: Memo[],
    vector: Float32Array | null
  ): HybridSearchResult {
    return runHybridSearch(query, baseMemos, {
      index: this.deps.getLexicalIndex(),
      queryVector: vector,
      vectors: vector ? this.deps.getVectors() : undefined,
      enableSmart: this.deps.isSmartEnabled(),
      smartLimit: this.deps.smartLimit,
    });
  }

  private emit(
    query: SearchQuery,
    baseMemos: Memo[],
    vector: Float32Array,
    onUpdate: (result: HybridSearchResult) => void
  ): void {
    // 库里还没有向量时语义路必然是空的，没必要让视图白渲染一次。
    if (!this.deps.getVectors()) return;
    onUpdate(this.run(query, baseMemos, vector));
  }

  private async runSemantic(
    seq: number,
    query: SearchQuery,
    text: string,
    baseMemos: Memo[],
    onUpdate: (result: HybridSearchResult) => void
  ): Promise<void> {
    if (!this.deps.embedQuery) return;
    let vector: Float32Array | null;
    try {
      vector = await this.deps.embedQuery(text);
    } catch {
      return;
    }
    if (this.destroyed || seq !== this.requestSeq) return;
    if (!vector) return;
    this.cacheSet(text, vector);
    await this.emitAfterPreload(seq, query, baseMemos, vector, onUpdate);
  }

  /**
   * 向量比读盘先到时不能直接丢结果：等 preload 落地、确认这次请求还没过期再回调。
   * 库内向量本来就在时走同步路径，不引入额外等待。
   */
  private async emitAfterPreload(
    seq: number,
    query: SearchQuery,
    baseMemos: Memo[],
    vector: Float32Array,
    onUpdate: (result: HybridSearchResult) => void
  ): Promise<void> {
    if (!this.deps.getVectors()) {
      const preload = this.preloadPromise;
      if (!preload) return;
      await preload;
      if (this.destroyed || seq !== this.requestSeq) return;
    }
    this.emit(query, baseMemos, vector, onUpdate);
  }

  private maybePreload(): void {
    if (!this.deps.ensureSemanticLoaded) return;
    if (this.preloadPromise) return;
    this.preloadPromise = this.deps.ensureSemanticLoaded().catch(() => {
      // 读盘失败不拦搜索；清掉 promise，让下一次输入还能重试。
      this.preloadPromise = null;
    });
  }

  private cachedVector(query: SearchQuery): Float32Array | null {
    const text = embedText(query);
    if (!text) return null;
    const cached = this.cache.get(text);
    if (!cached) return null;
    this.cache.delete(text);
    this.cache.set(text, cached);
    return cached;
  }

  private cacheSet(text: string, vector: Float32Array): void {
    this.cache.delete(text);
    this.cache.set(text, vector);
    for (const oldest of this.cache.keys()) {
      if (this.cache.size <= QUERY_CACHE_MAX) break;
      this.cache.delete(oldest);
    }
  }

  private invalidate(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.requestSeq++;
  }
}
