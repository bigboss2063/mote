// ================= 语义向量索引 =================
// 可选的第二路召回：把每条 memo 发到 OpenAI 兼容的 /embeddings 接口，
// 把向量缓存到插件目录的 embeddings.json（base64 Float32，按内容 hash 增量更新）。
// 没有配置 embedding 模型、接口不通或请求失败时全部降级为纯关键词匹配。

import { requestUrl } from "obsidian";
import type { Memo, MemoriaSettings } from "../types";
import { cleanMemoText } from "./text";

const CACHE_VERSION = 1;
/** 单次请求的文本条数：太大容易被网关拒绝，太小请求数过多。 */
const BATCH_SIZE = 24;
/** 送进 embedding 模型前截断，避免超出上下文。 */
const MAX_EMBED_CHARS = 2000;
/** 请求失败后 5 分钟内不再重试，避免每次打开都打一遍失败接口。 */
const RETRY_AFTER_MS = 5 * 60 * 1000;
/** 单条草稿向量查询失败后的退避阶梯：先快速重试，再逐步拉长。 */
const QUERY_BACKOFF_MS = [15 * 1000, 60 * 1000, 300 * 1000];
/** 草稿查询向量的小型 LRU：同一个停顿草稿反复评估时不再打接口。 */
const QUERY_CACHE_MAX = 32;

export interface EmbeddingConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface VectorEntry {
  hash: string;
  vec: Float32Array;
}

export type SemanticState = "off" | "idle" | "syncing" | "ready" | "error";

export interface SemanticStatus {
  state: SemanticState;
  count: number;
  done: number;
  total: number;
  error?: string;
}

export function embeddingConfig(settings: MemoriaSettings): EmbeddingConfig | null {
  if (!settings.aiEnabled || !settings.aiConsent) return null;
  const baseUrl = settings.aiEmbeddingBaseUrl.trim();
  const model = settings.aiEmbeddingModel.trim();
  if (!baseUrl || !model) return null;
  return { baseUrl, apiKey: settings.aiEmbeddingApiKey.trim(), model };
}

/** 从对话 Base URL 推导 /embeddings 地址（兼容填了完整 chat/completions 的情况）。 */
export function resolveEmbeddingEndpoint(baseUrl: string): string | null {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  if (/\/embeddings$/.test(trimmed)) return trimmed;
  if (/\/chat\/completions$/.test(trimmed)) {
    return trimmed.replace(/\/chat\/completions$/, "/embeddings");
  }
  return `${trimmed}/embeddings`;
}

/** 64 位内容指纹：文件路径不变、正文一变就要重新算向量。 */
export function memoHash(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ (code + i), 0x85ebca6b);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

function toBase64(vec: Float32Array): string {
  const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function fromBase64(text: string): Float32Array | null {
  try {
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) return null;
    return new Float32Array(bytes.buffer);
  } catch {
    return null;
  }
}

interface CacheFile {
  version: number;
  model: string;
  dims: number;
  items: Record<string, { h?: string; v?: string }>;
}

export function encodeCache(model: string, entries: Map<string, VectorEntry>): string {
  const items: Record<string, { h: string; v: string }> = {};
  let dims = 0;
  for (const [file, entry] of entries) {
    dims = entry.vec.length;
    items[file] = { h: entry.hash, v: toBase64(entry.vec) };
  }
  const payload: CacheFile = { version: CACHE_VERSION, model, dims, items };
  return JSON.stringify(payload);
}

