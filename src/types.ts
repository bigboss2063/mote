// ================= 类型定义 =================

/** 单条 memo 记录 */
export interface Memo {
  /** 这条 memo 的文件路径，同时就是它的身份，如 "Mote/2026/2026-04-25 12.43.md" */
  file: string;
  /** 日期 yyyy-MM-dd */
  date: string;
  /** 时间 HH:mm */
  time: string;
  /** 完整 Date 对象（本地时间） */
  datetime: Date;
  /** 正文（文件全文） */
  content: string;
  /** 从正文中解析出来的标签 */
  tags: string[];
  /** 是否包含图片 */
  hasImage: boolean;
  /** 是否包含链接 */
  hasLink: boolean;
  /** 是否置顶（含 #置顶 标签） */
  isPinned: boolean;
  /** 是否收藏（含 #收藏 标签） */
  isStarred: boolean;
  /** v1.5.0: 是否含至少一个未完成任务 `- [ ]`（用于「待办」视图筛选） */
  hasOpenTask: boolean;
  /** v1.5.0: 是否含至少一个已完成任务 `- [x]`（保留字段，未来做"已完成待办"视图用） */
  hasClosedTask: boolean;
}

/** Loose reference used to find a memo card in the Mote feed. */
export interface MemoTarget {
  file: string;
}

/** 每日回顾的一条抽卡规则：每条规则在同一天有自己独立的一副牌。 */
export interface DailyReviewRule {
  id: string;
  /** 空串表示「默认回顾」，由界面按当前语言显示。 */
  name: string;
  count: number;
  minAgeDays: number;
  includeTags: string[];
  excludeTags: string[];
}

/** 默认规则 id：沿用老版本 localStorage 里的牌组 key，老用户今天的牌不会丢。 */
export const DEFAULT_REVIEW_RULE_ID = "default";

/** 沉浸式每日回顾：每天抽一批旧笔记，逐条翻看。 */
export interface DailyReviewConfig {
  /** 侧栏是否显示每日回顾入口 */
  enabled: boolean;
  /** 每批抽几条（始终与当前激活的规则保持同步） */
  count: number;
  /** 至少多少天以前的笔记才进入候选池 */
  minAgeDays: number;
  /** 只回顾这些标签（空 = 不限制），支持 `父` 匹配 `父/子` */
  includeTags: string[];
  /** 排除这些标签（空 = 不排除），同样支持 `父` 匹配 `父/子` */
  excludeTags: string[];
  /** 用户点「不再回顾」后忽略的笔记文件路径 */
  archivedFiles: string[];
  /** 多规则牌组；缺省时 getReviewRules 会按顶层字段合成一条默认规则。 */
  rules?: DailyReviewRule[];
  /** 当前激活的规则 id。 */
  activeRuleId?: string;
  /** 启动时是否轻提示一次（缺省视为开启）。 */
  remindOnStartup?: boolean;
}

export const DEFAULT_DAILY_REVIEW: DailyReviewConfig = {
  enabled: true,
  count: 5,
  minAgeDays: 14,
  includeTags: [],
  excludeTags: [],
  archivedFiles: [],
};

function pickNumber(value: unknown, fallback: number, min: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(min, value)
    : fallback;
}

function pickTags(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [...fallback];
}

function cloneReviewRule(raw: unknown, index: number): DailyReviewRule | null {
  if (typeof raw !== "object" || raw === null) return null;
  const src = raw as Partial<DailyReviewRule>;
  const id =
    typeof src.id === "string" && src.id.trim() !== ""
      ? src.id.trim()
      : `rule-${index + 1}`;
  return {
    id,
    name: typeof src.name === "string" ? src.name : "",
    count: pickNumber(src.count, DEFAULT_DAILY_REVIEW.count, 1),
    minAgeDays: pickNumber(src.minAgeDays, DEFAULT_DAILY_REVIEW.minAgeDays, 0),
    includeTags: pickTags(src.includeTags, []),
    excludeTags: pickTags(src.excludeTags, []),
  };
}

