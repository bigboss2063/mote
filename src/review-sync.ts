// ================= 回顾状态跨设备同步 =================
// 抽卡结果、已回顾进度、「不再回顾」名单、智能回顾的 recentShown、提醒日期
// 全部写进 `<folder>/_review-state.json`：`_` 开头的文件本来就被 MemoStore 和
// ConnectionIndex 跳过，所以跟着 Obsidian Sync / iCloud / Git 走也不会污染笔记流。
//
// 合并原则：任何一端都不能因为同步丢掉对方的进度 —— 忽略名单取并集，
// 同一天的牌组按 updatedAt 取文件顺序、已回顾取并集，日期以较新的为准。

import { normalizePath } from "obsidian";
import { DEFAULT_REVIEW_RULE_ID } from "./types";
import { RECENT_SHOWN_KEY } from "./smart-review";
import type { ReviewStorage } from "./daily-review";

/** 同步文件名（相对 memo 目录）。 */
export const REVIEW_STATE_FILE = "_review-state.json";
/** 老版本 localStorage 里的牌组 key。 */
export const DECK_STORAGE_KEY = "mote:daily-review:v1";
/** recentShown 最多保留多少条（新的在前）。 */
export const RECENT_SHOWN_LIMIT = 60;

export interface SyncedDeckEntry {
  /** yyyy-MM-dd */
  date: string;
  files: string[];
  reviewedFiles: string[];
  updatedAt: number;
}

export interface ReviewSyncState {
  version: 1;
  /** ruleId -> 当天的牌组 */
  decks: Record<string, SyncedDeckEntry>;
  /** 点过「不再回顾」的笔记路径 */
  archivedFiles: string[];
  /** 智能回顾最近展示过的路径（新的在前） */
  recentShown: string[];
  /** 上次弹启动提醒的日期 yyyy-MM-dd */
  lastRemindedDate: string | null;
  updatedAt: number;
}

export function emptyReviewState(): ReviewSyncState {
  return {
    version: 1,
    decks: {},
    archivedFiles: [],
    recentShown: [],
    lastRemindedDate: null,
    updatedAt: 0,
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}

function timestamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizeDeck(raw: unknown): SyncedDeckEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const src = raw as Partial<SyncedDeckEntry>;
  if (typeof src.date !== "string" || src.date === "") return null;
  const files = stringList(src.files);
  const kept = new Set(files);
  return {
    date: src.date,
    files,
    reviewedFiles: dedupe(stringList(src.reviewedFiles)).filter((file) =>
      kept.has(file)
    ),
    updatedAt: timestamp(src.updatedAt),
  };
}

/** 任何来源（磁盘 / 内存 / 老数据）读到的状态都先过这一遍。 */
export function normalizeReviewState(raw: unknown): ReviewSyncState {
  const state = emptyReviewState();
  if (typeof raw !== "object" || raw === null) return state;
  const src = raw as Partial<ReviewSyncState>;
  if (typeof src.decks === "object" && src.decks !== null) {
    for (const [ruleId, entry] of Object.entries(src.decks)) {
      const deck = normalizeDeck(entry);
      if (deck) state.decks[ruleId] = deck;
    }
  }
  state.archivedFiles = dedupe(stringList(src.archivedFiles));
  state.recentShown = dedupe(stringList(src.recentShown)).slice(
    0,
    RECENT_SHOWN_LIMIT
  );
  state.lastRemindedDate =
    typeof src.lastRemindedDate === "string" && src.lastRemindedDate !== ""
      ? src.lastRemindedDate
      : null;
  state.updatedAt = timestamp(src.updatedAt);
  return state;
}

function laterDate(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a >= b ? a : b;
}

