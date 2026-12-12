// ================= 相关笔记召回（统一引擎） =================
// 四路信号（双向引用 + 可选语义向量 + BM25 词法 + IDF 加权标签），用 RRF 融合。
// 支持卡片抽屉（card）与单条 AI 洞察（insight）两种模式，共享同一套索引与准入门槛。

import type { Memo } from "../types";
import { cleanMemoText, expandedTags, tagsOf, tokenize } from "./text";
import { cosine } from "./embedding";

const RRF_K = 20;
const MAX_QUERY_TERMS = 80;
/** 余弦低于这个值就不算"语义相关"，避免把弱相关硬塞进来。 */
export const SEMANTIC_MIN_COSINE = 0.35;
const DEFAULT_CARD_LIMIT = 6;
const DEFAULT_INSIGHT_LIMIT = 20;
const SMALL_CORPUS_THRESHOLD = 15;
const ADAPTIVE_COSINE_MIN_VECTORS = 20;
const BROAD_TAG_MAX_DF_RATIO = 0.15;

const MOTE_LINK_BASENAME_RE = /^\d{4}-\d{2}-\d{2}\s+\d{2}\.\d{2}(?:\.\d{2})?$/;

/** 英文虚词与中文高频虚词/助词 bigram，避免泛词污染 BM25 召回与理由标签。 */
const STOPWORDS = new Set([
  // English function words
  "the", "and", "for", "that", "this", "with", "from", "have", "has", "had",
  "was", "were", "are", "been", "being", "not", "but", "you", "your", "can",
  "could", "will", "would", "should", "may", "might", "about", "into", "over",
  "after", "before", "between", "under", "again", "then", "once", "here",
  "there", "when", "where", "why", "how", "all", "any", "both", "each", "more",
  "most", "other", "some", "such", "only", "own", "same", "than", "too", "very",
  "just", "also", "they", "them", "their", "what", "which", "who", "whom",
  "its", "out", "one", "our", "his", "her", "she", "him",
  // Chinese high-frequency grammatical/filler bigrams
  "的是", "了一", "一个", "不是", "没有", "可以", "但是", "因为", "所以", "如果",
  "这个", "那个", "还是", "就是", "其实", "可能", "应该", "什么", "怎么", "这样",
  "那样", "时候", "一些", "比较", "非常", "有点", "一下", "虽然", "不过", "而且",
  "或者", "然后", "已经", "现在", "觉得", "自己", "我们", "他们", "它们", "这里",
  "那里", "这么", "那么", "的话", "来说", "之后", "之前", "以为", "一直", "很多",
  "真的", "确实", "感觉",
]);

export type RelatedMode = "card" | "insight" | "echo";
export type LinkDirection = "out" | "in" | "both";

export interface RelatedReasons {
  /** 共享的标签（展开层级后的交集） */
  tags: string[];
  /** 共享的检索词（按 IDF 从高到低） */
  terms: string[];
  /** 谁引用了谁：out = 种子引用了对方，in = 对方引用了种子 */
  link: LinkDirection | null;
  /** 命中语义相似度门槛 */
  semantic: boolean;
}

export interface RelatedItem {
  memo: Memo;
  score: number;
  reasons: RelatedReasons;
}

interface Entry {
  memo: Memo;
  /** token -> 词频 */
  tf: Map<string, number>;
  len: number;
  /** 展开层级后的标签集合，用于打分 */
  tags: Set<string>;
}

export interface LexicalIndex {
  entries: Entry[];
  byFile: Map<string, Entry>;
  df: Map<string, number>;
  idf: Map<string, number>;
  tagDf: Map<string, number>;
  tagIdf: Map<string, number>;
  avgLen: number;
}

export interface FindRelatedOptions {
  mode?: RelatedMode;
  limit?: number;
  vectors?: Map<string, Float32Array>;
  /** 种子自己的向量：草稿这类"库里没有的种子"用它走语义路。 */
  seedVector?: Float32Array;
  /** file -> 它引用的 memo 文件集合 */
  links?: Map<string, Set<string>>;
  /** 卡片发现时排除已经连上的笔记；AI 洞察不传，保留完整链接信号。 */
  excludeFiles?: ReadonlySet<string>;
  maxPerDate?: number;
  maxPerTopTag?: number;
  allowBroadTagOnly?: boolean;
}

/** 规范化正文里的双链文本：保留别名或库内笔记标题，剔除时间戳文件名数字噪声。 */
function normalizeWikilinksForIndex(text: string): string {
  return text.replace(/\[\[([^\]\n]+)\]\]/g, (_match, inner: string) => {
    const pipe = inner.indexOf("|");
    if (pipe >= 0) {
      const alias = inner.slice(pipe + 1).trim();
      return alias ? ` ${alias} ` : " ";
    }
    const hash = inner.indexOf("#");
    const target = (hash >= 0 ? inner.slice(0, hash) : inner).trim().replace(/\.md$/i, "");
    const base = target.split("/").pop()?.trim() ?? "";
    if (!base || MOTE_LINK_BASENAME_RE.test(base)) {
      return " ";
    }
    return ` ${base} `;
  });
}