/** 畸形 / 重复的规则列表清洗成可用的；一条都不剩就返回 null。 */
function normalizeReviewRules(raw: unknown): DailyReviewRule[] | null {
  if (!Array.isArray(raw)) return null;
  const rules: DailyReviewRule[] = [];
  const seen = new Set<string>();
  raw.forEach((item, index) => {
    const rule = cloneReviewRule(item, index);
    if (!rule) return;
    let id = rule.id;
    for (let n = 2; seen.has(id); n++) id = `${rule.id}-${n}`;
    seen.add(id);
    rules.push({ ...rule, id });
  });
  return rules.length > 0 ? rules : null;
}

/**
 * 数组永远新建，保证 DEFAULT_DAILY_REVIEW 的常量数组不会被调用方就地改写。
 * 新增的 rules / activeRuleId / remindOnStartup 只在原值存在时才出现，
 * 老配置（和依赖老形状的调用方）拿到的仍是原来那六个字段。
 */
export function cloneDailyReviewConfig(
  raw?: Partial<DailyReviewConfig> | null,
): DailyReviewConfig {
  const src: Partial<DailyReviewConfig> =
    raw && typeof raw === "object" ? raw : {};
  const config: DailyReviewConfig = {
    enabled:
      typeof src.enabled === "boolean"
        ? src.enabled
        : DEFAULT_DAILY_REVIEW.enabled,
    count: pickNumber(src.count, DEFAULT_DAILY_REVIEW.count, 1),
    minAgeDays: pickNumber(src.minAgeDays, DEFAULT_DAILY_REVIEW.minAgeDays, 0),
    includeTags: pickTags(src.includeTags, DEFAULT_DAILY_REVIEW.includeTags),
    excludeTags: pickTags(src.excludeTags, DEFAULT_DAILY_REVIEW.excludeTags),
    archivedFiles: pickTags(src.archivedFiles, DEFAULT_DAILY_REVIEW.archivedFiles),
  };
  const rules = normalizeReviewRules(src.rules);
  if (rules) {
    const wanted =
      typeof src.activeRuleId === "string" ? src.activeRuleId : "";
    config.rules = rules;
    config.activeRuleId = rules.some((rule) => rule.id === wanted)
      ? wanted
      : rules[0].id;
  }
  if (typeof src.remindOnStartup === "boolean") {
    config.remindOnStartup = src.remindOnStartup;
  }
  return config;
}

/** 规则列表；没有配置过规则时按顶层字段合成一条默认规则。永远返回新对象。 */
export function getReviewRules(
  config?: Partial<DailyReviewConfig> | null,
): DailyReviewRule[] {
  const src: Partial<DailyReviewConfig> =
    config && typeof config === "object" ? config : {};
  const rules = normalizeReviewRules(src.rules);
  if (rules) return rules;
  return [
    {
      id: DEFAULT_REVIEW_RULE_ID,
      name: "",
      count: pickNumber(src.count, DEFAULT_DAILY_REVIEW.count, 1),
      minAgeDays: pickNumber(src.minAgeDays, DEFAULT_DAILY_REVIEW.minAgeDays, 0),
      includeTags: pickTags(src.includeTags, []),
      excludeTags: pickTags(src.excludeTags, []),
    },
  ];
}

/** 当前激活的规则；activeRuleId 失效时退回第一条。 */
export function getActiveReviewRule(
  config?: Partial<DailyReviewConfig> | null,
): DailyReviewRule {
  const rules = getReviewRules(config);
  const wanted =
    config && typeof config.activeRuleId === "string" ? config.activeRuleId : "";
  return rules.find((rule) => rule.id === wanted) ?? rules[0];
}

