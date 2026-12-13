// ================= 卡片原地编辑 =================
// 直接在卡片上改一条 memo：正文和时间都在原地改，不把用户拽回顶部输入框，
// 也不打断滚动位置。取消时原卡片的 DOM 节点一个都不销毁 —— 靠
// `.is-inline-editing` 让 CSS 把正文 / 图片 / 底部操作藏起来，编辑框只是叠在上面。

import { Notice, setIcon } from "obsidian";
import type { App } from "obsidian";
import type { Memo } from "./types";
import { t } from "./i18n";
import { TagSuggest } from "./tag-suggest";
import { WikiSuggest } from "./wiki-suggest";
import { QuoteSuggest, type QuoteCandidate } from "./quote-suggest";
import {
  fetchUrlTitle,
  formatMarkdownLink,
  isSingleBareUrl,
  parseReadingHighlight,
} from "./capture-enhance";
import { replaceTextareaRange } from "./textarea-utils";
import { fmtDate, fmtTime, normalizeMemoBody } from "./parser";

export interface InlineEditDeps {
  app: App;
  memoFolder: string;
  sendHotkey: "enter" | "ctrl-enter";
  /** 默认 true：粘贴单个裸链接时异步抓标题换成 `[title](url)`。 */
  autoFetchUrlTitle?: boolean;
  /** 给了就挂 `@` 引用联想。 */
  collectQuoteCandidates?: () => Promise<QuoteCandidate[]>;
  /** 第二个参数只在用户真的改了时间时才传。 */
  onSave: (newContent: string, newDateTime?: Date) => Promise<void>;
  /** 返回保存后的图片路径；null 表示放弃。 */
  onUploadImage?: (file: File) => Promise<string | null>;
  /** 给了就显示「顶部编辑」按钮：把草稿交给主输入框。 */
  onEscalateToMain?: (currentContent: string, newDateTime?: Date) => void;
  onStateChange?: (editing: boolean) => void;
}

// ---------------------------------------------------------------- 时间工具

/** `yyyy-MM-ddTHH:mm` —— `<input type="datetime-local">` 的值格式。 */
export function formatDateTimeLocal(date: Date): string {
  return `${fmtDate(date)}T${fmtTime(date)}`;
}

const DATE_TIME_LOCAL_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

/** 解析 datetime-local 的值；格式不对或日期溢出（如 2 月 31 日）都返回 null。 */
export function parseDateTimeLocal(value: string): Date | null {
  const match = DATE_TIME_LOCAL_RE.exec((value ?? "").trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  const date = new Date(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s ?? "0"),
    0
  );
  if (Number.isNaN(date.getTime())) return null;
  // 溢出（13 月、25 点、99 分）会被 Date 静默进位，回读一遍把这种情况挡掉。
  if (
    date.getFullYear() !== Number(y) ||
    date.getMonth() !== Number(mo) - 1 ||
    date.getDate() !== Number(d) ||
    date.getHours() !== Number(h) ||
    date.getMinutes() !== Number(mi)
  ) {
    return null;
  }
  return date;
}

// ---------------------------------------------------------------- 生命周期

const editorCleanups = new WeakMap<HTMLElement, () => void>();

function closeBox(box: HTMLElement): void {
  const cleanup = editorCleanups.get(box);
  if (cleanup) {
    editorCleanups.delete(box);
    cleanup();
  }
  box.remove();
}

/** 这张卡片上是否正开着原地编辑。 */
export function isCardInlineEditing(card: HTMLElement): boolean {
  return card.classList.contains("is-inline-editing");
}

/** 销毁这张卡片上的原地编辑（连同三个联想的监听与浮层）。 */
export function closeInlineEditor(card: HTMLElement): void {
  const existing = card.querySelector<HTMLElement>(".memoria-inline-edit");
  if (existing) closeBox(existing);
}

/** 列表重绘 / 视图关闭前把残留的编辑框全部销毁，否则联想会一直挂着监听。 */
export function closeAllInlineEditors(root: ParentNode = activeDocument): void {
  root
    .querySelectorAll<HTMLElement>(".memoria-inline-edit")
    .forEach((box) => closeBox(box));
}