function tokenizeForIndex(content: string): string[] {
  const normalized = normalizeWikilinksForIndex(cleanMemoText(content, 0));
  const tokens = tokenize(normalized);
  const filtered = tokens.filter((token) => !STOPWORDS.has(token));
  return filtered.length > 0 ? filtered : tokens;
}

function buildEntry(memo: Memo): Entry {
  const tokens = tokenizeForIndex(memo.content);
  const tf = new Map<string, number>();
  for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
  const tags = tagsOf(memo);
  return { memo, tf, len: tokens.length, tags: expandedTags(tags) };
}

export function buildLexicalIndex(memos: Memo[]): LexicalIndex {
  const entries = memos.map(buildEntry);
  const df = new Map<string, number>();
  const tagDf = new Map<string, number>();
  let totalLen = 0;
  for (const entry of entries) {
    totalLen += entry.len;
    for (const token of entry.tf.keys()) df.set(token, (df.get(token) ?? 0) + 1);
    for (const tag of entry.tags) tagDf.set(tag, (tagDf.get(tag) ?? 0) + 1);
  }
  const total = Math.max(1, entries.length);
  const idf = new Map<string, number>();
  for (const [token, count] of df) {
    idf.set(token, Math.log(1 + (total - count + 0.5) / (count + 0.5)));
  }
  const tagIdf = new Map<string, number>();
  for (const [tag, count] of tagDf) {
    tagIdf.set(tag, Math.log(1 + (total - count + 0.5) / (count + 0.5)));
  }
  return {
    entries,
    byFile: new Map(entries.map((entry) => [entry.memo.file, entry])),
    df,
    idf,
    tagDf,
    tagIdf,
    avgLen: Math.max(1, totalLen / total),
  };
}

interface Bm25Stats {
  score: number;
  matchedTerms: number;
  matchedIdf: number;
  minMatchedDf: number;
}

function bm25WithStats(
  entry: Entry,
  terms: string[],
  index: LexicalIndex,
  hasMultiCharTerms: boolean
): Bm25Stats {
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
    if (!hasMultiCharTerms || term.length >= 2) {
      matchedTerms++;
      matchedIdf += weight;
      const termDf = index.df.get(term) ?? total;
      if (termDf < minMatchedDf) minMatchedDf = termDf;
    }
  }
  return { score, matchedTerms, matchedIdf, minMatchedDf };
}

interface TagMatchStats {
  score: number;
  minDfRatio: number;
}

function tagScoreWithStats(
  a: Set<string>,
  b: Set<string>,
  index: LexicalIndex
): TagMatchStats {
  if (a.size === 0 || b.size === 0) return { score: 0, minDfRatio: 1 };
  const total = Math.max(1, index.entries.length);
  let sharedWeight = 0;
  let unionWeight = 0;
  let maxSharedIdf = 0;
  let minDf = total;
  let hasShared = false;
  for (const tag of a) {
    const weight = index.tagIdf.get(tag) ?? 0;
    unionWeight += weight;
    if (b.has(tag)) {
      hasShared = true;
      sharedWeight += weight;
      if (weight > maxSharedIdf) maxSharedIdf = weight;
      const df = index.tagDf.get(tag) ?? total;
      if (df < minDf) minDf = df;
    }
  }
  if (!hasShared) return { score: 0, minDfRatio: 1 };
  for (const tag of b) {
    if (!a.has(tag)) unionWeight += index.tagIdf.get(tag) ?? 0;
  }
  const jaccard = unionWeight > 0 ? sharedWeight / unionWeight : 0;
  return {
    score: jaccard * maxSharedIdf,
    minDfRatio: minDf / total,
  };
}

function sharedTags(seed: Entry, other: Entry, tagIdf: Map<string, number>): string[] {
  const shared: string[] = [];
  for (const tag of seed.tags) if (other.tags.has(tag)) shared.push(tag);
  // 越稀缺、越具体的标签越有信息量（"项目/Mote"优于"随想"）
  shared.sort((a, b) => {
    const idfDelta = (tagIdf.get(b) ?? 0) - (tagIdf.get(a) ?? 0);
    return idfDelta !== 0 ? idfDelta : b.length - a.length;
  });
  return shared.slice(0, 2);
}

function topLevelTag(tag: string): string {
  return tag.split("/")[0];
}

