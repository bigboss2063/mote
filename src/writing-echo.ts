// ================= 写作时的往日回响 =================
// 用户在输入框里写字时，安静地在卡片底部浮现 1–2 条强相关的历史笔记。
// 第一拍完全本地同步（BM25 + 具体标签 + 草稿双链）；停笔更久之后，
// 如果配了 embedding 模型，再异步补一次单条草稿向量，把语义路补上。

import { setIcon } from "obsidian";
import type { Memo } from "./types";
import { extractTags } from "./parser";
import { cleanMemoText } from "./ai/text";
import { findRelated, type LexicalIndex, type RelatedItem } from "./ai/related";
import { formatExcerptLinks } from "./connections";
import { t } from "./i18n";

/** 去掉标签与链接后的正文至少这么多字才值得召回，避免刚敲两个字就刷出一堆东西。 */
export const ECHO_MIN_CHARS = 10;
/** 草稿里已经写下 #标签 或 [[双链]] 时，正文门槛可以再低一点。 */
const ECHO_SIGNAL_MIN_CHARS = 6;

/** 停笔多久之后跑第一拍本地评估（毫秒）。 */
const ECHO_DEBOUNCE_MS = 600;
/** 停笔多久之后才允许发一次单条草稿向量请求（毫秒）。 */
const ECHO_SEMANTIC_DEBOUNCE_MS = 1100;
/** 草稿正文变化不到这么多字就不再重发向量请求。 */
const ECHO_SEMANTIC_MIN_DELTA = 4;
const ECHO_EXCERPT_CHARS = 110;

export const DRAFT_FILE = "__mote_draft__";

export interface WritingEchoOptions {
  limit?: number;
  excludeFile?: string;
  vectors?: Map<string, Float32Array>;
  /** 草稿自己的向量（异步算好后回填），优先于 vectors 里的同名条目。 */
  seedVector?: Float32Array;
  links?: Map<string, Set<string>>;
}

/** 正文够长，或者虽然短但已经写下了明确的标签/双链。 */
export function hasEnoughEchoSignal(draftText: string): boolean {
  const cleaned = cleanMemoText(draftText, 0);
  if (cleaned.length >= ECHO_MIN_CHARS) return true;
  if (cleaned.length < ECHO_SIGNAL_MIN_CHARS) return false;
  return extractTags(draftText).length > 0 || /(^|[^!])\[\[[^\]\n]+\]\]/.test(draftText);
}

/**
 * 用草稿正文去召回最相关的历史笔记。
 *
 * 草稿本身不是一条已存在的 memo，所以合成一个瞬态 Memo 交给统一召回引擎；
 * `allowBroadTagOnly: false` 保证"只打了个 #随想"这类泛标签不会把无关笔记推出来。
 */
export function findWritingEchoes(
  draftText: string,
  index: LexicalIndex,
  options: WritingEchoOptions = {}
): RelatedItem[] {
  if (!hasEnoughEchoSignal(draftText)) return [];

  const draft: Memo = {
    file: DRAFT_FILE,
    date: "9999-12-31",
    time: "00:00",
    datetime: new Date(),
    content: draftText,
    tags: extractTags(draftText),
    hasImage: false,
    hasLink: false,
    isPinned: false,
    isStarred: false,
    hasOpenTask: false,
    hasClosedTask: false,
  };

  const limit = options.limit ?? 2;
  const items = findRelated(draft, index, {
    mode: "echo",
    // 多要一条的余量，用来顶替被排除掉的那条（正在编辑的 memo 自己）。
    limit: limit + (options.excludeFile ? 1 : 0),
    allowBroadTagOnly: false,
    vectors: options.vectors,
    seedVector: options.seedVector,
    links: options.links,
  });

  const kept = options.excludeFile
    ? items.filter((item) => item.memo.file !== options.excludeFile)
    : items;
  return kept.slice(0, limit);
}

export interface WritingEchoDeps {
  isEnabled(): boolean;
  getEditingFile(): string | undefined;
  getLexicalIndex(): LexicalIndex;
  getVectors(): Map<string, Float32Array> | undefined;
  onReveal(file: string): void;
  onQuote(memo: Memo): void;
  /** 是否配好了 embedding 模型且已勾选隐私同意。 */
  isSemanticEnabled?(): boolean;
  /** 只读本地 embeddings.json，不发请求。 */
  ensureSemanticLoaded?(): Promise<void>;
  /** 给单条草稿算向量；失败返回 null。 */
  embedDraft?(text: string): Promise<Float32Array | null>;
  /** 把草稿里的 [[双链]] 解析成 memo 文件路径。 */
  resolveDraftLinks?(
    draftText: string,
    draftFile: string,
    excludeFile?: string
  ): Map<string, Set<string>>;
}

interface ReasonChip {
  text: string;
  cls: string;
}

