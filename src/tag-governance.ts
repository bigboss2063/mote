// ================= 标签治理 =================
// 标签的重命名 / 合并 / 移除 / 批量添加都直接改写 .md 正文，
// 但必须复用 parser 的 findTags —— URL 的 `#fragment` 和 `[[笔记#标题]]`
// 里的 `#` 早就被屏蔽掉了，所以这里的偏移量永远只指向真正的标签。

import { setIcon } from "obsidian";
import { findTags, stripMemoTags, TAG_NAME_RE } from "./parser";
import { Memo, RESERVED_TAGS } from "./types";
import type { MemoStore } from "./store";
import { t } from "./i18n";

/** 去掉前导 `#` 与首尾空白。 */
function normalizeTagName(tag: string): string {
  return tag.trim().replace(/^#+/, "").trim();
}

export type TagNameCheck =
  | { ok: true; tag: string }
  | { ok: false; errorKey: string; params?: Record<string, string> };

/** 校验用户输入的标签名；通过时返回归一化后的名字。 */
export function validateTagName(
  raw: string,
  opts?: { from?: string; includeChildren?: boolean }
): TagNameCheck {
  const tag = normalizeTagName(raw);
  if (!tag) return { ok: false, errorKey: "tags.rename.empty" };
  if (RESERVED_TAGS.has(tag)) {
    return { ok: false, errorKey: "tags.reservedForbidden", params: { tag } };
  }
  if (!TAG_NAME_RE.test(tag) || /^\d+$/.test(tag)) {
    return { ok: false, errorKey: "tags.invalidName" };
  }
  if (opts?.from && opts.includeChildren) {
    const from = normalizeTagName(opts.from);
    if (tag === from) return { ok: false, errorKey: "tags.rename.same" };
    if (tag.startsWith(`${from}/`)) {
      return { ok: false, errorKey: "tags.selfChildForbidden", params: { from } };
    }
  }
  return { ok: true, tag };
}

interface TagEdit {
  start: number;
  end: number;
  text: string;
  /** true = 整段删除（连同前面的行内空白一起吃掉） */
  remove: boolean;
}

/**
 * 倒序套用编辑，保证前面的偏移量不被后面的改写影响。
 *
 * 右侧编辑已经把 `bound` 之后的内容改写过了，所以 `end` 必须以 `bound` 为上限：
 * 直接扫 `content[end]` 会读到右侧编辑「搬走」后的正文，把 `text` 这类散文吃掉。
 */
function applyTagEdits(content: string, edits: TagEdit[]): string {
  const ordered = [...edits].sort((a, b) => a.start - b.start);
  let out = content;
  /** out 在这个下标之前与 content 逐字相同。 */
  let bound = content.length;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const edit = ordered[i];
    let start = edit.start;
    let end = Math.min(edit.end, bound);
    if (edit.remove) {
      while (start > 0 && /[ \t]/.test(content[start - 1])) start--;
      // 标签独占行首时，后面多出来的空白也要一起收掉，否则会留下缩进残影。
      if (start === 0 || content[start - 1] === "\n") {
        while (end < bound && /[ \t]/.test(content[end])) end++;
      }
    }
    out = out.slice(0, start) + edit.text + out.slice(end);
    bound = start;
  }
  return out;
}