/** 按某条规则抽卡时要用的配置：顶层字段换成这条规则的，其余原样保留。 */
export function reviewConfigForRule(
  config: DailyReviewConfig,
  rule: DailyReviewRule,
): DailyReviewConfig {
  return {
    ...config,
    count: rule.count,
    minAgeDays: rule.minAgeDays,
    includeTags: [...rule.includeTags],
    excludeTags: [...rule.excludeTags],
  };
}

/** 写回规则列表，并把顶层字段同步成激活规则的值；至少保留一条规则。 */
export function withReviewRules(
  config: DailyReviewConfig,
  rules: DailyReviewRule[],
  activeRuleId?: string,
): DailyReviewConfig {
  const next = withReviewRulesInner(rules, activeRuleId ?? config.activeRuleId);
  return {
    ...config,
    rules: next.rules,
    activeRuleId: next.activeRuleId,
    count: next.rule.count,
    minAgeDays: next.rule.minAgeDays,
    includeTags: [...next.rule.includeTags],
    excludeTags: [...next.rule.excludeTags],
  };
}

function withReviewRulesInner(
  rules: DailyReviewRule[],
  activeRuleId?: string,
): { rules: DailyReviewRule[]; activeRuleId: string; rule: DailyReviewRule } {
  const normalized = normalizeReviewRules(rules) ?? [];
  const fallback = getReviewRules(null)[0];
  const list = normalized.length > 0 ? normalized : [fallback];
  const wanted = typeof activeRuleId === "string" ? activeRuleId : "";
  const rule = list.find((item) => item.id === wanted) ?? list[0];
  return { rules: list, activeRuleId: rule.id, rule };
}

/** 输入框「插入模板」里的一条模板。body 里的占位符在插入时展开成纯 Markdown。 */
export interface MemoTemplate {
  id: string;
  name: string;
  body: string;
}

export const DEFAULT_TEMPLATES: MemoTemplate[] = [
  {
    id: "reading",
    name: "读书摘录",
    body: "> {{cursor}}\n\n——《》 #阅读",
  },
  {
    id: "daily-reflect",
    name: "复盘三问",
    body: "**{{date}} {{weekday}} 复盘**\n- 今天最重要的一件事：{{cursor}}\n- 收获与卡点：\n- 明天第一步： #复盘",
  },
  {
    id: "spark",
    name: "灵感速记",
    body: "💡 {{cursor}}\n\n背景：\n#灵感",
  },
];

export const DEFAULT_TEMPLATES_EN: MemoTemplate[] = [
  {
    id: "reading",
    name: "Reading note",
    body: "> {{cursor}}\n\n— Title #reading",
  },
  {
    id: "daily-reflect",
    name: "Daily reflection",
    body: "**{{date}} {{weekday}} reflection**\n- Most important thing today: {{cursor}}\n- Wins and blockers:\n- First step tomorrow: #reflection",
  },
  {
    id: "spark",
    name: "Quick thought",
    body: "💡 {{cursor}}\n\nContext:\n#spark",
  },
];

/** 按界面语言返回一份全新的默认模板，避免调用方改动共享常量。 */
export function defaultTemplatesForLocale(
  locale: "zh-CN" | "en-US",
): MemoTemplate[] {
  const source = locale === "en-US" ? DEFAULT_TEMPLATES_EN : DEFAULT_TEMPLATES;
  return source.map((tpl) => ({ ...tpl }));
}

