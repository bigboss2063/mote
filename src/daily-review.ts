// ================= 沉浸式每日回顾 =================
// 每天抽一批「足够旧」的笔记，逐张翻看：追记、改标签、收藏、不再回顾。
// 抽卡结果默认只存在 localStorage（一天一换），笔记本身仍然是纯 Markdown；
// 传了 syncStore 就改存 `<folder>/_review-state.json`，跟着库同步到其它设备。

import { App, Component, MarkdownRenderer, Notice, setIcon } from "obsidian";
import {
  DailyReviewConfig,
  DailyReviewRule,
  DEFAULT_DAILY_REVIEW,
  DEFAULT_REVIEW_RULE_ID,
  getActiveReviewRule,
  getReviewRules,
  Memo,
  MemoriaSettings,
  RESERVED_TAGS,
  reviewConfigForRule,
  withReviewRules,
} from "./types";
import { fmtDate, stripMemoTags } from "./parser";
import { extractImages, openLightbox, renderImageGrid } from "./image-grid";
import { pickSmartReview } from "./smart-review";
import { addTagToContent, removeTagInContent } from "./tag-governance";
import { t } from "./i18n";
import { DECK_STORAGE_KEY } from "./review-sync";
import type { ReviewSyncStore } from "./review-sync";

/** 抽卡结果持久化用；测试里传内存实现。 */
export interface ReviewStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface DailyReviewDeck {
  /** 这一天（yyyy-MM-dd）的抽卡结果 */
  date: string;
  files: string[];
  reviewedFiles: string[];
}

const DECK_KEY = DECK_STORAGE_KEY;
const DAY_MS = 24 * 60 * 60 * 1000;
const COUNT_OPTIONS = [3, 5, 8, 10];
const MIN_AGE_OPTIONS = [0, 7, 14, 30, 90, 365];
const TAG_NAME_RE =
  /^[A-Za-z0-9_\-\u4e00-\u9fff]+(?:\/[A-Za-z0-9_\-\u4e00-\u9fff]+)*$/;
const NUMERIC_TAG_RE = /^\d+$/;

/**
 * 多库并存时每个库各存一副牌；没传 vaultKey 就是老 key，保持兼容。
 * 多规则时每条规则再各存一副；默认规则沿用老 key，老用户今天的牌不会丢。
 */
function deckStorageKey(vaultKey?: string, ruleId?: string): string {
  const base = vaultKey ? `${DECK_KEY}:${vaultKey}` : DECK_KEY;
  return ruleId && ruleId !== DEFAULT_REVIEW_RULE_ID
    ? `${base}:rule:${ruleId}`
    : base;
}

