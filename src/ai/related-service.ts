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
}