function mergeDecks(
  local: SyncedDeckEntry | undefined,
  remote: SyncedDeckEntry | undefined
): SyncedDeckEntry | undefined {
  if (!local) return remote;
  if (!remote) return local;
  // 跨天：以日期较新的一副牌为准，旧牌不再复活。
  if (local.date !== remote.date) return local.date > remote.date ? local : remote;

  const base = local.updatedAt >= remote.updatedAt ? local : remote;
  const other = base === local ? remote : local;
  // 文件顺序只认较新的那一副：换一批 / 「不再回顾」摘掉的卡不能被旧牌复活。
  const files = [...base.files];
  const kept = new Set(files);
  return {
    date: base.date,
    files,
    reviewedFiles: dedupe([...base.reviewedFiles, ...other.reviewedFiles]).filter(
      (file) => kept.has(file)
    ),
    updatedAt: Math.max(local.updatedAt, remote.updatedAt),
  };
}

/**
 * 合并两台设备的状态：忽略名单与已回顾进度只增不减，
 * 牌组日期以较新的为准；同一天的文件顺序只认 updatedAt 较大的一副，
 * 已回顾取两边的并集（且必须还在这副牌里）。
 */
export function mergeReviewStates(
  local: ReviewSyncState,
  remote: ReviewSyncState
): ReviewSyncState {
  const a = normalizeReviewState(local);
  const b = normalizeReviewState(remote);
  const decks: Record<string, SyncedDeckEntry> = {};
  for (const ruleId of new Set([
    ...Object.keys(a.decks),
    ...Object.keys(b.decks),
  ])) {
    const merged = mergeDecks(a.decks[ruleId], b.decks[ruleId]);
    if (merged) decks[ruleId] = merged;
  }
  return {
    version: 1,
    decks,
    archivedFiles: dedupe([...a.archivedFiles, ...b.archivedFiles]),
    recentShown: dedupe([...a.recentShown, ...b.recentShown]).slice(
      0,
      RECENT_SHOWN_LIMIT
    ),
    lastRemindedDate: laterDate(a.lastRemindedDate, b.lastRemindedDate),
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
  };
}

/** 只比语义内容（不看 updatedAt、也不看 decks 的键顺序）。 */
function canonical(state: ReviewSyncState): string {
  const normalized = normalizeReviewState(state);
  return JSON.stringify({
    decks: Object.keys(normalized.decks)
      .sort()
      .map((ruleId) => [ruleId, normalized.decks[ruleId]]),
    archivedFiles: normalized.archivedFiles,
    recentShown: normalized.recentShown,
    lastRemindedDate: normalized.lastRemindedDate,
  });
}

function sameContent(a: ReviewSyncState, b: ReviewSyncState): boolean {
  return canonical(a) === canonical(b);
}

export function reviewStatePath(folder: string): string {
  const base = normalizePath(folder ?? "").replace(/^\/+|\/+$/g, "");
  return base ? normalizePath(`${base}/${REVIEW_STATE_FILE}`) : REVIEW_STATE_FILE;
}

export interface ReviewSyncStoreOptions {
  /** 读 `<folder>/_review-state.json`；文件不存在返回 null。 */
  readFile: () => Promise<string | null>;
  /** 写 `<folder>/_review-state.json`。 */
  writeFile: (data: string) => Promise<void>;
  /** 迁移老版本 localStorage 时用的存储；不传就退回 window.localStorage。 */
  fallbackStorage?: ReviewStorage;
  /** 变更后多久落盘（毫秒）。 */
  flushDelayMs?: number;
}

interface LegacyData {
  deck: SyncedDeckEntry | null;
  recentShown: string[];
}

function legacyDeckKey(vaultKey?: string): string {
  return vaultKey ? `${DECK_STORAGE_KEY}:${vaultKey}` : DECK_STORAGE_KEY;
}

function resolveLegacyStorage(
  fallback?: ReviewStorage
): ReviewStorage | null {
  if (fallback) return fallback;
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return {
      getItem: (key) => window.localStorage.getItem(key),
      setItem: (key, value) => {
        window.localStorage.setItem(key, value);
      },
    };
  } catch {
    return null;
  }
}

