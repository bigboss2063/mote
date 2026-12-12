// ================= 脉络（thread）与原地追记 =================
// 追记就是一条普通的带时间戳 memo：正文以 `[[父笔记|↗]]` 开头，
// 所以整个脉络完全由 Obsidian 原生双链构成，不引入任何私有容器。

import { Notice, setIcon } from "obsidian";
import type { App } from "obsidian";
import type { Memo } from "./types";
import { t } from "./i18n";
import { TagSuggest } from "./tag-suggest";
import { formatExcerptLinks } from "./backlinks";
import { cleanMemoText } from "./ai/retrieve";

export interface ThreadNode {
  memo: Memo;
  outgoing: string[];
  incoming: string[];
}

export interface ThreadChain {
  nodes: ThreadNode[];
  seedIndex: number;
  /** 连通分量里一共有多少条笔记（安全上限 500）。 */
  totalReachable: number;
  /** nodes 只是连通分量的一部分时为 true。 */
  truncated: boolean;
}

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
}

export interface ThreadTimelineDeps {
  onReveal: (file: string) => void;
  onFollowUp: () => void;
}

/** 数连通分量大小时的安全上限，防止超大脉络把遍历拖成长任务。 */
const REACHABLE_SAFETY_LIMIT = 500;

/** 追记正文：`[[父笔记（去 .md）|↗]]` + 空行 + 回复。空回复返回空串。 */
export function formatFollowUpBody(targetFile: string, replyText: string): string {
  const trimmed = replyText.trim();
  if (!trimmed) return "";
  return `[[${targetFile.replace(/\.md$/, "")}|↗]]\n\n${trimmed}`;
}

/**
 * 从 seed 出发沿双链做无向 BFS，取出它所在的连通分量。
 * 边只在 memo 之间建立：自环、指向/来自库内非 memo 文件的链接一律忽略。
 */
export function buildThreadChain(
  seed: Memo,
  allMemos: Memo[],
  resolvedLinks: Record<string, Record<string, number>> | null | undefined,
  maxNodes = 40
): ThreadChain {
  const memoByFile = new Map<string, Memo>();
  for (const memo of allMemos) memoByFile.set(memo.file, memo);
  if (!memoByFile.has(seed.file)) memoByFile.set(seed.file, seed);

  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();
  const adjacency = new Map<string, Set<string>>();

  const connect = (from: string, to: string): void => {
    if (from === to) return;
    if (!memoByFile.has(from) || !memoByFile.has(to)) return;
    if (!outgoing.has(from)) outgoing.set(from, new Set());
    if (!incoming.has(to)) incoming.set(to, new Set());
    if (!adjacency.has(from)) adjacency.set(from, new Set());
    if (!adjacency.has(to)) adjacency.set(to, new Set());
    outgoing.get(from)!.add(to);
    incoming.get(to)!.add(from);
    adjacency.get(from)!.add(to);
    adjacency.get(to)!.add(from);
  };

  if (resolvedLinks) {
    for (const [source, targets] of Object.entries(resolvedLinks)) {
      if (!targets) continue;
      for (const target of Object.keys(targets)) connect(source, target);
    }
  }

  const limit = Math.max(1, Math.floor(maxNodes));
  const visited = new Set<string>([seed.file]);
  const queue: string[] = [seed.file];
  const collected: string[] = [];

  // 邻居顺序固定（新的在前、同刻按文件名），截断时才不会每次渲染出不同的脉络。
  const neighborOrder = (file: string): string[] => {
    const neighbors = adjacency.get(file);
    if (!neighbors) return [];
    return [...neighbors].sort((a, b) => {
      const delta =
        (memoByFile.get(b)?.datetime.getTime() ?? 0) -
        (memoByFile.get(a)?.datetime.getTime() ?? 0);
      return delta !== 0 ? delta : a.localeCompare(b);
    });
  };

  while (queue.length > 0 && collected.length < limit) {
    const file = queue.shift()!;
    collected.push(file);
    for (const next of neighborOrder(file)) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }

  // 牌面之外还剩多少条：接着把队列排干（安全上限 500），给 UI 一个「还有更多」的提示。
  let totalReachable = collected.length;
  const rest = [...queue];
  while (rest.length > 0 && totalReachable < REACHABLE_SAFETY_LIMIT) {
    const file = rest.shift()!;
    totalReachable++;
    for (const next of neighborOrder(file)) {
      if (visited.has(next)) continue;
      visited.add(next);
      rest.push(next);
    }
  }

  const nodes: ThreadNode[] = collected.map((file) => ({
    memo: memoByFile.get(file)!,
    outgoing: [...(outgoing.get(file) ?? [])].sort((a, b) => a.localeCompare(b)),
    incoming: [...(incoming.get(file) ?? [])].sort((a, b) => a.localeCompare(b)),
  }));

  nodes.sort((a, b) => {
    const delta = a.memo.datetime.getTime() - b.memo.datetime.getTime();
    if (delta !== 0) return delta;
    // 同一分钟的第二条是 `... 10.00.01.md`，去掉扩展名再比才能保证先建的在前。
    const an = a.memo.file.replace(/\.md$/i, "");
    const bn = b.memo.file.replace(/\.md$/i, "");
    return an.localeCompare(bn);
  });

  const seedIndex = nodes.findIndex((node) => node.memo.file === seed.file);
  return {
    nodes,
    seedIndex,
    totalReachable,
    truncated: totalReachable > nodes.length,
  };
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

  box.createDiv({
    cls: "memoria-inline-followup-head",
    text: t("thread.followupTitle"),
  });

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

export function renderThreadTimeline(
  bodyEl: HTMLElement,
  chain: ThreadChain,
  currentMemo: Memo,
  deps: ThreadTimelineDeps
): void {
  const rail = bodyEl.createDiv({ cls: "memoria-thread-rail" });

  for (const node of chain.nodes) {
    const isCurrent = node.memo.file === currentMemo.file;
    const row = rail.createDiv({
      cls: "memoria-thread-node" + (isCurrent ? " is-current" : ""),
      attr: isCurrent
        ? { "aria-current": "true" }
        : { role: "button", tabindex: "0" },
    });
    row.createSpan({ cls: "memoria-thread-dot" });

    const content = row.createDiv({ cls: "memoria-thread-content" });
    content.createSpan({
      cls: "memoria-thread-time",
      text: `${node.memo.date} ${node.memo.time}`,
    });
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

  if (chain.truncated) {
    rail.createDiv({
      cls: "memoria-thread-truncated",
      text: t("thread.truncated", {
        shown: chain.nodes.length,
        total: chain.totalReachable,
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
