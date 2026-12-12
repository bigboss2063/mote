import { App, normalizePath } from "obsidian";
import type { Memo, MemoriaSettings } from "../types";
import type { MemoStore } from "../store";
import { SemanticIndex, embeddingConfig } from "./embedding";
import {
  buildLexicalIndex,
  findRelated,
  type FindRelatedOptions,
  type LexicalIndex,
  type RelatedItem,
} from "./related";

/**
 * 共享的相关笔记服务：把词法索引缓存、双向引用图和语义向量索引从视图中抽离到插件级，
 * 让卡片抽屉和单条 AI 洞察共用同一份索引与 embeddings.json 缓存。
 * 构造器保持零 I/O，不触碰 vault/metadataCache，避免影响启动性能。
 */
export class RelatedService {
  private lexicalCache: { version: number; index: LexicalIndex } | null = null;
  private semanticIndex: SemanticIndex | null = null;

  constructor(
    private app: App,
    private store: MemoStore,
    private settings: MemoriaSettings,
    private pluginDir: () => string
  ) {}

  getLexicalIndex(): LexicalIndex {
    const version = this.store.getVersion();
    if (this.lexicalCache?.version !== version) {
      this.lexicalCache = {
        version,
        index: buildLexicalIndex(this.store.getAll()),
      };
    }
    return this.lexicalCache.index;
  }

  /** 用 Obsidian 已解析的链接表，避免自己解析 [[...]]（含别名/相对路径）。 */
  getLinks(): Map<string, Set<string>> {
    const resolvedLinks = this.app.metadataCache?.resolvedLinks;
    if (!resolvedLinks) return new Map();
    const files = new Set(this.store.getAll().map((memo) => memo.file));
    const links = new Map<string, Set<string>>();
    for (const [source, targets] of Object.entries(resolvedLinks)) {
      if (!files.has(source)) continue;
      const set = new Set(Object.keys(targets).filter((target) => files.has(target)));
      if (set.size > 0) links.set(source, set);
    }
    return links;
  }

  getSemanticIndex(): SemanticIndex {
    if (!this.semanticIndex) {
      const cacheFile = normalizePath(`${this.pluginDir()}/embeddings.json`);
      this.semanticIndex = new SemanticIndex({
        config: () => embeddingConfig(this.settings),
        load: async () => {
          try {
            return await this.app.vault.adapter.read(cacheFile);
          } catch {
            return null;
          }
        },
        save: (data) => this.app.vault.adapter.write(cacheFile, data),
      });
    }
    return this.semanticIndex;
  }

  findForMemo(
    seed: Memo,
    options: Omit<FindRelatedOptions, "vectors" | "links"> = {}
  ): RelatedItem[] {
    return findRelated(seed, this.getLexicalIndex(), {
      ...options,
      vectors: this.getSemanticIndex().vectors(),
      links: this.getLinks(),
    });
  }

  async prepareForInsight(seed: Memo, budgetMs = 4000): Promise<void> {
    await this.getSemanticIndex().syncForSeed(seed, this.store.getAll(), budgetMs);
  }

  /** 只读盘、不发请求：让本地 embeddings.json 先就位，草稿召回才能用上语义路。 */
  async ensureSemanticLoaded(): Promise<void> {
    await this.getSemanticIndex().ensureLoaded();
  }

  /** 给一条未保存的草稿算向量（带缓存与独立退避，失败返回 null）。 */
  async embedDraft(text: string): Promise<Float32Array | null> {
    return this.getSemanticIndex().embedQuery(text);
  }

  /**
   * 草稿里手写的 [[双链]] 也算一路召回信号：解析目标并映射回 memo 文件路径。
   * 草稿还没落盘，metadataCache 里没有它的出链，只能自己解析。
   */
  resolveDraftLinks(
    draftText: string,
    draftFile: string,
    excludeFile?: string
  ): Map<string, Set<string>> {
    const targets = draftLinkTargets(draftText);
    if (targets.length === 0) return new Map();

    const paths = new Set<string>();
    const byBase = new Map<string, string>();
    for (const memo of this.store.getAll()) {
      if (memo.file === excludeFile) continue;
      paths.add(memo.file);
      const base = memo.file.split("/").pop() ?? memo.file;
      const stem = base.replace(/\.md$/i, "");
      if (stem && !byBase.has(stem)) byBase.set(stem, memo.file);
    }

    const matched = new Set<string>();
    for (const target of targets) {
      const dest = this.app.metadataCache?.getFirstLinkpathDest?.(target, "");
      if (dest && paths.has(dest.path)) {
        matched.add(dest.path);
        continue;
      }
      const direct = /\.md$/i.test(target) ? target : `${target}.md`;
      if (paths.has(direct)) {
        matched.add(direct);
        continue;
      }
      const stem = target.split("/").pop()?.replace(/\.md$/i, "") ?? "";
      const byName = stem ? byBase.get(stem) : undefined;
      if (byName) matched.add(byName);
    }
    const links = new Map<string, Set<string>>();
    if (matched.size > 0) links.set(draftFile, matched);
    return links;
  }
}

const DRAFT_WIKILINK_RE = /\[\[([^\]\n]+)\]\]/g;

/** 抽出 [[目标]]，丢掉别名与 #小节，嵌入语法 ![[...]] 不算引用。 */
function draftLinkTargets(text: string): string[] {
  const targets: string[] = [];
  for (const match of text.matchAll(DRAFT_WIKILINK_RE)) {
    const start = match.index ?? 0;
    if (start > 0 && text[start - 1] === "!") continue;
    const inner = match[1];
    const pipe = inner.indexOf("|");
    const withoutAlias = pipe >= 0 ? inner.slice(0, pipe) : inner;
    const hash = withoutAlias.indexOf("#");
    const target = (hash >= 0 ? withoutAlias.slice(0, hash) : withoutAlias).trim();
    if (target) targets.push(target);
  }
  return targets;
}