function mountEditor(
  card: HTMLElement,
  memo: Memo,
  deps: InlineEditDeps
): { close: () => void; focus: () => void } {
  const box = card.createDiv({ cls: "memoria-inline-edit" });
  const anchor =
    card.querySelector(".memoria-inline-followup") ??
    card.querySelector(".memoria-connections-drawer");
  if (anchor) anchor.before(box);
  card.classList.add("is-inline-editing");

  const head = box.createDiv({ cls: "memoria-inline-edit-head" });
  head.createSpan({
    cls: "memoria-inline-edit-title",
    text: t("inlineEdit.title"),
  });

  const timeBtn = head.createEl("button", {
    cls: "memoria-inline-edit-time",
    attr: {
      type: "button",
      "aria-label": t("inlineEdit.editTime"),
      title: t("inlineEdit.editTime"),
    },
  });
  setIcon(timeBtn.createSpan({ cls: "memoria-inline-edit-time-icon" }), "clock");
  const timeLabel = timeBtn.createSpan({
    cls: "memoria-inline-edit-time-label",
    text: `${fmtDate(memo.datetime)} ${fmtTime(memo.datetime)}`,
  });

  const escalateBtn = deps.onEscalateToMain
    ? head.createEl("button", {
        cls: "memoria-inline-edit-escalate",
        attr: {
          type: "button",
          "aria-label": t("inlineEdit.escalate"),
          title: t("inlineEdit.escalate"),
        },
      })
    : null;
  if (escalateBtn) {
    setIcon(
      escalateBtn.createSpan({ cls: "memoria-inline-edit-escalate-icon" }),
      "arrow-up-right"
    );
    escalateBtn.createSpan({ text: t("inlineEdit.escalate") });
  }

  const dateTimeInput = box.createEl("input", {
    cls: "memoria-inline-edit-datetime memoria-hidden",
    type: "datetime-local",
    attr: { step: "60", "aria-label": t("inlineEdit.editTime") },
  });
  dateTimeInput.value = formatDateTimeLocal(memo.datetime);

  const textarea = box.createEl("textarea", {
    cls: "memoria-inline-edit-input",
    attr: {
      rows: "3",
      "aria-label": t("inlineEdit.placeholder"),
      placeholder: t("inlineEdit.placeholder"),
    },
  });
  textarea.value = memo.content;

  const actions = box.createDiv({ cls: "memoria-inline-edit-actions" });
  const cancelBtn = actions.createEl("button", {
    cls: "memoria-inline-edit-cancel",
    text: t("input.cancel"),
    attr: { type: "button" },
  });
  const saveBtn = actions.createEl("button", {
    cls: "memoria-inline-edit-save",
    attr: {
      type: "button",
      "aria-label": t("inlineEdit.save"),
      title: t("inlineEdit.save"),
    },
  });
  setIcon(saveBtn.createSpan({ cls: "memoria-inline-edit-save-icon" }), "check");
  saveBtn.createSpan({ text: t("inlineEdit.save") });

  const tagSuggest = new TagSuggest(deps.app, textarea);
  const wikiSuggest = new WikiSuggest(deps.app, textarea, () => deps.memoFolder);
  const quoteSuggest = deps.collectQuoteCandidates
    ? new QuoteSuggest(textarea, deps.collectQuoteCandidates)
    : null;
  /** 下拉开着时 Enter / Escape 属于联想，不属于编辑框。 */
  const anySuggestOpen = (): boolean =>
    tagSuggest.isOpen() || wikiSuggest.isOpen() || (quoteSuggest?.isOpen() ?? false);

  let closed = false;
  let saving = false;
  /** 每次输入都 +1：异步回填标题时拿它判断"粘贴之后用户还动过没有"。 */
  let editToken = 0;

  const resize = (): void => {
    textarea.setCssStyles({ height: "auto" });
    textarea.setCssStyles({ height: `${textarea.scrollHeight}px` });
  };

  const focusAtEnd = (): void => {
    textarea.focus();
    const len = textarea.value.length;
    textarea.setSelectionRange(len, len);
  };

  /** 只有真的改过时间才返回 Date，否则 undefined（调用方不用写盘）。 */
  const changedDateTime = (): Date | undefined => {
    const parsed = parseDateTimeLocal(dateTimeInput.value);
    if (!parsed) return undefined;
    return parsed.getTime() === memo.datetime.getTime() ? undefined : parsed;
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    closeBox(box);
  };

  const save = async (): Promise<void> => {
    if (saving || closed) return;
    const content = normalizeMemoBody(textarea.value);
    if (!content.trim()) {
      textarea.focus();
      new Notice(t("error.emptyContent"));
      return;
    }
    const newDateTime = changedDateTime();
    if (!newDateTime && content === normalizeMemoBody(memo.content)) {
      close();
      return;
    }
    saving = true;
    saveBtn.disabled = true;
    try {
      await deps.onSave(content, newDateTime);
      close();
      new Notice(t("inlineEdit.saved"));
    } catch (error) {
      console.error("[Mote] Inline edit failed:", error);
      new Notice(
        t("notice.actionFailed", {
          msg: error instanceof Error ? error.message : String(error),
        })
      );
    } finally {
      saving = false;
      if (!closed) saveBtn.disabled = false;
    }
  };

  const insertAtCaret = (text: string): void => {
    if (closed) return;
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? start;
    replaceTextareaRange(textarea, start, end, text);
  };

  const uploadImages = async (files: File[]): Promise<void> => {
    for (const file of files) {
      const path = await deps.onUploadImage?.(file);
      if (closed) return;
      if (path) insertAtCaret(`![[${path}]]`);
    }
  };

  const handlePaste = async (e: ClipboardEvent): Promise<void> => {
    const clipboard = e.clipboardData;
    if (!clipboard) return;

    const images = Array.from(clipboard.items ?? [])
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (images.length && deps.onUploadImage) {
      e.preventDefault();
      await uploadImages(images);
      return;
    }

    const plain = clipboard.getData("text/plain") ?? "";
    const highlight = parseReadingHighlight(plain);
    if (highlight) {
      e.preventDefault();
      insertAtCaret(highlight);
      return;
    }

    if (deps.autoFetchUrlTitle === false) return;
    const url = isSingleBareUrl(plain);
    if (!url) return;
    // 先把裸链接原样粘上，标题抓回来再换 —— 抓不到也至少留住了链接。
    e.preventDefault();
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? start;
    replaceTextareaRange(textarea, start, end, url);
    const insertedAt = start;
    const token = editToken;
    const title = await fetchUrlTitle(url);
    if (!title || closed || !textarea.isConnected) return;
    if (token !== editToken) return;
    // 这段已经被改写 / 删掉了就别再动别人的文字。
    if (textarea.value.slice(insertedAt, insertedAt + url.length) !== url) return;
    replaceTextareaRange(
      textarea,
      insertedAt,
      insertedAt + url.length,
      formatMarkdownLink(title, url)
    );
  };

  textarea.addEventListener("input", () => {
    editToken++;
    resize();
  });
  textarea.addEventListener("keydown", (e) => {
    if (e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229) return;
    if (e.key === "Escape") {
      if (anySuggestOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== "Enter" || anySuggestOpen()) return;
    const wantsSave =
      deps.sendHotkey === "enter"
        ? !e.shiftKey && !e.ctrlKey && !e.metaKey
        : (e.ctrlKey || e.metaKey) && !e.shiftKey;
    if (!wantsSave) return;
    e.preventDefault();
    e.stopPropagation();
    void save();
  });
  textarea.addEventListener("paste", (e) => {
    void handlePaste(e).catch((error: unknown) => {
      console.error("[Mote] Failed to handle inline paste:", error);
    });
  });

  timeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    dateTimeInput.classList.toggle("memoria-hidden");
  });
  dateTimeInput.addEventListener("change", () => {
    const parsed = parseDateTimeLocal(dateTimeInput.value);
    const shown = parsed ?? memo.datetime;
    timeLabel.textContent = `${fmtDate(shown)} ${fmtTime(shown)}`;
  });

  cancelBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    close();
  });
  saveBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    void save();
  });
  escalateBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const draft = textarea.value;
    const newDateTime = changedDateTime();
    close();
    deps.onEscalateToMain?.(draft, newDateTime);
  });

  // 卡片级 dblclick / Vim 快捷键不能被编辑框里的点击带起来。
  box.addEventListener("click", (e) => e.stopPropagation());
  box.addEventListener("dblclick", (e) => e.stopPropagation());

  box.addEventListener("dragover", (e) => {
    if (!deps.onUploadImage || !hasImageFiles(e.dataTransfer)) return;
    e.preventDefault();
    box.classList.add("is-drag-over");
  });
  box.addEventListener("dragleave", () => {
    box.classList.remove("is-drag-over");
  });
  box.addEventListener("drop", (e) => {
    if (!deps.onUploadImage || !hasImageFiles(e.dataTransfer)) return;
    e.preventDefault();
    box.classList.remove("is-drag-over");
    const files = Array.from(e.dataTransfer?.files ?? []).filter((file) =>
      file.type.startsWith("image/")
    );
    void uploadImages(files).catch((error: unknown) => {
      console.error("[Mote] Failed to handle dropped image:", error);
    });
  });

  editorCleanups.set(box, () => {
    tagSuggest.destroy();
    wikiSuggest.destroy();
    quoteSuggest?.destroy();
    card.classList.remove("is-inline-editing");
    deps.onStateChange?.(false);
  });

  resize();
  focusAtEnd();
  deps.onStateChange?.(true);
  return { close, focus: focusAtEnd };
}

/** 拖拽途中拿不到 files，只能看 items / types 里有没有图片。 */
function hasImageFiles(transfer: DataTransfer | null): boolean {
  if (!transfer) return false;
  const items = Array.from(transfer.items ?? []);
  if (items.length) {
    return items.some(
      (item) => item.kind === "file" && item.type.startsWith("image/")
    );
  }
  return Array.from(transfer.types ?? []).includes("Files");
}

/** 原地编辑：同一张卡片再开一次只会聚焦已有编辑框，绝不叠两层。 */
export function openInlineEditor(
  card: HTMLElement,
  memo: Memo,
  deps: InlineEditDeps
): { close: () => void; focus: () => void } {
  const existing = card.querySelector<HTMLElement>(".memoria-inline-edit");
  if (existing) {
    const textarea = existing.querySelector("textarea");
    textarea?.focus();
    return {
      close: () => closeBox(existing),
      focus: () => textarea?.focus(),
    };
  }
  return mountEditor(card, memo, deps);
}