/** 用户保存的一条筛选：预设视图 + 搜索查询的组合。 */
export interface SavedFilter {
  id: string;
  name: string;
  query: string;
  preset?:
    | "all"
    | "today"
    | "week"
    | "starred"
    | "pinned"
    | "todo"
    | "no-tag"
    | "with-image"
    | "with-link";
}
export interface MemoriaSettings {
  /** memo 文件存放的目录（相对 vault 根） */
  folder: string;
  /** 图片附件存放的目录（相对 vault 根） */
  attachmentFolder: string;
  /** 快速记录后是否自动清空输入框 */
  clearAfterSave: boolean;
  /** 瀑布流一次加载条数 */
  pageSize: number;
  /** 是否在侧栏显示标签树（关闭后用 Obsidian 自带的标签栏） */
  showSidebarTags: boolean;
  /** v2.3.0: 是否在侧栏显示「年份」分组列表。
   *   笔记跨度长（8 年甚至更多）的用户，右侧年份列表会很长造成视觉干扰，
   *   关闭后可隐藏。默认 true（沿用老行为，不影响现有用户） */
  showSidebarYears: boolean;
  /** v1.2.3: 导出图片的背景主题。
   *   "auto" = 跟随 Obsidian 浅/深色
   *   "random" = 每次从预设色板随机一种
   *   预设 id：paper / kraft / mint / peach / sky / lavender / midnight / charcoal
   */
  exportTheme: string;
  /** v1.3.0: 长笔记自动折叠的行数阈值。0 = 永不折叠 */
  collapseLineLimit: number;
  /** v1.4.0: 每日目标笔记数（侧栏进度条的满值）。范围 1-30 */
  dailyGoal: number;
  /** v2.0.0: 视图密度。compact = 紧凑模式，每张卡只显示前几行 */
  density: "cozy" | "compact";
  /** v2.4.0: 桌面端输入区与笔记流的阅读宽度。移动端始终自适应。 */
  contentWidth: "focused" | "balanced" | "wide";
  /** v2.0.0: 启用 Vim 快捷键 */
  enableVimKeys: boolean;
  /** v2.0.0: 启用智能回顾（替代现有的"随机 5 条"为智能挑选） */
  enableSmartReview: boolean;
  /** 写作时在输入框下方浮现强相关的历史笔记（全程本地计算）。 */
  enableWritingEcho: boolean;
  /** 写作回响是否允许使用语义嵌入（需已配置嵌入模型并开启 AI 授权）。 */
  enableWritingEchoSemantic?: boolean;
  /** 主搜索框在精确匹配之外是否补充模糊词法 / 语义召回（缺省视为开启）。 */
  enableSmartSearch?: boolean;
  /** v2.0.0: UI 语言。"auto" 会跟随 Obsidian 的 moment locale；否则强制指定 */
  language: "auto" | "zh-CN" | "en-US";
  /** v2.0.16: 发送快捷键模式。
   *   "ctrl-enter"  → Ctrl/Cmd+Enter 发送，Enter 换行（默认，对齐 flomo）
   *   "enter"       → Enter 发送，Shift+Enter 换行（适合环境中 Ctrl+Enter 被占用的用户） */
  sendHotkey: "enter" | "ctrl-enter";
  /** v2.0.20: 侧栏顶部默认视图
   *   "heatmap"  → 热力图（默认，沿用老行为）
   *   "calendar" → 月历
   *   "buddy"    → 宠物（v2.1.0 新增）
   *   只影响"第一次打开 Memoria"时显示哪个；用户点切换按钮时的临时切换
   *   只在当前会话生效，不回写此设置（避免"这次我想看月历"被当成"我改默认值"）*/
  defaultOverviewMode: "heatmap" | "calendar" | "buddy";
  /** Obsidian 恢复完工作区后，是否自动打开或切换到 Memoria。 */
  openOnStartup: boolean;
  openLocation: "main" | "left" | "right";
  sidebarCollapsed: boolean;
  /** v2.1.0: 宠物系统
   *   未孵化时 buddy 字段为 null；首次切到宠物视图时引导孵化 */
  buddy: BuddyData | null;
  /** v2.2.0: 移动端输入框入口模式
   *   "fab"            → 默认隐藏输入卡片，右下角浮动 ➕ 按钮（FAB），
   *                      点击 FAB 才展开输入框，对齐 flomo / Memos 移动端体验
   *   "always-visible" → 输入框常驻底部（v2.1.x 及之前的行为）
   *   仅触屏设备生效（hover: none + pointer: coarse），桌面端永远常驻 */
  mobileInputStyle: "fab" | "always-visible";
  /** AI 洞察：默认关闭，用户显式启用并确认隐私说明后才会显示入口。 */
  aiEnabled: boolean;
  /** OpenAI 兼容接口的 Base URL，例如 https://api.openai.com/v1 */
  aiBaseUrl: string;
  /** API Key，保存在插件 data.json 中；本地模型可留空。 */
  aiApiKey: string;
  /** 模型名，例如 gpt-4o-mini / deepseek-chat */
  aiModel: string;
  /** 可选的 embedding 服务：单独一套地址/密钥，因为对话服务（如 DeepSeek）
   *  未必提供 embedding。留空则不建立语义索引，相关笔记与 AI 洞察召回只用关键词 + 标签 + 引用。 */
  aiEmbeddingBaseUrl: string;
  aiEmbeddingApiKey: string;
  /** 可选的 embedding 模型，例如 text-embedding-3-small / nomic-embed-text。 */
  aiEmbeddingModel: string;
  /** 用户已确认：生成时会选中笔记正文发送到上面配置的服务。 */
  aiConsent: boolean;
  /** 沉浸式每日回顾的抽卡规则与忽略名单。 */
  dailyReview: DailyReviewConfig;
  /** 输入框「插入模板」按钮可选的模板列表。 */
  templates: MemoTemplate[];
  /** 粘贴单个裸链接时，是否异步抓取网页标题并转成 [title](url)。 */
  autoFetchUrlTitle: boolean;
  /** 保存的筛选（预设视图 + 查询），在侧栏一键复用。 */
  savedFilters: SavedFilter[];
  /** 侧栏顶部的常用标签。 */
  pinnedTags: string[];
}