function pickDiverse(
  items: RelatedItem[],
  limit: number,
  maxPerDate: number,
  maxPerTopTag: number
): RelatedItem[] {
  const picked: RelatedItem[] = [];
  const dates = new Map<string, number>();
  const tags = new Map<string, number>();
  const tryAdd = (item: RelatedItem, enforce: boolean): void => {
    if (picked.length >= limit || picked.includes(item)) return;
    const date = item.memo.date;
    const itemTags = [...new Set(tagsOf(item.memo).map(topLevelTag))];
    // 显式双链在第一轮不受日期/标签配额限制，但仍计入配额让后续建议更分散
    if (enforce && item.reasons.link === null) {
      if ((dates.get(date) ?? 0) >= maxPerDate) return;
      for (const tag of itemTags) {
        if ((tags.get(tag) ?? 0) >= maxPerTopTag) return;
      }
    }
    picked.push(item);
    dates.set(date, (dates.get(date) ?? 0) + 1);
    for (const tag of itemTags) tags.set(tag, (tags.get(tag) ?? 0) + 1);
  };
  for (const item of items) tryAdd(item, true);
  for (const item of items) tryAdd(item, false);
  return picked;
}

interface Candidate {
  entry: Entry;
  lexical: number;
  lexicalPassed: boolean;
  tag: number;
  link: LinkDirection | null;
  cosine: number;
  semanticPassed: boolean;
}

function linkDirection(
  links: Map<string, Set<string>> | undefined,
  seed: string,
  other: string
): LinkDirection | null {
  if (!links) return null;
  const out = links.get(seed)?.has(other) ?? false;
  const incoming = links.get(other)?.has(seed) ?? false;
  if (out && incoming) return "both";
  if (out) return "out";
  if (incoming) return "in";
  return null;
}

function computeSemanticThreshold(cosines: number[]): number {
  if (cosines.length < ADAPTIVE_COSINE_MIN_VECTORS) return SEMANTIC_MIN_COSINE;
  const sorted = [...cosines].sort((a, b) => a - b);
  const n = sorted.length;
  const p25 = sorted[Math.floor(0.25 * (n - 1))];
  const p75 = sorted[Math.floor(0.75 * (n - 1))];
  const iqr = p75 - p25;
  return Math.max(SEMANTIC_MIN_COSINE, p25 + Math.min(0.18, Math.max(0.10, 1.2 * iqr)));
}