function parseDeck(raw: string | null): SyncedDeckEntry | null {
  if (!raw) return null;
  try {
    return normalizeDeck(JSON.parse(raw));
  } catch {
    return null;
  }
}

export class ReviewSyncStore {
  private state: ReviewSyncState = emptyReviewState();
  private timer: number | null = null;
  private chain: Promise<void> = Promise.resolve();
  private archivedReset = false;

  constructor(private readonly options: ReviewSyncStoreOptions) {}

  /**
   * 读盘并缓存。没有同步文件时把老版本 localStorage 里的牌组 / recentShown
   * 以及设置里的忽略名单迁移进来并落盘。
   */
  async load(
    legacyArchivedFiles: string[] = [],
    legacyVaultKey?: string
  ): Promise<ReviewSyncState> {
    const remote = await this.readRemote();
    const archived = dedupe(stringList(legacyArchivedFiles));

    if (remote) {
      const next = mergeReviewStates(remote, {
        ...emptyReviewState(),
        archivedFiles: archived,
      });
      const needsWrite = !sameContent(remote, next);
      this.state = next;
      if (needsWrite) await this.flush();
      return this.getState();
    }

    const legacy = this.readLegacy(legacyVaultKey);
    const migrated: ReviewSyncState = {
      version: 1,
      decks: legacy.deck ? { [DEFAULT_REVIEW_RULE_ID]: legacy.deck } : {},
      archivedFiles: archived,
      recentShown: legacy.recentShown,
      lastRemindedDate: null,
      updatedAt: Date.now(),
    };
    this.state = migrated;
    // 没有可迁移的内容就别急着在库里建文件。
    if (!sameContent(emptyReviewState(), migrated)) await this.flush();
    return this.getState();
  }

  /** 当前内存里的状态（深拷贝，改它不会影响同步）。 */
  getState(): ReviewSyncState {
    return normalizeReviewState(JSON.parse(JSON.stringify(this.state)));
  }

  /**
   * 把某条规则的牌组适配成老接口的 ReviewStorage：
   * daily-review.ts 里那些同步函数可以零改动地读写跨设备状态。
   */
  asReviewStorage(ruleId: string = DEFAULT_REVIEW_RULE_ID): ReviewStorage {
    return {
      getItem: () => {
        const deck = this.state.decks[ruleId];
        if (!deck) return null;
        return JSON.stringify({
          date: deck.date,
          files: deck.files,
          reviewedFiles: deck.reviewedFiles,
        });
      },
      setItem: (_key, value) => {
        const deck = parseDeck(value);
        if (!deck) return;
        this.state.decks[ruleId] = { ...deck, updatedAt: Date.now() };
        this.touch();
      },
    };
  }

  getArchivedFiles(): string[] {
    return [...this.state.archivedFiles];
  }

  addArchivedFile(file: string): void {
    if (typeof file !== "string" || file === "") return;
    if (this.state.archivedFiles.includes(file)) return;
    this.state.archivedFiles = [...this.state.archivedFiles, file];
    this.touch();
  }

  clearArchivedFiles(): void {
    if (this.state.archivedFiles.length === 0) return;
    this.state.archivedFiles = [];
    // 用户显式重置：下一次落盘以本地名单为准，不把别的设备还没同步的旧名单并回来。
    this.archivedReset = true;
    this.touch();
  }

  getRecentShown(): string[] {
    return [...this.state.recentShown];
  }

  recordRecentShown(files: string[]): void {
    const incoming = dedupe(stringList(files));
    if (incoming.length === 0) return;
    this.state.recentShown = dedupe([
      ...incoming,
      ...this.state.recentShown,
    ]).slice(0, RECENT_SHOWN_LIMIT);
    this.touch();
  }