/** v2.1.0: 宠物存档数据（保存在 data.json 里） */
export interface BuddyData {
  species: string;        // SpeciesId（用 string 避免 types.ts 反向依赖 buddy/）
  rarity: string;         // Rarity
  eye: string;
  hat: string;
  shiny: boolean;
  name: string;
  hatchedAt: string;      // ISO 字符串
  seed: number;
}

export const DEFAULT_SETTINGS: MemoriaSettings = {
  folder: "Mote",
  attachmentFolder: "Mote/attachments",
  clearAfterSave: true,
  pageSize: 50,
  showSidebarTags: false,
  showSidebarYears: true,
  exportTheme: "auto",
  collapseLineLimit: 12,
  dailyGoal: 5,
  density: "cozy",
  contentWidth: "balanced",
  enableVimKeys: false,
  enableSmartReview: true,
  enableWritingEcho: true,
  enableWritingEchoSemantic: true,
  enableSmartSearch: true,
  language: "auto",
  sendHotkey: "ctrl-enter",
  defaultOverviewMode: "heatmap",
  openOnStartup: false,
  openLocation: "main",
  sidebarCollapsed: false,
  buddy: null,
  mobileInputStyle: "fab",
  aiEnabled: false,
  aiBaseUrl: "",
  aiApiKey: "",
  aiModel: "",
  aiEmbeddingBaseUrl: "",
  aiEmbeddingApiKey: "",
  aiEmbeddingModel: "",
  aiConsent: false,
  dailyReview: cloneDailyReviewConfig(),
  templates: DEFAULT_TEMPLATES,
  autoFetchUrlTitle: true,
  savedFilters: [],
  pinnedTags: [],
};

export const VIEW_TYPE_MEMORIA = "memoria-view";
export const VIEW_TYPE_MEMORIA_STATS = "memoria-stats-view";
export const VIEW_TYPE_MEMORIA_YEAR = "memoria-year-view";
export const VIEW_TYPE_MEMORIA_INSIGHT = "memoria-insight-view";

/** 保留标签：这些标签不会在侧栏的标签列表里显示，也不会出现在卡片底部胶囊 */
export const PIN_TAG = "置顶";
export const STAR_TAG = "收藏";
export const RESERVED_TAGS = new Set([PIN_TAG, STAR_TAG]);
