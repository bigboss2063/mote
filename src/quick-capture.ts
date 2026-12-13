// ================= 桌面端快速记录弹窗 =================
//
// 从 main.ts 里那个只有 <textarea> 的速记弹窗升级成完整的"键盘优先"写作台：
// 标签 / 双链 / 引用联想、快速模板、智能粘贴（读书划线 + 裸链接标题）、
// 图片粘贴与拖拽上传，以及可选的往日回响。
//
// 设计原则：
//   - 零 innerHTML：所有节点都用 Obsidian 的 DOM helper 创建。
//   - 浮层类名沿用 .memoria-modal-backdrop / .memoria-modal，防重复打开的判定
//     和主程序里的旧弹窗完全一致（连按两次快捷键不会叠两层蒙版）。
//   - 防误关：backdrop 关闭沿用 main.ts 的严格 mousedown → mouseup 判定，
//     并且 mouseup 用单槽 pendingMouseUp，拖出窗口松手也不会泄漏 listener。

import { App, Notice, setIcon } from "obsidian";
import { TagSuggest } from "./tag-suggest";
import { WikiSuggest } from "./wiki-suggest";
import { QuoteSuggest, type QuoteCandidate } from "./quote-suggest";
import {
  closeActiveTemplateMenu,
  expandTemplate,
  fetchUrlTitle,
  formatMarkdownLink,
  isSingleBareUrl,
  openTemplateMenu,
  parseReadingHighlight,
} from "./capture-enhance";
import {
  WritingEchoController,
  type WritingEchoDeps,
} from "./writing-echo";
import { replaceTextareaRange } from "./textarea-utils";
import { t } from "./i18n";
import type { Memo, MemoTemplate } from "./types";

export interface QuickCaptureDeps {
  app: App;
  memoFolder: string;
  sendHotkey: "enter" | "ctrl-enter";
  locale: "zh-CN" | "en-US";
  templates: MemoTemplate[];
  autoFetchUrlTitle: boolean;
  onSubmit: (content: string) => Promise<void>;
  onUploadImage?: (file: File) => Promise<string | null>;
  collectQuoteCandidates?: () => Promise<QuoteCandidate[]>;
  /** 可选的往日回响；getEditingFile / onQuote 由弹窗自己补。 */
  echoDeps?: Omit<WritingEchoDeps, "getEditingFile" | "onQuote">;
  /** 点回响条目时打开 / 定位那条笔记。 */
  onRevealMemo?: (file: string) => void;
  /** 草稿持久化（一般接 localStorage）。 */
  loadDraft?: () => string;
  saveDraft?: (draft: string) => void;
  /** 打开时预填的内容（URI / 命令带过来的文字），优先于草稿。 */
  initialContent?: string;
}

export interface QuickCaptureHandle {
  close: () => void;
  focus: () => void;
}

interface ActiveSession {
  backdrop: HTMLElement;
  textarea: HTMLTextAreaElement;
  close: () => void;
  focus: () => void;
}

let activeSession: ActiveSession | null = null;

/** 关掉当前由本模块打开的速记弹窗（插件卸载 / 禁用时调用）。 */
export function closeActiveQuickCaptureModal(): void {
  activeSession?.close();
  activeSession = null;
}