/** 收尾：行尾空白、连续空行。 */
function tidyWhitespace(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function matchesTag(tag: string, target: string, includeChildren: boolean): boolean {
  if (tag === target) return true;
  return includeChildren && tag.startsWith(`${target}/`);
}

/**
 * 把正文里的 `oldTag`（可选连同子标签）改写成 `newTag`。
 * 如果改写后的标签在这条笔记里已经存在，就删掉这次出现，而不是留下 `#foo … #foo`。
 */
export function renameTagInContent(
  content: string,
  oldTag: string,
  newTag: string,
  includeChildren = true
): string {
  const from = normalizeTagName(oldTag);
  if (!from) return content;
  const check = validateTagName(newTag, { from, includeChildren });
  if (!check.ok) return content;
  const to = check.tag;
  if (from === to) return content;

  const matches = findTags(content);
  const targets = matches.filter((m) => matchesTag(m.tag, from, includeChildren));
  if (targets.length === 0) return content;

  const targetSet = new Set(targets);
  /** 不参与本次改写的标签 —— 它们已经存在于笔记里。 */
  const surviving = new Set<string>();
  for (const m of matches) {
    if (!targetSet.has(m)) surviving.add(m.tag);
  }

  const produced = new Set<string>();
  const edits: TagEdit[] = [];
  for (const m of targets) {
    const next = to + m.tag.slice(from.length);
    if (surviving.has(next) || produced.has(next)) {
      edits.push({ start: m.start, end: m.end, text: "", remove: true });
      continue;
    }
    produced.add(next);
    edits.push({ start: m.start, end: m.end, text: `#${next}`, remove: false });
  }

  const renamed = applyTagEdits(content, edits);
  return edits.some((e) => e.remove) ? tidyWhitespace(renamed) : renamed;
}

/**
 * 从正文里移除 `targetTag`（可选连同子标签）。
 * 如果移除后正文会被清空，原样返回 —— 不允许通过"删标签"把一条笔记悄悄抹掉。
 */
export function removeTagInContent(
  content: string,
  targetTag: string,
  includeChildren = true
): string {
  const target = normalizeTagName(targetTag);
  if (!target) return content;

  const hits = findTags(content).filter((m) =>
    matchesTag(m.tag, target, includeChildren)
  );
  if (hits.length === 0) return content;

  const edits: TagEdit[] = hits.map((m) => ({
    start: m.start,
    end: m.end,
    text: "",
    remove: true,
  }));
  const stripped = tidyWhitespace(applyTagEdits(content, edits));
  if (stripped === "") return content;
  // 只剩保留标签（#置顶 / #收藏）的卡片会变成看不见的空白卡，同样拒绝。
  if (stripMemoTags(stripped, RESERVED_TAGS).text.trim() === "") return content;
  return stripped;
}

/** 给正文追加一个标签；已经带了（大小写敏感）就原样返回。 */
export function addTagToContent(content: string, tag: string): string {
  const check = validateTagName(tag);
  if (!check.ok) return content;
  const clean = check.tag;
  if (findTags(content).some((m) => m.tag === clean)) return content;
  const body = content.replace(/\s+$/, "");
  return body ? `${body} #${clean}` : `#${clean}`;
}

/**
 * 把多条笔记合并成一条正文：按时间正序排列，每段带 `**日期 时间**` 小标题，
 * 段间用 `---` 分隔，所有标签（保留标签排在最后）去重后挂在末尾一行。
 */
export function mergeMemosContent(memos: Memo[]): string {
  const sorted = [...memos].sort((a, b) => {
    const dt = a.datetime.getTime() - b.datetime.getTime();
    if (dt !== 0) return dt;
    // 同一分钟的第二条是 `... 08.00.01.md`，去掉扩展名再比才能保证先建的在前。
    const an = a.file.replace(/\.md$/, "");
    const bn = b.file.replace(/\.md$/, "");
    if (an === bn) return 0;
    return an < bn ? -1 : 1;
  });

  const nonReserved: string[] = [];
  const reserved: string[] = [];
  const seen = new Set<string>();
  const sections: string[] = [];

  for (const memo of sorted) {
    const stripped = stripMemoTags(memo.content);
    for (const tag of stripped.tags) {
      if (seen.has(tag)) continue;
      seen.add(tag);
      (RESERVED_TAGS.has(tag) ? reserved : nonReserved).push(tag);
    }
    const body = stripped.text.trim();
    if (!body) continue;
    sections.push(`**${memo.date} ${memo.time}**\n${body}`);
  }

  const merged = sections.join("\n\n---\n\n");
  const tags = [...nonReserved, ...reserved];
  if (tags.length === 0) return merged;
  const pills = tags.map((tag) => `#${tag}`).join(" ");
  return merged ? `${merged}\n\n${pills}` : pills;
}

// ====================== 标签迁移（纯函数，供 view.ts 复用） ======================

/**
 * 迁移 pinnedTags / includeTags / excludeTags 这类标签列表。
 * `newTag === null` 表示移除；命中的条目把 `oldTag` 前缀换成 `newTag`，结果按大小写敏感去重。
 */
export function migrateTagInList(
  list: string[],
  oldTag: string,
  newTag: string | null,
  includeChildren = true
): string[] {
  const from = normalizeTagName(oldTag);
  if (!from) return [...list];
  const to = newTag === null ? null : normalizeTagName(newTag);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const norm = normalizeTagName(entry);
    let next = entry;
    if (matchesTag(norm, from, includeChildren)) {
      if (to === null) continue;
      next = to + norm.slice(from.length);
    }
    if (seen.has(next)) continue;
    seen.add(next);
    out.push(next);
  }
  return out;
}

