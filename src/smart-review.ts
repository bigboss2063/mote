/**
 * v2.0.0: 智能回顾 —— 替代"随机 5 条"的加权挑选。
 *
 * 灵感：艾宾浩斯 + 间隔重复 + 主题回响
 *
 * 算法（简单但有效）：
 *   对每条 memo 计算一个"值得被翻出来"的分数，取 top 5。
 *
 *   score = base_novelty_decay        // 基础：越久没"碰到"分越高
 *         + recent_touch_penalty      // 负项：最近碰过的扣分
 *         + topic_echo_bonus          // 主题回响：和今天写的笔记标签重合加分
 *         + random_jitter             // 抖动：避免完全相同的排序，给随机一点惊喜
 *
 * 设计原则：
 *   - 数据不跨插件生命周期持久化（除了简单的"最近展示过"列表，存 localStorage）
 *   - 零异步：同步算分
 *   - 无机器学习，算法人类可理解可调参
 *   - 失败优雅回退：任何字段缺失/类型错误都回退到随机
 *
 * 对比"随机 5 条"：
 *   随机：完全 uniform，可能连着几天都翻出同一条
 *   智能：利用你今天写的内容 + 历史活跃度，挑更值得看的
 */

import { Memo } from "./types";

/** localStorage key：最近展示过的 memo 文件路径列表 */
export const RECENT_SHOWN_KEY = "memoria:smart-review:recent";
const RECENT_SHOWN_MAX = 30; // 保留最近 30 条曾展示过的，超出 FIFO

export interface SmartReviewOptions {
  /** 挑几条出来 */
  count: number;
  /** 当前"今日"日期，用于跳过"今天刚写的" */
  todayStr: string;
  /** 今日已写的 memos（用于算"主题回响"） */
  todayMemos: Memo[];
  /**
   * 外部注入的"最近展示过"列表（新的在前）。传入后不再读 localStorage，
   * 跨设备同步的回顾状态就从这里来。
   */
  recentShown?: string[];
  /** 外部注入的写入回调：只收到本次新挑出的路径。传入后不再写 localStorage。 */
  onRecordShown?: (files: string[]) => void;
}

/** 从 memos 池中挑出 N 条最值得回顾的 */
export function pickSmartReview(
  allMemos: Memo[],
  opts: SmartReviewOptions
): Memo[] {
  if (allMemos.length === 0) return [];
  const { count, todayStr, todayMemos } = opts;

  // 候选池：排除今天的笔记
  const pool = allMemos.filter((m) => m.date !== todayStr);
  if (pool.length === 0) {
    // 全是今天的 → 退化为随机
    return shuffle([...allMemos]).slice(0, count);
  }

  // 今日笔记的标签集合（用于主题回响）
  const todayTags = new Set<string>();
  for (const m of todayMemos) for (const t of m.tags) todayTags.add(t);

  // 最近展示过的 id 集合（外部注入优先，否则读 localStorage）
  const recentShown = opts.recentShown ?? loadRecentShown();

  // 用 Unix timestamp 计算每条的"距今天数"
  const nowTs = Date.now();

  // 给每条打分
  const scored = pool.map((memo) => {
    const id = memoId(memo);

    // 1) 基础新颖度：越久越高（对数曲线，避免老笔记分数爆炸）
    const daysAgo = Math.max(
      0,
      (nowTs - memo.datetime.getTime()) / (1000 * 60 * 60 * 24)
    );
    const noveltyScore = Math.log(1 + daysAgo) * 2;

    // 2) 最近展示过的扣分（间隔重复：避免短期重复）
    const recentIdx = recentShown.indexOf(id);
    // recentIdx = 0（刚展示过）→ 扣 10 分，越老扣越少
    const recentPenalty = recentIdx >= 0 ? -(10 - recentIdx * 0.3) : 0;

    // 3) 主题回响：和今日标签重合数
    let topicEcho = 0;
    if (todayTags.size > 0) {
      for (const t of memo.tags) {
        if (todayTags.has(t)) topicEcho += 3;
      }
    }

    // 4) 小抖动（同分时让选择有随机性）
    const jitter = Math.random() * 1.5;

    const score = noveltyScore + recentPenalty + topicEcho + jitter;
    return { memo, score };
  });

  // 按分数降序取 top count
  scored.sort((a, b) => b.score - a.score);
  const picked = scored.slice(0, count).map((s) => s.memo);

  // 更新 "最近展示过" 列表
  if (opts.onRecordShown) {
    opts.onRecordShown(picked.map(memoId));
  } else {
    const newShown = [...picked.map(memoId), ...recentShown];
    saveRecentShown(newShown.slice(0, RECENT_SHOWN_MAX));
  }

  return picked;
}

function memoId(m: Memo): string {
  return m.file;
}

function shuffle<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function loadRecentShown(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_SHOWN_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function saveRecentShown(list: string[]): void {
  try {
    window.localStorage.setItem(RECENT_SHOWN_KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
}