  /** 今天该不该弹启动提醒：有未回顾的卡、开了开关、今天还没提醒过。 */
  shouldRemindToday(
    todayStr: string,
    remainingCount: number,
    remindOnStartup: boolean
  ): boolean {
    if (!remindOnStartup) return false;
    if (!(remainingCount > 0)) return false;
    return this.state.lastRemindedDate !== todayStr;
  }

  markRemindedToday(todayStr: string): void {
    const next = laterDate(this.state.lastRemindedDate, todayStr);
    if (next === this.state.lastRemindedDate) return;
    this.state.lastRemindedDate = next;
    this.touch();
  }

  /** 库文件被别的设备改过：重新读盘并合并，返回状态是否真的变了。 */
  async reloadFromDisk(): Promise<boolean> {
    const remote = await this.readRemote();
    if (!remote) return false;
    const merged = mergeReviewStates(this.state, remote);
    if (sameContent(this.state, merged)) return false;
    this.state = { ...merged, updatedAt: Date.now() };
    // 远端已经是最全的了就别再写回去：否则别的设备同步一次就触发一轮无谓的写盘。
    if (!sameContent(remote, merged)) this.scheduleFlush();
    return true;
  }

  /**
   * 先读盘合并再写回：别的设备同时改过也不会互相覆盖。
   * 读写失败只记日志，内存状态照常可用（下次变更再试）。
   */
  flush(): Promise<void> {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    const run = this.chain.then(() => this.writeMerged());
    this.chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async writeMerged(): Promise<void> {
    try {
      const remote = await this.readRemote();
      let merged = remote
        ? mergeReviewStates(this.state, remote)
        : normalizeReviewState(JSON.parse(JSON.stringify(this.state)));
      if (this.archivedReset) {
        merged = { ...merged, archivedFiles: [...this.state.archivedFiles] };
      }
      const next: ReviewSyncState = { ...merged, updatedAt: Date.now() };
      this.state = next;
      await this.options.writeFile(JSON.stringify(next, null, 2));
      this.archivedReset = false;
    } catch (error) {
      console.error("[Mote] Failed to sync review state:", error);
    }
  }

  private async readRemote(): Promise<ReviewSyncState | null> {
    try {
      const raw = await this.options.readFile();
      if (typeof raw !== "string" || raw.trim() === "") return null;
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null) return null;
      return normalizeReviewState(parsed);
    } catch {
      return null;
    }
  }

  private readLegacy(vaultKey?: string): LegacyData {
    const storage = resolveLegacyStorage(this.options.fallbackStorage);
    if (!storage) return { deck: null, recentShown: [] };
    let deck: SyncedDeckEntry | null = null;
    let recentShown: string[] = [];
    try {
      deck = parseDeck(storage.getItem(legacyDeckKey(vaultKey)));
    } catch {
      deck = null;
    }
    try {
      const raw = storage.getItem(RECENT_SHOWN_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        recentShown = dedupe(stringList(parsed)).slice(0, RECENT_SHOWN_LIMIT);
      }
    } catch {
      recentShown = [];
    }
    return { deck, recentShown };
  }

  private touch(): void {
    this.state.updatedAt = Date.now();
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.timer !== null) return;
    if (typeof window === "undefined" || typeof window.setTimeout !== "function") {
      void this.flush();
      return;
    }
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.options.flushDelayMs ?? 400);
  }
}

/** 启动时该不该轻提示一次。syncStore 缺失时按「今天还没提醒过」判断。 */
export function shouldShowDailyReviewReminder(
  syncStore: ReviewSyncStore | null | undefined,
  todayStr: string,
  remainingCount: number,
  remindOnStartup: boolean
): boolean {
  if (syncStore) {
    return syncStore.shouldRemindToday(todayStr, remainingCount, remindOnStartup);
  }
  return remindOnStartup && remainingCount > 0;
}

export function markDailyReviewReminded(
  syncStore: ReviewSyncStore | null | undefined,
  todayStr: string
): void {
  syncStore?.markRemindedToday(todayStr);
}