/**
 * 迁移保存的筛选查询串里的 `#oldTag` / `#oldTag/...` token。
 * 其他操作符（`-term`、`date:...`、引号）原样保留。
 */
export function migrateTagInQuery(
  query: string,
  oldTag: string,
  newTag: string | null,
  includeChildren = true
): string {
  const from = normalizeTagName(oldTag);
  if (!from || !query) return query;
  const to = newTag === null ? null : normalizeTagName(newTag);

  // findTags 把 `-#tag` 当成普通文本（`-` 在左边界黑名单里），扫描前把排除前缀换成空格，
  // 长度不变所以偏移量仍然指向原串。
  const scan = query.replace(/(^|\s)-(?=#)/g, (_m, lead: string) => `${lead} `);
  const matches = findTags(scan);
  const targets = matches.filter((m) => matchesTag(m.tag, from, includeChildren));
  if (targets.length === 0) return query;

  const targetSet = new Set(targets);
  const surviving = new Set<string>();
  for (const m of matches) {
    if (!targetSet.has(m)) surviving.add(m.tag);
  }

  const produced = new Set<string>();
  const edits: TagEdit[] = [];
  for (const m of targets) {
    // 排除前缀 `-` 连同标签一起删掉，否则会留下一个孤零零的 `-`；改写时要原样保留。
    const excludePrefix =
      m.start > 0 &&
      query[m.start - 1] === "-" &&
      (m.start === 1 || /\s/.test(query[m.start - 2]));
    const start = excludePrefix ? m.start - 1 : m.start;
    const next = to === null ? null : to + m.tag.slice(from.length);
    if (next === null || surviving.has(next) || produced.has(next)) {
      edits.push({ start, end: m.end, text: "", remove: true });
      continue;
    }
    produced.add(next);
    edits.push({
      start,
      end: m.end,
      text: `${excludePrefix ? "-" : ""}#${next}`,
      remove: false,
    });
  }

  return tidyWhitespace(applyTagEdits(query, edits));
}

// ====================== 批量操作 ======================

export interface BatchResult {
  /** 真正被改写的笔记数 */
  updated: number;
  /** 没有变化的笔记数 */
  skipped: number;
  /** 写入 / 删除失败的笔记（与 skipped 严格区分，不能被悄悄吞掉） */
  failed?: Array<{ file: string; error: string }>;
  /** 合并操作新建出来的文件路径 */
  createdFile?: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" ? message : String(error);
}

function snapshot(store: MemoStore): Memo[] {
  return [...store.getAll()];
}

export async function renameTagAcrossStore(
  store: MemoStore,
  oldTag: string,
  newTag: string,
  includeChildren = true
): Promise<BatchResult> {
  const result: BatchResult = { updated: 0, skipped: 0, failed: [] };
  for (const memo of snapshot(store)) {
    const next = renameTagInContent(memo.content, oldTag, newTag, includeChildren);
    if (next === memo.content) {
      result.skipped++;
      continue;
    }
    try {
      await store.editMemo(memo, next);
      result.updated++;
    } catch (error) {
      console.error("[Mote] renameTagAcrossStore failed:", error);
      result.failed?.push({ file: memo.file, error: errorMessage(error) });
    }
  }
  return result;
}

export async function removeTagAcrossStore(
  store: MemoStore,
  targetTag: string,
  includeChildren = true
): Promise<BatchResult> {
  const result: BatchResult = { updated: 0, skipped: 0, failed: [] };
  for (const memo of snapshot(store)) {
    const next = removeTagInContent(memo.content, targetTag, includeChildren);
    if (next === memo.content) {
      result.skipped++;
      continue;
    }
    try {
      await store.editMemo(memo, next);
      result.updated++;
    } catch (error) {
      console.error("[Mote] removeTagAcrossStore failed:", error);
      result.failed?.push({ file: memo.file, error: errorMessage(error) });
    }
  }
  return result;
}

export async function bulkAddTag(
  store: MemoStore,
  memos: Memo[],
  tag: string
): Promise<BatchResult> {
  const result: BatchResult = { updated: 0, skipped: 0, failed: [] };
  for (const memo of memos) {
    const next = addTagToContent(memo.content, tag);
    if (next === memo.content) {
      result.skipped++;
      continue;
    }
    try {
      await store.editMemo(memo, next);
      result.updated++;
    } catch (error) {
      console.error("[Mote] bulkAddTag failed:", error);
      result.failed?.push({ file: memo.file, error: errorMessage(error) });
    }
  }
  return result;
}

export async function bulkDeleteMemos(
  store: MemoStore,
  memos: Memo[]
): Promise<BatchResult> {
  const result: BatchResult = { updated: 0, skipped: 0, failed: [] };
  for (const memo of memos) {
    try {
      await store.deleteMemo(memo);
      result.updated++;
    } catch (error) {
      console.error("[Mote] bulkDeleteMemos failed:", error);
      result.failed?.push({ file: memo.file, error: errorMessage(error) });
    }
  }
  return result;
}

/** 先建合并后的新笔记，再删掉原笔记 —— 失败时原始笔记一律不动。 */
export async function mergeSelectedMemos(
  store: MemoStore,
  memos: Memo[]
): Promise<BatchResult> {
  const result: BatchResult = { updated: 0, skipped: 0, failed: [] };
  if (memos.length < 2) {
    result.skipped = memos.length;
    return result;
  }
  const content = mergeMemosContent(memos);
  if (!content) {
    result.skipped = memos.length;
    return result;
  }
  try {
    const maybeFile = await store.addMemo(content, new Date());
    if (typeof maybeFile === "string") result.createdFile = maybeFile;
  } catch (error) {
    console.error("[Mote] mergeSelectedMemos failed:", error);
    result.failed?.push({ file: "(merged)", error: errorMessage(error) });
    return result;
  }
  const deleted = await bulkDeleteMemos(store, memos);
  result.updated = deleted.updated;
  result.skipped = deleted.skipped;
  result.failed = [...(deleted.failed ?? [])];
  return result;
}

// ====================== 弹窗 ======================

/** 同时只允许一个标签弹窗存在，避免叠出好几层 backdrop。 */
let activeTagModalClose: (() => void) | null = null;
let modalSeq = 0;

/** 中文输入法组合期间的 Enter 不是提交。 */
function isComposing(e: KeyboardEvent): boolean {
  return e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229;
}

/** 统一的弹窗骨架：Esc 关闭、点背景关闭。 */
function openModalShell(cls: string): { box: HTMLElement; close: () => void } {
  activeTagModalClose?.();
  const backdrop = activeDocument.body.createDiv({ cls: "memoria-modal-backdrop" });
  const box = backdrop.createDiv({ cls: `memoria-modal ${cls}` });

  let closed = false;
  let pendingMouseUp: ((ev: MouseEvent) => void) | null = null;
  const dropPendingMouseUp = () => {
    if (!pendingMouseUp) return;
    activeDocument.removeEventListener("mouseup", pendingMouseUp, true);
    pendingMouseUp = null;
  };
  const close = () => {
    if (closed) return;
    closed = true;
    backdrop.remove();
    activeDocument.removeEventListener("keydown", onKey, true);
    dropPendingMouseUp();
    if (activeTagModalClose === close) activeTagModalClose = null;
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  backdrop.addEventListener("mousedown", (e) => {
    if (e.target !== backdrop) return;
    dropPendingMouseUp();
    const up = (ev: MouseEvent) => {
      activeDocument.removeEventListener("mouseup", up, true);
      pendingMouseUp = null;
      if (ev.target === backdrop) close();
    };
    pendingMouseUp = up;
    activeDocument.addEventListener("mouseup", up, true);
  });
  activeDocument.addEventListener("keydown", onKey, true);

  activeTagModalClose = close;
  return { box, close };
}

function makeModalButton(
  parent: HTMLElement,
  label: string,
  cls?: string
): HTMLButtonElement {
  return parent.createEl("button", {
    text: label,
    cls: cls ?? "",
    attr: { type: "button" },
  });
}

/** 重命名 / 合并标签。`allTags` 用来给出"合并到已有标签"的快捷候选。 */
export function openTagRenameModal(
  oldTag: string,
  allTags: string[],
  onConfirm: (newTag: string, includeChildren: boolean) => void
): { close: () => void } {
  const { box, close } = openModalShell("memoria-tag-modal");
  box.createDiv({ cls: "memoria-modal-title", text: t("tags.rename.title") });
  box.createDiv({
    cls: "memoria-modal-desc",
    text: t("tags.rename.desc", { tag: oldTag }),
  });

  const input = box.createEl("input", {
    cls: "memoria-tag-input",
    attr: {
      type: "text",
      value: oldTag,
      placeholder: t("tags.rename.placeholder"),
      "aria-label": t("tags.rename.label"),
    },
  });
  const error = box.createDiv({ cls: "memoria-tag-error" });

  const suggestions = allTags.filter((tag) => tag !== oldTag).slice(0, 12);
  if (suggestions.length) {
    box.createDiv({ cls: "memoria-tag-hint", text: t("tags.rename.mergeHint") });
    const chips = box.createDiv({ cls: "memoria-tag-chips" });
    for (const tag of suggestions) {
      const chip = chips.createEl("button", {
        cls: "memoria-tag-chip",
        text: `#${tag}`,
        attr: { type: "button" },
      });
      chip.addEventListener("click", () => {
        input.value = tag;
        error.setText("");
        input.focus();
      });
    }
  }

  const checkRow = box.createDiv({ cls: "memoria-tag-check" });
  const checkboxId = `memoria-tag-children-${++modalSeq}`;
  const checkbox = checkRow.createEl("input", {
    attr: { type: "checkbox", id: checkboxId },
  });
  checkbox.checked = true;
  checkRow.createEl("label", {
    text: t("tags.rename.includeChildren"),
    attr: { for: checkboxId },
  });

  const btns = box.createDiv({ cls: "memoria-modal-btns" });
  const cancel = makeModalButton(btns, t("input.cancel"));
  const ok = makeModalButton(btns, t("tags.rename.confirm"), "mod-cta");

  const submit = () => {
    if (normalizeTagName(input.value) === normalizeTagName(oldTag)) {
      error.setText(t("tags.rename.same"));
      input.focus();
      return;
    }
    const check = validateTagName(input.value, {
      from: oldTag,
      includeChildren: checkbox.checked,
    });
    if (!check.ok) {
      error.setText(t(check.errorKey, check.params));
      input.focus();
      return;
    }
    close();
    onConfirm(check.tag, checkbox.checked);
  };

  cancel.addEventListener("click", close);
  ok.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    if (isComposing(e)) return;
    e.preventDefault();
    e.stopPropagation();
    submit();
  });
  window.setTimeout(() => {
    input.focus();
    input.select();
  }, 30);
  return { close };
}

export interface TagManageDeps {
  tags: Array<{ tag: string; count: number }>;
  pinnedTags: string[];
  onTogglePin(tag: string): void;
  onRename(oldTag: string, newTag: string, includeChildren: boolean): void;
  onRemove(tag: string, includeChildren: boolean): void;
}

/** 标签总览：置顶 / 重命名合并 / 从所有笔记移除。 */
export function openTagManageModal(deps: TagManageDeps): { close: () => void } {
  const { box, close } = openModalShell("memoria-tag-modal memoria-tag-manage");
  box.createDiv({ cls: "memoria-modal-title", text: t("tags.manage.title") });

  const pinned = new Set(deps.pinnedTags);
  const descHost = box.createDiv();
  const list = box.createDiv({ cls: "memoria-tag-list" });

  let activeConfirm: { row: HTMLElement; removeBtn: HTMLButtonElement } | null = null;
  const closeConfirm = () => {
    if (!activeConfirm) return;
    activeConfirm.row.remove();
    activeConfirm.removeBtn.disabled = false;
    activeConfirm = null;
  };

  const sortedTags = () =>
    [...deps.tags].sort((a, b) => {
      const pinDiff = Number(pinned.has(b.tag)) - Number(pinned.has(a.tag));
      if (pinDiff !== 0) return pinDiff;
      if (b.count !== a.count) return b.count - a.count;
      return a.tag.localeCompare(b.tag);
    });

  const renderList = () => {
    closeConfirm();
    list.empty();
    descHost.empty();
    const sorted = sortedTags();
    if (sorted.length === 0) {
      descHost.createDiv({ cls: "memoria-modal-desc", text: t("tags.manage.empty") });
    }

    for (const { tag, count } of sorted) {
      const row = list.createDiv({ cls: "memoria-tag-row" });
      row.createSpan({ cls: "memoria-tag-row-name", text: `#${tag}` });
      row.createSpan({ cls: "memoria-tag-row-count", text: String(count) });

      const actions = row.createDiv({ cls: "memoria-tag-row-actions" });
      const isPinned = pinned.has(tag);
      const pinBtn = actions.createEl("button", {
        cls: "memoria-icon-btn" + (isPinned ? " is-active" : ""),
        attr: {
          type: "button",
          "aria-label": isPinned ? t("tags.manage.unpin") : t("tags.manage.pin"),
          title: isPinned ? t("tags.manage.unpin") : t("tags.manage.pin"),
        },
      });
      setIcon(pinBtn, isPinned ? "pin-off" : "pin");
      pinBtn.addEventListener("click", () => {
        const nowPinned = pinned.has(tag);
        if (nowPinned) pinned.delete(tag);
        else pinned.add(tag);
        pinBtn.toggleClass("is-active", !nowPinned);
        setIcon(pinBtn, !nowPinned ? "pin-off" : "pin");
        deps.onTogglePin(tag);
        renderList();
      });

      const renameBtn = actions.createEl("button", {
        cls: "memoria-icon-btn",
        attr: {
          type: "button",
          "aria-label": t("tags.manage.rename"),
          title: t("tags.manage.rename"),
        },
      });
      setIcon(renameBtn, "pencil");
      renameBtn.addEventListener("click", () => {
        close();
        openTagRenameModal(tag, sorted.map((x) => x.tag), (newTag, includeChildren) =>
          deps.onRename(tag, newTag, includeChildren)
        );
      });

      const removeBtn = actions.createEl("button", {
        cls: "memoria-icon-btn memoria-tag-danger",
        attr: {
          type: "button",
          "aria-label": t("tags.manage.remove"),
          title: t("tags.manage.remove"),
        },
      });
      setIcon(removeBtn, "trash-2");
      removeBtn.addEventListener("click", () => {
        closeConfirm();
        const confirmRow = list.createDiv({ cls: "memoria-tag-confirm" });
        confirmRow.createSpan({ text: t("tags.manage.confirmRemove", { tag }) });
        const confirmBtns = confirmRow.createDiv({ cls: "memoria-tag-confirm-btns" });
        const no = makeModalButton(confirmBtns, t("input.cancel"));
        const yes = makeModalButton(confirmBtns, t("tags.manage.confirmYes"), "mod-warning");
        no.addEventListener("click", closeConfirm);
        yes.addEventListener("click", () => {
          close();
          deps.onRemove(tag, true);
        });
        row.after(confirmRow);
        confirmRow.scrollIntoView?.({ block: "nearest" });
        removeBtn.disabled = true;
        activeConfirm = { row: confirmRow, removeBtn };
      });
    }
  };

  renderList();

  const btns = box.createDiv({ cls: "memoria-modal-btns" });
  makeModalButton(btns, t("tags.manage.close")).addEventListener("click", close);
  return { close };
}

/** 批量加标签：输入框 + 已有标签的快捷胶囊。 */
export function openBulkAddTagModal(
  existingTags: string[],
  onConfirm: (tag: string) => void
): { close: () => void } {
  const { box, close } = openModalShell("memoria-tag-modal");
  box.createDiv({ cls: "memoria-modal-title", text: t("tags.bulk.title") });
  const input = box.createEl("input", {
    cls: "memoria-tag-input",
    attr: {
      type: "text",
      placeholder: t("tags.bulk.placeholder"),
      "aria-label": t("tags.bulk.label"),
    },
  });
  const error = box.createDiv({ cls: "memoria-tag-error" });

  if (existingTags.length) {
    box.createDiv({ cls: "memoria-tag-hint", text: t("tags.bulk.existing") });
    const chips = box.createDiv({ cls: "memoria-tag-chips" });
    for (const tag of existingTags.slice(0, 16)) {
      const chip = chips.createEl("button", {
        cls: "memoria-tag-chip",
        text: `#${tag}`,
        attr: { type: "button" },
      });
      chip.addEventListener("click", () => {
        input.value = tag;
        error.setText("");
        input.focus();
      });
    }
  }

  const btns = box.createDiv({ cls: "memoria-modal-btns" });
  const cancel = makeModalButton(btns, t("input.cancel"));
  const ok = makeModalButton(btns, t("tags.bulk.confirm"), "mod-cta");

  const submit = () => {
    const check = validateTagName(input.value);
    if (!check.ok) {
      error.setText(t(check.errorKey, check.params));
      input.focus();
      return;
    }
    close();
    onConfirm(check.tag);
  };

  cancel.addEventListener("click", close);
  ok.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    if (isComposing(e)) return;
    e.preventDefault();
    e.stopPropagation();
    submit();
  });
  window.setTimeout(() => input.focus(), 30);
  return { close };
}