function reasonChips(item: RelatedItem): ReasonChip[] {
  const chips: ReasonChip[] = [];
  for (const tag of item.reasons.tags) chips.push({ text: `#${tag}`, cls: "is-tag" });
  for (const term of item.reasons.terms) chips.push({ text: term, cls: "is-term" });
  if (item.reasons.semantic) {
    chips.push({ text: t("related.reason.semantic"), cls: "is-semantic" });
  }
  return chips.slice(0, 2);
}

export class WritingEchoController {
  private readonly strip: HTMLElement;
  private timer: number | null = null;
  private semanticTimer: number | null = null;
  private composing = false;
  private dismissedForDraft = false;
  private destroyed = false;
  private visible = false;
  /** 每次草稿状态变化就 +1：过期的异步向量结果据此作废。 */
  private requestSeq = 0;
  private preloadStarted = false;
  private lastSemanticLen = -100;
  private lastSemanticSig = "";
  private lastVectorsReady = false;
  private pointerInside = false;
  private pendingItems: RelatedItem[] | null = null;
  private pendingSeq = 0;

  private readonly onCompositionStart = (): void => {
    this.composing = true;
  };
  private readonly onCompositionEnd = (): void => {
    this.composing = false;
    this.schedule();
  };
  private readonly onPointerEnter = (): void => {
    this.pointerInside = true;
  };
  private readonly onPointerLeave = (): void => {
    this.pointerInside = false;
    const pending = this.pendingItems;
    if (!pending) return;
    this.pendingItems = null;
    if (this.destroyed || this.pendingSeq !== this.requestSeq) return;
    if (!this.deps.isEnabled() || this.dismissedForDraft) return;
    this.show(pending);
  };

  constructor(
    inputCard: HTMLElement,
    private readonly textarea: HTMLTextAreaElement,
    private readonly deps: WritingEchoDeps
  ) {
    this.strip = inputCard.createDiv({ cls: "memoria-echo-strip is-hidden" });
    this.textarea.addEventListener("compositionstart", this.onCompositionStart);
    this.textarea.addEventListener("compositionend", this.onCompositionEnd);
    this.strip.addEventListener("mouseenter", this.onPointerEnter);
    this.strip.addEventListener("mouseleave", this.onPointerLeave);
  }

