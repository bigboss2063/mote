// ================= 脉络（thread）与原地追记 =================
// 追记就是一条普通的带时间戳 memo：正文以 `[[父笔记|↗]]` 开头，
// 所以整个脉络完全由 Obsidian 原生双链构成，不引入任何私有容器。

import { Notice, setIcon } from "obsidian";
import type { App } from "obsidian";
import type { Memo } from "./types";
import { t } from "./i18n";
import { TagSuggest } from "./tag-suggest";
import { formatExcerptLinks, type MemoLineage } from "./connections";
import { cleanMemoText } from "./ai/text";

export interface FollowUpDeps {
  app: App;
  sendHotkey: "enter" | "ctrl-enter";
  onSubmit: (body: string) => Promise<void>;
  /** 默认 true：同一张卡片再点一次收起追记框。 */
  toggle?: boolean;
  /** 打开时预填的草稿（例如从别处恢复）。 */
  initialDraft?: string;
  onDraftChange?: (draft: string) => void;
  onStateChange?: (open: boolean) => void;
  /** 给了就把草稿升级到主输入框（长追记不适合塞在卡片里）。 */
  onEscalateToMain?: (draft: string) => void;
}

export interface ThreadTimelineDeps {
  onReveal: (file: string) => void;
  onFollowUp: () => void;
}

/** 追记正文：`[[父笔记（去 .md）|↗]]` + 空行 + 回复。空回复返回空串。 */
export function formatFollowUpBody(targetFile: string, replyText: string): string {
  const trimmed = replyText.trim();
  if (!trimmed) return "";
  return `[[${targetFile.replace(/\.md$/, "")}|↗]]\n\n${trimmed}`;
}

// ================= 原地追记输入框 =================

const followUpCleanups = new WeakMap<HTMLElement, () => void>();

function closeFollowUp(box: HTMLElement): void {
  const cleanup = followUpCleanups.get(box);
  if (cleanup) {
    cleanup();
    followUpCleanups.delete(box);
  }
  box.remove();
}

/** 销毁这张卡片上的追记框（连同 TagSuggest 的监听与浮层）。 */
export function closeInlineFollowUp(card: HTMLElement): void {
  const existing = card.querySelector<HTMLElement>(".memoria-inline-followup");
  if (existing) closeFollowUp(existing);
}

/** 列表重绘 / 视图关闭前把残留的追记框全部销毁，否则 TagSuggest 会一直挂着监听。 */
export function closeAllInlineFollowUps(root: ParentNode = activeDocument): void {
  root
    .querySelectorAll<HTMLElement>(".memoria-inline-followup")
    .forEach((box) => closeFollowUp(box));
}

function mountFollowUp(
  card: HTMLElement,
  memo: Memo,
  deps: FollowUpDeps
): { box: HTMLElement; close: () => void } {
  const box = card.createDiv({ cls: "memoria-inline-followup" });
  const drawer = card.querySelector(".memoria-connections-drawer");
  if (drawer) drawer.before(box);

  const head = box.createDiv({ cls: "memoria-inline-followup-head" });
  head.createSpan({
    cls: "memoria-inline-followup-title",
    text: t("thread.followupTitle"),
  });
  const escalateBtn = deps.onEscalateToMain
    ? head.createEl("button", {
        cls: "memoria-inline-followup-escalate",
        attr: {
          type: "button",
          "aria-label": t("thread.escalate"),
          title: t("thread.escalate"),
        },
      })
    : null;
  if (escalateBtn) {
    setIcon(
      escalateBtn.createSpan({ cls: "memoria-inline-followup-escalate-icon" }),
      "arrow-up-right"
    );
    escalateBtn.createSpan({ text: t("thread.escalate") });
  }

  const textarea = box.createEl("textarea", {
    cls: "memoria-inline-followup-input",
    attr: {
      rows: "2",
      "aria-label": t("thread.followupPlaceholder"),
      placeholder: t("thread.followupPlaceholder"),
    },
  });
  textarea.value = deps.initialDraft ?? "";

  const actions = box.createDiv({ cls: "memoria-inline-followup-actions" });
  const cancelBtn = actions.createEl("button", {
    cls: "memoria-inline-followup-cancel",
    text: t("input.cancel"),
    attr: { type: "button" },
  });
  const submitBtn = actions.createEl("button", {
    cls: "memoria-inline-followup-submit",
    attr: { type: "button", "aria-label": t("thread.submit"), title: t("thread.submit") },
  });
  const submitIcon = submitBtn.createSpan({ cls: "memoria-inline-followup-submit-icon" });
  setIcon(submitIcon, "send-horizontal");
  submitBtn.createSpan({ text: t("thread.submit") });

  const suggest = new TagSuggest(deps.app, textarea);
  const resize = (): void => {
    textarea.setCssStyles({ height: "auto" });
    textarea.setCssStyles({ height: `${textarea.scrollHeight}px` });
  };

  let closed = false;
  let submitting = false;

  const close = (): void => {
    if (closed) return;
    closed = true;
    closeFollowUp(box);
  };

  const submit = async (): Promise<void> => {
    if (submitting || closed) return;
    const body = formatFollowUpBody(memo.file, textarea.value);
    if (!body) {
      textarea.focus();
      return;
    }
    submitting = true;
    submitBtn.disabled = true;
    try {
      await deps.onSubmit(body);
      deps.onDraftChange?.("");
      close();
      new Notice(t("thread.saved"));
    } catch (error) {
      console.error("[Mote] Follow-up failed:", error);
      new Notice(
        t("notice.actionFailed", {
          msg: error instanceof Error ? error.message : String(error),
        })
      );
    } finally {
      submitting = false;
      if (!closed) submitBtn.disabled = false;
    }
  };

  textarea.addEventListener("input", () => {
    deps.onDraftChange?.(textarea.value);
    resize();
  });
  textarea.addEventListener("keydown", (e) => {
    if (e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    // 标签下拉开着时 Enter 属于"选候选"，不是发送。
    if (e.key !== "Enter" || suggest.isOpen()) return;
    const wantsSend =
      deps.sendHotkey === "enter"
        ? !e.shiftKey && !e.ctrlKey && !e.metaKey
        : e.ctrlKey || e.metaKey;
    if (!wantsSend) return;
    e.preventDefault();
    e.stopPropagation();
    void submit();
  });

  cancelBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    close();
  });
  escalateBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const draft = textarea.value;
    close();
    deps.onDraftChange?.("");
    deps.onEscalateToMain?.(draft);
  });
  submitBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    void submit();
  });

  followUpCleanups.set(box, () => {
    suggest.destroy();
    deps.onStateChange?.(false);
  });

  resize();
  textarea.focus();
  deps.onStateChange?.(true);
  return { box, close };
}