export function decodeCache(
  raw: string
): { model: string; dims: number; entries: Map<string, VectorEntry> } | null {
  try {
    const json = JSON.parse(raw) as Partial<CacheFile>;
    if (
      json.version !== CACHE_VERSION ||
      typeof json.model !== "string" ||
      !json.items ||
      typeof json.items !== "object"
    ) {
      return null;
    }
    const dims = typeof json.dims === "number" ? json.dims : 0;
    const entries = new Map<string, VectorEntry>();
    for (const [file, item] of Object.entries(json.items)) {
      if (!item || typeof item.h !== "string" || typeof item.v !== "string") continue;
      const vec = fromBase64(item.v);
      if (!vec) continue;
      if (dims && vec.length !== dims) continue;
      entries.set(file, { hash: item.h, vec });
    }
    return { model: json.model, dims, entries };
  } catch {
    return null;
  }
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

interface EmbeddingPayload {
  data?: Array<{ index?: number; embedding?: number[] }>;
  error?: { message?: string };
}

/** 给请求套一层超时：挂死的 provider 不能把 syncPromise 一直卡住。 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0 || typeof window === "undefined" || typeof window.setTimeout !== "function") {
    return promise;
  }
  let timer: number | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(
          () => reject(new Error(`embedding 请求超时（${timeoutMs}ms）`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
  }
}

/** 调用 OpenAI 兼容的 /embeddings，返回与 texts 一一对应的向量。 */
export async function fetchEmbeddings(
  config: EmbeddingConfig,
  texts: string[],
  timeoutMs = 8000
): Promise<Float32Array[]> {
  const endpoint = resolveEmbeddingEndpoint(config.baseUrl);
  if (!endpoint) throw new Error("embedding endpoint is empty");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

  const response = await withTimeout(
    requestUrl({
      url: endpoint,
      method: "POST",
      headers,
      body: JSON.stringify({ model: config.model, input: texts }),
      throw: false,
    }),
    timeoutMs
  );

  let payload: EmbeddingPayload;
  try {
    payload = JSON.parse(response.text) as EmbeddingPayload;
  } catch {
    throw new Error(`embedding 接口返回了非 JSON（HTTP ${response.status}）`);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(payload.error?.message || `embedding 请求失败（HTTP ${response.status}）`);
  }
  const data = payload.data;
  if (!Array.isArray(data) || data.length !== texts.length) {
    throw new Error("embedding 接口返回的向量数量不匹配");
  }
  // 有的网关会把 data 打乱返回，必须按 index 归位，否则向量会张冠李戴。
  const positional = data.map((item, i) => ({ item, i }));
  const ordered = positional.some(({ item }) => typeof item?.index === "number")
    ? [...positional]
        .sort((a, b) => (a.item.index ?? a.i) - (b.item.index ?? b.i))
        .map(({ item }) => item)
    : data;
  return ordered.map((item, index) => {
    const embedding = item.embedding;
    if (!Array.isArray(embedding) || embedding.length === 0) {
      throw new Error(`embedding #${index} 为空`);
    }
    return Float32Array.from(embedding);
  });
}

export interface SemanticDeps {
  config: () => EmbeddingConfig | null;
  load: () => Promise<string | null>;
  save: (data: string) => Promise<void>;
}

/**
 * 向量缓存 + 增量同步。只负责数据；调用方（相关笔记弹窗）决定什么时候 sync。
 * 所有失败都吞掉并记为 error，关键词召回不受影响。
 */
export class SemanticIndex {
  private entries = new Map<string, VectorEntry>();
  private model = "";
  private loaded = false;
  private loading: Promise<void> | null = null;
  private syncing = false;
  private syncPromise: Promise<void> | null = null;
  private progress = { done: 0, total: 0 };
  private error: string | null = null;
  private retryAt = 0;
  private lastSave = 0;
  private vectorCache: Map<string, Float32Array> | null = null;
  private listeners = new Set<() => void>();
  private lastConfigSig = "";
  private queryCache = new Map<string, Float32Array>();
  private queryInflight = new Map<string, Promise<Float32Array | null>>();
  private queryRetryAt = 0;
  private queryFailCount = 0;

  constructor(private deps: SemanticDeps) {}

  onUpdate(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private emit(): void {
    for (const cb of this.listeners) cb();
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      try {
        const raw = await this.deps.load().catch(() => null);
        const cache = raw ? decodeCache(raw) : null;
        if (cache) {
          this.entries = cache.entries;
          this.model = cache.model;
          this.vectorCache = null;
        }
      } finally {
        this.loaded = true;
        this.loading = null;
        this.emit();
      }
    })();
    return this.loading;
  }

  /** 换了接口/密钥/模型就等于换了一条退避线：旧配置的失败不该拦住新配置。 */
  private noteConfig(config: EmbeddingConfig | null): void {
    const sig = config ? `${config.baseUrl}|${config.apiKey}|${config.model}` : "";
    if (sig === this.lastConfigSig) return;
    this.lastConfigSig = sig;
    this.retryAt = 0;
    this.queryRetryAt = 0;
    this.queryFailCount = 0;
  }

  /** 读给相关度计算用；没配置或还没有向量时返回 undefined（调用方自动降级）。 */
  vectors(): Map<string, Float32Array> | undefined {
    const config = this.deps.config();
    if (!config || this.entries.size === 0 || this.model !== config.model) return undefined;
    if (!this.vectorCache) {
      this.vectorCache = new Map();
      for (const [file, entry] of this.entries) this.vectorCache.set(file, entry.vec);
    }
    return this.vectorCache;
  }

  status(): SemanticStatus {
    if (!this.deps.config()) {
      return { state: "off", count: this.entries.size, done: 0, total: 0 };
    }
    if (this.syncing) {
      return {
        state: "syncing",
        count: this.entries.size,
        done: this.progress.done,
        total: this.progress.total,
      };
    }
    if (this.error) {
      const error = this.error;
      return { state: "error", count: this.entries.size, done: 0, total: 0, error };
    }
    if (this.entries.size > 0) {
      return { state: "ready", count: this.entries.size, done: 0, total: 0 };
    }
    return { state: "idle", count: 0, done: 0, total: 0 };
  }

  /** 增量补齐缺失/变更的向量；并发调用只跑一次。 */
  async sync(memos: Memo[], priorityFile?: string): Promise<void> {
    const config = this.deps.config();
    this.noteConfig(config);
    if (this.syncPromise) return this.syncPromise;
    if (!config) return;
    const task = this.runSync(config, memos, priorityFile);
    this.syncPromise = task;
    try {
      await task;
    } finally {
      if (this.syncPromise === task) this.syncPromise = null;
    }
  }

  /** 为单条洞察预热向量索引（优先补齐种子笔记，超时立即降级放行）。 */
  async syncForSeed(seed: Memo, memos: Memo[], budgetMs = 4000): Promise<void> {
    const config = this.deps.config();
    this.noteConfig(config);
    if (!config) return;
    await this.ensureLoaded();
    if (Date.now() < this.retryAt) return;
    const promise =
      this.syncing && this.syncPromise ? this.syncPromise : this.sync(memos, seed.file);
    if (budgetMs <= 0) {
      void promise;
      return;
    }
    if (typeof window === "undefined" || typeof window.setTimeout !== "function") {
      await promise;
      return;
    }
    let timer: number | undefined;
    try {
      await Promise.race([
        promise,
        new Promise<void>((resolve) => {
          timer = window.setTimeout(resolve, budgetMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) window.clearTimeout(timer);
    }
  }

  /**
   * 给"正在写的草稿"算一条向量：只发这一条，走独立的缓存与退避，
   * 失败永远返回 null（调用方继续用本地召回），也绝不抛错。
   */
  async embedQuery(text: string, timeoutMs = 6000): Promise<Float32Array | null> {
    const config = this.deps.config();
    this.noteConfig(config);
    if (!config) return null;
    await this.ensureLoaded();
    // 当前模型下还没有任何库内向量时，语义路必然是空的，不值得打接口。
    if (this.entries.size === 0 || this.model !== config.model) return null;
    const clean = cleanMemoText(text, MAX_EMBED_CHARS);
    if (!clean) return null;
    const key = `${config.model}:${memoHash(clean)}`;

    const cached = this.queryCache.get(key);
    if (cached) {
      this.queryCache.delete(key);
      this.queryCache.set(key, cached);
      return cached;
    }
    const inflight = this.queryInflight.get(key);
    if (inflight) return inflight;
    if (Date.now() < this.queryRetryAt) return null;

    const query = (async (): Promise<Float32Array | null> => {
      try {
        const [vec] = await fetchEmbeddings(config, [clean], timeoutMs);
        this.queryCache.set(key, vec);
        for (const oldest of this.queryCache.keys()) {
          if (this.queryCache.size <= QUERY_CACHE_MAX) break;
          this.queryCache.delete(oldest);
        }
        this.queryRetryAt = 0;
        this.queryFailCount = 0;
        return vec;
      } catch {
        const step = QUERY_BACKOFF_MS[Math.min(this.queryFailCount, QUERY_BACKOFF_MS.length - 1)];
        this.queryFailCount++;
        this.queryRetryAt = Date.now() + step;
        return null;
      } finally {
        this.queryInflight.delete(key);
      }
    })();
    this.queryInflight.set(key, query);
    return query;
  }

  private async runSync(
    config: EmbeddingConfig,
    memos: Memo[],
    priorityFile?: string
  ): Promise<void> {
    await this.ensureLoaded();
    if (Date.now() < this.retryAt) return;

    if (this.model !== config.model) {
      this.entries.clear();
      this.model = config.model;
      this.vectorCache = null;
    }
    const current = new Set(memos.map((memo) => memo.file));
    for (const file of [...this.entries.keys()]) {
      if (!current.has(file)) this.entries.delete(file);
    }

    const missing: Array<{ file: string; text: string; hash: string }> = [];
    for (const memo of memos) {
      const text = cleanMemoText(memo.content, 0);
      if (!text) continue;
      const hash = memoHash(text);
      const existing = this.entries.get(memo.file);
      if (existing && existing.hash === hash) continue;
      missing.push({ file: memo.file, text: text.slice(0, MAX_EMBED_CHARS), hash });
    }
    if (priorityFile) {
      const priorityIndex = missing.findIndex((item) => item.file === priorityFile);
      if (priorityIndex > 0) {
        const [priorityItem] = missing.splice(priorityIndex, 1);
        missing.unshift(priorityItem);
      }
    }
    if (missing.length === 0) return;

    this.syncing = true;
    this.error = null;
    this.progress = { done: 0, total: missing.length };
    this.emit();
    try {
      for (let i = 0; i < missing.length; i += BATCH_SIZE) {
        const batch = missing.slice(i, i + BATCH_SIZE);
        const vectors = await fetchEmbeddings(
          config,
          batch.map((item) => item.text)
        );
        vectors.forEach((vec, index) => {
          this.entries.set(batch[index].file, { hash: batch[index].hash, vec });
        });
        this.progress.done += batch.length;
        this.vectorCache = null;
        this.emit();
        if (Date.now() - this.lastSave > 5000) await this.persist();
      }
      await this.persist();
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.retryAt = Date.now() + RETRY_AFTER_MS;
      // 已成功的批次照样存盘，下次只补剩下的。
      await this.persist();
    } finally {
      this.syncing = false;
      this.progress = { done: 0, total: 0 };
      this.emit();
    }
  }

  private async persist(): Promise<void> {
    if (this.entries.size === 0) return;
    this.lastSave = Date.now();
    try {
      await this.deps.save(encodeCache(this.model, this.entries));
    } catch (err) {
      console.warn("[Mote] 语义索引缓存写入失败:", err);
    }
  }
}