  /** 每次输入后调用：清掉上一个定时器，重新排一次评估。 */
  schedule(): void {
    this.clearTimers();
    this.invalidate();
    // 输入法组字中：先别动已显示的条目，否则候选窗一开一合就会闪。
    if (this.composing) return;
    if (!hasEnoughEchoSignal(this.textarea.value)) {
      this.dismissedForDraft = false;
      this.hide();
      return;
    }
    if (!this.deps.isEnabled() || this.dismissedForDraft) {
      this.hide();
      return;
    }
    this.maybePreload();
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.refreshNow();
    }, ECHO_DEBOUNCE_MS);
    this.scheduleSemantic();
  }

  /** 立刻评估一次并渲染（刷新按钮、恢复编辑等场景）。 */
  refreshNow(): void {
    this.clearTimer();
    if (!this.deps.isEnabled() || this.dismissedForDraft) {
      this.hide();
      return;
    }
    this.maybePreload();
    this.show(this.evaluateEchoes());
  }

  /** 设置项变更 / 笔记库更新时调用：关掉就立刻收起，开着就按当前草稿重算一次。 */
  syncState(): void {
    this.clearTimers();
    this.invalidate();
    this.preloadStarted = false;
    if (!this.deps.isEnabled()) {
      this.hide();
      return;
    }
    if (this.visible) this.refreshNow();
  }

  /** 草稿被清空 / 提交 / 进出编辑模式时调用，回到"从未写过"的状态。 */
  reset(): void {
    this.clearTimers();
    this.invalidate();
    this.dismissedForDraft = false;
    this.lastSemanticLen = -100;
    this.lastSemanticSig = "";
    this.lastVectorsReady = false;
    this.strip.empty();
    this.hide();
  }

  destroy(): void {
    this.clearTimers();
    this.invalidate();
    this.destroyed = true;
    this.textarea.removeEventListener("compositionstart", this.onCompositionStart);
    this.textarea.removeEventListener("compositionend", this.onCompositionEnd);
    this.strip.removeEventListener("mouseenter", this.onPointerEnter);
    this.strip.removeEventListener("mouseleave", this.onPointerLeave);
  }

  private evaluateEchoes(seedVector?: Float32Array): RelatedItem[] {
    const draftText = this.textarea.value;
    const excludeFile = this.deps.getEditingFile();
    return findWritingEchoes(draftText, this.deps.getLexicalIndex(), {
      limit: 2,
      excludeFile,
      vectors: this.deps.getVectors(),
      seedVector,
      links: this.deps.resolveDraftLinks?.(draftText, DRAFT_FILE, excludeFile),
    });
  }

  private maybePreload(): void {
    if (this.preloadStarted) return;
    if (!this.deps.isSemanticEnabled?.() || !this.deps.ensureSemanticLoaded) return;
    if (!hasEnoughEchoSignal(this.textarea.value)) return;
    this.preloadStarted = true;
    void this.deps.ensureSemanticLoaded();
  }

  private scheduleSemantic(): void {
    if (!this.deps.isSemanticEnabled?.() || !this.deps.embedDraft) return;
    if (this.semanticTimer !== null) window.clearTimeout(this.semanticTimer);
    this.semanticTimer = window.setTimeout(() => {
      this.semanticTimer = null;
      void this.runSemantic();
    }, ECHO_SEMANTIC_DEBOUNCE_MS);
  }

  private async runSemantic(): Promise<void> {
    const deps = this.deps;
    if (this.destroyed || !deps.embedDraft || !deps.isSemanticEnabled?.()) return;
    const snapshot = this.textarea.value;
    if (!hasEnoughEchoSignal(snapshot)) return;

    const cleaned = cleanMemoText(snapshot, 0);
    const vectorsReady = deps.getVectors() !== undefined;
    const redundant =
      cleaned === this.lastSemanticSig ||
      (Math.abs(cleaned.length - this.lastSemanticLen) < ECHO_SEMANTIC_MIN_DELTA &&
        vectorsReady === this.lastVectorsReady);
    if (redundant) return;
    this.lastSemanticLen = cleaned.length;
    this.lastSemanticSig = cleaned;
    this.lastVectorsReady = vectorsReady;

    const seq = this.requestSeq;
    const vec = await deps.embedDraft(snapshot);
    if (this.destroyed || seq !== this.requestSeq) return;
    if (!deps.isEnabled() || this.dismissedForDraft) return;
    if (this.textarea.value !== snapshot) return;
    if (!vec) return;

    const items = this.evaluateEchoes(vec);
    // 鼠标正停在条目上：先别换掉脚下的内容，等移开再换，避免点错。
    if (this.pointerInside && this.visible) {
      this.pendingItems = items;
      this.pendingSeq = seq;
      return;
    }
    this.show(items);
  }

  private dismiss(): void {
    this.clearTimers();
    this.invalidate();
    this.dismissedForDraft = true;
    this.hide();
  }

  private invalidate(): void {
    this.requestSeq++;
    this.pendingItems = null;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private clearSemanticTimer(): void {
    if (this.semanticTimer !== null) {
      window.clearTimeout(this.semanticTimer);
      this.semanticTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearTimer();
    this.clearSemanticTimer();
  }

  private hide(): void {
    this.visible = false;
    this.strip.addClass("is-hidden");
  }

  private show(items: RelatedItem[]): void {
    if (items.length === 0) {
      this.hide();
      return;
    }
    this.render(items);
  }

  private render(items: RelatedItem[]): void {
    const strip = this.strip;
    strip.empty();

    const head = strip.createDiv({ cls: "memoria-echo-head" });
    const icon = head.createSpan({ cls: "memoria-echo-icon" });
    setIcon(icon, "feather");
    head.createSpan({ cls: "memoria-echo-title", text: t("echo.title") });
    const dismiss = head.createEl("button", {
      cls: "memoria-echo-dismiss",
      attr: {
        type: "button",
        title: t("echo.dismiss"),
        "aria-label": t("echo.dismiss"),
      },
    });
    setIcon(dismiss, "x");
    dismiss.addEventListener("mousedown", (e) => e.preventDefault());
    dismiss.addEventListener("click", () => this.dismiss());

    for (const item of items) {
      const row = strip.createDiv({ cls: "memoria-echo-item" });
      const main = row.createEl("button", {
        cls: "memoria-echo-main",
        attr: { type: "button" },
      });
      // 日期与理由标签先合成一组，窄屏下可以整体换到摘要上方。
      const meta = main.createSpan({ cls: "memoria-echo-meta" });
      meta.createSpan({ cls: "memoria-echo-date", text: item.memo.date });
      const chips = reasonChips(item);
      if (chips.length > 0) {
        const chipRow = meta.createSpan({ cls: "memoria-echo-chips" });
        for (const chip of chips) {
          chipRow.createSpan({
            cls: `memoria-echo-chip ${chip.cls}`.trim(),
            text: chip.text,
          });
        }
      }
      main.createSpan({
        cls: "memoria-echo-excerpt",
        text: formatExcerptLinks(cleanMemoText(item.memo.content, ECHO_EXCERPT_CHARS)),
      });
      main.addEventListener("click", () => this.deps.onReveal(item.memo.file));

      const quote = row.createEl("button", {
        cls: "memoria-echo-quote",
        attr: {
          type: "button",
          title: t("echo.quote"),
          "aria-label": t("echo.quote"),
        },
      });
      setIcon(quote, "quote");
      // 不抢输入框焦点：点了引用要能接着打字。
      quote.addEventListener("mousedown", (e) => e.preventDefault());
      quote.addEventListener("click", () => this.deps.onQuote(item.memo));
    }

    this.visible = true;
    strip.removeClass("is-hidden");
  }
}
