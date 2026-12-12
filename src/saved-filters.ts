// ================= 保存的筛选 =================
// 一条 SavedFilter = 预设视图（今天 / 待办 / 收藏 …）+ 一段搜索查询。
// 复用 search.ts 的解析与匹配，避免两套筛选语义出现分歧。

import { Memo, RESERVED_TAGS, SavedFilter } from "./types";
import { parseSearchQuery, matchesQuery } from "./search";
import type { SearchQuery } from "./search";
import { fmtDate } from "./parser";
import { t } from "./i18n";

type Preset = NonNullable<SavedFilter["preset"]>;

function mondayOf(now: Date): Date {
  const monday = new Date(now);
  const dow = (now.getDay() + 6) % 7;
  monday.setDate(now.getDate() - dow);
  monday.setHours(0, 0, 0, 0);
  return monday;
}

const PRESET_MATCHERS: Record<Preset, (memo: Memo, now: Date) => boolean> = {
  all: () => true,
  today: (memo, now) => memo.date === fmtDate(now),
  week: (memo, now) => memo.datetime.getTime() >= mondayOf(now).getTime(),
  starred: (memo) => memo.isStarred,
  pinned: (memo) => memo.isPinned,
  todo: (memo) => memo.hasOpenTask,
  "no-tag": (memo) =>
    memo.tags.filter((tag) => !RESERVED_TAGS.has(tag)).length === 0,
  "with-image": (memo) => memo.hasImage,
  "with-link": (memo) => memo.hasLink,
};

export const SAVED_FILTER_PRESETS: Preset[] = [
  "all",
  "today",
  "week",
  "starred",
  "pinned",
  "todo",
  "no-tag",
  "with-image",
  "with-link",
];

/** 一次解析好的筛选：预设匹配器 + 查询（空查询为 null）。 */
export interface ParsedSavedFilter {
  matcher: (memo: Memo, now: Date) => boolean;
  query: SearchQuery | null;
}

/** 解析一次即可复用于整批 memo，避免 O(N) 次重复解析同一个查询串。 */
export function parseSavedFilter(filter: SavedFilter): ParsedSavedFilter {
  const preset = filter.preset ?? "all";
  const matcher = PRESET_MATCHERS[preset] ?? PRESET_MATCHERS.all;
  const raw = filter.query.trim();
  return { matcher, query: raw ? parseSearchQuery(raw) : null };
}

/** 预设 + 查询同时满足才算命中。 */
export function matchesSavedFilter(
  memo: Memo,
  filter: SavedFilter,
  now: Date = new Date(),
  parsed: ParsedSavedFilter = parseSavedFilter(filter)
): boolean {
  if (!parsed.matcher(memo, now)) return false;
  if (!parsed.query) return true;
  return matchesQuery(memo.content, memo.tags, memo.date, parsed.query);
}

export function countSavedFilter(
  memos: Memo[],
  filter: SavedFilter,
  now: Date = new Date()
): number {
  const parsed = parseSavedFilter(filter);
  let count = 0;
  for (const memo of memos) {
    if (matchesSavedFilter(memo, filter, now, parsed)) count++;
  }
  return count;
}

// ====================== 弹窗 ======================

function presetLabel(preset: Preset): string {
  return t(`filters.preset.${preset}`);
}

/** 同时只允许一个保存筛选弹窗存在。 */
let activeSaveFilterClose: (() => void) | null = null;

/** 中文输入法组合期间的 Enter 不是提交。 */
function isComposing(e: KeyboardEvent): boolean {
  return e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229;
}

/** 保存 / 编辑一条筛选。`existing` 为 null 时是新建。 */
export function openSaveFilterModal(
  initialQuery: string,
  initialPreset: SavedFilter["preset"],
  existing: SavedFilter | null,
  onSave: (saved: { name: string; query: string; preset: SavedFilter["preset"] }) => void
): { close: () => void } {
  activeSaveFilterClose?.();
  const backdrop = activeDocument.body.createDiv({ cls: "memoria-modal-backdrop" });
  const box = backdrop.createDiv({ cls: "memoria-modal memoria-tag-modal memoria-filter-modal" });
  box.createDiv({
    cls: "memoria-modal-title",
    text: existing ? t("filters.save.editTitle") : t("filters.save.title"),
  });

  box.createDiv({ cls: "memoria-tag-hint", text: t("filters.save.name") });
  const nameInput = box.createEl("input", {
    cls: "memoria-tag-input",
    attr: {
      type: "text",
      value: existing?.name ?? "",
      placeholder: t("filters.save.namePlaceholder"),
      "aria-label": t("filters.save.name"),
    },
  });

  box.createDiv({ cls: "memoria-tag-hint", text: t("filters.save.query") });
  const queryInput = box.createEl("input", {
    cls: "memoria-tag-input",
    attr: {
      type: "text",
      value: initialQuery,
      "aria-label": t("filters.save.query"),
    },
  });

  box.createDiv({ cls: "memoria-tag-hint", text: t("filters.save.preset") });
  const presetWrap = box.createDiv({ cls: "memoria-tag-chips" });
  let preset: Preset = initialPreset ?? "all";
  const chipButtons = new Map<Preset, HTMLButtonElement>();
  const paint = () => {
    for (const [key, chip] of chipButtons) {
      chip.toggleClass("is-active", key === preset);
    }
  };
  for (const key of SAVED_FILTER_PRESETS) {
    const chip = presetWrap.createEl("button", {
      cls: "memoria-tag-chip",
      text: presetLabel(key),
      attr: { type: "button" },
    });
    chip.addEventListener("click", () => {
      preset = key;
      paint();
    });
    chipButtons.set(key, chip);
  }
  paint();

  const error = box.createDiv({ cls: "memoria-tag-error" });
  const btns = box.createDiv({ cls: "memoria-modal-btns" });
  const cancel = btns.createEl("button", {
    text: t("input.cancel"),
    attr: { type: "button" },
  });
  const ok = btns.createEl("button", {
    text: t("filters.save.confirm"),
    cls: "mod-cta",
    attr: { type: "button" },
  });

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
    if (activeSaveFilterClose === close) activeSaveFilterClose = null;
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  const submit = () => {
    const name = nameInput.value.trim();
    if (!name) {
      error.setText(t("filters.save.emptyName"));
      nameInput.focus();
      return;
    }
    close();
    onSave({ name, query: queryInput.value.trim(), preset });
  };

  cancel.addEventListener("click", close);
  ok.addEventListener("click", submit);
  for (const input of [nameInput, queryInput]) {
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      if (isComposing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      submit();
    });
  }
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
  activeSaveFilterClose = close;
  window.setTimeout(() => {
    nameInput.focus();
    nameInput.select();
  }, 30);
  return { close };
}