/** 原地追记：默认同一张卡片上再点一次即收起；`toggle: false` 时只聚焦已有输入框。 */
export function openInlineFollowUp(
  card: HTMLElement,
  memo: Memo,
  deps: FollowUpDeps
): { close: () => void } {
  const existing = card.querySelector<HTMLElement>(".memoria-inline-followup");
  if (existing) {
    if (deps.toggle === false) {
      existing.querySelector("textarea")?.focus();
      return { close: () => closeFollowUp(existing) };
    }
    closeFollowUp(existing);
    return { close: () => undefined };
  }
  const { close } = mountFollowUp(card, memo, deps);
  return { close };
}

// ================= 脉络时间线 =================

/**
 * 有向脉络时间线：只显示「我引用的」与「引用我的」，不再横向穿过共享枢纽。
 * 直接相邻的节点带一个方向徽标，远亲只显示时间与摘录。
 */
export function renderLineageTimeline(
  bodyEl: HTMLElement,
  lineage: MemoLineage,
  currentMemo: Memo,
  deps: ThreadTimelineDeps
): void {
  const rail = bodyEl.createDiv({ cls: "memoria-thread-rail" });

  for (const node of lineage.nodes) {
    const isCurrent = node.memo.file === currentMemo.file;
    const row = rail.createDiv({
      cls: "memoria-thread-node" + (isCurrent ? " is-current" : ""),
      attr: isCurrent
        ? { "aria-current": "true" }
        : { role: "button", tabindex: "0" },
    });
    row.createSpan({ cls: "memoria-thread-dot" });

    const content = row.createDiv({ cls: "memoria-thread-content" });
    const head = content.createDiv({ cls: "memoria-thread-head" });
    head.createSpan({
      cls: "memoria-thread-time",
      text: `${node.memo.date} ${node.memo.time}`,
    });
    if (node.direct) {
      head.createSpan({
        cls: "memoria-thread-role",
        text:
          node.role === "both"
            ? t("connections.roleBoth")
            : node.role === "parent"
              ? t("connections.roleParent")
              : t("connections.roleChild"),
      });
    }
    const excerpt = formatExcerptLinks(cleanMemoText(node.memo.content, 200));
    if (excerpt) {
      content.createDiv({ cls: "memoria-thread-excerpt", text: excerpt });
    }

    if (isCurrent) continue;

    const reveal = (e: Event): void => {
      e.stopPropagation();
      deps.onReveal(node.memo.file);
    };
    row.addEventListener("click", reveal);
    row.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      reveal(e);
    });
  }

  if (lineage.truncated) {
    rail.createDiv({
      cls: "memoria-thread-truncated",
      text: t("thread.truncated", {
        shown: lineage.nodes.length,
        total: lineage.totalReachable,
      }),
    });
  }

  const foot = bodyEl.createDiv({ cls: "memoria-thread-foot" });
  const continueBtn = foot.createEl("button", {
    cls: "memoria-thread-continue",
    attr: {
      type: "button",
      "aria-label": t("thread.continue"),
      title: t("thread.continue"),
    },
  });
  const icon = continueBtn.createSpan({ cls: "memoria-thread-continue-icon" });
  setIcon(icon, "message-square-plus");
  continueBtn.createSpan({ text: t("thread.continue") });
  continueBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    deps.onFollowUp();
  });
}