export function openQuickCaptureModal(deps: QuickCaptureDeps): QuickCaptureHandle {
  // 防重复打开：已经有一层蒙版就只聚焦它的输入框，绝不再叠第二层。
  const existing = activeDocument.querySelector<HTMLElement>(
    ".memoria-modal-backdrop"
  );
  if (existing) {
    const existingInput =
      existing.querySelector<HTMLTextAreaElement>("textarea");
    existingInput?.focus();
    if (activeSession && activeSession.backdrop === existing) {
      return { close: activeSession.close, focus: activeSession.focus };
    }
    // 别人的弹窗（例如确认框）：不替它做关闭，只保证不再叠蒙版。
    return { close: () => {}, focus: () => existingInput?.focus() };
  }

  const backdrop = activeDocument.createElement("div");
  backdrop.addClass("memoria-modal-backdrop");
  const box = backdrop.createDiv({
    cls: "memoria-modal memoria-quick-capture-modal",
  });

  // -------- 头部 --------
  const head = box.createDiv({ cls: "memoria-quick-capture-head" });
  const headIcon = head.createSpan({ cls: "memoria-quick-capture-icon" });
  setIcon(headIcon, "feather");
  head.createSpan({
    cls: "memoria-modal-title memoria-quick-capture-title",
    text: t("quickCapture.title"),
  });
  head.createSpan({
    cls: "memoria-quick-capture-hint",
    text:
      deps.sendHotkey === "enter"
        ? t("quickCapture.hintEnter")
        : t("quickCapture.hintCtrlEnter"),
  });
  const closeBtn = head.createEl("button", {
    cls: "memoria-icon-btn memoria-quick-capture-close",
    attr: {
      type: "button",
      title: t("quickCapture.close"),
      "aria-label": t("quickCapture.close"),
    },
  });
  setIcon(closeBtn, "x");

  // -------- 输入框 --------
  const ta = box.createEl("textarea", {
    cls: "memoria-modal-textarea memoria-quick-capture-input",
    attr: { placeholder: t("quickCapture.placeholder") },
  });

  // -------- 工具栏 --------
  const toolbar = box.createDiv({ cls: "memoria-quick-capture-toolbar" });
  const tools = toolbar.createDiv({ cls: "memoria-quick-capture-tools" });

  const iconButton = (
    icon: string,
    label: string,
    glyph?: string
  ): HTMLButtonElement => {
    const btn = tools.createEl("button", {
      cls: "memoria-icon-btn memoria-quick-capture-tool",
      attr: { type: "button", title: label, "aria-label": label },
    });
    if (glyph) btn.setText(glyph);
    else setIcon(btn, icon);
    // 不抢输入框焦点，否则 blur 会先把联想浮层关掉。
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    return btn;
  };

  const tagBtn = iconButton("hash", t("quickCapture.insertTag"));
  const wikiBtn = iconButton("link", t("quickCapture.insertWiki"), "[[");
  const quoteBtn = deps.collectQuoteCandidates
    ? iconButton("at-sign", t("quickCapture.insertQuote"), "@")
    : null;
  const templateBtn = iconButton("layout-template", t("toolbar.insertTemplate"));
  // 没接图片上传就不摆按钮：点了只会打开一个毫无意义的文件选择器。
  const imageBtn = deps.onUploadImage
    ? iconButton("image", t("quickCapture.insertImage"))
    : null;

  const actions = toolbar.createDiv({ cls: "memoria-quick-capture-actions" });
  const cancelBtn = actions.createEl("button", {
    text: t("quickCapture.cancel"),
  });
  const sendBtn = actions.createEl("button", {
    text: t("quickCapture.send"),
    cls: "mod-cta",
  });

  // -------- 状态 --------
  let closed = false;
  let submitting = false;
  let pendingMouseUp: ((ev: MouseEvent) => void) | null = null;
  const ownListeners: {
    target: EventTarget;
    type: string;
    handler: EventListener;
    options?: AddEventListenerOptions;
  }[] = [];

  const listen = (
    target: EventTarget,
    type: string,
    handler: EventListener,
    options?: AddEventListenerOptions
  ): void => {
    target.addEventListener(type, handler, options);
    ownListeners.push({ target, type, handler, options });
  };

  const autoResize = (): void => {
    ta.setCssStyles({ height: "auto" });
    ta.setCssStyles({ height: `${ta.scrollHeight + 2}px` });
  };

  const persistDraft = (): void => {
    deps.saveDraft?.(ta.value);
  };

  const teardown = (): void => {
    if (closed) return;
    closed = true;
    if (pendingMouseUp) {
      activeDocument.removeEventListener("mouseup", pendingMouseUp, true);
      pendingMouseUp = null;
    }
    for (const entry of ownListeners.splice(0)) {
      entry.target.removeEventListener(entry.type, entry.handler, entry.options);
    }
    tagSuggest.destroy();
    wikiSuggest.destroy();
    quoteSuggest?.destroy();
    echo?.destroy();
    closeActiveTemplateMenu();
    backdrop.remove();
    if (activeSession?.backdrop === backdrop) activeSession = null;
  };

  /** 用户主动关闭：草稿原样存下来，误触 Esc 不会丢字。 */
  const close = (): void => {
    if (closed) return;
    persistDraft();
    teardown();
  };

  const insertAtCursor = (text: string): void => {
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    // 有选区时保留选中的文字（插在它前面），避免全选后点按钮把内容清空。
    const selected = ta.value.slice(start, end);
    replaceTextareaRange(ta, start, end, start === end ? text : text + selected);
    ta.focus();
    autoResize();
  };

  const replaceSelection = (text: string): void => {
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    replaceTextareaRange(ta, start, end, text);
    ta.focus();
    autoResize();
  };

  // 发送键判定必须早于联想浮层的 keydown（它们在 capture 阶段处理 Enter / Esc），
  // 所以这个监听器要在创建各个 Suggest 之前挂上。
  const onKeydown = (e: KeyboardEvent): void => {
    // IME 组合态：Enter 是"确认候选词"，Esc / 方向键归输入法。
    if (
      e.isComposing ||
      (e as KeyboardEvent & { keyCode?: number }).keyCode === 229
    ) {
      return;
    }
    const suggestOpen =
      tagSuggest.isOpen() ||
      wikiSuggest.isOpen() ||
      (quoteSuggest?.isOpen() ?? false);
    const isMod = e.ctrlKey || e.metaKey;
    const isShift = e.shiftKey;
    if (suggestOpen) {
      // 下拉开着：Enter 归候选，Esc 只收下拉。只有 Ctrl/Cmd+Enter 仍然是发送。
      if (e.key === "Enter" && isMod && !isShift && deps.sendHotkey === "ctrl-enter") {
        e.preventDefault();
        void submit();
      }
      return;
    }
    if (e.key === "Enter") {
      if (deps.sendHotkey === "enter" && !isMod && !isShift) {
        e.preventDefault();
        void submit();
        return;
      }
      if (deps.sendHotkey === "ctrl-enter" && isMod && !isShift) {
        e.preventDefault();
        void submit();
        return;
      }
    }
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };
  listen(ta, "keydown", onKeydown, { capture: true });

  const tagSuggest = new TagSuggest(deps.app, ta);
  const wikiSuggest = new WikiSuggest(deps.app, ta, () => deps.memoFolder);
  const quoteSuggest = deps.collectQuoteCandidates
    ? new QuoteSuggest(ta, deps.collectQuoteCandidates)
    : null;

  const echo = deps.echoDeps
    ? new WritingEchoController(box, ta, {
        ...deps.echoDeps,
        getEditingFile: () => undefined,
        onQuote: (memo: Memo) => insertEchoQuote(memo),
        onReveal: (file: string) => {
          // 先把草稿存好再关窗，用户才能真正看到蒙版后面的那条笔记。
          persistDraft();
          teardown();
          deps.onRevealMemo?.(file);
        },
      })
    : null;

  const insertEchoQuote = (memo: Memo): void => {
    if (closed) return;
    const block = `[[${memo.file.replace(/\.md$/, "")}|↗]]\n\n`;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    replaceTextareaRange(ta, start, end, block);
    const pos = start + block.length;
    ta.setSelectionRange(pos, pos);
    autoResize();
  };

  const uploadImage = async (file: File): Promise<void> => {
    if (!deps.onUploadImage) return;
    try {
      const path = await deps.onUploadImage(file);
      if (closed || !path) return;
      insertAtCursor(`![[${path}]]`);
    } catch (error: unknown) {
      new Notice(t("notice.imageFailed", { msg: (error as Error).message }));
    }
  };

  const submit = async (): Promise<void> => {
    if (submitting) return;
    const text = ta.value.trim();
    if (!text) {
      // 空内容：等同于取消，草稿按当前（空）内容存一次，免得下次打开又冒出旧草稿。
      close();
      return;
    }
    submitting = true;
    sendBtn.disabled = true;
    try {
      await deps.onSubmit(text);
      deps.saveDraft?.("");
      new Notice(t("notice.saved"));
      teardown();
    } catch (error: unknown) {
      new Notice(t("notice.saveFailed", { msg: (error as Error).message }));
      sendBtn.disabled = false;
      submitting = false;
    }
  };

  /** 在 value 里找"裸"的链接（前后是行首 / 行尾 / 空白），取离 near 最近的那个。 */
  const findBareUrlIndex = (value: string, url: string, near: number): number => {
    let best = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    let index = value.indexOf(url);
    while (index >= 0) {
      const after = index + url.length;
      const beforeOk = index === 0 || /\s/.test(value.charAt(index - 1));
      const afterOk = after >= value.length || /\s/.test(value.charAt(after));
      if (beforeOk && afterOk) {
        const distance = Math.abs(index - near);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = index;
        }
      }
      index = value.indexOf(url, index + 1);
    }
    return best;
  };

  /** 异步抓回来的标题只替换还在原处的那个裸链接，弹窗已关或链接被改过就作废。 */
  const applyFetchedUrlTitle = (
    url: string,
    title: string | null,
    insertedAt: number
  ): void => {
    if (closed || !title || !ta.isConnected) return;
    const value = ta.value;
    const index = findBareUrlIndex(value, url, insertedAt);
    if (index < 0) return;
    const replacement = formatMarkdownLink(title, url);
    const selStart = ta.selectionStart ?? value.length;
    const selEnd = ta.selectionEnd ?? value.length;
    const end = index + url.length;
    const delta = replacement.length - url.length;
    const shift = (pos: number): number =>
      pos <= index ? pos : pos >= end ? pos + delta : index + replacement.length;
    const nextStart = shift(selStart);
    const nextEnd = shift(selEnd);
    // 走 replaceTextareaRange：浏览器 Ctrl+Z 撤销栈要留着。
    replaceTextareaRange(ta, index, end, replacement);
    ta.setSelectionRange(nextStart, nextEnd);
    autoResize();
  };

  // -------- 事件绑定 --------

  tagBtn.addEventListener("click", () => insertAtCursor("#"));
  wikiBtn.addEventListener("click", () => insertAtCursor("[["));
  quoteBtn?.addEventListener("click", () => insertAtCursor("@"));
  listen(templateBtn, "click", (e) => {
    e.stopPropagation();
    openTemplateMenu(templateBtn, deps.templates ?? [], (tpl) => {
      if (closed) return;
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      const { text, cursorOffset } = expandTemplate(
        tpl.body,
        new Date(),
        deps.locale
      );
      replaceTextareaRange(ta, start, end, text);
      const pos = start + cursorOffset;
      ta.focus();
      ta.setSelectionRange(pos, pos);
      autoResize();
    });
  });

  if (imageBtn) {
    const fileInput = box.createEl("input", {
      cls: "memoria-image-picker",
      attr: { type: "file", accept: "image/*", "aria-hidden": "true" },
    });
    fileInput.multiple = true;
    fileInput.tabIndex = -1;
    imageBtn.addEventListener("click", () => {
      fileInput.value = "";
      fileInput.click();
    });
    listen(fileInput, "change", () => {
      const files = Array.from(fileInput.files ?? []);
      for (const file of files) {
        if (file.type.startsWith("image/")) void uploadImage(file);
      }
    });
  }

  listen(cancelBtn, "click", close);
  listen(closeBtn, "click", close);
  listen(sendBtn, "click", () => {
    void submit();
  });

  listen(ta, "input", () => {
    autoResize();
    echo?.schedule();
  });

  listen(ta, "paste", (e: ClipboardEvent) => {
    void (async () => {
      // 没接图片上传就完全不碰剪贴板里的图片：浏览器默认粘贴照常走。
      if (deps.onUploadImage) {
        const images = Array.from(e.clipboardData?.items ?? [])
          .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
          .map((item) => item.getAsFile())
          .filter((file): file is File => file !== null);
        if (images.length > 0) {
          e.preventDefault();
          for (const file of images) await uploadImage(file);
          return;
        }
      }
      const plain = e.clipboardData?.getData("text/plain") ?? "";
      // 裸链接：先原样粘上，标题异步抓回来再换成 [标题](链接)。
      if (deps.autoFetchUrlTitle) {
        const bareUrl = isSingleBareUrl(plain);
        if (bareUrl) {
          e.preventDefault();
          const insertedAt = ta.selectionStart ?? ta.value.length;
          replaceSelection(bareUrl);
          void fetchUrlTitle(bareUrl)
            .then((title) => applyFetchedUrlTitle(bareUrl, title, insertedAt))
            .catch((err: unknown) => {
              console.error("[Mote] Failed to fetch URL title:", err);
            });
          return;
        }
      }
      // 读书划线（微信读书 / Kindle）→ 引用块 + #阅读/书名
      const highlight = parseReadingHighlight(plain);
      if (highlight) {
        e.preventDefault();
        replaceSelection(highlight);
        new Notice(t("capture.highlightFormatted"));
      }
    })().catch((err: unknown) => {
      console.error("[Mote] Failed to handle paste:", err);
    });
  });

  // 拖拽图片：只有真的拖着文件、且接了图片上传才拦截，纯文本拖放仍然走输入框默认行为。
  const dragsFiles = (e: DragEvent): boolean =>
    Array.from(e.dataTransfer?.types ?? []).includes("Files");
  listen(box, "dragover", (e: DragEvent) => {
    if (!deps.onUploadImage || !dragsFiles(e)) return;
    e.preventDefault();
    box.addClass("is-drag-over");
  });
  listen(box, "dragleave", () => {
    box.removeClass("is-drag-over");
  });
  listen(box, "drop", (e: DragEvent) => {
    box.removeClass("is-drag-over");
    if (!deps.onUploadImage) return;
    const images = Array.from(e.dataTransfer?.files ?? []).filter((file) =>
      file.type.startsWith("image/")
    );
    if (images.length === 0) return;
    e.preventDefault();
    for (const file of images) void uploadImage(file);
  });

  // backdrop 关闭：mousedown 起点在蒙版上、mouseup 终点也在蒙版上才算点击。
  // 用单槽 pendingMouseUp：拖出浏览器窗口松手时不会在 document 上永久挂 listener。
  listen(backdrop, "mousedown", (e: MouseEvent) => {
    if (e.target !== backdrop) return;
    if (pendingMouseUp) {
      activeDocument.removeEventListener("mouseup", pendingMouseUp, true);
    }
    const up = (ev: MouseEvent): void => {
      activeDocument.removeEventListener("mouseup", up, true);
      pendingMouseUp = null;
      if (ev.target === backdrop) close();
    };
    pendingMouseUp = up;
    activeDocument.addEventListener("mouseup", up, true);
  });

  // -------- 初始内容 --------
  const initial = deps.initialContent ?? deps.loadDraft?.() ?? "";
  if (initial) {
    ta.value = initial;
    ta.setSelectionRange(initial.length, initial.length);
    // 恢复的草稿 / 预填内容一打开就该评估回响，不必等用户再敲一个字。
    echo?.schedule();
  }

  activeDocument.body.appendChild(backdrop);
  autoResize();
  ta.focus();

  const session: ActiveSession = {
    backdrop,
    textarea: ta,
    close,
    focus: () => ta.focus(),
  };
  activeSession = session;
  return { close, focus: session.focus };
}