export function findRelated(
  seed: Memo,
  index: LexicalIndex,
  options: FindRelatedOptions = {}
): RelatedItem[] {
  const mode: RelatedMode = options.mode ?? "card";
  const defaultLimit = mode === "insight" ? DEFAULT_INSIGHT_LIMIT : DEFAULT_CARD_LIMIT;
  const limit = Math.max(1, options.limit ?? defaultLimit);
  const allowBroadTagOnly = options.allowBroadTagOnly ?? mode === "card";
  const maxPerDate = options.maxPerDate ?? 2;
  const maxPerTopTag =
    options.maxPerTopTag ?? (mode === "insight" ? Math.max(3, Math.floor(limit * 0.4)) : 2);

  const seedEntry = index.byFile.get(seed.file) ?? buildEntry(seed);
  const seedVec = options.seedVector ?? options.vectors?.get(seed.file);
  const queryTerms = [...seedEntry.tf.keys()]
    .filter((term) => (index.idf.get(term) ?? 0) > 0)
    .sort((a, b) => (index.idf.get(b) ?? 0) - (index.idf.get(a) ?? 0))
    .slice(0, MAX_QUERY_TERMS);
  const hasMultiCharTerms = queryTerms.some((term) => term.length >= 2);
  const seedMaxLexical = bm25WithStats(seedEntry, queryTerms, index, hasMultiCharTerms).score;

  const cosByFile = new Map<string, number>();
  const cosines: number[] = [];
  if (seedVec && options.vectors) {
    for (const entry of index.entries) {
      if (entry.memo.file === seed.file) continue;
      const otherVec = options.vectors.get(entry.memo.file);
      if (!otherVec) continue;
      const cos = cosine(seedVec, otherVec);
      cosByFile.set(entry.memo.file, cos);
      cosines.push(cos);
    }
  }
  const semanticThreshold = computeSemanticThreshold(cosines);

  const total = Math.max(1, index.entries.length);
  const candidates: Candidate[] = [];
  for (const entry of index.entries) {
    if (entry.memo.file === seed.file) continue;
    if (options.excludeFiles?.has(entry.memo.file)) continue;
    const lex = bm25WithStats(entry, queryTerms, index, hasMultiCharTerms);
    const lexicalNorm = seedMaxLexical > 0 ? lex.score / seedMaxLexical : 0;
    const termCoverage = queryTerms.length > 0 ? lex.matchedTerms / queryTerms.length : 0;

    let lexicalPassed = false;
    if (lex.score > 0) {
      if (total < SMALL_CORPUS_THRESHOLD) {
        lexicalPassed = true;
      } else if (mode === "insight") {
        lexicalPassed =
          (lex.matchedTerms >= 2 && (lex.matchedIdf >= 3.0 || lexicalNorm >= 0.06)) ||
          (lex.matchedTerms >= 3 && termCoverage >= 0.35) ||
          (lex.matchedTerms === 1 &&
            lex.minMatchedDf / total <= 0.05 &&
            lex.matchedIdf >= 3.0);
      } else if (mode === "echo") {
        // 草稿只有一句话：单个中文 bigram 命中多半是噪声，要求更稀缺/更具体的证据。
        lexicalPassed =
          (lex.matchedTerms >= 2 && (lex.matchedIdf >= 2.6 || lexicalNorm >= 0.08)) ||
          (lex.matchedTerms >= 3 && termCoverage >= 0.35) ||
          (lex.matchedTerms === 1 && lex.minMatchedDf / total <= 0.03 && lex.matchedIdf >= 3.2);
      } else {
        lexicalPassed =
          (lex.matchedTerms >= 2 && (lex.matchedIdf >= 2.2 || lexicalNorm >= 0.04)) ||
          (lex.matchedTerms >= 3 && termCoverage >= 0.35) ||
          (lex.matchedTerms === 1 && lex.minMatchedDf / total <= 0.08);
      }
    }

    const tagStats = tagScoreWithStats(seedEntry.tags, entry.tags, index);
    const link = linkDirection(options.links, seed.file, entry.memo.file);
    const cos = cosByFile.get(entry.memo.file) ?? 0;
    const semanticPassed = seedVec !== undefined && cos >= semanticThreshold;
    const tagOnlyPassed =
      tagStats.score > 0 &&
      (total < SMALL_CORPUS_THRESHOLD ||
        allowBroadTagOnly ||
        tagStats.minDfRatio <= BROAD_TAG_MAX_DF_RATIO);

    if (!link && !semanticPassed && !lexicalPassed && !tagOnlyPassed) continue;
    candidates.push({
      entry,
      lexical: lex.score,
      lexicalPassed,
      tag: tagStats.score,
      link,
      cosine: cos,
      semanticPassed,
    });
  }
  if (candidates.length === 0) return [];

  const fused = new Map<string, number>();
  const add = (file: string, weight: number): void => {
    fused.set(file, (fused.get(file) ?? 0) + weight);
  };
  const rankCap = Math.max(limit * 3, 30);
  const linkRank = (direction: LinkDirection | null): number =>
    direction === "both" ? 2 : direction ? 1 : 0;

  candidates
    .filter((c) => c.link !== null)
    .sort((a, b) => {
      const lr = linkRank(b.link) - linkRank(a.link);
      if (lr !== 0) return lr;
      if (b.cosine !== a.cosine) return b.cosine - a.cosine;
      return b.lexical - a.lexical;
    })
    .forEach((c, i) => add(c.entry.memo.file, 1.8 / (RRF_K + i + 1)));

  candidates
    .filter((c) => c.semanticPassed)
    .sort((a, b) => b.cosine - a.cosine)
    .slice(0, rankCap)
    .forEach((c, i) => {
      const denom = Math.max(0.05, 1 - semanticThreshold);
      const bonus = 0.03 * Math.min(1, Math.max(0, (c.cosine - semanticThreshold) / denom));
      add(c.entry.memo.file, 1.5 / (RRF_K + i + 1) + bonus);
    });

  candidates
    .filter((c) => c.lexicalPassed)
    .sort((a, b) => b.lexical - a.lexical)
    .slice(0, rankCap)
    .forEach((c, i) => add(c.entry.memo.file, 1.1 / (RRF_K + i + 1)));

  candidates
    .filter((c) => c.tag > 0)
    .sort((a, b) => b.tag - a.tag)
    .slice(0, rankCap)
    .forEach((c, i) => add(c.entry.memo.file, 0.7 / (RRF_K + i + 1)));

  const scored = candidates
    .map((candidate) => {
      const { entry } = candidate;
      const terms: string[] = [];
      for (const term of queryTerms) {
        if (term.length < 2 || !entry.tf.has(term)) continue;
        terms.push(term);
      }
      terms.sort((a, b) => (index.idf.get(b) ?? 0) - (index.idf.get(a) ?? 0));
      const item: RelatedItem = {
        memo: entry.memo,
        score: fused.get(entry.memo.file) ?? 0,
        reasons: {
          tags: sharedTags(seedEntry, entry, index.tagIdf),
          terms: terms.slice(0, 2),
          link: candidate.link,
          semantic: candidate.semanticPassed,
        },
      };
      return item;
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const delta = b.memo.datetime.getTime() - a.memo.datetime.getTime();
      return delta !== 0 ? delta : a.memo.file.localeCompare(b.memo.file);
    });

  return pickDiverse(scored, limit, maxPerDate, maxPerTopTag);
}