function defaultStorage(): ReviewStorage {
  return {
    getItem(key) {
      try {
        return window.localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    setItem(key, value) {
      try {
        window.localStorage.setItem(key, value);
      } catch {
        // 隐私模式 / 配额已满：抽卡结果丢失可以接受，下次重抽即可。
      }
    },
  };
}

function resolveStorage(storage?: ReviewStorage): ReviewStorage {
  return storage ?? defaultStorage();
}

function normalizeTag(tag: string): string {
  return tag.replace(/^#+/, "").trim();
}

/** `父` 命中 `父` 与 `父/子`，不命中 `父辈`。 */
function hasTag(memo: Memo, wanted: string): boolean {
  const target = normalizeTag(wanted);
  if (!target) return false;
  return memo.tags.some((raw) => {
    const tag = normalizeTag(raw);
    return tag === target || tag.startsWith(`${target}/`);
  });
}

function midnightTs(dateStr: string): number {
  const [y, m, d] = dateStr.split("-").map((part) => parseInt(part, 10));
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) {
    return NaN;
  }
  return new Date(y, m - 1, d).getTime();
}

/** 两条本地零点之间隔了几天；解析失败时按 0 算。 */
function ageInDays(dateStr: string, todayStr: string): number {
  const from = midnightTs(dateStr);
  const to = midnightTs(todayStr);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return Math.round((to - from) / DAY_MS);
}

/** 今天的候选池：不看今天的、不看已忽略的、够旧、满足标签条件。 */
export function filterReviewCandidates(
  allMemos: Memo[],
  config: DailyReviewConfig,
  todayStr: string
): Memo[] {
  const archived = new Set(config.archivedFiles ?? []);
  const minAge = Math.max(0, config.minAgeDays ?? 0);
  const includeTags = (config.includeTags ?? [])
    .map(normalizeTag)
    .filter((tag) => tag !== "");
  const excludeTags = (config.excludeTags ?? [])
    .map(normalizeTag)
    .filter((tag) => tag !== "");

  return allMemos.filter((memo) => {
    if (memo.date === todayStr) return false;
    if (archived.has(memo.file)) return false;
    if (ageInDays(memo.date, todayStr) < minAge) return false;
    if (
      includeTags.length > 0 &&
      !includeTags.some((tag) => hasTag(memo, tag))
    ) {
      return false;
    }
    if (excludeTags.some((tag) => hasTag(memo, tag))) return false;
    return true;
  });
}

function readDeck(
  storage: ReviewStorage,
  vaultKey?: string,
  ruleId?: string
): DailyReviewDeck | null {
  try {
    const raw = storage.getItem(deckStorageKey(vaultKey, ruleId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const deck = parsed as Partial<DailyReviewDeck>;
    if (typeof deck.date !== "string") return null;
    const files = (deck.files ?? []).filter(
      (file): file is string => typeof file === "string"
    );
    const reviewedFiles = (deck.reviewedFiles ?? []).filter(
      (file): file is string => typeof file === "string"
    );
    return { date: deck.date, files, reviewedFiles };
  } catch {
    return null;
  }
}

function writeDeck(
  storage: ReviewStorage,
  deck: DailyReviewDeck,
  vaultKey?: string,
  ruleId?: string
): void {
  try {
    storage.setItem(deckStorageKey(vaultKey, ruleId), JSON.stringify(deck));
  } catch {
    // 同 defaultStorage：写不进去也不影响本次会话。
  }
}

/** 当前存储里的抽卡结果（没有就是 null），不产生副作用。 */
export function readDailyDeck(
  storage?: ReviewStorage,
  vaultKey?: string,
  ruleId?: string
): DailyReviewDeck | null {
  return readDeck(resolveStorage(storage), vaultKey, ruleId);
}

function shuffle<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function pickFrom(
  pool: Memo[],
  count: number,
  enableSmartReview: boolean,
  todayStr: string,
  todayMemos: Memo[],
  syncStore?: ReviewSyncStore
): Memo[] {
  if (pool.length === 0 || count <= 0) return [];
  if (enableSmartReview) {
    return pickSmartReview(pool, {
      count,
      todayStr,
      todayMemos,
      ...(syncStore
        ? {
            recentShown: syncStore.getRecentShown(),
            onRecordShown: (files: string[]) => {
              syncStore.recordRecentShown(files);
            },
          }
        : {}),
    });
  }
  return shuffle(pool).slice(0, count);
}

/**
 * 取今天的抽卡结果：同一天内稳定不变（只剔除已经不符合条件的笔记），
 * 跨天或首次访问时重新抽一批。
 */
export function getOrCreateDailyDeck(
  allMemos: Memo[],
  config: DailyReviewConfig,
  todayStr: string,
  enableSmartReview: boolean,
  storage?: ReviewStorage,
  vaultKey?: string,
  ruleId?: string,
  syncStore?: ReviewSyncStore
): DailyReviewDeck {
  const store = resolveStorage(storage);
  // 启动时笔记还没加载完：绝不能把「空牌组」写进存储，否则今天就锁死了。
  if (allMemos.length === 0) {
    return { date: todayStr, files: [], reviewedFiles: [] };
  }

  const candidates = filterReviewCandidates(allMemos, config, todayStr);
  const eligible = new Set(candidates.map((memo) => memo.file));
  const stored = readDeck(store, vaultKey, ruleId);

  if (stored && stored.date === todayStr) {
    const files = stored.files.filter((file) => eligible.has(file));
    const kept = new Set(files);
    const reviewedFiles = stored.reviewedFiles.filter((file) =>
      kept.has(file)
    );
    // 存的是空牌组（或旧卡全部失效）而现在有候选：重抽，别让今天空着。
    if (files.length > 0 || candidates.length === 0) {
      const deck: DailyReviewDeck = { date: todayStr, files, reviewedFiles };
      if (
        files.length !== stored.files.length ||
        reviewedFiles.length !== stored.reviewedFiles.length
      ) {
        writeDeck(store, deck, vaultKey, ruleId);
      }
      return deck;
    }
  }

  const todayMemos = allMemos.filter((memo) => memo.date === todayStr);
  const deck: DailyReviewDeck = {
    date: todayStr,
    files: pickFrom(
      candidates,
      Math.max(0, Math.floor(config.count ?? 0)),
      enableSmartReview,
      todayStr,
      todayMemos,
      syncStore
    ).map((memo) => memo.file),
    reviewedFiles: [],
  };
  writeDeck(store, deck, vaultKey, ruleId);
  return deck;
}

/** 强制换一批：优先抽今天还没出现过的笔记，不够再从旧卡里补。 */
export function rerollDailyDeck(
  allMemos: Memo[],
  config: DailyReviewConfig,
  todayStr: string,
  enableSmartReview: boolean,
  storage?: ReviewStorage,
  vaultKey?: string,
  ruleId?: string,
  syncStore?: ReviewSyncStore
): DailyReviewDeck {
  const store = resolveStorage(storage);
  const candidates = filterReviewCandidates(allMemos, config, todayStr);
  const count = Math.max(0, Math.floor(config.count ?? 0));
  const todayMemos = allMemos.filter((memo) => memo.date === todayStr);
  const stored = readDeck(store, vaultKey, ruleId);
  const current = new Set<string>(
    stored ? [...stored.files, ...stored.reviewedFiles] : []
  );
  const fresh = candidates.filter((memo) => !current.has(memo.file));
  const seen = candidates.filter((memo) => current.has(memo.file));

  let picked = pickFrom(
    fresh,
    count,
    enableSmartReview,
    todayStr,
    todayMemos,
    syncStore
  );
  if (picked.length < count) {
    picked = [
      ...picked,
      ...pickFrom(
        seen,
        count - picked.length,
        enableSmartReview,
        todayStr,
        todayMemos,
        syncStore
      ),
    ];
  }

  const deck: DailyReviewDeck = {
    date: todayStr,
    files: picked.map((memo) => memo.file),
    reviewedFiles: [],
  };
  writeDeck(store, deck, vaultKey, ruleId);
  return deck;
}

/** 标记一张卡已看过；没有今天的抽卡结果时返回 null。 */
export function markCardReviewed(
  file: string,
  todayStr: string,
  storage?: ReviewStorage,
  vaultKey?: string,
  ruleId?: string
): DailyReviewDeck | null {
  const store = resolveStorage(storage);
  const stored = readDeck(store, vaultKey, ruleId);
  if (!stored || stored.date !== todayStr) return null;
  if (!stored.files.includes(file) || stored.reviewedFiles.includes(file)) {
    return stored;
  }
  const deck: DailyReviewDeck = {
    date: stored.date,
    files: [...stored.files],
    reviewedFiles: [...stored.reviewedFiles, file],
  };
  writeDeck(store, deck, vaultKey, ruleId);
  return deck;
}

/** 今天还剩几张没看。 */
export function getRemainingReviewCount(
  allMemos: Memo[],
  config: DailyReviewConfig,
  todayStr: string,
  enableSmartReview: boolean,
  storage?: ReviewStorage,
  vaultKey?: string,
  ruleId?: string,
  syncStore?: ReviewSyncStore
): number {
  const store = resolveStorage(storage);
  const deck = getOrCreateDailyDeck(
    allMemos,
    config,
    todayStr,
    enableSmartReview,
    store,
    vaultKey,
    ruleId,
    syncStore
  );
  const reviewed = new Set(deck.reviewedFiles);
  return deck.files.filter((file) => !reviewed.has(file)).length;
}

/** 某条规则今天还剩几张没看。 */
export function getRuleRemainingCount(
  allMemos: Memo[],
  config: DailyReviewConfig,
  rule: DailyReviewRule,
  todayStr: string,
  enableSmartReview: boolean,
  storage?: ReviewStorage,
  vaultKey?: string,
  syncStore?: ReviewSyncStore
): number {
  return getRemainingReviewCount(
    allMemos,
    reviewConfigForRule(config, rule),
    todayStr,
    enableSmartReview,
    syncStore ? syncStore.asReviewStorage(rule.id) : storage,
    vaultKey,
    rule.id,
    syncStore
  );
}

/** 所有规则今天还剩几张没看（侧栏角标用）。 */
export function getTotalRemainingReviewCount(
  allMemos: Memo[],
  config: DailyReviewConfig,
  todayStr: string,
  enableSmartReview: boolean,
  storage?: ReviewStorage,
  vaultKey?: string,
  syncStore?: ReviewSyncStore
): number {
  return getReviewRules(config).reduce(
    (sum, rule) =>
      sum +
      getRuleRemainingCount(
        allMemos,
        config,
        rule,
        todayStr,
        enableSmartReview,
        storage,
        vaultKey,
        syncStore
      ),
    0
  );
}

/** 「不再回顾」后把卡片从今天的牌组里摘掉。 */
function removeFromDeck(
  file: string,
  todayStr: string,
  storage: ReviewStorage,
  vaultKey?: string,
  ruleId?: string
): DailyReviewDeck | null {
  const stored = readDeck(storage, vaultKey, ruleId);
  if (!stored || stored.date !== todayStr) return null;
  const deck: DailyReviewDeck = {
    date: stored.date,
    files: stored.files.filter((item) => item !== file),
    reviewedFiles: stored.reviewedFiles.filter((item) => item !== file),
  };
  writeDeck(storage, deck, vaultKey, ruleId);
  return deck;
}

/**
 * 「不再回顾」名单只增不改：永远返回新数组，
 * 调用方手里的配置对象不会被悄悄就地改写。
 */
export function withArchivedFile(
  config: DailyReviewConfig,
  file: string
): DailyReviewConfig {
  const archived = config.archivedFiles ?? [];
  const nextArchived = archived.includes(file)
    ? [...archived]
    : [...archived, file];
  return { ...config, archivedFiles: nextArchived };
}

export {
  shouldShowDailyReviewReminder,
  markDailyReviewReminded,
} from "./review-sync";

// ================= 弹窗 UI =================

/** MemoStore 里本模块真正用到的那部分。 */
export interface DailyReviewStore {
  getAll(): Memo[];
  addMemo(content: string, when?: Date): Promise<void>;
  editMemo(memo: Memo, newContent: string): Promise<void>;
  toggleStarred(memo: Memo): Promise<void>;
  notifyChange?(): void;
}

export interface DailyReviewModalDeps {
  app: App;
  store: DailyReviewStore;
  settings: MemoriaSettings;
  saveSettings(): Promise<void> | void;
  onClose?: () => void;
  /** 多库并存时区分各库的牌组；不传就是老 key。 */
  vaultKey?: string;
  /** 追记输入框的发送快捷键，与设置里的 sendHotkey 保持一致。 */
  sendHotkey?: "enter" | "ctrl-enter";
  /** 订阅笔记变化；返回取消订阅函数。 */
  onStoreChange?: (cb: () => void) => () => void;
  /** 渲染完成后补齐内部链接 / 宽表格 / 任务勾选框等增强。 */
  enhanceCardBody?: (bodyEl: HTMLElement, memo: Memo, comp: Component) => void;
  /** 传入后牌组 / 忽略名单 / recentShown 改存库里的 `_review-state.json`。 */
  syncStore?: ReviewSyncStore;
}

function formatAge(days: number): string {
  if (days <= 0) return t("dailyReview.age.today");
  if (days < 7) return t("dailyReview.age.days", { n: days });
  if (days < 30) return t("dailyReview.age.weeks", { n: Math.max(1, Math.round(days / 7)) });
  if (days < 365) return t("dailyReview.age.months", { n: Math.max(1, Math.round(days / 30)) });
  return t("dailyReview.age.years", { n: Math.max(1, Math.round(days / 365)) });
}

function parseTagList(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map(normalizeTag)
    .filter((tag) => tag !== "");
}

/** 剥掉标签后留下的空行/行尾空白收拾干净。 */
function tidy(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function ageOptionLabel(option: number): string {
  if (option === 0) return t("dailyReview.minAgeAny");
  if (option === 365) return t("dailyReview.minAgeYear");
  return `${option}${t("dailyReview.daySuffix")}`;
}

/** 同一时间只允许一个弹窗；再开一次就是关掉旧的再开新的。 */
let activeClose: (() => void) | null = null;

export function openDailyReviewModal(
  deps: DailyReviewModalDeps
): { close: () => void } {
  activeClose?.();

  const { app, store } = deps;
  const settings = deps.settings;
  const storage = defaultStorage();
  const vaultKey = deps.vaultKey;
  const syncStore = deps.syncStore;
  const todayStr = fmtDate(new Date());

  /** 用户设置里的原始配置（可能还没有 rules）。 */
  const rawConfig = (): DailyReviewConfig =>
    settings.dailyReview ?? DEFAULT_DAILY_REVIEW;

  const rules = (): DailyReviewRule[] => getReviewRules(rawConfig());

  const activeRule = (): DailyReviewRule => getActiveReviewRule(rawConfig());

  const ruleId = (): string => activeRule().id;

  /** 当前激活规则实际用来抽卡的配置：规则字段 + 本地与同步的忽略名单并集。 */
  const config = (): DailyReviewConfig => {
    const scoped = reviewConfigForRule(rawConfig(), activeRule());
    if (!syncStore) return scoped;
    return {
      ...scoped,
      archivedFiles: [
        ...new Set([
          ...(scoped.archivedFiles ?? []),
          ...syncStore.getArchivedFiles(),
        ]),
      ],
    };
  };

  const storageFor = (id: string): ReviewStorage =>
    syncStore ? syncStore.asReviewStorage(id) : storage;

  const ruleLabel = (rule: DailyReviewRule): string =>
    rule.name.trim() || t("dailyReview.defaultRuleName");

  let deck = getOrCreateDailyDeck(
    store.getAll(),
    config(),
    todayStr,
    settings.enableSmartReview,
    storageFor(ruleId()),
    vaultKey,
    ruleId(),
    syncStore
  );
  let index = 0;
  let doneDismissed = false;
  let settingsOpen = false;
  let replyOpen = false;
  let tagEditorOpen = false;
  let replyDraft = "";
  let tagDraft = "";
  let draftTags: string[] = [];
  let pendingCount = config().count;
  let pendingAge = config().minAgeDays;
  let settingsTouched = false;
  let closed = false;
  let busy = false;
  let stageComponent: Component | null = null;
  let renderSeq = 0;
  let unsubscribe: (() => void) | undefined;

  const backdrop = activeDocument.createElement("div");
  backdrop.addClass("memoria-modal-backdrop", "memoria-review-modal-backdrop");
  const modal = backdrop.createDiv({
    cls: "memoria-modal memoria-review-modal",
  });
  modal.tabIndex = -1;

  // ---- 头部 ----
  const head = modal.createDiv({ cls: "memoria-review-head" });
  const title = head.createDiv({ cls: "memoria-review-title" });
  setIcon(title.createSpan({ cls: "memoria-review-title-icon" }), "book-open-check");
  title.createSpan({ text: t("dailyReview.title") });
  const counter = head.createSpan({ cls: "memoria-review-counter" });
  const headActions = head.createDiv({ cls: "memoria-review-head-actions" });
  const rerollBtn = headActions.createEl("button", {
    cls: "memoria-icon-btn memoria-review-icon-btn",
    attr: { type: "button", "aria-label": t("dailyReview.reroll") },
  });
  setIcon(rerollBtn, "shuffle");
  const settingsBtn = headActions.createEl("button", {
    cls: "memoria-icon-btn memoria-review-icon-btn",
    attr: { type: "button", "aria-label": t("dailyReview.settings") },
  });
  setIcon(settingsBtn, "sliders-horizontal");
  const closeBtn = headActions.createEl("button", {
    cls: "memoria-icon-btn memoria-review-icon-btn",
    attr: { type: "button", "aria-label": t("dailyReview.close") },
  });
  setIcon(closeBtn, "x");
  const progress = modal.createDiv({ cls: "memoria-review-progress" });
  const progressFill = progress.createDiv({ cls: "memoria-review-progress-fill" });
  const rulesBar = modal.createDiv({ cls: "memoria-review-rules" });

  const settingsPanel = modal.createDiv({ cls: "memoria-review-settings" });
  const stage = modal.createDiv({ cls: "memoria-review-stage" });
  const panels = modal.createDiv({ cls: "memoria-review-panels" });
  const actions = modal.createDiv({ cls: "memoria-dr-actions" });

  const currentMemo = (): Memo | null => {
    const file = deck.files[index];
    if (!file) return null;
    return store.getAll().find((memo) => memo.file === file) ?? null;
  };

  const editableTags = (memo: Memo | null): string[] =>
    (memo?.tags ?? []).filter((tag) => !RESERVED_TAGS.has(tag));

  const isAllReviewed = (): boolean =>
    deck.files.length > 0 &&
    deck.files.every((file) => deck.reviewedFiles.includes(file));

  const shouldShowDone = (): boolean =>
    deck.files.length === 0 || (isAllReviewed() && !doneDismissed);

  const reportError = (error: unknown): void => {
    console.error("[Mote] Daily review action failed:", error);
    new Notice(
      t("notice.actionFailed", {
        msg: error instanceof Error ? error.message : String(error),
      })
    );
  };

  const syncDeck = (): void => {
    deck = getOrCreateDailyDeck(
      store.getAll(),
      config(),
      todayStr,
      settings.enableSmartReview,
      storageFor(ruleId()),
      vaultKey,
      ruleId(),
      syncStore
    );
    if (index > deck.files.length - 1) index = Math.max(0, deck.files.length - 1);
  };

  const resetPanels = (): void => {
    replyOpen = false;
    tagEditorOpen = false;
    replyDraft = "";
    tagDraft = "";
    draftTags = [];
  };

  const goPrev = (): void => {
    if (deck.files.length === 0) return;
    if (shouldShowDone()) {
      doneDismissed = true;
      index = deck.files.length - 1;
      resetPanels();
      render();
      return;
    }
    if (index === 0) return;
    index--;
    resetPanels();
    render();
  };

  const goNext = (): void => {
    const file = deck.files[index];
    if (!file) return;
    const updated = markCardReviewed(
      file,
      todayStr,
      storageFor(ruleId()),
      vaultKey,
      ruleId()
    );
    if (updated) deck = updated;
    resetPanels();
    if (index < deck.files.length - 1) {
      index++;
    } else {
      doneDismissed = false;
    }
    render();
  };

  const doReroll = (): void => {
    deck = rerollDailyDeck(
      store.getAll(),
      config(),
      todayStr,
      settings.enableSmartReview,
      storageFor(ruleId()),
      vaultKey,
      ruleId(),
      syncStore
    );
    index = 0;
    doneDismissed = false;
    resetPanels();
    render();
  };

  const toggleStar = async (): Promise<void> => {
    if (busy) return;
    const memo = currentMemo();
    if (!memo) return;
    busy = true;
    try {
      await store.toggleStarred(memo);
    } catch (error) {
      reportError(error);
    } finally {
      busy = false;
      render();
    }
  };

  const archiveCurrent = async (): Promise<void> => {
    if (busy) return;
    const memo = currentMemo();
    if (!memo) return;
    busy = true;
    try {
      settings.dailyReview = withArchivedFile(rawConfig(), memo.file);
      syncStore?.addArchivedFile(memo.file);
      try {
        await deps.saveSettings();
      } catch (error) {
        reportError(error);
      }
      const updated = removeFromDeck(
        memo.file,
        todayStr,
        storageFor(ruleId()),
        vaultKey,
        ruleId()
      );
      if (updated) deck = updated;
      if (index > deck.files.length - 1) index = Math.max(0, deck.files.length - 1);
      doneDismissed = false;
      resetPanels();
      store.notifyChange?.();
      new Notice(t("dailyReview.archived"));
    } finally {
      busy = false;
      render();
    }
  };

  const submitReply = async (): Promise<void> => {
    if (busy) return;
    const memo = currentMemo();
    const text = replyDraft.trim();
    if (!memo || !text) return;
    busy = true;
    const link = `[[${memo.file.replace(/\.md$/, "")}|↗]]`;
    try {
      await store.addMemo(`${link}\n\n${text}`);
      new Notice(t("dailyReview.replySaved"));
      replyDraft = "";
      replyOpen = false;
    } catch (error) {
      reportError(error);
    } finally {
      busy = false;
      render();
    }
  };

  /** 只动被增删的那几个标签，其余正文一个字都不碰。返回是否真的写入了。 */
  const commitTags = async (): Promise<boolean> => {
    const memo = currentMemo();
    if (!memo) return false;
    const current = editableTags(memo);
    const added = draftTags.filter((tag) => !current.includes(tag));
    const removed = current.filter((tag) => !draftTags.includes(tag));
    let next = memo.content;
    for (const tag of removed) next = removeTagInContent(next, tag, false);
    for (const tag of added) next = addTagToContent(next, tag);
    if (next === memo.content) return false;
    try {
      await store.editMemo(memo, next);
      return true;
    } catch (error) {
      reportError(error);
      return false;
    }
  };

  /** 写不进去（或被拒绝清空）时，把草稿标签还原成笔记上真实的样子。 */
  const rollbackTags = (): void => {
    draftTags = editableTags(currentMemo());
  };

  const addDraftTag = async (raw: string): Promise<void> => {
    if (busy) return;
    const tag = normalizeTag(raw);
    if (!tag) return;
    if (RESERVED_TAGS.has(tag)) {
      new Notice(t("tags.reservedForbidden", { tag }));
      return;
    }
    if (!TAG_NAME_RE.test(tag) || NUMERIC_TAG_RE.test(tag)) {
      new Notice(t("tags.invalidName"));
      return;
    }
    if (draftTags.includes(tag)) {
      tagDraft = "";
      return;
    }
    busy = true;
    draftTags = [...draftTags, tag];
    tagDraft = "";
    try {
      if (!(await commitTags())) rollbackTags();
    } finally {
      busy = false;
      render();
    }
  };

  const removeDraftTag = async (tag: string): Promise<void> => {
    if (busy) return;
    busy = true;
    draftTags = draftTags.filter((item) => item !== tag);
    try {
      if (!(await commitTags())) rollbackTags();
    } finally {
      busy = false;
      render();
    }
  };

  /** 写回规则列表并切到指定规则，然后重新抽牌。 */
  const persistRules = async (
    nextRules: DailyReviewRule[],
    nextActiveId: string
  ): Promise<void> => {
    settings.dailyReview = withReviewRules(rawConfig(), nextRules, nextActiveId);
    settingsTouched = false;
    try {
      await deps.saveSettings();
    } catch (error) {
      reportError(error);
    }
    store.notifyChange?.();
    settingsOpen = false;
    index = 0;
    doneDismissed = false;
    resetPanels();
    syncDeck();
    render();
  };

  const applySettings = async (): Promise<void> => {
    const active = activeRule();
    const nextRules = rules().map((rule) =>
      rule.id === active.id
        ? {
            ...rule,
            name: nameInput.value.trim(),
            count: pendingCount,
            minAgeDays: pendingAge,
            includeTags: parseTagList(includeInput.value),
            excludeTags: parseTagList(excludeInput.value),
          }
        : rule
    );
    await persistRules(nextRules, active.id);
    doReroll();
  };

  const addRule = (): void => {
    const current = rules();
    const id = `rule-${Date.now().toString(36)}-${Math.random()
      .toString(36)
      .slice(2, 6)}`;
    const next: DailyReviewRule = {
      id,
      name: t("dailyReview.newRuleDefaultName", { n: current.length + 1 }),
      count: pendingCount,
      minAgeDays: pendingAge,
      includeTags: [],
      excludeTags: [],
    };
    void persistRules([...current, next], id);
  };

  /** 至少保留一条规则；删掉的规则自己的牌组留在同步状态里，不影响其它规则。 */
  const deleteRule = (): void => {
    const current = rules();
    if (current.length <= 1) return;
    const active = activeRule();
    const rest = current.filter((rule) => rule.id !== active.id);
    void persistRules(rest, rest[0].id);
  };

  const switchRule = (nextId: string): void => {
    if (nextId === ruleId()) return;
    settings.dailyReview = withReviewRules(rawConfig(), rules(), nextId);
    settingsTouched = false;
    try {
      void Promise.resolve(deps.saveSettings()).catch(reportError);
    } catch (error) {
      reportError(error);
    }
    index = 0;
    doneDismissed = false;
    resetPanels();
    syncDeck();
    render();
  };

  // ---- 设置面板 ----
  const nameRow = settingsPanel.createDiv({ cls: "memoria-review-setting-row" });
  nameRow.createSpan({ cls: "memoria-review-setting-label", text: t("dailyReview.ruleName") });
  const nameInput = nameRow.createEl("input", {
    cls: "memoria-dr-input",
    attr: {
      type: "text",
      placeholder: t("dailyReview.ruleNamePlaceholder"),
      "aria-label": t("dailyReview.ruleName"),
    },
  });
  const countRow = settingsPanel.createDiv({ cls: "memoria-review-setting-row" });
  countRow.createSpan({ cls: "memoria-review-setting-label", text: t("dailyReview.count") });
  const countSelect = countRow.createDiv({ cls: "memoria-review-segmented" });
  const ageRow = settingsPanel.createDiv({ cls: "memoria-review-setting-row" });
  ageRow.createSpan({ cls: "memoria-review-setting-label", text: t("dailyReview.minAge") });
  const ageSelect = ageRow.createDiv({ cls: "memoria-review-segmented" });
  const includeRow = settingsPanel.createDiv({ cls: "memoria-review-setting-row" });
  includeRow.createSpan({ cls: "memoria-review-setting-label", text: t("dailyReview.includeTags") });
  const includeInput = includeRow.createEl("input", {
    cls: "memoria-dr-input",
    attr: {
      type: "text",
      placeholder: t("dailyReview.tagsPlaceholder"),
      "aria-label": t("dailyReview.includeTags"),
    },
  });
  const excludeRow = settingsPanel.createDiv({ cls: "memoria-review-setting-row" });
  excludeRow.createSpan({ cls: "memoria-review-setting-label", text: t("dailyReview.excludeTags") });
  const excludeInput = excludeRow.createEl("input", {
    cls: "memoria-dr-input",
    attr: {
      type: "text",
      placeholder: t("dailyReview.tagsPlaceholder"),
      "aria-label": t("dailyReview.excludeTags"),
    },
  });
  const ruleActionsRow = settingsPanel.createDiv({
    cls: "memoria-review-setting-row memoria-review-rule-actions",
  });
  const addRuleBtn = ruleActionsRow.createEl("button", {
    cls: "memoria-review-secondary-btn",
    text: t("dailyReview.addRule"),
    attr: { type: "button" },
  });
  const deleteRuleBtn = ruleActionsRow.createEl("button", {
    cls: "memoria-review-secondary-btn",
    text: t("dailyReview.deleteRule"),
    attr: { type: "button" },
  });
  const applyBtn = settingsPanel.createEl("button", {
    cls: "memoria-review-apply",
    text: t("dailyReview.apply"),
    attr: { type: "button" },
  });

  const buildSegmented = (
    host: HTMLElement,
    options: number[],
    selected: number,
    label: (option: number) => string,
    onPick: (value: number) => void
  ): void => {
    host.empty();
    for (const option of options) {
      const btn = host.createEl("button", {
        cls: `memoria-review-segment${option === selected ? " is-active" : ""}`,
        text: label(option),
        attr: { type: "button" },
      });
      btn.addEventListener("click", () => onPick(option));
    }
  };

  const renderSettingsPanel = (): void => {
    settingsPanel.toggleClass("is-open", settingsOpen);
    settingsBtn.toggleClass("is-active", settingsOpen);
    if (!settingsOpen) return;
    const current = config();
    if (!settingsTouched) {
      pendingCount = current.count;
      pendingAge = current.minAgeDays;
    }
    buildSegmented(countSelect, COUNT_OPTIONS, pendingCount, String, (value) => {
      pendingCount = value;
      settingsTouched = true;
      renderSettingsPanel();
    });
    buildSegmented(ageSelect, MIN_AGE_OPTIONS, pendingAge, ageOptionLabel, (value) => {
      pendingAge = value;
      settingsTouched = true;
      renderSettingsPanel();
    });
    if (!settingsTouched) {
      nameInput.value = activeRule().name;
      includeInput.value = (current.includeTags ?? []).join(", ");
      excludeInput.value = (current.excludeTags ?? []).join(", ");
    }
    deleteRuleBtn.disabled = rules().length <= 1;
  };

  // ---- 规则切换条 ----
  /** 只有一条规则时不占位置；多条时每条规则一键切换，并显示各自还剩几张。 */
  const renderRulesBar = (): void => {
    rulesBar.empty();
    const list = rules();
    rulesBar.style.display = list.length > 1 ? "" : "none";
    if (list.length <= 1) return;
    const activeId = ruleId();
    for (const rule of list) {
      const btn = rulesBar.createEl("button", {
        cls: `memoria-review-rule${rule.id === activeId ? " is-active" : ""}`,
        attr: { type: "button" },
      });
      btn.createSpan({ cls: "memoria-review-rule-name", text: ruleLabel(rule) });
      btn.createSpan({
        cls: "memoria-review-rule-count",
        text: String(
          getRuleRemainingCount(
            store.getAll(),
            config(),
            rule,
            todayStr,
            settings.enableSmartReview,
            storage,
            vaultKey,
            syncStore
          )
        ),
      });
      btn.addEventListener("click", () => switchRule(rule.id));
    }
  };

  // ---- 卡片舞台 ----
  /** 每张卡一个全新的 Component：旧的要先卸载，否则子组件和事件会越积越多。 */
  const resetStageComponent = (): Component => {
    renderSeq++;
    stageComponent?.unload();
    stageComponent = new Component();
    stageComponent.load();
    return stageComponent;
  };

  const renderStage = (): void => {
    stage.empty();
    const comp = resetStageComponent();
    const seq = renderSeq;
    const memo = currentMemo();
    if (!memo) {
      stage.createDiv({
        cls: "memoria-review-empty",
        text: t("dailyReview.empty"),
      });
      return;
    }

    const meta = stage.createDiv({ cls: "memoria-review-card-meta" });
    meta.createSpan({
      cls: "memoria-review-card-datetime",
      text: `${memo.date} ${memo.time}`,
    });
    meta.createSpan({
      cls: "memoria-review-age-badge",
      text: formatAge(ageInDays(memo.date, todayStr)),
    });
    if (memo.isPinned) {
      const pin = meta.createSpan({ cls: "memoria-card-pin" });
      setIcon(pin, "pin");
      pin.setAttr("aria-label", t("card.pinnedMark"));
    }
    if (memo.isStarred) {
      const star = meta.createSpan({ cls: "memoria-card-star" });
      setIcon(star, "star");
      star.setAttr("aria-label", t("card.starredMark"));
    }

    const tags = editableTags(memo);
    if (tags.length > 0) {
      const tagRow = stage.createDiv({ cls: "memoria-review-card-tags" });
      for (const tag of tags) {
        tagRow.createSpan({ cls: "memoria-tag-pill", text: `#${tag}` });
      }
    }

    const { text: textNoTags } = stripMemoTags(memo.content);
    const { text: bodyText, images } = extractImages(
      app,
      tidy(textNoTags),
      memo.file
    );
    if (bodyText.trim()) {
      const body = stage.createDiv({
        cls: "memoria-review-card-body memoria-card-body",
      });
      void MarkdownRenderer.render(app, bodyText, body, memo.file, comp)
        .then(() => {
          if (closed || seq !== renderSeq) return;
          deps.enhanceCardBody?.(body, memo, comp);
        })
        .catch((error: unknown) => {
          console.error("[Mote] Failed to render review markdown:", error);
        });
    }
    if (images.length > 0) {
      renderImageGrid(stage, images, (idx) => openLightbox(images, idx));
    }
  };

  /** 空牌组 / 全部看完：居中给一个明确的下一步，不再占着底部操作栏。 */
  const renderDoneStage = (): void => {
    stage.empty();
    resetStageComponent();
    const empty = deck.files.length === 0;
    const box = stage.createDiv({ cls: "memoria-review-done" });
    const icon = box.createSpan({ cls: "memoria-review-done-icon" });
    setIcon(icon, empty ? "filter" : "check-circle-2");
    box.createDiv({
      cls: "memoria-review-done-text",
      text: empty ? t("dailyReview.empty") : t("dailyReview.done"),
    });

    if (empty) {
      const openSettings = box.createEl("button", {
        cls: "memoria-review-primary-btn",
        attr: { type: "button" },
      });
      setIcon(openSettings.createSpan(), "sliders-horizontal");
      openSettings.createSpan({ text: t("dailyReview.openSettings") });
      openSettings.addEventListener("click", () => {
        settingsOpen = true;
        settingsTouched = false;
        render();
      });
    } else {
      box.createDiv({
        cls: "memoria-review-done-sub",
        text: t("dailyReview.doneCount", { n: deck.files.length }),
      });
      const again = box.createEl("button", {
        cls: "memoria-review-primary-btn",
        attr: { type: "button" },
      });
      setIcon(again.createSpan(), "shuffle");
      again.createSpan({ text: t("dailyReview.again") });
      again.addEventListener("click", doReroll);

      const reviewAgain = box.createEl("button", {
        cls: "memoria-review-secondary-btn",
        attr: { type: "button" },
      });
      setIcon(reviewAgain.createSpan(), "rotate-ccw");
      reviewAgain.createSpan({ text: t("dailyReview.reviewAgain") });
      reviewAgain.addEventListener("click", () => {
        doneDismissed = true;
        index = 0;
        resetPanels();
        render();
      });
    }

    const close = box.createEl("button", {
      cls: "memoria-review-ghost-btn",
      text: t("dailyReview.close"),
      attr: { type: "button" },
    });
    close.addEventListener("click", closeModal);
  };

  // ---- 追记 / 改标签 面板 ----
  const renderPanels = (): void => {
    panels.empty();
    const memo = currentMemo();
    if (!memo) return;

    if (replyOpen) {
      const box = panels.createDiv({ cls: "memoria-review-reply" });
      const ta = box.createEl("textarea", {
        cls: "memoria-review-textarea",
        attr: {
          placeholder: t("dailyReview.replyPlaceholder"),
          "aria-label": t("dailyReview.reply"),
        },
      });
      ta.value = replyDraft;
      ta.addEventListener("input", () => {
        replyDraft = ta.value;
      });
      const row = box.createDiv({ cls: "memoria-review-reply-actions" });
      const send = row.createEl("button", {
        cls: "memoria-review-primary-btn",
        text: t("dailyReview.replySend"),
        attr: { type: "button" },
      });
      send.addEventListener("click", () => {
        void submitReply();
      });
      window.setTimeout(() => ta.focus(), 20);
    }

    if (tagEditorOpen) {
      const box = panels.createDiv({ cls: "memoria-review-tag-editor" });
      const chips = box.createDiv({ cls: "memoria-review-tag-chips" });
      for (const tag of draftTags) {
        const chip = chips.createEl("button", {
          cls: "memoria-review-tag-chip",
          attr: { type: "button", "aria-label": t("dailyReview.removeTag", { tag }) },
        });
        chip.createSpan({ text: `#${tag}` });
        const remove = chip.createSpan({ cls: "memoria-review-tag-remove" });
        setIcon(remove, "x");
        chip.addEventListener("click", () => {
          void removeDraftTag(tag);
        });
      }
      const input = box.createEl("input", {
        cls: "memoria-dr-input",
        attr: {
          type: "text",
          placeholder: t("dailyReview.addTag"),
          "aria-label": t("dailyReview.addTag"),
        },
      });
      input.value = tagDraft;
      input.addEventListener("input", () => {
        tagDraft = input.value;
      });
      input.addEventListener("keydown", (evt: KeyboardEvent) => {
        if (evt.isComposing) return;
        if (evt.key === "Enter") {
          evt.preventDefault();
          void addDraftTag(input.value);
        }
      });
    }
  };

  // ---- 底部操作栏 ----
  const renderActions = (): void => {
    actions.empty();
    if (shouldShowDone()) return;

    const memo = currentMemo();
    const nav = actions.createDiv({ cls: "memoria-review-nav" });
    const prevBtn = nav.createEl("button", {
      cls: "memoria-icon-btn memoria-review-icon-btn",
      attr: { type: "button", "aria-label": t("dailyReview.prev") },
    });
    setIcon(prevBtn, "chevron-left");
    prevBtn.disabled = index === 0;
    prevBtn.addEventListener("click", goPrev);
    const last = index === deck.files.length - 1;
    const nextBtn = nav.createEl("button", {
      cls: "memoria-icon-btn memoria-review-icon-btn",
      attr: {
        type: "button",
        "aria-label": last ? t("dailyReview.finish") : t("dailyReview.next"),
      },
    });
    setIcon(nextBtn, last ? "check" : "chevron-right");
    nextBtn.addEventListener("click", goNext);

    const micro = actions.createDiv({ cls: "memoria-review-micro" });
    const replyBtn = micro.createEl("button", {
      cls: `memoria-review-micro-btn${replyOpen ? " is-active" : ""}`,
      attr: { type: "button", "aria-label": t("dailyReview.reply") },
    });
    setIcon(replyBtn.createSpan(), "message-square-plus");
    replyBtn.createSpan({ text: t("dailyReview.reply") });
    replyBtn.addEventListener("click", () => {
      replyOpen = !replyOpen;
      if (replyOpen) tagEditorOpen = false;
      render();
    });

    const tagBtn = micro.createEl("button", {
      cls: `memoria-review-micro-btn${tagEditorOpen ? " is-active" : ""}`,
      attr: { type: "button", "aria-label": t("dailyReview.editTags") },
    });
    setIcon(tagBtn.createSpan(), "tag");
    tagBtn.createSpan({ text: t("dailyReview.editTags") });
    tagBtn.addEventListener("click", () => {
      tagEditorOpen = !tagEditorOpen;
      if (tagEditorOpen) {
        replyOpen = false;
        draftTags = editableTags(currentMemo());
        tagDraft = "";
      }
      render();
    });

    const starBtn = micro.createEl("button", {
      cls: `memoria-review-micro-btn${memo?.isStarred ? " is-active" : ""}`,
      attr: {
        type: "button",
        "aria-label": memo?.isStarred
          ? t("dailyReview.unstar")
          : t("dailyReview.star"),
      },
    });
    setIcon(starBtn.createSpan(), "star");
    starBtn.createSpan({
      text: memo?.isStarred ? t("dailyReview.unstar") : t("dailyReview.star"),
    });
    starBtn.addEventListener("click", () => {
      void toggleStar();
    });

    const archiveBtn = micro.createEl("button", {
      cls: "memoria-review-micro-btn is-danger",
      attr: { type: "button", "aria-label": t("dailyReview.archive") },
    });
    setIcon(archiveBtn.createSpan(), "archive-x");
    archiveBtn.createSpan({ text: t("dailyReview.archive") });
    archiveBtn.addEventListener("click", () => {
      void archiveCurrent();
    });
  };

  const renderChrome = (): void => {
    const total = deck.files.length;
    const shown = shouldShowDone() ? total : Math.min(index + 1, total);
    counter.setText(`${shown} / ${total}`);
    const pct = total === 0 ? 0 : Math.round((shown / total) * 100);
    progressFill.style.width = `${pct}%`;
  };

  function render(): void {
    renderChrome();
    renderSettingsPanel();
    renderRulesBar();
    if (shouldShowDone()) {
      panels.empty();
      renderDoneStage();
    } else {
      renderStage();
      renderPanels();
    }
    renderActions();
  }

  function closeModal(): void {
    if (closed) return;
    closed = true;
    activeDocument.removeEventListener("keydown", onKeyDown, true);
    unsubscribe?.();
    unsubscribe = undefined;
    renderSeq++;
    stageComponent?.unload();
    stageComponent = null;
    backdrop.remove();
    if (activeClose === closeModal) activeClose = null;
    deps.onClose?.();
  }

  function onKeyDown(evt: KeyboardEvent): void {
    if (
      evt.isComposing ||
      (evt as KeyboardEvent & { keyCode?: number }).keyCode === 229
    ) {
      return;
    }
    const target = evt.target as HTMLElement | null;
    const inField =
      typeof target?.closest === "function" &&
      Boolean(target.closest("input, textarea, select"));

    if (evt.key === "Escape") {
      evt.preventDefault();
      evt.stopPropagation();
      if (replyOpen || tagEditorOpen || settingsOpen) {
        replyOpen = false;
        tagEditorOpen = false;
        settingsOpen = false;
        render();
        return;
      }
      closeModal();
      return;
    }

    if (inField) {
      const inReply =
        typeof target?.closest === "function" &&
        Boolean(target.closest(".memoria-review-reply"));
      if (inReply && evt.key === "Enter") {
        const wantsSend =
          deps.sendHotkey === "enter"
            ? !evt.shiftKey && !evt.ctrlKey && !evt.metaKey
            : evt.ctrlKey || evt.metaKey;
        if (wantsSend) {
          evt.preventDefault();
          evt.stopPropagation();
          void submitReply();
        }
      }
      return;
    }

    if (evt.ctrlKey || evt.metaKey || evt.altKey) return;
    // 已经看完了：别让方向键 / 空格 / s 再悄悄翻页或收藏。
    if (shouldShowDone()) return;

    const onButton =
      typeof target?.closest === "function" && Boolean(target.closest("button"));
    // 焦点停在按钮上时空格/回车交给按钮自己处理，避免翻两页。
    if (onButton && (evt.key === " " || evt.key === "Enter")) return;

    switch (evt.key) {
      case "ArrowLeft":
      case "k":
        goPrev();
        break;
      case "ArrowRight":
      case "j":
      case " ":
        goNext();
        break;
      case "s":
        void toggleStar();
        break;
      default:
        return;
    }
    evt.preventDefault();
    evt.stopPropagation();
  }

  settingsBtn.addEventListener("click", () => {
    settingsOpen = !settingsOpen;
    settingsTouched = false;
    renderSettingsPanel();
  });
  rerollBtn.addEventListener("click", doReroll);
  closeBtn.addEventListener("click", closeModal);
  applyBtn.addEventListener("click", () => {
    void applySettings();
  });
  addRuleBtn.addEventListener("click", addRule);
  deleteRuleBtn.addEventListener("click", deleteRule);

  let backdropMouseDown = false;
  backdrop.addEventListener("mousedown", (evt: MouseEvent) => {
    backdropMouseDown = evt.target === backdrop;
  });
  backdrop.addEventListener("mouseup", (evt: MouseEvent) => {
    const shouldClose = backdropMouseDown && evt.target === backdrop;
    backdropMouseDown = false;
    if (shouldClose) closeModal();
  });

  unsubscribe = deps.onStoreChange?.(() => {
    if (closed) return;
    syncDeck();
    render();
  });

  activeDocument.body.appendChild(backdrop);
  activeDocument.addEventListener("keydown", onKeyDown, true);
  activeClose = closeModal;
  syncDeck();
  render();
  modal.focus();

  return { close: closeModal };
}
