// ================= Memoria 主视图 =================

import {
  ItemView,
  Menu,
  Notice,
  WorkspaceLeaf,
  MarkdownRenderer,
  Component,
  setIcon,
  TFile,
  Platform,
  debounce,
} from "obsidian";
import {
  Memo,
  MemoriaSettings,
  MemoTarget,
  MemoTemplate,
  SavedFilter,
  DEFAULT_TEMPLATES,
  DEFAULT_DAILY_REVIEW,
  RESERVED_TAGS,
  cloneDailyReviewConfig,
  getReviewRules,
  VIEW_TYPE_MEMORIA,
  VIEW_TYPE_MEMORIA_STATS,
  VIEW_TYPE_MEMORIA_YEAR,
} from "./types";
import { MemoStore } from "./store";
import { extractTags, stripMemoTags, fmtDate, fmtTime } from "./parser";
import { createMainLeaf } from "./workspace";
import { TagSuggest } from "./tag-suggest";
import { QuoteSuggest, type QuoteCandidate } from "./quote-suggest";
import { WikiSuggest } from "./wiki-suggest";
import { extractImages, renderImageGrid, openLightbox } from "./image-grid";
import { renderCalendar } from "./calendar";
import { parseSearchQuery, SearchQuery, EMPTY_QUERY } from "./search";
import {
  HybridSearchController,
  type HybridSearchResult,
  type SmartSearchHit,
} from "./semantic-search";
import { pickSmartReview } from "./smart-review";
import {
  getTotalRemainingReviewCount,
  openDailyReviewModal,
  readDailyDeck,
} from "./daily-review";
import type { ReviewSyncStore } from "./review-sync";
import {
  closeAllInlineEditors,
  openInlineEditor,
} from "./inline-edit";
import { getCurrentLocale, t } from "./i18n";
import { shouldConvertHtmlToMd, htmlToMarkdown, looksLikeMarkdown } from "./html-to-md";
import { exportMemos, ExportFormat } from "./export";
import { hatch, HatchedBuddy } from "./buddy/hatch";
import { renderBuddy, renderEgg } from "./buddy/render";
import { pickQuip } from "./buddy/quips";
import {
  replaceTextareaRange,
  setTextareaValue,
  WrapHandler,
} from "./textarea-utils";
import { openInsightPage } from "./ai/insight-open";
import { loadInsightRecords, stripLeadingTitle } from "./ai/insight-file";
import { decorateSourceLinks, dismissCitationPreview } from "./ai/citation-ui";
import type { InsightScopeFilter, ScopeType } from "./ai/scope";
import { cleanMemoText } from "./ai/retrieve";
import { RelatedService } from "./ai/related-service";
import {
  ConnectionIndex,
  extractBacklinkContext,
  extractLeadingQuote,
  formatExcerptLinks,
  type ExternalConnection,
  type MemoConnections,
} from "./connections";
import { bindMobileNavbarClearance, isNarrowPane, NARROW_PANE_WIDTH, visibleViewport } from "./mobile-navbar";
import { WritingEchoController } from "./writing-echo";
import {
  closeAllInlineFollowUps,
  closeInlineFollowUp,
  openInlineFollowUp,
  renderLineageTimeline,
} from "./threads";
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
  bulkAddTag,
  bulkDeleteMemos,
  mergeSelectedMemos,
  migrateTagInList,
  migrateTagInQuery,
  openBulkAddTagModal,
  openTagManageModal,
  openTagRenameModal,
  removeTagAcrossStore,
  renameTagAcrossStore,
  type BatchResult,
} from "./tag-governance";
import {
  countSavedFilter,
  openSaveFilterModal,
  SAVED_FILTER_PRESETS,
} from "./saved-filters";

interface Filter {
  tag: string | null;
  year: string | null;
  /** 指定日期筛选（yyyy-MM-dd） */
  date: string | null;
  keyword: string;
  /** 预设视图 */
  preset:
    | "all"
    | "today"
    | "week"
    | "random"
    | "on-this-day"
    | "no-tag"
    | "with-image"
    | "with-link"
    | "pinned"
    | "starred"
    | "todo";
  randomSeed?: number;
}

type ReviewTypeFilter = "all" | "starred" | "pinned" | "with-image" | "todo";

interface ReviewFilters {
  tag: string;
  year: string;
  type: ReviewTypeFilter;
  keyword: string;
}

export class MemoriaView extends ItemView {
  private workspaceLeafEl: HTMLElement | null = null;
  private filter: Filter = {
    tag: null,
    year: null,
    date: null,
    keyword: "",
    preset: "all",
  };
  private reviewFilters: ReviewFilters = {
    tag: "",
    year: "",
    type: "all",
    keyword: "",
  };
  private reviewFiltersOpen = false;
  private unsubscribe: (() => void) | null = null;
  private inputEl!: HTMLTextAreaElement;
  /** Keep the native image picker alive while iOS hands control to Photos/Camera. */
  private imagePickerEl: HTMLInputElement | null = null;
  private listEl!: HTMLElement;
  private sidebarEl!: HTMLElement;
  private sidebarToggleEl: HTMLButtonElement | null = null;
  private contextIconEl: HTMLElement | null = null;
  private contextTitleEl: HTMLElement | null = null;
  private contextCountEl: HTMLElement | null = null;
  private insightBtnEl: HTMLButtonElement | null = null;
  private layoutObserver: ResizeObserver | null = null;
  private narrowSidebarLayout = false;
  private searchEl!: HTMLInputElement;
  private childComponent = new Component();
  /** v1.1.14: 改为按 settings.pageSize 初始化，不再硬编码 50 */
  private pageLimit: number;
  private filtersExpanded = false;
  private tagsExpanded = false;
  private tagSuggest: TagSuggest | null = null;
  private quoteSuggest: QuoteSuggest | null = null;
  private wikiSuggest: WikiSuggest | null = null;
  private fallbackRelated: RelatedService | null = null;
  /** 写作时的往日回响：停笔后在输入卡片底部浮现强相关的历史笔记 */
  private writingEcho: WritingEchoController | null = null;
  /** 侧栏顶部视图：热力图 / 月历 / 宠物（v2.1.0 新增 buddy）
   *  v2.0.20: 初始值从 settings.defaultOverviewMode 读（老用户默认 heatmap 不变）
   *  在 constructor 里设置实际初值，这里只给类型 */
  private overviewMode: "heatmap" | "calendar" | "buddy" = "heatmap";
  private calendarDisplay: { year: number; month: number } | null = null;
  /** v2.0.20: 当前会话中用户是否手动切换过 overviewMode
   *  - false：跟随 settings.defaultOverviewMode（用户在设置页改默认值时立即生效）
   *  - true：锁定为用户当前选择（改设置默认值不影响当前会话） */
  private overviewModeOverridden = false;

  /** v2.1.0-iter6: 宠物气泡文案的会话级缓存
   *  用户反馈：每次点视图切换都刷新气泡会引发"刷屏心理"（忍不住一直点）。
   *  改为只在真正有意义的时机才换一句：
   *    1. view 首次打开（onOpen 时 cache 清空，下次 renderBuddy 重算）
   *    2. 用户新增了一条笔记（store.onChange 里检测到 memos.length 增加）
   *  其他渲染（切换视图、筛选、刷新 UI）都复用 cache，不重算。
   *  null = 需要重算；字符串 = 直接用（即便是空串）*/
  private buddyQuipCache: string | null = null;
  /** 用于检测笔记数是否增加（增加才换气泡，删除不换） */
  private buddyLastMemoCount = -1;

  /** v2.1.0-iter8: 选中包裹快捷键处理器（** == * ~~ `）*/
  private wrapHandler = new WrapHandler();

  /** v2.1.0-iter10: "刚孵化"标记 —— 仅在下一次 renderBuddy 时给卡片加
   *  .is-just-hatched class 播放破壳动画，播完立即清除，
   *  后续切视图不再重播（避免"伪更新"打扰） */
  private buddyJustHatched = false;
  /** 当前是否处于编辑某条 memo 的模式 */
  private editingMemo: Memo | null = null;
  private editBannerEl: HTMLElement | null = null;
  /** v1.6.0: 编辑模式下的 datetime-local input（新建模式隐藏） */
  private editDateTimeEl: HTMLInputElement | null = null;
  /** v2.2.0: 移动端 FAB 浮动按钮 —— 仅在 settings.mobileInputStyle === "fab"
   *  且当前是触屏设备时才显示；点击后给 root 加 `.is-fab-expanded` 让输入卡片
   *  滑出。可视性完全由 CSS 控制（@media + class 组合），这里只持引用方便
   *  访问按钮自身。 */
  private fabEl: HTMLButtonElement | null = null;
  /** v2.0.0: 当前搜索的结构化查询，给 renderMemoCard 高亮用 */
  private currentQuery: SearchQuery = EMPTY_QUERY;
  /** 混合搜索控制器：同步给精确 + 词法结果，停手后再补一次语义召回。 */
  private hybridSearch: HybridSearchController | null = null;
  /** 最近一次搜索实际交给列表的模糊命中（按相关度排序）。 */
  private searchSmartHits: SmartSearchHit[] = [];
  /** 最近一次搜索的精确层（回顾预设抽卡与候选池计数都只用这一层）。 */
  private searchExact: Memo[] = [];
  /** 已经为哪个关键词排过语义召回：同一个关键词不重复发 embedding 请求。 */
  private semanticScheduledFor = "";
  /** 正在原地编辑的 memo 文件；Vim 快捷键据此让路。 */
  private inlineEditingFile: string | null = null;
  /** v2.0.0: Vim 选中的卡片索引（-1 = 无选中）*/
  private vimSelectedIdx = -1;
  /** v1.4.1: 今日已提示过"满级达成"的日期（yyyy-MM-dd），避免每次刷新都弹 Notice */
  private dailyGoalNoticedDate: string | null = null;
  /** v1.4.11: MarkdownRenderer HTML 缓存。key = textForMd（剥标签/图片后的文本）。
   *    列表刷新（切筛选、toggle 置顶/收藏、滚动加载更多）时，内容未变的卡片直接复用 HTML，
   *    不再走 MarkdownRenderer.render（异步 + 昂贵）。实测 50 卡重渲染 ~200ms → ~20ms。
   *    LRU 上限 500 条，超出后丢最老的。
   *
   *  v1.4.15: 缓存值从 innerHTML 字符串改为 DocumentFragment（克隆自 body）。
   *    原因：
   *      1. Obsidian 社区插件审核明确不鼓励 innerHTML 写入（XSS 疑虑，即便来源是
   *         MarkdownRenderer 受信输出）
   *      2. DocumentFragment + cloneNode(true) 性能与 innerHTML 几乎一致，但 API 语义更好
   *      3. 不会破坏 DOM 上的事件监听（虽然这里是 clone，事件本来就不会复制，
   *         行为与 innerHTML 一致） */
  private mdCache = new Map<string, DocumentFragment>();
  private static MD_CACHE_MAX = 500;
  private connectionDrawerCleanups = new Map<HTMLElement, () => void>();
  /** 搜索框右侧的"保存筛选"按钮，只有当前筛选值得保存时才出现。 */
  private saveFilterBtnEl: HTMLButtonElement | null = null;
  /** 批量多选模式：勾选框 + 底部操作条。 */
  private batchMode = false;
  private selectedFiles = new Set<string>();
  private batchBarEl: HTMLElement | null = null;
  /** 批量操作互斥锁：确认弹窗等待期间不允许再发起第二次批量写盘。 */
  private batchBusy = false;
  /** 输入框会话号：提交 / 进出编辑 / 关闭视图都会 +1，异步回调据此作废。 */
  private inputSessionId = 0;
  /** 输入法组字中：此时不能改写 textarea（会打断候选窗）。 */
  private inputComposing = false;
  /** 组字期间排队的"标题回填"，compositionend 时冲掉。 */
  private pendingUrlTitleUpdate: (() => void) | null = null;
  /** 原地追记框的草稿（按 memo 文件路径存），列表重绘后据此恢复。 */
  private followUpDrafts = new Map<string, string>();
  /** 当前处于展开态的追记框；列表被后台重绘打断后要原样恢复。 */
  private openFollowUpFiles = new Set<string>();
  /** 当前展开的关联 / 发现抽屉；列表重绘与外部连接变化后原样恢复。 */
  private openDrawers = new Map<string, "links" | "discover">();
  /** plugin 没注入连接索引时的兜底实例（零 I/O，按需惰性建图）。 */
  private fallbackConnections: ConnectionIndex | null = null;
  private unsubscribeExternal: (() => void) | null = null;
  /** 视图关闭时需要一起关掉的弹窗。 */
  private modalClosers = new Set<() => void>();

  constructor(
    leaf: WorkspaceLeaf,
    private store: MemoStore,
    private settings: MemoriaSettings,
    /** v2.0.0: 持有 plugin 引用，用于在设置变化时 saveSettings */
    private plugin: {
      saveSettings(): Promise<void>;
      manifest?: { dir?: string };
      related?: RelatedService;
      connections?: ConnectionIndex;
      /** 回顾状态的跨设备同步仓库（没有就退回 localStorage）。 */
      reviewSync?: ReviewSyncStore;
      /** 回顾弹窗关闭后刷新桌面状态栏计数（插件没有状态栏时缺省）。 */
      refreshReviewStatusBar?(): void;
    }
  ) {
    super(leaf);
    // v1.1.14: pageLimit 初值从设置读取（之前硬编码 50，导致设置页的 pageSize 滑块完全无效）
    this.pageLimit = Math.max(10, this.settings.pageSize || 50);
    // v2.0.20: 侧栏默认视图也从设置读
    this.overviewMode = this.settings.defaultOverviewMode || "heatmap";
  }

  /** v1.1.14: 统一走 settings.pageSize，设置即改即生效 */
  private getInitialPageLimit(): number {
    return Math.max(10, this.settings.pageSize || 50);
  }

  getViewType(): string {
    return VIEW_TYPE_MEMORIA;
  }
  getDisplayText(): string {
    return "Mote";
  }
  getIcon(): string {
    return "feather";
  }

  /** 连接索引：优先用插件级实例（与洞察 / 回响共用同一份图）。 */
  private getConnectionIndex(): ConnectionIndex {
    if (this.plugin?.connections) return this.plugin.connections;
    if (!this.fallbackConnections) {
      this.fallbackConnections = new ConnectionIndex(
        this.app,
        this.store,
        this.settings
      );
    }
    return this.fallbackConnections;
  }

  async onOpen(): Promise<void> {
    this.workspaceLeafEl = this.contentEl.closest(".workspace-leaf");
    this.workspaceLeafEl?.addClass("memoria-workspace-leaf");
    this.contentEl.addClass("memoria-root");
    this.buildLayout();
    this.register(bindMobileNavbarClearance(this.contentEl));
    this.syncSidebarLayout();
    this.layoutObserver = new ResizeObserver(() => this.syncSidebarLayout());
    this.layoutObserver.observe(this.contentEl);
    this.unsubscribe = this.store.onChange(() => {
      this.renderAll();
    });
    // 外部连接（洞察 / 库内笔记）解析完成后重算：抽屉必须跟着最新数据重绘。
    if (typeof this.store?.onChange === "function" && this.app?.vault) {
      this.unsubscribeExternal = this.getConnectionIndex().onExternalChange(() =>
        this.renderList()
      );
    }

    // v2.0.14: Obsidian 内置命令「在新标签页中打开光标处链接」默认占用 Ctrl+Enter。
    //   v2.0.17: 发送快捷键改为 sendHotkey 可配置，两种模式互斥：
    //   - 默认 sendHotkey="ctrl-enter"：仅 Ctrl/Cmd+Enter 发送（对齐 flomo）
    //   - 可选 sendHotkey="enter"：仅纯 Enter 发送（Shift+Enter 换行）
    //   在 contentEl 的 capture 阶段监听，比主要竞争对手更早：
    this.registerDomEvent(
      this.contentEl,
      "keydown",
      (evt) => {
        // 只在主输入框聚焦时拦截。追记框 / 搜索框 / 回顾输入框里的
        // Ctrl+Enter / Enter 属于它们自己，绝不能被发送快捷键劫持。
        const active = activeDocument.activeElement;
        if (active !== this.inputEl) return;
        // 联想下拉开着时，Enter 是"选候选"，不是发送
        if (
          this.tagSuggest?.isOpen() ||
          this.quoteSuggest?.isOpen() ||
          this.wikiSuggest?.isOpen()
        ) {
          return;
        }
        if (this.shouldSendOnKeydown(evt)) {
          evt.preventDefault();
          evt.stopPropagation();
          evt.stopImmediatePropagation();
          void this.submitMemo();
        }
      },
      true // capture 阶段
    );

    try {
      await this.store.reloadAll();
    } catch (err) {
      console.error("[Mote] reloadAll failed:", err);
    }
    // v1.1.7: 恢复上次未发送的草稿
    const draft = this.loadDraft();
    if (draft) this.inputEl.value = draft;
    // v1.1.8: 初次渲染后按实际内容算一次高度
    this.autoResizeInput();
    // v2.0.17: 有草稿的话让输入卡片保持展开态
    this.syncInputCardContentState();
    if (this.inputEl.value.trim()) this.writingEcho?.schedule();
    this.renderAll();
  }

  async onClose(): Promise<void> {
    this.inputSessionId++;
    this.inputComposing = false;
    this.pendingUrlTitleUpdate = null;
    dismissCitationPreview();
    closeAllInlineFollowUps(this.contentEl);
    closeAllInlineEditors(this.contentEl);
    this.inlineEditingFile = null;
    this.hybridSearch?.destroy();
    this.hybridSearch = null;
    closeActiveTemplateMenu();
    for (const close of [...this.modalClosers]) {
      close();
    }
    this.modalClosers.clear();
    this.followUpDrafts.clear();
    this.openFollowUpFiles.clear();
    this.openDrawers.clear();
    this.contentEl.removeClass("is-batch-mode");
    this.clearConnectionDrawers();
    this.layoutObserver?.disconnect();
    this.layoutObserver = null;
    this.sidebarToggleEl = null;
    this.contextIconEl = null;
    this.contextTitleEl = null;
    this.contextCountEl = null;
    this.workspaceLeafEl?.removeClass("memoria-workspace-leaf");
    this.workspaceLeafEl = null;
    this.disposeImagePicker();
    if (this.unsubscribe) this.unsubscribe();
    if (this.unsubscribeExternal) {
      this.unsubscribeExternal();
      this.unsubscribeExternal = null;
    }
    if (this.tagSuggest) {
      this.tagSuggest.destroy();
      this.tagSuggest = null;
    }
    if (this.quoteSuggest) {
      this.quoteSuggest.destroy();
      this.quoteSuggest = null;
    }
    if (this.wikiSuggest) {
      this.wikiSuggest.destroy();
      this.wikiSuggest = null;
    }
    if (this.writingEcho) {
      this.writingEcho.destroy();
      this.writingEcho = null;
    }
    this.childComponent.unload();
  }

  // ====================== 布局 ======================

  private buildLayout(): void {
    const root = this.contentEl;
    root.empty();
    root.addClass("memoria-container");

    const shell = root.createDiv({ cls: "memoria-shell" });
    this.sidebarEl = shell.createDiv({ cls: "memoria-sidebar" });
    // 移动端蒙版
    const overlay = shell.createDiv({ cls: "memoria-sidebar-overlay" });
    overlay.addEventListener("click", () => this.toggleSidebar(false));
    const main = shell.createDiv({ cls: "memoria-main" });

    // 顶部 bar（动态上下文标题 + 纯图标工具栏）
    const topBar = main.createDiv({ cls: "memoria-topbar" });
    const titleWrap = topBar.createDiv({ cls: "memoria-topbar-title" });
    const logoEl = titleWrap.createSpan({ cls: "memoria-logo" });
    setIcon(logoEl, "layout-grid");
    const brandEl = titleWrap.createSpan({
      cls: "memoria-brand",
      text: t("sidebar.all"),
    });
    const countEl = titleWrap.createSpan({ cls: "memoria-topbar-count" });
    this.contextIconEl = logoEl;
    this.contextTitleEl = brandEl;
    this.contextCountEl = countEl;

    const searchWrap = topBar.createDiv({ cls: "memoria-search-wrap" });
    const searchIcon = searchWrap.createDiv({ cls: "memoria-search-icon" });
    setIcon(searchIcon, "search");
    this.searchEl = searchWrap.createEl("input", {
      cls: "memoria-search",
      attr: {
        // v1.1.15: placeholder 回归简洁，去掉 v1.1.11 加的"支持 #标签 关键词"提示
        //   功能还在，但 UI 上保持干净；感兴趣的用户会在 README / 设置页看到说明
        // v2.0.1: 走 i18n
        placeholder: t("search.placeholder"),
        type: "text",
      },
    });
    // v2.0.7: 搜索输入 debounce 180ms
    //   大 vault (10k+ memos) 下每按一个键都 matchesQuery + renderList 会卡
    //   debounce 到用户停顿 180ms 再触发，既不影响手感也避免中间态刷 N 次
    const doSearch = debounce(() => {
      this.filter.keyword = this.searchEl.value.trim();
      this.pageLimit = this.getInitialPageLimit();
      // 搜索框清空：挂起的向量请求没必要再回来，直接作废。
      if (!this.filter.keyword) this.hybridSearch?.cancel();
      this.renderList();
    }, 180);
    this.searchEl.addEventListener("input", doSearch);
    // 当前筛选值得保存时才出现的书签按钮（renderList 里同步可见性）
    this.saveFilterBtnEl = searchWrap.createEl("button", {
      cls: "memoria-icon-btn memoria-save-filter-btn memoria-hidden",
      attr: {
        type: "button",
        "aria-label": t("filters.save.title"),
        title: t("filters.save.title"),
      },
    });
    setIcon(this.saveFilterBtnEl, "bookmark-plus");
    this.saveFilterBtnEl.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openSaveFilter(null);
    });
    // v1.1.19: 删除"刷新"按钮 —— 文件变化监听（vault.on modify/create/delete/rename）
    //   已经会实时更新数据，手动刷新几乎没有实际用途，反而占位。
    //   如果某天真需要，可以走命令面板"Memoria: 刷新"（保留 reloadAll 能力）。

    // v1.4.5: 顶部工具区（独立于搜索框），右侧放「数据报告」「年度全景」
    //   之前把数据报告按钮塞在 search-wrap 里，会让人误以为和搜索是同一组功能，
    //   现在改成独立的 topbar-tools 区域，语义上"左内容右工具"，也方便未来扩展。
    const tools = topBar.createDiv({ cls: "memoria-topbar-tools" });

    // AI 洞察和"数据报告 / 年度全景"一样是打开独立界面的动作，放在工具区；
    // 侧栏放的是视图和筛选，把动作混进去会让人以为它会筛选列表。
    this.insightBtnEl = tools.createEl("button", {
      cls: "memoria-icon-btn memoria-insight-entry",
      attr: {
        "aria-label": t("insight.action"),
        title: t("insight.action"),
      },
    });
    setIcon(this.insightBtnEl, "sparkles");
    this.insightBtnEl.addEventListener("click", () => {
      this.openInsight(this.getInsightScopeMemos());
    });

    const setDensity = (density: "cozy" | "compact") => {
      void (async () => {
        this.settings.density = density;
        await this.plugin.saveSettings();
        this.mdCache.clear();
        this.renderList();
      })().catch((err) => {
        console.error("[Mote] Failed to change density:", err);
      });
    };

    const openYearPanorama = () => {
      void (async () => {
        const existing = this.app.workspace.getLeavesOfType(
          VIEW_TYPE_MEMORIA_YEAR
        );
        if (existing.length) {
          await this.app.workspace.revealLeaf(existing[0]);
          return;
        }
        const leaf = createMainLeaf(this.app);
        await leaf.setViewState({
          type: VIEW_TYPE_MEMORIA_YEAR,
          active: true,
        });
        await this.app.workspace.revealLeaf(leaf);
      })().catch((err) => {
        console.error("[Mote] Failed to open year panorama:", err);
      });
    };

    const openStatsReport = () => {
      void (async () => {
        const existing = this.app.workspace.getLeavesOfType(
          VIEW_TYPE_MEMORIA_STATS
        );
        if (existing.length) {
          await this.app.workspace.revealLeaf(existing[0]);
          return;
        }
        const leaf = createMainLeaf(this.app);
        await leaf.setViewState({
          type: VIEW_TYPE_MEMORIA_STATS,
          active: true,
        });
        await this.app.workspace.revealLeaf(leaf);
      })().catch((err) => {
        console.error("[Mote] Failed to open stats view:", err);
      });
    };

    const yearBtn = tools.createEl("button", {
      cls: "memoria-icon-btn",
      attr: {
        "aria-label": t("toolbar.yearPanorama"),
        title: t("toolbar.yearPanorama"),
      },
    });
    setIcon(yearBtn, "calendar-days");
    yearBtn.addEventListener("click", () => openYearPanorama());

    const statsBtn = tools.createEl("button", {
      cls: "memoria-icon-btn",
      attr: {
        "aria-label": t("toolbar.statsReport"),
        title: t("toolbar.statsReport"),
      },
    });
    setIcon(statsBtn, "bar-chart-3");
    statsBtn.addEventListener("click", () => openStatsReport());

    const moreBtn = tools.createEl("button", {
      cls: "memoria-icon-btn",
      attr: {
        "aria-label": t("toolbar.more"),
        title: t("toolbar.more"),
      },
    });
    setIcon(moreBtn, "more-horizontal");
    moreBtn.addEventListener("click", (evt) => {
      const menu = new Menu();
      menu.addItem((item) =>
        item
          .setTitle(t("density.cozy"))
          .setChecked(this.settings.density === "cozy")
          .onClick(() => setDensity("cozy"))
      );
      menu.addItem((item) =>
        item
          .setTitle(t("density.compact"))
          .setChecked(this.settings.density === "compact")
          .onClick(() => setDensity("compact"))
      );
      menu.addSeparator();
      // 菜单项一律不加图标：文字左对齐才整齐，只有密度项用勾选态表示当前值。
      menu.addItem((item) =>
        item
          .setTitle(t("batch.enter"))
          .onClick(() => this.enterBatchMode())
      );
      menu.addItem((item) =>
        item
          .setTitle(t("tags.manage.open"))
          .onClick(() => this.openTagManage())
      );
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle(t("card.exportMd"))
          .onClick(() => this.doExport("md"))
      );
      menu.addItem((item) =>
        item
          .setTitle(t("card.exportHtml"))
          .onClick(() => this.doExport("html"))
      );
      menu.addItem((item) =>
        item
          .setTitle(t("card.exportJson"))
          .onClick(() => this.doExport("json"))
      );
      menu.showAtMouseEvent(evt);
    });

    // 侧栏切换按钮：桌面端收起侧栏，移动端打开抽屉
    const toggleBtn = topBar.createEl("button", {
      cls: "memoria-icon-btn memoria-sidebar-toggle",
      attr: {
        "aria-label": t("toolbar.toggleSidebar"),
        title: t("toolbar.toggleSidebar"),
      },
    });
    this.sidebarToggleEl = toggleBtn;
    toggleBtn.addEventListener("click", () => {
      if (this.isMobileSidebarLayout()) {
        this.toggleSidebar(!this.contentEl.hasClass("memoria-sidebar-open"));
      } else {
        this.toggleDesktopSidebar(
          !this.contentEl.hasClass("memoria-sidebar-collapsed")
        );
      }
    });
    this.registerDomEvent(this.contentEl, "keydown", (event) => {
      if (event.key === "Escape" && this.contentEl.hasClass("memoria-sidebar-open")) {
        event.preventDefault();
        // 抽屉已经吃掉这个 Esc：同一个事件不能再冒去退出批量模式。
        event.stopImmediatePropagation();
        this.toggleSidebar(false);
        this.sidebarToggleEl?.focus();
      }
    });

    // 输入卡片
    this.buildInputCard(main);

    // 列表
    this.listEl = main.createDiv({ cls: "memoria-list" });
    this.listEl.addEventListener("scroll", () => {
      if (
        this.listEl.scrollTop + this.listEl.clientHeight >=
        this.listEl.scrollHeight - 200
      ) {
        const visible = this.getFilteredMemos();
        if (this.pageLimit < visible.length) {
          const prevLimit = this.pageLimit;
          this.pageLimit += this.getInitialPageLimit();
          // v2.0.3: 增量追加，避免 renderList 全清重建导致的滚动闪烁
          this.appendMoreMemos(visible, prevLimit, this.pageLimit);
        }
      }
    });

    // 批量操作条：挂在列表之后，天然贴在主栏底部。
    this.batchBarEl = main.createDiv({
      cls: "memoria-batch-bar memoria-hidden",
    });
    this.registerDomEvent(this.contentEl, "keydown", (event) => {
      if (event.key !== "Escape" || !this.batchMode) return;
      event.preventDefault();
      event.stopPropagation();
      this.exitBatchMode();
    });

    // v2.0.0: Vim 快捷键（settings.enableVimKeys 开关）
    //   绑在 contentEl 上，只在视图聚焦时响应；输入框/textarea 有 focus 时不拦截
    this.registerDomEvent(this.contentEl, "keydown", (e) => {
      if (!this.settings.enableVimKeys) return;
      const target = e.target as HTMLElement;
      // 在输入控件聚焦时不拦截（正常打字）
      if (
        target.instanceOf(HTMLInputElement) ||
        target.instanceOf(HTMLTextAreaElement) ||
        target.isContentEditable
      ) {
        return;
      }
      // 原地编辑框开着时（焦点可能落在按钮上），按键归编辑框。
      if (this.inlineEditingFile) return;
      this.handleVimKey(e);
    });

    // 加号挂在主栏里，跟着已经避开导航的内容盒走，而不是相对视口写死 bottom。
    this.buildFab(main);
  }

  /** 创建移动端加号和编辑卡片的关闭按钮。
   *  加号放在主栏内（absolute），编辑卡片留在文档流里占满剩余高度。
   *  两者都不相对视口定位，导航和键盘只通过视图 padding 影响它们。
   */
  private buildFab(anchor: HTMLElement): void {
    this.fabEl = anchor.createEl("button", {
      cls: "memoria-fab",
      attr: { "aria-label": t("fab.aria") },
    });
    setIcon(this.fabEl, "plus");
    this.fabEl.addEventListener("click", (e) => {
      e.stopPropagation();
      this.expandFabInput();
    });

    // 输入卡片内的关闭按钮（fab 模式下才显示，CSS 控制可见性）
    const inputCard = this.inputEl?.closest(
      ".memoria-input-card"
    );
    if (inputCard) {
      const closeBtn = inputCard.createEl("button", {
        cls: "memoria-input-close",
        attr: { "aria-label": t("fab.close") },
      });
      setIcon(closeBtn, "x");
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        // v2.3.1: 点 ✕ 是用户**主动**收起的明确意图，强制收起（force=true）。
        //   之前误用 collapseFabInput()（force=false），导致有内容时被"草稿保护"
        //   分支拦下只 blur 不收，表现为"有内容点 ✕ 没反应"。
        //   草稿在输入时已实时 saveDraft，下次点 FAB 展开会 loadDraft 自动恢复，
        //   所以强制收起不会丢内容。
        this.collapseFabInput(true);
      });
    }

    // 初次同步 root 模式 class
    this.syncFabMode();
    this.syncContentWidth();
  }

  /** FAB 只在手机上启用。桌面（含窄侧边 pane）保留常驻输入卡，
   *  否则桌面开了 fab 设置后 textarea 不再随内容长高。 */
  private syncFabMode(): void {
    const isFab = this.settings.mobileInputStyle === "fab" && Platform.isMobile;
    if (isFab) {
      this.contentEl.addClass("memoria-input-fab-mode");
    } else {
      this.contentEl.removeClass("memoria-input-fab-mode");
      // 切回常驻模式时，强制清掉展开 class，避免遗留状态
      this.contentEl.removeClass("is-fab-expanded");
    }
  }

  /** FAB 模式是否真的生效。判定只看 root 的 class，不再各处重算设置。 */
  private isFabMode(): boolean {
    return this.contentEl.hasClass("memoria-input-fab-mode");
  }

  /** v2.2.0: 展开 FAB 触发的输入框（点击 ➕ 时调用）*/
  private expandFabInput(): void {
    this.contentEl.addClass("is-fab-expanded");
    // 展开后高度由主栏的剩余空间决定，清掉按内容撑高的 inline height。
    this.inputEl?.setCssStyles({ height: "" });
    // 等待 CSS 过渡帧再聚焦，让动画与键盘弹起更同步
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        this.inputEl?.focus();
        // 展开长草稿时把光标移到末尾。文本在卡片内部滚动，不滚整页。
        if (this.inputEl) {
          const len = this.inputEl.value.length;
          this.inputEl.setSelectionRange(len, len);
          // textarea 内部滚到底部，让光标所在的最后一行可见
          this.inputEl.scrollTop = this.inputEl.scrollHeight;
        }
      });
    });
  }

  /** 桌面端共享阅读宽度；设置变更时只更新 CSS 变量，不重建界面。 */
  private syncContentWidth(): void {
    const widths = {
      focused: "760px",
      balanced: "980px",
      wide: "1200px",
    } as const;
    const width = widths[this.settings.contentWidth] ?? widths.balanced;
    this.contentEl.style.setProperty("--memoria-feed-max-width", width);
  }

  /** Open the same capture surface used by the mobile FAB.
   *  External URI entry points call this after revealing the Memoria leaf. */
  openCaptureInput(): void {
    this.syncFabMode();
    if (this.contentEl.hasClass("memoria-input-fab-mode")) {
      this.expandFabInput();
      return;
    }

    window.requestAnimationFrame(() => {
      this.inputEl?.focus();
    });
  }

  /** v2.2.0: 收起 FAB 输入框。
   *  force=true（默认调用方：点 ✕ / 发送成功 / 退出编辑）→ 无条件收起卡片。
   *    草稿已实时 saveDraft，下次展开 loadDraft 自动恢复，不会丢内容。
   *  force=false → "草稿保护"：有内容时只 blur 键盘、卡片保持展开，无内容才收。
   *    供未来"失焦自动收起"等被动场景使用（当前主动收起一律 force=true）。
   *  v2.3.1: ✕ 按钮改为 force=true，修复"有内容点 ✕ 没反应"。 */
  private collapseFabInput(force = false): void {
    if (!force && this.inputEl?.value.trim()) {
      // 有内容 —— 至少先 blur 让键盘收起，但卡片保持展开（用户能继续看）
      this.inputEl.blur();
      return;
    }
    this.contentEl.removeClass("is-fab-expanded");
    this.inputEl?.blur();
    this.autoResizeInput();
  }

  private buildInputCard(parent: HTMLElement): void {
    const inputCard = parent.createDiv({ cls: "memoria-input-card" });

    this.inputEl = inputCard.createEl("textarea", {
      cls: "memoria-input",
      attr: {
        placeholder: t("input.placeholder"),
        // v2.0.17: rows=1 让 textarea 的"内容约束高度"降到 1 行（~22px），
        //   这样展开动画（40→96）全程由 min-height 主导 rendered height，
        //   视觉上从第一毫秒就开始丝滑升高，而不是前半段卡在 rows=2 的 ~44px。
        rows: "1",
      },
    });
    // v2.0.17: 渐进式披露（点击聚焦时展开）。
    //   设计决策：仅在用户**主动点击**输入框时展开，hover 不触发。
    //   理由：
    //   1. 鼠标在笔记列表和工具栏间穿梭经常路过输入框，hover 会带来大量视觉噪音
    //   2. 点击 = 明确的写作意图；hover = 只是路过，两者不应同等对待
    //   3. 桌面和移动端体验一致（移动端本来也没有 hover 概念）
    //
    //   不用 :focus-within 伪类：Chromium 对 textarea 在伪类驱动下的 transition
    //   有诡异行为（动画只跑 30% 路程就跳到终点），换成 JS class 触发能完整走完 0.7s。
    this.inputEl.addEventListener("focus", () => {
      inputCard.addClass("is-focused");
    });
    this.inputEl.addEventListener("blur", () => {
      inputCard.removeClass("is-focused");
    });
    // 输入法组字期间不能改写 textarea（会打断候选窗），期间排队的标题回填
    // 留到 compositionend 再执行。
    this.inputEl.addEventListener("compositionstart", () => {
      this.inputComposing = true;
    });
    this.inputEl.addEventListener("compositionend", () => {
      this.inputComposing = false;
      const pending = this.pendingUrlTitleUpdate;
      if (!pending) return;
      this.pendingUrlTitleUpdate = null;
      pending();
    });
    // 标签联想
    this.tagSuggest = new TagSuggest(this.app, this.inputEl);
    // 引用联想：打 @ 或点工具栏"引用"按钮，搜 memo / 洞察后插入紧凑双链
    this.quoteSuggest = new QuoteSuggest(this.inputEl, () => this.collectQuoteCandidates());
    // 文章联想：打 [[ 搜库里的笔记（memo 目录除外），插入普通双链
    this.wikiSuggest = new WikiSuggest(this.app, this.inputEl, () => this.settings.folder);
    this.inputEl.addEventListener("keydown", (e) => {
      // v2.0.16: 发送快捷键按 sendHotkey 配置决定，含 IME 保护。
      //   前面 contentEl 的 capture 监听已经响应过了；这里是 bubble 阶段兜底
      //   （某些环境 capture 阶段的事件可能已被上游 preventDefault）。
      if (this.shouldSendOnKeydown(e)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        void this.submitMemo();
        return;
      }
      // IME 组合态守卫（只保护下面的 Escape / Tab / 列表续行，不影响发送）
      if (e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229) {
        return;
      }

      // v2.1.0-iter8: 选中文本 + 按 wrap 字符（** == * ~~ `）→ 包裹而不是替换
      //   响应来自 GitHub issue：用户期望 Obsidian 风格的"选中包裹"行为
      if (this.wrapHandler.handleKey(e, this.inputEl)) {
        e.preventDefault();
        return;
      }

      if (e.key === "Escape" && this.editingMemo) {
        e.preventDefault();
        // 退出编辑已经吃掉这个 Esc，别再冒到 contentEl 去关侧栏 / 退出批量。
        e.stopPropagation();
        this.exitEditMode();
      } else if (e.key === "Tab") {
        // v1.1.9: 列表行的 Tab / Shift+Tab 缩进（只在列表行触发，避免影响普通输入）
        if (this.handleListIndent(e.shiftKey)) {
          e.preventDefault();
        }
      } else if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        // v1.1.9: 列表项 Enter 智能续行
        //   v2.0.16: 仅在 sendHotkey === "ctrl-enter" 模式下启用（因为默认模式下
        //   纯 Enter 已经用于"发送"，智能续行会和发送冲突）。
        if (this.settings.sendHotkey === "ctrl-enter") {
          if (this.handleListContinuation()) {
            e.preventDefault();
          }
        }
      }
    });
    // v1.1.7: 输入时保存草稿（非编辑模式才存，避免用编辑的内容覆盖草稿）
    // v1.1.8: 同时做高度自适应
    // v2.0.17: 同步输入卡片的 has-content 状态（用于"默认收起、有内容保持展开"动画）
    this.inputEl.addEventListener("input", () => {
      if (!this.editingMemo) this.saveDraft(this.inputEl.value);
      this.autoResizeInput();
      this.syncInputCardContentState();
      this.writingEcho?.schedule();
      // 手机编辑态文本在卡片内部滚动，不把整页滚走。
    });
    // 常驻模式的 textarea 有 max-height，手机编辑态则占满主栏剩余高度，
    // 都不靠 scrollIntoView 把页面滚到输入框。
    // 粘贴图片 + v2.0.0: 富文本 → Markdown 转换
    this.inputEl.addEventListener("paste", (e) => {
      void (async () => {
      const items = Array.from(e.clipboardData?.items ?? []);
      if (!items) return;
      // 1) 图片（最高优先级）
      for (const it of items) {
        if (it.kind === "file" && it.type.startsWith("image/")) {
          e.preventDefault();
          const file = it.getAsFile();
          if (file) await this.handleImageFile(file);
          return;
        }
      }
      // 智能粘贴的判定顺序：裸链接 → 读书划线 → 已是 markdown（走原生）→ 富文本转 md。
      const htmlData = e.clipboardData?.getData("text/html");
      const plainData = e.clipboardData?.getData("text/plain") ?? "";
      // 单个裸链接 → 先原样粘上，标题异步抓回来再换成 [title](url)。
      // 必须在"看起来像 markdown"之前判定：裸链接本身就是合法的 markdown 文本，
      // 走默认粘贴就永远拿不到标题了。
      if (this.settings.autoFetchUrlTitle ?? true) {
        const bareUrl = isSingleBareUrl(plainData);
        if (bareUrl) {
          e.preventDefault();
          const insertedAt = this.inputEl.selectionStart ?? this.inputEl.value.length;
          const meta = {
            sessionId: this.inputSessionId,
            editingFile: this.editingMemo?.file,
            insertedAt,
          };
          this.replaceSelection(bareUrl);
          void fetchUrlTitle(bareUrl)
            .then((title) => {
              this.applyFetchedUrlTitle(bareUrl, title, meta);
            })
            .catch((err: unknown) => {
              console.error("[Mote] Failed to fetch URL title:", err);
            });
          return;
        }
      }
      // 读书划线（微信读书 / Kindle）→ 标准引用块 + #阅读/书名
      const highlight = parseReadingHighlight(plainData);
      if (highlight) {
        e.preventDefault();
        this.replaceSelection(highlight);
        new Notice(t("capture.highlightFormatted"));
        return;
      }
      // v2.1.2: 前置检测 —— 如果 plain text 已经是 markdown 语法（含 [[]]、#标签、```代码块
      //   等），信任它、走默认粘贴路径。解决从 Obsidian 主编辑器复制 [[笔记]] 或 #标签
      //   时，HTML 版本被渲染成 <a class="internal-link"> 导致双链被转成 [text](url) 的 bug。
      if (looksLikeMarkdown(plainData)) {
        // 走默认浏览器粘贴（plainData 已经是正确的 markdown）
        return;
      }
      // v2.0.0: 如果剪贴板同时有 HTML + plain text，且 HTML 不是简单 plain text 裹一层
      //   → 把 HTML 转成 Markdown 插入，保留加粗/斜体/链接/列表结构
      if (htmlData && shouldConvertHtmlToMd(htmlData)) {
        e.preventDefault();
        const md = htmlToMarkdown(htmlData) || plainData;
        this.replaceSelection(md);
      }
      // 否则走默认（浏览器自己处理纯文本粘贴）
      })().catch((err) => {
        console.error("[Mote] Failed to handle paste:", err);
      });
    });
    // 拖拽图片
    this.inputEl.addEventListener("dragover", (e) => {
      e.preventDefault();
      this.inputEl.addClass("dragging");
    });
    this.inputEl.addEventListener("dragleave", () => {
      this.inputEl.removeClass("dragging");
    });
    this.inputEl.addEventListener("drop", (e) => {
      void (async () => {
      e.preventDefault();
      this.inputEl.removeClass("dragging");
      const files = Array.from(e.dataTransfer?.files ?? []);
      for (const f of files) {
        if (f.type.startsWith("image/")) {
          await this.handleImageFile(f);
        }
      }
      })().catch((err) => {
        console.error("[Mote] Failed to handle dropped image:", err);
      });
    });

    const inputToolbar = inputCard.createDiv({ cls: "memoria-input-toolbar" });
    this.writingEcho = new WritingEchoController(inputCard, this.inputEl, {
      isEnabled: () => this.settings.enableWritingEcho ?? true,
      getEditingFile: () => this.editingMemo?.file,
      getLexicalIndex: () => this.getRelatedService().getLexicalIndex(),
      getVectors: () => this.getRelatedService().getSemanticIndex().vectors(),
      onReveal: (file) => this.revealMemo({ file }),
      onQuote: (memo) => this.insertEchoQuote(memo),
      isSemanticEnabled: () =>
        (this.settings.enableWritingEcho ?? true) &&
        (this.settings.enableWritingEchoSemantic ?? true),
      ensureSemanticLoaded: () =>
        this.getRelatedService().ensureSemanticLoaded(),
      embedDraft: (text) => this.getRelatedService().embedDraft(text),
      resolveDraftLinks: (draftText, draftFile, excludeFile) =>
        this.getRelatedService().resolveDraftLinks(draftText, draftFile, excludeFile),
    });
    const toolLeft = inputToolbar.createDiv({ cls: "memoria-input-tools" });

    const addTagBtn = toolLeft.createEl("button", {
      cls: "memoria-tool-btn",
      attr: { "aria-label": t("toolbar.insertTag") },
    });
    setIcon(addTagBtn, "hash");
    addTagBtn.addEventListener("click", () => this.insertAtCursor("#"));

    // 引用：插入 @ 并立刻弹出候选（memo / 洞察）。按钮直接用 @ 字形，比 quote 图标直观
    const quoteBtn = toolLeft.createEl("button", {
      cls: "memoria-tool-btn memoria-quote-btn",
      text: "@",
      attr: { "aria-label": t("toolbar.quote") },
    });
    // 不抢 textarea 焦点，否则 blur 会先把候选浮层关掉
    quoteBtn.addEventListener("mousedown", (e) => e.preventDefault());
    // 插入的 @ 会触发 input 事件，联想浮层由 QuoteSuggest 自己打开
    quoteBtn.addEventListener("click", () => this.insertAtCursor("@"));

    const addImageBtn = toolLeft.createEl("button", {
      cls: "memoria-tool-btn",
      attr: { "aria-label": t("toolbar.insertImage") },
    });
    setIcon(addImageBtn, "image");
    addImageBtn.addEventListener("click", () => this.pickImageFromDisk());

    // v1.1.7: 无序列表
    const ulBtn = toolLeft.createEl("button", {
      cls: "memoria-tool-btn",
      attr: { "aria-label": t("toolbar.insertUL") },
    });
    setIcon(ulBtn, "list");
    ulBtn.addEventListener("click", () => this.insertListAtCursor("- "));

    // v1.1.7: 有序列表（v1.1.8 修复：序号自动 +1，而不是永远是 "1."）
    const olBtn = toolLeft.createEl("button", {
      cls: "memoria-tool-btn",
      attr: { "aria-label": t("toolbar.insertOL") },
    });
    setIcon(olBtn, "list-ordered");
    olBtn.addEventListener("click", () => this.insertOrderedListAtCursor());

    // v1.1.7: 任务列表
    const taskBtn = toolLeft.createEl("button", {
      cls: "memoria-tool-btn",
      attr: { "aria-label": t("toolbar.insertTask") },
    });
    setIcon(taskBtn, "square-check");
    taskBtn.addEventListener("click", () => this.insertListAtCursor("- [ ] "));

    const addTableBtn = toolLeft.createEl("button", {
      cls: "memoria-tool-btn",
      attr: { "aria-label": t("toolbar.insertTable") },
    });
    setIcon(addTableBtn, "table");
    addTableBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.showTablePicker(addTableBtn);
    });

    const templateBtn = toolLeft.createEl("button", {
      cls: "memoria-tool-btn",
      attr: { "aria-label": t("toolbar.insertTemplate") },
    });
    setIcon(templateBtn, "layout-template");
    // 不抢 textarea 焦点，浮层里的键盘导航才有意义
    templateBtn.addEventListener("mousedown", (e) => e.preventDefault());
    templateBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openTemplateMenu(
        templateBtn,
        this.settings.templates ?? DEFAULT_TEMPLATES,
        (tpl) => this.insertTemplate(tpl)
      );
    });

    // v1.2.1: 去掉 "Ctrl+Enter · 拖拽/粘贴图片" 提示，让输入区更清爽

    const submitWrap = inputToolbar.createDiv({ cls: "memoria-submit-wrap" });
    // v1.6.0: 编辑模式下可修改时间。新建模式默认隐藏，进入编辑模式时填值并显示。
    //   用原生 datetime-local，iOS 上是滚轮选择器，PC 上是日历 + 时间双控件，
    //   全平台体验一致且零依赖。
    const editDateTimeInput = submitWrap.createEl("input", {
      cls: "memoria-edit-datetime memoria-hidden",
      type: "datetime-local",
      attr: { step: "60", title: t("input.editTimeTitle") },
    });
    this.editDateTimeEl = editDateTimeInput;
    const cancelBtn = submitWrap.createEl("button", {
      cls: "memoria-cancel-btn memoria-hidden",
      text: t("input.cancel"),
    });
    cancelBtn.addEventListener("click", () => this.exitEditMode());
    // 存起来方便 updateEditBanner 切换可见性
    this.editBannerEl = cancelBtn;

    const submitBtn = submitWrap.createEl("button", {
      cls: "memoria-submit-btn",
      attr: {
        "aria-label": t("input.submit"),
        title: t("input.submit"),
      },
    });
    setIcon(submitBtn, "send-horizontal");
    submitBtn.addEventListener("click", () => {
      void this.submitMemo();
    });
  }

  /** 在光标处插入文本。
   *  v2.0.13: 修复 BUG —— 之前 `slice(0,start) + text + slice(end)` 会把选区
   *  替换掉，造成用户全选 + 点 # 等按钮时原文本全部消失。改为：有选区时把选区
   *  文本保留下来夹在 text 后面（即"在选中前插入"），无选区时按原行为。
   *  注意：列表按钮走 insertListAtCursor / insertOrderedListAtCursor 已有专用逻辑，
   *  不会调到这里的选区分支；这里主要保护 # / 链接 / 引用 / 表格 等其他工具按钮。 */
  private insertAtCursor(text: string): void {
    const el = this.inputEl;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    if (start !== end) {
      // 有选区：把选中文本保留下来（插在 text 后面），不丢失用户内容
      // v2.1.0-iter8: 用 replaceTextareaRange 保留 undo stack（修 Ctrl+Z 失效）
      const selected = el.value.slice(start, end);
      replaceTextareaRange(el, start, end, text + selected);
    } else {
      replaceTextareaRange(el, start, end, text);
    }
    el.focus();
    // v1.1.8: 插入内容后也要重新算一次高度
    this.autoResizeInput();
    // v2.0.13: 同步保存草稿（之前只在主 input 监听器里保存，按钮触发的修改没保存到草稿）
    if (!this.editingMemo) this.saveDraft(el.value);
    // v2.0.17: 同步输入卡片展开/收起态
    this.syncInputCardContentState();
  }

  /** 插入模板：占位符展开成纯 Markdown，光标落在 `{{cursor}}` 原来的位置。 */
  private insertTemplate(tpl: MemoTemplate): void {
    const el = this.inputEl;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    const { text, cursorOffset } = expandTemplate(
      tpl.body,
      new Date(),
      getCurrentLocale()
    );
    replaceTextareaRange(el, start, end, text);
    const pos = start + cursorOffset;
    el.focus();
    el.setSelectionRange(pos, pos);
    this.autoResizeInput();
    if (!this.editingMemo) this.saveDraft(el.value);
    this.syncInputCardContentState();
    this.writingEcho?.schedule();
  }

  /** 用选中的文本替换当前选区（粘贴 / 智能粘贴用）。
   *  与 insertAtCursor 的区别：这里是真的"替换"，选中的旧文本不会保留下来。 */
  private replaceSelection(text: string): void {
    const el = this.inputEl;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    replaceTextareaRange(el, start, end, text);
    el.focus();
    this.autoResizeInput();
    if (!this.editingMemo) this.saveDraft(el.value);
    this.syncInputCardContentState();
  }

  /** 在 value 里找"裸"的 url：前后都必须是行首/行尾或空白，
   *  这样 `https://a.com` 永远不会截断 `https://a.com/x`，
   *  也不会动 `<https://a.com>` / `[x](https://a.com)` 里的链接。
   *  多个合法命中时取离 insertedAt 最近的那个。 */
  private findBareUrlIndex(value: string, url: string, near: number): number {
    let best = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    let index = value.indexOf(url);
    while (index >= 0) {
      const afterIndex = index + url.length;
      const beforeOk =
        index === 0 || /\s/.test(value.charAt(index - 1));
      const afterOk =
        afterIndex >= value.length || /\s/.test(value.charAt(afterIndex));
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
  }

  /** 把还没被 Markdown 包住的裸链接换成 `[title](url)`。
   *  meta 记录粘贴那一刻的会话 / 编辑对象 / 插入位置：异步回来时只要其中任何一项
   *  变了（用户已经发送、切换了编辑对象或关掉了视图）就整条作废。 */
  private applyFetchedUrlTitle(
    url: string,
    title: string | null,
    meta: { sessionId: number; editingFile?: string; insertedAt: number }
  ): void {
    if (!title) return;
    if (meta.sessionId !== this.inputSessionId) return;
    if ((this.editingMemo?.file ?? undefined) !== meta.editingFile) return;
    const el = this.inputEl;
    if (!el || !el.isConnected) return;
    if (this.inputComposing) {
      // 组字中：排队（覆盖掉更早排队的那个），compositionend 时重新走一遍校验。
      this.pendingUrlTitleUpdate = () => {
        this.applyFetchedUrlTitle(url, title, meta);
      };
      return;
    }
    try {
      const value = el.value;
      const index = this.findBareUrlIndex(value, url, meta.insertedAt);
      if (index < 0) return;
      const replacement = formatMarkdownLink(title, url);
      const selStart = el.selectionStart ?? value.length;
      const selEnd = el.selectionEnd ?? value.length;
      const delta = replacement.length - url.length;
      const end = index + url.length;
      const shift = (pos: number): number =>
        pos <= index
          ? pos
          : pos >= end
            ? pos + delta
            : index + replacement.length;
      const nextStart = shift(selStart);
      const nextEnd = shift(selEnd);
      // 走 replaceTextareaRange 而不是直接改 value：浏览器 Ctrl+Z 撤销栈要留着。
      replaceTextareaRange(el, index, end, replacement);
      el.setSelectionRange(nextStart, nextEnd);
      if (!this.editingMemo) this.saveDraft(el.value);
      this.autoResizeInput();
      this.syncInputCardContentState();
    } catch (error: unknown) {
      console.error("[Mote] Failed to apply fetched URL title:", error);
    }
  }

  /**
   * v1.1.8: 让 textarea 高度跟随内容自适应
   * - 先 reset height = auto 让浏览器重算 scrollHeight
   * - 再 set height = scrollHeight
   * - CSS 上有 max-height: 40vh，超过会自动出现内部滚动条
   */
  private autoResizeInput(): void {
    const el = this.inputEl;
    if (!el) return;
    // 手机编辑态占满主栏剩余高度，文本在框内滚动，不能按内容把卡片撑出屏幕。
    if (this.isFabMode() && this.contentEl.hasClass("is-fab-expanded")) {
      el.setCssStyles({ height: "" });
      return;
    }
    // v2.0.17: 给 height 设 inline 值时临时禁用 transition，避免 0.7s 慢动画拖住打字手感
    //   （CSS 里的 transition 覆盖 min-height + height 两者，下一帧恢复）。
    el.classList.add("memoria-no-transition");

    // v2.0.17-iter15: 空内容直接清 inline height，让 CSS min-height 接管。
    //   这一步必须放在 scrollHeight 测量之前 —— 否则会踩这个坑：
    //   不同用户的字体/lineHeight/padding 下，空 textarea 的 scrollHeight 可能
    //   > 96px（实测有用户是 98px）。原逻辑会判定"内容超展开态 min"
    //   把 inline height 锁成 98px，blur 后 CSS min-height 已经降到 40，
    //   但 inline height 优先级高，textarea 卡在 98px 不收回。
    //
    //   只要 value 为空，无论字体多大都肯定不需要撑高，直接清 inline 即可。
    if (el.value.length === 0) {
      el.setCssStyles({ height: "" });
      window.requestAnimationFrame(() => {
        el.classList.remove("memoria-no-transition");
      });
      return;
    }

    el.setCssStyles({ height: "auto" });
    // 加 2px 吸收边界误差，避免 scrollHeight 比实际需要略小导致行末被裁
    const contentHeight = el.scrollHeight + 2;
    // v2.0.17: 渐进式披露的收起/展开态由 CSS 的 min-height 负责过渡动画
    //   （纯 CSS 的 0.7s cubic-bezier，丝滑感）。这里 JS 只关心一件事：
    //   **输入内容是否多到需要超过默认高度撑高 textarea**。
    //
    //   - 内容高度 ≤ 展开态 min（空或 1-3 行）→ 不设 inline height，让 CSS min-height 决定视觉
    //   - 内容高度 > 展开态 min（≥ 4 行）→ 设 inline height = scrollHeight，让 textarea 撑高
    //   注意不能读 getComputedStyle().minHeight：那是**当前**状态的值，收起态只有 40px，
    //   恢复草稿时会误判成"内容够高"，把两行草稿锁在 46px。读样式表里的展开态变量才准。
    const expandedMin =
      parseFloat(
        getComputedStyle(el).getPropertyValue("--memoria-input-min")
      ) || 0;
    if (contentHeight <= expandedMin) {
      // 内容不够撑高，让 CSS min-height 掌控（收起时 40，展开时 96）
      el.setCssStyles({ height: "" });
    } else {
      // 内容超过展开态最小值，按 scrollHeight 撑高
      el.setCssStyles({ height: `${contentHeight}px` });
    }
    // 下一帧恢复 transition（hover/focus 切换时动画正常）
    window.requestAnimationFrame(() => {
      el.classList.remove("memoria-no-transition");
    });
  }

  /**
   * v2.0.17: 同步输入卡片的 has-content 状态。
   * 设计：输入卡片默认处于"收起态"（textarea 矮、工具栏图标变灰、发送按钮淡色），
   *   节省阅读区垂直空间。有以下任一情况时进入"展开态"：
   *   1. 鼠标 hover / 输入框聚焦（纯 CSS，见 :hover / :focus-within）
   *   2. 输入框已有内容（本方法通过加 .has-content class 控制）
   *   3. 编辑模式（复用已有的 .is-editing class）
   *   4. 拖拽图片中（复用已有的 .dragging class）
   *
   * 这样用户打到一半切去看笔记卡片（鼠标离开输入框）时，输入框不会意外塌下去把草稿挤走。
   */
  private syncInputCardContentState(): void {
    if (!this.inputEl) return;
    const card = this.inputEl.closest(".memoria-input-card");
    if (!card) return;
    const hasContent = this.inputEl.value.length > 0;
    card.toggleClass("has-content", hasContent);
  }



  /**
   * v1.1.7: 插入列表前缀（无序 `- ` / 任务 `- [ ] `）
   * - 如果光标在行首或文档开头 → 直接插入 `prefix`
   * - 否则先补一个换行 → 再插入 `prefix`
   * 这样连续点按钮可以快速生成多条
   *
   * v2.0.13: 修复 BUG —— 之前如果用户**选中了文本**再点列表按钮，selectionStart!==selectionEnd
   *   走 insertAtCursor 会把选区替换成只有前缀的字符串，**用户原文本全部丢失**！
   *   修复：检测到有选区时，把选中文本按行拆开，每行前面加列表前缀（多行时每一项都成为列表项），
   *   单行时直接 `prefix + 选中文本` 包起来变成一个列表项。和 flomo / Typora / VSCode 行为一致。
   */
  private insertListAtCursor(prefix: string): void {
    const el = this.inputEl;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    if (start !== end) {
      // 有选区：把选中文本按行拆开，每行加前缀
      const selected = el.value.slice(start, end);
      const lines = selected.split("\n");
      const wrapped = lines.map((ln) => `${prefix}${ln}`).join("\n");
      // 如果选区不是从行首开始，需要在 wrapped 前面补一个换行让列表干净起始
      const before = el.value.slice(0, start);
      const atLineStart = start === 0 || before.endsWith("\n");
      const finalText = atLineStart ? wrapped : `\n${wrapped}`;
      // v2.1.0-iter8: 保留 undo stack
      replaceTextareaRange(el, start, end, finalText);
      el.focus();
      this.autoResizeInput();
      // v1.1.7: 草稿持久化
      if (!this.editingMemo) this.saveDraft(el.value);
      return;
    }
    // 无选区：原有行为
    const pos = start;
    const before = el.value.slice(0, pos);
    const atLineStart = pos === 0 || before.endsWith("\n");
    this.insertAtCursor(atLineStart ? prefix : `\n${prefix}`);
  }

  /**
   * v1.1.8: 插入有序列表前缀，自动计算序号
   * 规则：
   *   1. 向上扫描"光标所在行之前"的连续有序列表行（`N. ` 开头）
   *   2. 找到最近一个序号 → next = 该序号 + 1
   *   3. 找不到 / 不连续 → 从 1 开始
   *
   * 场景示例：
   *   a) 空输入框连点 3 次 → `1. \n2. \n3. `
   *   b) 已写 "第一段文字\n\n" 光标在末尾 → 插入 `1. `（不连续，从 1 开始）
   *   c) 已写 "5. abc\n" 光标在末尾 → 插入 `6. `
   *
   * v2.0.13: 同 insertListAtCursor，修复"选中文本被前缀替换"的 BUG。
   *   有选区时按行拆开，每行加递增序号（`1. ` `2. ` `3. ` ...），不再丢失原文本。
   */
  private insertOrderedListAtCursor(): void {
    const el = this.inputEl;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    if (start !== end) {
      // 有选区：每行加递增序号
      const selected = el.value.slice(start, end);
      const lines = selected.split("\n");
      const wrapped = lines.map((ln, i) => `${i + 1}. ${ln}`).join("\n");
      const before = el.value.slice(0, start);
      const atLineStart = start === 0 || before.endsWith("\n");
      const finalText = atLineStart ? wrapped : `\n${wrapped}`;
      // v2.1.0-iter8: 保留 undo stack
      replaceTextareaRange(el, start, end, finalText);
      el.focus();
      this.autoResizeInput();
      if (!this.editingMemo) this.saveDraft(el.value);
      return;
    }
    // 无选区：原有行为
    const pos = start;
    const before = el.value.slice(0, pos);
    const atLineStart = pos === 0 || before.endsWith("\n");

    // 从光标位置向上找"紧邻的连续有序列表"
    // 方式：把 before 去掉末尾换行后按行分割，从末行往前看
    const trimmedBefore = atLineStart
      ? before.replace(/\n$/, "")
      : before;
    const lines = trimmedBefore.split("\n");
    const olRe = /^(\d+)\.\s/;
    let nextNum = 1;
    // 从末行往前扫描，找到第一个非空行
    for (let i = lines.length - 1; i >= 0; i--) {
      const ln = lines[i];
      if (ln.trim() === "") {
        // 空行 → 列表中断，从 1 开始
        break;
      }
      const m = ln.match(olRe);
      if (m) {
        nextNum = parseInt(m[1], 10) + 1;
        break;
      }
      // 非空且不是有序列表行 → 中断，从 1 开始
      break;
    }

    const prefix = `${nextNum}. `;
    this.insertAtCursor(atLineStart ? prefix : `\n${prefix}`);
  }

  /**
   * v1.1.9: 列表行 Tab / Shift+Tab 缩进
   * - 只在"当前行是列表行"（无序/有序/任务）时生效，普通文本不拦截 Tab
   * - 行首插入/删除 2 空格
   * 返回 true 表示已处理（外部应 preventDefault），false 则放行
   */
  private handleListIndent(shift: boolean): boolean {
    const el = this.inputEl;
    const pos = el.selectionStart ?? 0;
    const text = el.value;

    // 找当前行范围
    const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
    let lineEnd = text.indexOf("\n", pos);
    if (lineEnd === -1) lineEnd = text.length;
    const curLine = text.slice(lineStart, lineEnd);

    // 只处理列表行（允许任意数量的前导空格作为现有缩进）
    const listRe = /^(\s*)(?:[-*]\s+\[[ xX]\]\s|[-*]\s|\d+\.\s)/;
    if (!listRe.test(curLine)) return false;

    let newLine: string;
    let shift2: number; // 光标需要跟随移动的字符数
    if (shift) {
      // Shift+Tab：去掉行首 1-2 个空格
      if (curLine.startsWith("  ")) {
        newLine = curLine.slice(2);
        shift2 = -2;
      } else if (curLine.startsWith(" ")) {
        newLine = curLine.slice(1);
        shift2 = -1;
      } else {
        return true; // 已经最左，吃掉 Tab 但不动
      }
    } else {
      // Tab：行首加 2 空格
      newLine = "  " + curLine;
      shift2 = 2;
    }

    // v2.1.0-iter8: 替换整行，保留 undo stack
    replaceTextareaRange(el, lineStart, lineEnd, newLine);
    const newPos = Math.max(lineStart, pos + shift2);
    el.setSelectionRange(newPos, newPos);
    // 走一次 input 路径：存草稿 + autoResize
    if (!this.editingMemo) this.saveDraft(el.value);
    this.autoResizeInput();
    return true;
  }

  /**
   * v1.1.9: 列表项 Enter 智能续行
   * 规则：
   *   1. 当前行是 "<indent>- [ ] 内容" → 新行 "<indent>- [ ] "
   *   2. 当前行是 "<indent>- 内容" → 新行 "<indent>- "
   *   3. 当前行是 "<indent>N. 内容" → 新行 "<indent>(N+1). "
   *   4. 当前行是空列表项（只剩前缀）→ 清空当前行前缀 + 插入换行（退出列表）
   *   5. 光标不在行尾（在中间） → 不介入，走浏览器默认 Enter
   * 返回 true 表示已处理（外部应 preventDefault）
   */
  private handleListContinuation(): boolean {
    const el = this.inputEl;
    const pos = el.selectionStart ?? 0;
    // 选区（如果用户选中了一段 → 不介入）
    if (el.selectionStart !== el.selectionEnd) return false;

    const text = el.value;
    const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
    let lineEnd = text.indexOf("\n", pos);
    if (lineEnd === -1) lineEnd = text.length;
    const curLine = text.slice(lineStart, lineEnd);

    // 光标必须在行尾（否则 Enter 会被误用成"切行"）
    if (pos !== lineEnd) return false;

    // 各类列表行正则（捕获前缀供后续复用）
    // 注意：任务必须先匹配（它以 - 开头），否则会被无序吃掉
    const taskRe = /^(\s*)([-*]\s+)\[[ xX]\](\s+)(.*)$/;
    const ulRe = /^(\s*)([-*]\s+)(.*)$/;
    const olRe = /^(\s*)(\d+)(\.\s+)(.*)$/;

    let mTask = curLine.match(taskRe);
    if (mTask) {
      const [, indent, bullet, space, body] = mTask;
      if (body === "") {
        // 空任务项 → 退出列表
        this.replaceLineAndInsertNewline(lineStart, lineEnd);
      } else {
        const newPrefix = `\n${indent}${bullet}[ ]${space}`;
        this.insertAtCursor(newPrefix);
      }
      return true;
    }

    let mOl = curLine.match(olRe);
    if (mOl) {
      const [, indent, num, dot, body] = mOl;
      if (body === "") {
        this.replaceLineAndInsertNewline(lineStart, lineEnd);
      } else {
        const next = parseInt(num, 10) + 1;
        this.insertAtCursor(`\n${indent}${next}${dot}`);
      }
      return true;
    }

    let mUl = curLine.match(ulRe);
    if (mUl) {
      const [, indent, bullet, body] = mUl;
      if (body === "") {
        this.replaceLineAndInsertNewline(lineStart, lineEnd);
      } else {
        this.insertAtCursor(`\n${indent}${bullet}`);
      }
      return true;
    }

    // 当前行不是列表行 → 放行浏览器默认
    return false;
  }

  /** v1.1.9 辅助：把 [lineStart,lineEnd) 这一行清空并插入换行（用于"空列表项退出列表"）
   *  v2.1.0-iter8: 改用 replaceTextareaRange 保留 undo stack */
  private replaceLineAndInsertNewline(lineStart: number, lineEnd: number): void {
    const el = this.inputEl;
    // 把这一行替换为空，再在原位置插入一个换行
    replaceTextareaRange(el, lineStart, lineEnd, "\n");
    const newPos = lineStart + 1;
    el.setSelectionRange(newPos, newPos);
    if (!this.editingMemo) this.saveDraft(el.value);
    this.autoResizeInput();
  }

  /**
   * 点击"插入表格"按钮 -> 弹出 8×8 网格让用户选行列数
   *
   * 桌面端：参考 Word/Notion —— hover 高亮选区，点击确认插入
   * 手机端（v1.1.7）：手指没有 hover，改为"点哪格就插多大"的 tap-to-insert 模式。
   *   每格会显示小数字提示（如 "3×4"），点击即立即插入并关闭弹层。
   */
  private showTablePicker(anchor: HTMLElement): void {
    // 若已有弹层则关闭
    const existing = activeDocument.querySelector(".memoria-table-picker");
    if (existing) {
      existing.remove();
      return;
    }

    // v1.1.15: 尺寸精简
    //   - 桌面 8×8 → 6×6（真实笔记里 6 列以上的 md 表格几乎不存在，精简后一眼看全）
    //   - 手机 8×8 32px → 5×5 36px（更大的点击热区 + 5×5 在任何手机上都放得下，不再溢出屏幕）
    const isMobile = Platform.isMobile;
    const MAX = isMobile ? 5 : 6;
    const pop = activeDocument.body.createDiv({
      cls: "memoria-table-picker" + (isMobile ? " is-mobile" : ""),
    });

    // 标题 & 尺寸提示
    const label = pop.createDiv({
      cls: "memoria-table-picker-label",
      text: isMobile ? "点击格子直接插入" : "0 × 0",
    });

    const grid = pop.createDiv({ cls: "memoria-table-picker-grid" });
    const cells: HTMLElement[][] = [];
    for (let r = 0; r < MAX; r++) {
      cells[r] = [];
      for (let c = 0; c < MAX; c++) {
        const cell = grid.createDiv({ cls: "memoria-table-picker-cell" });
        cell.dataset.row = String(r);
        cell.dataset.col = String(c);
        // 手机端：给每个格子显示 "R×C" 小数字，让用户明确知道点了会插几行几列
        if (isMobile) {
          cell.createSpan({
            cls: "memoria-table-picker-cell-text",
            text: `${r + 1}×${c + 1}`,
          });
        }
        cells[r][c] = cell;
      }
    }

    let selR = 0;
    let selC = 0;
    const updateHighlight = (r: number, c: number) => {
      selR = r;
      selC = c;
      for (let i = 0; i < MAX; i++) {
        for (let j = 0; j < MAX; j++) {
          cells[i][j].toggleClass("is-active", i <= r && j <= c);
        }
      }
      label.setText(`${r + 1} × ${c + 1}`);
    };

    // 桌面端：hover 预览 + click 确认
    if (!isMobile) {
      grid.addEventListener("mouseover", (e) => {
        const t = e.target as HTMLElement;
        if (!t.hasClass("memoria-table-picker-cell")) return;
        const r = parseInt(t.dataset.row ?? "0", 10);
        const c = parseInt(t.dataset.col ?? "0", 10);
        updateHighlight(r, c);
      });

      grid.addEventListener("click", (e) => {
        const t = e.target as HTMLElement;
        if (!t.hasClass("memoria-table-picker-cell")) return;
        this.insertTable(selR + 1, selC + 1);
        pop.remove();
      });
    } else {
      // 手机端：单击即插，不需要 hover 预览
      grid.addEventListener("click", (e) => {
        let t = e.target as HTMLElement;
        // 允许点到格子里的 span
        if (!t.hasClass("memoria-table-picker-cell")) {
          t = t.closest(".memoria-table-picker-cell") as HTMLElement;
        }
        if (!t) return;
        const r = parseInt(t.dataset.row ?? "0", 10);
        const c = parseInt(t.dataset.col ?? "0", 10);
        this.insertTable(r + 1, c + 1);
        pop.remove();
      });
    }

    // v1.1.15: 定位策略
    //   - 桌面：贴在按钮下方（和之前一致），但加入视口右/下边界夹紧，
    //     避免窗口变窄时弹层被裁掉右半边
    //   - 手机：直接屏幕居中（原来贴按钮，按钮在工具栏中右部，弹层会溢出屏幕右边）
    //   都要等一帧再测量（让 grid 渲染完拿到真实尺寸）
    if (isMobile) {
      // 在导航上方的可见区域里居中，而不是整屏正中（正中会把格子压进菜单）。
      const visible = visibleViewport(activeDocument);
      const inset = Math.max(0, window.innerHeight - visible.height);
      pop.setCssStyles({
        left: "50%",
        top: `calc(50% - ${Math.round(inset / 2)}px)`,
        transform: "translate(-50%, -50%)",
      });
    } else {
      const rect = anchor.getBoundingClientRect();
      // 先放到按钮下方
      pop.setCssStyles({
        left: `${Math.round(rect.left)}px`,
        top: `${Math.round(rect.bottom + 6)}px`,
      });
      // 下一帧根据实际尺寸夹紧（避免右侧溢出）
      window.requestAnimationFrame(() => {
        const pr = pop.getBoundingClientRect();
        const visible = visibleViewport(activeDocument);
        const vw = visible.width;
        const vh = visible.height;
        if (pr.right > vw - 8) {
          pop.setCssStyles({ left: `${Math.max(8, vw - pr.width - 8)}px` });
        }
        if (pr.bottom > vh - 8) {
          // 下方放不下 → 翻到按钮上方
          pop.setCssStyles({ top: `${Math.max(8, rect.top - pr.height - 6)}px` });
        }
      });
    }

    // 点击弹层外关闭（v1.1.15: 同时监听 mousedown 和 touchstart，兼容手机）
    const closeOnOutside = (e: Event) => {
      const t = e.target as Node;
      if (!pop.contains(t) && t !== anchor) {
        pop.remove();
        activeDocument.removeEventListener("mousedown", closeOnOutside, true);
        activeDocument.removeEventListener("touchstart", closeOnOutside, true);
      }
    };
    // 延后一帧注册，避免和当前点击事件冲突
    window.setTimeout(() => {
      activeDocument.addEventListener("mousedown", closeOnOutside, true);
      activeDocument.addEventListener("touchstart", closeOnOutside, true);
    }, 0);
    // v1.1.15: 视图关闭时清理残留弹层（防止切视图后还挂在 body 上）
    this.register(() => {
      pop.remove();
      activeDocument.removeEventListener("mousedown", closeOnOutside, true);
      activeDocument.removeEventListener("touchstart", closeOnOutside, true);
    });
  }

  /** 在光标位置插入一个 rows × cols 的空 md 表格模板 */
  private insertTable(rows: number, cols: number): void {
    const header = "| " + Array(cols).fill("  ").join(" | ") + " |";
    const sep = "| " + Array(cols).fill("--").join(" | ") + " |";
    const body = Array(Math.max(0, rows - 1))
      .fill(null)
      .map(() => "| " + Array(cols).fill("  ").join(" | ") + " |");

    const lines = [header, sep, ...body];
    const el = this.inputEl;
    // 表格前后各补一个空行（方便 md 解析和用户继续编辑）
    let prefix = "";
    let suffix = "\n";
    const val = el.value;
    const start = el.selectionStart ?? val.length;
    const beforeChar = val.slice(0, start);
    // 如果前面不是开头且最后一个字符不是换行，补一个空行
    if (beforeChar.length > 0 && !beforeChar.endsWith("\n\n")) {
      prefix = beforeChar.endsWith("\n") ? "\n" : "\n\n";
    }
    const afterChar = val.slice(start);
    if (afterChar && !afterChar.startsWith("\n")) {
      suffix = "\n\n";
    }

    const text = prefix + lines.join("\n") + suffix;
    this.insertAtCursor(text);
  }

  /** 用浏览器 file picker 选图片 */
  private pickImageFromDisk(): void {
    // iOS may discard a detached, locally scoped file input while Photos/Camera is
    // open. Keep one attached to the active document and referenced by the view
    // until the picker returns.
    this.disposeImagePicker();

    const inp = activeDocument.createElement("input");
    inp.type = "file";
    inp.accept = "image/*";
    inp.multiple = true;
    inp.tabIndex = -1;
    inp.className = "memoria-image-picker";
    inp.setAttribute("aria-hidden", "true");

    inp.addEventListener("change", () => {
      const files = Array.from(inp.files ?? []);
      this.disposeImagePicker(inp);
      void this.importSelectedImages(files).catch((err: unknown) => {
        console.error("[Mote] Failed to import selected image:", err);
      });
    }, { once: true });
    inp.addEventListener("cancel", () => {
      this.disposeImagePicker(inp);
    }, { once: true });

    activeDocument.body.appendChild(inp);
    this.imagePickerEl = inp;
    inp.value = "";
    inp.click();
  }

  private disposeImagePicker(inp: HTMLInputElement | null = this.imagePickerEl): void {
    if (!inp) return;
    if (this.imagePickerEl === inp) this.imagePickerEl = null;
    inp.remove();
  }

  private async importSelectedImages(files: File[]): Promise<void> {
    for (const file of files) {
      await this.handleImageFile(file);
    }
  }

  /** 把一张图片保存到附件目录，并把 ![[]] 引用插入输入框 */
  private async handleImageFile(file: File): Promise<void> {
    try {
      const ext = (file.name.split(".").pop() || "png").toLowerCase();
      const buf = await file.arrayBuffer();
      const path = await this.store.saveImageAttachment(buf, ext);
      // 用 wikilink，简洁且 Obsidian 原生支持
      const fileName = path.split("/").pop() ?? path;
      const ref = `![[${fileName}]]`;
      // 如果输入框非空且最后一个字符不是换行，先补一个换行
      if (this.inputEl.value && !/\n$/.test(this.inputEl.value)) {
        this.insertAtCursor("\n" + ref + "\n");
      } else {
        this.insertAtCursor(ref + "\n");
      }
      new Notice(t("notice.imageSaved", { name: fileName }));
    } catch (e) {
      console.error(e);
      new Notice(t("notice.imageFailed", { msg: (e as Error).message }));
    }
  }

  /** v2.0.17: 根据设置的 sendHotkey 判断当前 keydown 是否应触发"发送"
   *  两种模式**完全互斥**：
   *  - "enter"      ：仅纯 Enter 触发发送；Shift+Enter 换行；Ctrl/Cmd+Enter 不触发（让浏览器默认换行）
   *  - "ctrl-enter" ：仅 Ctrl/Cmd+Enter 触发发送；纯 Enter 换行 / 列表续行
   *  IME 保护：仅在"纯 Enter 发送"时考虑（中文输入法确认候选词也是 Enter）；
   *            带 Ctrl/Cmd 修饰键时 IME 不会劫持，无需考虑
   */
  private shouldSendOnKeydown(e: KeyboardEvent): boolean {
    if (e.key !== "Enter") return false;
    const mode = this.settings.sendHotkey;
    const isMod = e.ctrlKey || e.metaKey;
    const isShift = e.shiftKey;
    if (mode === "enter") {
      // enter 模式：只有**纯 Enter**算发送
      if (isMod || isShift) return false;
      // IME 组合态下 Enter 是"确认候选词"，不发送
      if (
        e.isComposing ||
        (e as KeyboardEvent & { keyCode?: number }).keyCode === 229
      ) {
        return false;
      }
      return true;
    }
    // mode === "ctrl-enter"：只有 Ctrl/Cmd+Enter 算发送（Shift 组合不算）
    if (isMod && !isShift) return true;
    return false;
  }


  private async submitMemo(): Promise<void> {
    const text = this.inputEl.value.trim();
    if (!text) return;
    // 发送即结束本次输入会话：还挂在路上的"标题回填"回调必须作废。
    this.inputSessionId++;
    const wasEditing = this.editingMemo !== null;
    try {
      if (this.editingMemo) {
        // v1.6.0: 编辑模式可以同时改时间和内容。
        //   读取 datetime-local input：值是 "yyyy-MM-ddTHH:mm" 格式，
        //   按本地时区解析（new Date('yyyy-MM-ddTHH:mm') 在所有浏览器都按本地时区解析）。
        const dtStr = this.editDateTimeEl?.value ?? "";
        const origStr = `${this.editingMemo.date}T${this.editingMemo.time}`;
        const timeChanged = dtStr && dtStr !== origStr;

        if (timeChanged) {
          const newDate = new Date(dtStr);
          if (isNaN(newDate.getTime())) {
            new Notice(t("notice.invalidTime"));
            return;
          }
          await this.store.editMemoDateTime(this.editingMemo, newDate, text);
          new Notice(t("notice.updatedWithTime"));
        } else {
          // 时间没动，走原有路径只改内容
          await this.store.editMemo(this.editingMemo, text);
          new Notice(t("notice.updated"));
        }
        this.exitEditMode();
      } else {
        // v2.0.13: 当侧栏点了某个标签做筛选时，新建 memo 自动追加该标签
        //   （和 flomo / Thino 的行为一致 —— 在 #工作 视图下记录默认带 #工作）
        //   只对 filter.tag 生效，预设视图（today/pinned 等）不动。
        //   规则：
        //     1. 仅当 filter.tag 不为空时触发
        //     2. 用户已经在文本里手打了相同标签 → 不重复加
        //     3. 标签作为新行追加在末尾，不破坏用户原排版
        const finalText = this.appendActiveTagIfMissing(text);
        await this.store.addMemo(finalText);
        new Notice(t("notice.saved"));
      }
      // v1.1.14: 接入 settings.clearAfterSave（之前无条件清空，设置项形同虚设）
      //   编辑模式下 exitEditMode() 已经把 inputEl 恢复为草稿，此处不再强清；
      //   新建模式按用户设置决定。
      if (!wasEditing && this.settings.clearAfterSave) {
        this.inputEl.value = "";
        this.clearDraft();
      }
      // v2.0.17-iter14: 发送完成后让 textarea 失焦，触发渐进式披露动画收起
      //   （对齐 flomo 体验：发完一条 = 一个完整动作的结束 = 视觉重置）。
      //   仅在「新建模式 + clearAfterSave 开启」时 blur ——
      //   - 编辑模式下 exitEditMode 自有焦点逻辑
      //   - 关闭 clearAfterSave 的用户希望保留文本继续编辑，不强制失焦
      //
      //   ⚠️ 顺序很关键：必须先 blur 后 autoResizeInput()。如果先 autoResize：
      //   此时 is-focused 还在 → CSS min-height=96px → 空 textarea 的 scrollHeight
      //   被算成约 98px > expandedMin 96 → autoResize 设 inline height=98px →
      //   后续 blur 移除 is-focused 让 CSS min-height 变 40，但 inline height=98px
      //   优先级更高，textarea 死死卡在 98px。
      if (!wasEditing && this.settings.clearAfterSave) {
        this.inputEl.blur();
      }
      // v1.1.8: 清空后高度回到 min；没清空也重算一次（autoResize 幂等）
      this.autoResizeInput();
      // v2.0.17: 清空后让输入卡片回到收起态
      this.syncInputCardContentState();
      // 草稿已经发出去（或编辑已退出），回响条不该继续挂着上一条草稿的结果
      this.writingEcho?.reset();
      // v2.2.0: 移动端 FAB 模式下，发送成功后自动收回到 FAB 入口
      //   - 仅 fab 模式 + 新建（不是编辑）+ 已开启清空 时收起
      //   - 不打扰编辑模式（编辑路径自有逻辑）
      if (
        !wasEditing &&
        this.settings.clearAfterSave &&
        this.isFabMode()
      ) {
        // 强制收起（force=true 跳过"有内容则不收"的保护，因为我们刚清完内容）
        this.collapseFabInput(true);
      }
    } catch (e) {
      console.error(e);
      new Notice(t("notice.saveFailed", { msg: (e as Error).message }));
    }
  }

  /** v2.0.13: 如果当前侧栏正按某标签筛选，把该标签自动追加到新 memo 末尾。
   *   - 用户已包含同名标签则不重复（按 tag 完整匹配 #foo / #foo/bar）
   *   - 多语言无关，纯文本匹配
   *   - 不修改"编辑已有 memo"路径，只对新建生效 */
  private appendActiveTagIfMissing(text: string): string {
    const activeTag = this.filter.tag;
    if (!activeTag) return text;
    const existingTags = new Set(extractTags(text));
    // 已存在该标签或其子标签 → 不追加
    if (existingTags.has(activeTag)) return text;
    for (const ex of existingTags) {
      if (ex.startsWith(activeTag + "/")) return text;
    }
    // 追加到末尾，前面补换行让标签独占一行（视觉清爽）
    const sep = text.endsWith("\n") ? "" : "\n";
    return `${text}${sep}#${activeTag}`;
  }

  /** v1.1.7: 草稿持久化（localStorage）
   *  v1.1.14: key 带上 vault 名，避免在多 vault 之间切换时草稿串味。
   */
  private static DRAFT_KEY_PREFIX = "memoria:input-draft";
  private draftKey(): string {
    try {
      return `${MemoriaView.DRAFT_KEY_PREFIX}:${this.app.vault.getName()}`;
    } catch {
      return MemoriaView.DRAFT_KEY_PREFIX;
    }
  }
  private saveDraft(text: string): void {
    try {
      const key = this.draftKey();
      if (text.trim() === "") {
        window.localStorage.removeItem(key);
      } else {
        // v1.4.11: 草稿大小上限保险丝。
        //   localStorage 上限一般 5-10MB，如果有人不小心往输入框粘了一个 base64 大图片，
        //   过去会写进草稿，塞爆 localStorage 影响其他插件。
        //   正常粘贴图片走 handleImageFile 已经会转成附件，不会落到草稿里；
        //   这里只是防御性兜底。超过 512KB 直接跳过写入。
        if (text.length > 512 * 1024) return;
        window.localStorage.setItem(key, text);
      }
    } catch {
      /* localStorage 可能被禁用，忽略 */
    }
  }
  private loadDraft(): string {
    try {
      return window.localStorage.getItem(this.draftKey()) ?? "";
    } catch {
      return "";
    }
  }
  private clearDraft(): void {
    try {
      window.localStorage.removeItem(this.draftKey());
    } catch {
      /* ignore */
    }
  }

  private isMobileSidebarLayout(): boolean {
    return this.narrowSidebarLayout;
  }

  private syncSidebarLayout(): void {
    const width = this.contentEl.clientWidth;
    if (!width) return; // Hidden tabs should keep their last measured layout.
    // 抽屉与否只看"面板有多宽"，因为面板才是真正被挤压的东西。
    // 手机和 iPad 全屏时面板=窗口；iPad 分屏时面板远窄于窗口。
    const narrow = width <= NARROW_PANE_WIDTH;
    if (narrow !== this.narrowSidebarLayout) {
      this.contentEl.removeClass("memoria-sidebar-open");
    }
    this.narrowSidebarLayout = narrow;
    // CSS 断点量的是窗口，窗口本身够窄时已经画成抽屉了；
    // 只有"面板窄、窗口不窄"（iPad 分屏、桌面侧边 pane）才需要这层补丁。
    this.contentEl.toggleClass("memoria-narrow-panel", isNarrowPane(this.contentEl));
    if (!Platform.isMobile) {
      this.contentEl.toggleClass("memoria-sidebar-collapsed", !narrow && this.settings.sidebarCollapsed);
    } else if (narrow) {
      this.contentEl.removeClass("memoria-sidebar-collapsed");
    }
    this.syncFabMode();
    this.syncSidebarControls();
  }

  private syncSidebarControls(): void {
    const open = this.isMobileSidebarLayout()
      ? this.contentEl.hasClass("memoria-sidebar-open")
      : !this.contentEl.hasClass("memoria-sidebar-collapsed");
    this.sidebarEl.inert = !open;
    this.sidebarEl.setAttr("aria-hidden", String(!open));
    if (this.sidebarToggleEl) {
      this.sidebarToggleEl.setAttr("aria-expanded", String(open));
      setIcon(this.sidebarToggleEl, this.isMobileSidebarLayout()
        ? "menu" : open ? "panel-left-close" : "panel-left-open");
    }
  }

  /** 切换侧栏抽屉（移动端用） */
  private toggleSidebar(open: boolean): void {
    this.contentEl.toggleClass("memoria-sidebar-open", open);
    this.syncSidebarControls();
  }

  /** 抽屉里选完筛选项就该把抽屉收起来，否则结果被抽屉盖住，
   *  用户还得自己点一下蒙版。只对"抽屉"布局生效，桌面不碰。 */
  private closeSidebarAfterPick(): void {
    if (this.isMobileSidebarLayout() && this.contentEl.hasClass("memoria-sidebar-open")) {
      this.toggleSidebar(false);
    }
  }

  /** 收起桌面侧栏，让主内容区获得完整宽度 */
  private toggleDesktopSidebar(collapsed: boolean): void {
    if (!Platform.isMobile) this.settings.sidebarCollapsed = collapsed;
    this.contentEl.toggleClass("memoria-sidebar-collapsed", collapsed);
    if (collapsed) this.toggleSidebar(false);
    this.syncSidebarControls();
    if (Platform.isMobile) return;
    void this.plugin.saveSettings().catch((error: unknown) => {
      console.error("[Mote] Failed to save sidebar state:", error);
    });
  }

  /** v2.0.0: 导出当前筛选结果到 vault 的 Memoria/exports/ 目录 */
  private async doExport(format: ExportFormat): Promise<void> {
    try {
      const memos = this.getFilteredMemos();
      if (memos.length === 0) {
        new Notice(t("notice.exportEmpty"));
        return;
      }
      const desc = this.describeCurrentFilter();
      const folder = `${this.settings.folder}/exports`;
      const path = await exportMemos(this.app, {
        format,
        memos,
        filterDesc: desc,
        exportFolder: folder,
      });
      // v2.0.5: 导出后行为按格式区分
      //   - md：Obsidian 原生能读，直接在新 tab 打开方便预览
      //   - html / json：Obsidian 不渲染 HTML / JSON，openFile 会创建空白 tab 让用户困惑
      //                  → 只发 Notice 告知路径，用户可在 vault 外用浏览器 / 编辑器打开
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile && format === "md") {
        await createMainLeaf(this.app).openFile(file);
      }
    } catch (e) {
      console.error(e);
      new Notice(t("notice.exportFailed", { msg: (e as Error).message }));
    }
  }

  /** 用人类可读的方式描述当前筛选状态（给导出文件的 filter 字段用）
   *  v2.0.19: 走 i18n —— 之前 preset 映射和"X 年"/"全部笔记"都是硬编码中文，
   *    导致英文用户导出的 md/html/json 里 filter 字段总是中文。*/
  private describeCurrentFilter(): string {
    const parts: string[] = [];
    if (this.filter.preset && this.filter.preset !== "all") {
      const presetKeyMap: Record<string, string> = {
        today: "sidebar.today",
        week: "sidebar.week",
        "on-this-day": "list.presetOnThisDay",
        "no-tag": "sidebar.noTag",
        "with-image": "sidebar.withImage",
        "with-link": "sidebar.withLink",
        pinned: "sidebar.pinned",
        starred: "sidebar.starred",
        todo: "sidebar.todo",
        random: "sidebar.random",
      };
      const k = presetKeyMap[this.filter.preset];
      parts.push(k ? t(k) : this.filter.preset);
    }
    if (this.filter.tag) parts.push(`#${this.filter.tag}`);
    if (this.filter.year) parts.push(t("export.desc.year", { year: this.filter.year }));
    if (this.filter.date) parts.push(this.filter.date);
    if (this.filter.keyword) parts.push(`"${this.filter.keyword}"`);
    const separator = getCurrentLocale() === "en-US" ? ", " : "，";
    return parts.length === 0 ? t("export.desc.all") : parts.join(separator);
  }

  /**
   * v2.0.0: Vim 快捷键处理。
   *
   * 快捷键表：
   *   j       → 下一条卡片
   *   k       → 上一条卡片
   *   g g     → 跳到第一条（需要在 1 秒内连按两次 g）
   *   G       → 跳到最后一条
   *   Enter   → 进入选中卡片的编辑模式
   *   /       → 聚焦搜索框
   *   Esc     → 清除选中
   *   i       → 聚焦输入框开写新笔记
   *
   * 选中态的视觉：给卡片加 .is-vim-selected class，CSS 会让它高亮 + 自动滚入视口
   */
  private gPressedAt = 0;
  private handleVimKey(e: KeyboardEvent): void {
    const key = e.key;
    // 收集所有卡片
    const cards = Array.from(
      this.listEl.querySelectorAll<HTMLElement>(".memoria-card")
    );
    if (cards.length === 0 && !["i", "/"].includes(key)) return;

    const updateSelected = (idx: number) => {
      this.vimSelectedIdx = Math.max(0, Math.min(cards.length - 1, idx));
      cards.forEach((c, i) => {
        c.toggleClass("is-vim-selected", i === this.vimSelectedIdx);
      });
      const target = cards[this.vimSelectedIdx];
      if (target) {
        target.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    };

    switch (key) {
      case "j":
        e.preventDefault();
        updateSelected(
          this.vimSelectedIdx < 0 ? 0 : this.vimSelectedIdx + 1
        );
        break;
      case "k":
        e.preventDefault();
        updateSelected(
          this.vimSelectedIdx < 0 ? 0 : this.vimSelectedIdx - 1
        );
        break;
      case "G":
        e.preventDefault();
        updateSelected(cards.length - 1);
        break;
      case "g": {
        // gg = 跳到顶部（1 秒内连按两次）
        const now = Date.now();
        if (now - this.gPressedAt < 1000) {
          e.preventDefault();
          updateSelected(0);
          this.gPressedAt = 0;
        } else {
          this.gPressedAt = now;
        }
        break;
      }
      case "Enter":
        if (this.vimSelectedIdx >= 0) {
          e.preventDefault();
          const memos = this.getFilteredMemos().slice(0, this.pageLimit);
          const memo = memos[this.vimSelectedIdx];
          if (memo) this.enterEditMode(memo);
        }
        break;
      case "/":
        e.preventDefault();
        this.searchEl.focus();
        this.searchEl.select();
        break;
      case "i":
        e.preventDefault();
        this.inputEl.focus();
        break;
      case "Escape":
        if (this.vimSelectedIdx >= 0) {
          this.vimSelectedIdx = -1;
          cards.forEach((c) => c.removeClass("is-vim-selected"));
        }
        break;
    }
  }



  /** 进入编辑模式：卡片已经挂在列表里就原地编辑，否则退回顶部输入框。
   *  双击卡片、卡片菜单的「编辑」、Vim 的 Enter 都走这里。 */
  private enterEditMode(memo: Memo): void {
    const card = this.findMemoCard(memo);
    if (!card) {
      this.enterTopEditMode(memo);
      return;
    }
    // 同一时间只开一个原地编辑框：别处开着的先关掉。
    closeAllInlineEditors(this.listEl);
    openInlineEditor(card, memo, {
      app: this.app,
      memoFolder: this.settings.folder,
      sendHotkey: this.settings.sendHotkey,
      autoFetchUrlTitle: this.settings.autoFetchUrlTitle ?? true,
      collectQuoteCandidates: () => this.collectQuoteCandidates(),
      onUploadImage: async (file) => {
        const ext = (file.name.split(".").pop() || "png").toLowerCase();
        return this.store.saveImageAttachment(await file.arrayBuffer(), ext);
      },
      onSave: async (newContent, newDateTime) => {
        if (newDateTime) {
          await this.store.editMemoDateTime(memo, newDateTime, newContent);
        } else {
          await this.store.editMemo(memo, newContent);
        }
      },
      onEscalateToMain: (draft, newDateTime) => {
        this.enterTopEditMode(memo, draft, newDateTime);
      },
      onStateChange: (editing) => {
        this.inlineEditingFile = editing ? memo.file : null;
      },
    });
  }

  /** 顶部输入框编辑：卡片没渲染出来、或者用户主动点了「顶部编辑」时用。
   *  v1.1.7: 进入前如果输入框有在打的草稿，先保存到 localStorage，退出编辑时恢复
   *  v1.6.0: 同步把 memo 的时间填入 datetime-local 输入框，允许编辑时一并修改 */
  private enterTopEditMode(
    memo: Memo,
    overrideContent?: string,
    overrideDateTime?: Date
  ): void {
    // 进入编辑前，把当前未发送草稿存起来（如果有）
    if (this.inputEl.value.trim()) this.saveDraft(this.inputEl.value);
    // 换了输入内容：还在路上的异步标题回填一律作废。
    this.inputSessionId++;
    this.pendingUrlTitleUpdate = null;
    this.editingMemo = memo;
    this.inputEl.value = overrideContent ?? memo.content;
    // v1.6.0: 把 memo 时间填进 datetime input（格式 yyyy-MM-ddTHH:mm，本地时区）
    if (this.editDateTimeEl) {
      this.editDateTimeEl.value = overrideDateTime
        ? `${fmtDate(overrideDateTime)}T${fmtTime(overrideDateTime)}`
        : `${memo.date}T${memo.time}`;
    }
    // v2.2.0: 移动端 FAB 模式下，编辑某条卡片时输入框可能是隐藏的，先展开
    if (this.isFabMode()) {
      this.contentEl.addClass("is-fab-expanded");
    }
    this.inputEl.focus();
    // 把光标移到末尾
    const len = this.inputEl.value.length;
    this.inputEl.setSelectionRange(len, len);
    this.updateEditBanner();
    // v1.1.8: 按 memo 内容重算高度
    this.autoResizeInput();
    // 编辑的是一条已存在的 memo：换掉草稿后重新评估回响（会排除这条 memo 自己）
    this.writingEcho?.reset();
    this.writingEcho?.schedule();
  }

  /** 退出编辑模式，恢复新建笔记状态
   *  v1.1.7: 恢复之前暂存的草稿
   *  v1.6.0: 清空 datetime input
   */
  private exitEditMode(): void {
    this.inputSessionId++;
    this.pendingUrlTitleUpdate = null;
    this.editingMemo = null;
    this.inputEl.value = this.loadDraft();
    if (this.editDateTimeEl) this.editDateTimeEl.value = "";
    this.updateEditBanner();
    // v1.1.8: 草稿长度不一，重算高度
    this.autoResizeInput();
    // v2.0.17: 恢复的草稿可能为空 → 收起态；非空 → 展开态
    this.syncInputCardContentState();
    this.writingEcho?.reset();
    if (this.inputEl.value.trim()) this.writingEcho?.schedule();
    // v2.2.0: 移动端 FAB 模式下，退出编辑且无草稿时收回 FAB 入口
    if (this.isFabMode() && !this.inputEl.value.trim()) {
      this.collapseFabInput(true);
    }
  }

  /** 刷新编辑模式的 UI 状态（取消按钮显隐 + 输入卡片的编辑态高亮）
   *  v1.6.0: 同步控制 datetime-local 输入框的显隐
   */
  private updateEditBanner(): void {
    if (!this.editBannerEl) return;
    const inputCard = this.inputEl.closest(".memoria-input-card");
    if (this.editingMemo) {
      this.editBannerEl.removeClass("memoria-hidden");
      this.editDateTimeEl?.removeClass("memoria-hidden");
      inputCard?.addClass("is-editing");
      this.inputEl.setAttr(
        "placeholder",
        t("input.editPlaceholder", {
          date: this.editingMemo.date,
          time: this.editingMemo.time,
        })
      );
    } else {
      this.editBannerEl.addClass("memoria-hidden");
      this.editDateTimeEl?.addClass("memoria-hidden");
      inputCard?.removeClass("is-editing");
      // v2.0.13: 如果当前按某个标签筛选，placeholder 提示用户保存时会自动加该标签
      if (this.filter.tag) {
        this.inputEl.setAttr(
          "placeholder",
          t("input.placeholderWithTag", { tag: this.filter.tag })
        );
      } else {
        this.inputEl.setAttr("placeholder", t("input.placeholder"));
      }
    }
  }

  // ====================== 渲染 ======================

  /**
   * v1.4.8: 外部视图（年度全景图等）调用：筛选到某一天的笔记并重绘。
   *   和侧栏月历点某天走同一条路径：清空其他筛选 → 设置 filter.date → 重渲染。
   */
  public focusOnDate(date: string): void {
    this.filter.date = date;
    this.calendarDisplay = {
      year: Number(date.slice(0, 4)),
      month: Number(date.slice(5, 7)) - 1,
    };
    this.filter.preset = "all";
    this.filter.year = null;
    this.filter.tag = null;
    this.filter.keyword = "";
    if (this.searchEl) this.searchEl.value = "";
    this.pageLimit = this.getInitialPageLimit();
    this.renderAll();
  }

  /** Bring a note referenced by an AI insight into view instead of opening its
   *  Markdown file. Filters are cleared so the target is guaranteed to render. */
  public revealMemo(target: MemoTarget): void {
    // 手机上输入卡片是展开态会盖住目标卡片：先收起来再定位。
    if (this.isFabMode() && this.contentEl.hasClass("is-fab-expanded")) {
      this.collapseFabInput(true);
    }
    // 一 memo 一文件后，路径就是身份：直接命中，不需要 date/time/正文兜底。
    const targetMemo = this.store
      .getAll()
      .find((memo) => memo.file === target.file);
    if (!targetMemo) {
      new Notice(t("insight.history.sourceMissing"));
      return;
    }

    let index = this.getFilteredMemos().indexOf(targetMemo);
    if (index < 0) {
      // The current filter hides the source. Narrow to its date instead of
      // re-rendering the whole archive just to reach one card.
      this.filter = {
        tag: null,
        year: null,
        date: targetMemo.date,
        keyword: "",
        preset: "all",
      };
      if (this.searchEl) this.searchEl.value = "";
      index = this.getFilteredMemos().indexOf(targetMemo);
      this.pageLimit = Math.max(this.getInitialPageLimit(), index + 1);
      this.renderAll();
    } else if (index >= this.pageLimit) {
      this.pageLimit = index + 1;
      this.renderList();
    }

    void this.app.workspace.revealLeaf(this.leaf);
    const key = memoCardKey(targetMemo);
    const card = Array.from(
      this.listEl.querySelectorAll<HTMLElement>(".memoria-card")
    ).find((el) => el.dataset.memoKey === key);
    if (!card) {
      new Notice(t("insight.history.sourceMissing"));
      return;
    }
    card.scrollIntoView({ block: "center", behavior: "smooth" });
    card.addClass("is-located");
    window.setTimeout(() => card.removeClass("is-located"), 2200);
  }

  private renderAll(): void {
    // v2.2.0: 每次 renderAll 同步一次 root 的 fab-mode class，
    //   让用户在设置页切换 mobileInputStyle 后立即生效（store.notifyChange 会触发 renderAll）
    this.syncFabMode();
    this.syncContentWidth();
    this.syncSidebarLayout();
    this.syncInsightEntry();
    this.writingEcho?.syncState();
    this.renderSidebar();
    this.renderList();
  }

  /** AI 驱动的入口只在启用且确实有笔记时出现，避免空点。 */
  private syncInsightEntry(): void {
    if (!this.insightBtnEl) return;
    const available = this.settings.aiEnabled && this.store.getAll().length > 0;
    this.insightBtnEl.toggleClass("memoria-hidden", !available);
  }

  private renderSidebar(): void {
    // v2.0.20: 如果用户本会话没手动切过 overviewMode，就跟随 settings 的默认值
    //   （这样用户在设置页改"侧栏默认视图"时即时生效；一旦手动点过切换按钮，
    //   锁定为用户的选择不再被设置覆盖 —— 直到下次重开 view）
    if (!this.overviewModeOverridden) {
      this.overviewMode = this.settings.defaultOverviewMode || "heatmap";
    }
    this.sidebarEl.empty();
    const memos = this.store.getAll();

    // 统计
    const tagSet = new Set<string>();
    const daySet = new Set<string>();
    let imageCount = 0;
    let linkCount = 0;
    let noTagCount = 0;
    let pinnedCount = 0;
    let starredCount = 0;
    // v1.1.7: 过去的今天（往年同月同日，不含今年）
    const todayStrForSidebar = fmtDateLocal(new Date());
    const todayMMDD = todayStrForSidebar.slice(5);
    let onThisDayCount = 0;
    // v1.4.13: 「今天」「本周」也在侧栏显示条数（之前没统计，显示成空白）。
    //   本周按 ISO 周定义：周一起至今（含今日）。把 monday 的时间戳预算好，
    //   避免在循环里每条 memo 都 new Date。
    let todayCount = 0;
    let weekCount = 0;
    // v1.5.0: 待办视图 —— 含至少一条未完成 task 的 memo 数
    let todoCount = 0;
    const weekMondayTs = (() => {
      const now = new Date();
      const monday = new Date(now);
      const dow = (now.getDay() + 6) % 7; // 周一 = 0
      monday.setDate(now.getDate() - dow);
      monday.setHours(0, 0, 0, 0);
      return monday.getTime();
    })();
    for (const m of memos) {
      for (const t of m.tags) if (!RESERVED_TAGS.has(t)) tagSet.add(t);
      daySet.add(m.date);
      if (m.hasImage) imageCount++;
      if (m.hasLink) linkCount++;
      if (m.isPinned) pinnedCount++;
      if (m.isStarred) starredCount++;
      if (m.hasOpenTask) todoCount++;
      if (m.date === todayStrForSidebar) todayCount++;
      if (m.datetime.getTime() >= weekMondayTs) weekCount++;
      if (m.date.slice(5) === todayMMDD && m.date !== todayStrForSidebar)
        onThisDayCount++;
      // 判定"无标签"时忽略保留标签
      const effectiveTags = m.tags.filter((t) => !RESERVED_TAGS.has(t));
      if (effectiveTags.length === 0) noTagCount++;
    }

    // 侧栏品牌头（桌面端收起按钮内嵌在此）
    const sidebarHead = this.sidebarEl.createDiv({
      cls: "memoria-sidebar-head",
    });
    const brand = sidebarHead.createDiv({ cls: "memoria-sidebar-brand" });
    const brandMark = brand.createSpan({ cls: "memoria-sidebar-brand-mark" });
    setIcon(brandMark, "feather");
    brand.createSpan({ cls: "memoria-sidebar-brand-name", text: "Mote" });
    const collapseBtn = sidebarHead.createEl("button", {
      cls: "memoria-icon-btn memoria-sidebar-collapse-btn",
      attr: {
        "aria-label": t("sidebar.collapse"),
        title: t("sidebar.collapse"),
      },
    });
    setIcon(collapseBtn, "panel-left-close");
    collapseBtn.addEventListener("click", () => {
      if (this.isMobileSidebarLayout()) {
        this.toggleSidebar(false);
      } else {
        this.toggleDesktopSidebar(true);
      }
    });

    // 开放式无嵌套框概览区：热力图/月历/宠物 + 单行统计 + 2px 进度线
    const overviewZone = this.sidebarEl.createDiv({
      cls: "memoria-overview-zone",
    });
    this.renderOverview(overviewZone, memos);

    const statsStrip = overviewZone.createDiv({ cls: "memoria-stats-strip" });
    statsStrip.createSpan({
      cls: "memoria-stats-summary",
      text: t("sidebar.statsSummary", {
        memos: memos.length.toLocaleString(),
        tags: tagSet.size,
        days: daySet.size,
      }),
    });
    const overviewBtn = statsStrip.createEl("button", {
      cls: "memoria-icon-btn memoria-daily-goal-switch",
      attr: {
        "aria-label": t("toolbar.changeOverview"),
        title: t("toolbar.changeOverview"),
      },
    });
    setIcon(overviewBtn, "layout-grid");
    overviewBtn.addEventListener("click", (evt) => {
      const menu = new Menu();
      for (const mode of ["heatmap", "calendar", "buddy"] as const) {
        menu.addItem((item) =>
          item
            .setTitle(t(`overview.${mode}`))
            .setChecked(this.overviewMode === mode)
            .onClick(() => {
              this.overviewMode = mode;
              this.overviewModeOverridden = true;
              this.renderSidebar();
            })
        );
      }
      menu.showAtMouseEvent(evt);
    });

    this.renderDailyGoal(overviewZone, memos);

    // 视图区（工作记忆分块：4 个高频核心入口）
    this.sidebarEl.createDiv({
      cls: "memoria-sidebar-section",
      text: t("sidebar.section.views"),
    });
    // 每日回顾是"视图"的第一项：排在 2px 进度线之后，和其余视图入口同一层级。
    this.renderDailyReviewEntry(this.sidebarEl, memos);
    const presets: Array<{
      key: Filter["preset"];
      icon: string;
      text: string;
      count?: number;
    }> = [
      { key: "all", icon: "layout-grid", text: t("sidebar.all"), count: memos.length },
      { key: "today", icon: "calendar", text: t("sidebar.today"), count: todayCount },
      { key: "pinned", icon: "pin", text: t("sidebar.pinned"), count: pinnedCount },
      { key: "todo", icon: "check-square", text: t("sidebar.todo"), count: todoCount },
    ];
    for (const p of presets) {
      this.renderNavItem(p.key, p.icon, p.text, p.count);
    }

    // 次级筛选抽屉（默认收起，选中其中任意项时自动保持展开）
    const secondaryFilters: Array<{
      key: Filter["preset"];
      icon: string;
      text: string;
      count: number;
    }> = [
      { key: "week", icon: "calendar-days", text: t("sidebar.week"), count: weekCount },
      { key: "starred", icon: "star", text: t("sidebar.starred"), count: starredCount },
      { key: "on-this-day", icon: "history", text: t("sidebar.review"), count: onThisDayCount },
      { key: "no-tag", icon: "tag", text: t("sidebar.noTag"), count: noTagCount },
      { key: "with-image", icon: "image", text: t("sidebar.withImage"), count: imageCount },
      { key: "with-link", icon: "link", text: t("sidebar.withLink"), count: linkCount },
    ];
    const hasActiveSecondary =
      !this.filter.tag &&
      !this.filter.year &&
      secondaryFilters.some((item) => item.key === this.filter.preset);
    const filtersOpen = this.filtersExpanded || hasActiveSecondary;

    const filterHead = this.sidebarEl.createDiv({
      cls: "memoria-sidebar-section memoria-section-collapsible",
    });
    const filterArrow = filterHead.createSpan({ cls: "memoria-section-arrow" });
    setIcon(filterArrow, filtersOpen ? "chevron-down" : "chevron-right");
    filterHead.createSpan({ text: t("sidebar.section.search") });
    filterHead.createSpan({
      cls: "memoria-section-toggle-label",
      text: filtersOpen ? t("sidebar.filtersCollapse") : t("sidebar.filtersExpand"),
    });
    filterHead.addEventListener("click", () => {
      this.filtersExpanded = !this.filtersExpanded;
      this.renderSidebar();
    });
    if (filtersOpen) {
      const drawer = this.sidebarEl.createDiv({ cls: "memoria-filter-drawer" });
      for (const item of secondaryFilters) {
        this.renderNavItem(item.key, item.icon, item.text, item.count, drawer);
      }
    }

    // 保存的筛选
    const savedFilters = this.settings.savedFilters ?? [];
    if (savedFilters.length > 0) {
      this.sidebarEl.createDiv({
        cls: "memoria-sidebar-section",
        text: t("sidebar.savedFilters"),
      });
      const now = new Date();
      for (const saved of savedFilters) {
        const el = this.sidebarEl.createDiv({
          cls:
            "memoria-nav-item memoria-saved-filter" +
            (this.isSavedFilterActive(saved) ? " active" : ""),
        });
        const icon = el.createDiv({ cls: "memoria-nav-icon" });
        setIcon(icon, "bookmark");
        el.createSpan({ cls: "memoria-nav-text", text: saved.name });
        el.createSpan({
          cls: "memoria-nav-count",
          text: String(countSavedFilter(memos, saved, now)),
        });
        el.addEventListener("click", () => {
          this.applySavedFilter(saved);
          this.closeSidebarAfterPick();
        });
        el.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.showSavedFilterMenu(e, saved);
        });
      }
    }

    // 常用标签（置顶到侧栏的 #tag）—— 真正的 button，键盘可达
    const pinnedTags = (this.settings.pinnedTags ?? []).filter((tag) => !!tag);
    if (pinnedTags.length > 0) {
      this.sidebarEl.createDiv({
        cls: "memoria-sidebar-section",
        text: t("sidebar.pinnedTags"),
      });
      const pinnedRow = this.sidebarEl.createDiv({
        cls: "memoria-pinned-tags-row",
      });
      for (const tag of pinnedTags) {
        const pill = pinnedRow.createEl("button", {
          cls:
            "memoria-pinned-tag" + (this.filter.tag === tag ? " active" : ""),
          text: `#${tag}`,
          attr: { type: "button" },
        });
        pill.addEventListener("click", () => {
          this.filter.tag = this.filter.tag === tag ? null : tag;
          this.filter.preset = "all";
          this.pageLimit = this.getInitialPageLimit();
          this.renderAll();
          this.closeSidebarAfterPick();
        });
        pill.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.showTagMenu(e, tag);
        });
      }
    }

    // 标签（可选 + 折叠）—— 紧跟置顶标签，和"标签"这一组放在一起
    if (this.settings.showSidebarTags) {
      const tagCount = new Map<string, number>();
      for (const m of memos)
        for (const t of m.tags) {
          if (RESERVED_TAGS.has(t)) continue;
          tagCount.set(t, (tagCount.get(t) ?? 0) + 1);
        }

      if (tagCount.size) {
        const sectionHead = this.sidebarEl.createDiv({
          cls: "memoria-sidebar-section memoria-section-collapsible",
        });
        const tagArrow = sectionHead.createSpan({
          cls: "memoria-section-arrow",
        });
        setIcon(tagArrow, this.tagsExpanded ? "chevron-down" : "chevron-right");
        sectionHead.createSpan({ text: `${t("sidebar.section.tags")} (${tagCount.size})` });
        const manageBtn = sectionHead.createEl("button", {
          cls: "memoria-icon-btn memoria-tag-manage-btn",
          attr: {
            type: "button",
            "aria-label": t("tags.manage.open"),
            title: t("tags.manage.open"),
          },
        });
        setIcon(manageBtn, "sliders-horizontal");
        manageBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.openTagManage();
        });
        sectionHead.addEventListener("click", () => {
          this.tagsExpanded = !this.tagsExpanded;
          this.renderSidebar();
        });
        if (this.tagsExpanded) {
          const tree = this.buildTagTree(tagCount);
          this.renderTagTree(this.sidebarEl, tree, 0);
        }
      }
    }

    // 年份（v2.3.0: 可在设置里隐藏，跨度长的用户右侧列表太长会有视觉干扰）
    const yearCount = new Map<string, number>();
    for (const m of memos) {
      const y = m.date.substring(0, 4);
      yearCount.set(y, (yearCount.get(y) ?? 0) + 1);
    }
    if (this.settings.showSidebarYears && yearCount.size) {
      this.sidebarEl.createDiv({
        cls: "memoria-sidebar-section",
        text: t("sidebar.section.years"),
      });
      const years = [...yearCount.entries()].sort((a, b) =>
        a[0] < b[0] ? 1 : -1
      );
      for (const [y, c] of years) {
        const el = this.sidebarEl.createDiv({
          cls:
            "memoria-nav-item" +
            (this.filter.year === y ? " active" : ""),
        });
        const icon = el.createDiv({ cls: "memoria-nav-icon" });
        setIcon(icon, "calendar");
        el.createSpan({ cls: "memoria-nav-text", text: y });
        el.createSpan({ cls: "memoria-nav-count", text: String(c) });
        el.addEventListener("click", () => {
          this.filter.year = this.filter.year === y ? null : y;
          this.filter.preset = "all";
          this.pageLimit = this.getInitialPageLimit();
          this.renderAll();
          this.closeSidebarAfterPick();
        });
      }
    }
  }

  private renderNavItem(
    key: Filter["preset"],
    icon: string,
    text: string,
    count?: number,
    parent: HTMLElement = this.sidebarEl
  ): void {
    const isActive =
      this.filter.preset === key && !this.filter.tag && !this.filter.year;
    const el = parent.createDiv({
      cls: "memoria-nav-item" + (isActive ? " active" : ""),
    });
    const iconEl = el.createDiv({ cls: "memoria-nav-icon" });
    setIcon(iconEl, icon);
    el.createSpan({ cls: "memoria-nav-text", text });
    if (count !== undefined) {
      el.createSpan({ cls: "memoria-nav-count", text: String(count) });
    }
    el.addEventListener("click", () => {
      this.filter.preset = key;
      this.filter.tag = null;
      this.filter.year = null;
      this.filter.date = null;
      if (key === "random") this.filter.randomSeed = Date.now();
      this.pageLimit = this.getInitialPageLimit();
      this.renderAll();
      this.closeSidebarAfterPick();
    });
  }

  /** 热力图 / 月历 / 宠物视图容器（v2.1.0 三态切换） */
  private renderOverview(parent: HTMLElement, memos: Memo[]): void {
    const wrap = parent.createDiv({ cls: "memoria-overview" });

    // 内容区
    const content = wrap.createDiv({ cls: "memoria-overview-content" });
    if (this.overviewMode === "heatmap") {
      this.renderHeatmap(content, memos);
    } else if (this.overviewMode === "calendar") {
      const activeCalendarMonth = this.filter.date
        ? {
            year: Number(this.filter.date.slice(0, 4)),
            month: Number(this.filter.date.slice(5, 7)) - 1,
          }
        : null;
      const shown =
        this.calendarDisplay ??
        activeCalendarMonth ?? {
          year: new Date().getFullYear(),
          month: new Date().getMonth(),
        };
      renderCalendar(content, memos, {
        activeDate: this.filter.date,
        onMonthChange: (year, month) => {
          this.calendarDisplay = { year, month };
        },
        onPickDate: (d) => {
          this.calendarDisplay = {
            year: Number(d.slice(0, 4)),
            month: Number(d.slice(5, 7)) - 1,
          };
          this.filter.date = this.filter.date === d ? null : d;
          this.filter.preset = "all";
          this.pageLimit = this.getInitialPageLimit();
          this.renderList();
          this.closeSidebarAfterPick();
        },
      }, shown.year, shown.month);
    } else {
      // v2.1.0: 宠物视图
      this.renderBuddyView(content, memos);
    }
  }

  /** v2.1.0: 渲染宠物视图（首次未孵化时显示蛋 + 起名输入框） */
  private renderBuddyView(parent: HTMLElement, memos: Memo[]): void {
    const data = this.settings.buddy;
    if (!data) {
      // 未孵化 → 显示蛋
      renderEgg(parent, (chosenName) => {
        void (async () => {
        const vaultName = this.app.vault.getName();
        const hatched = hatch(vaultName, chosenName);
        // 把 HatchedBuddy 持久化为 BuddyData
        this.settings.buddy = {
          species: hatched.species,
          rarity: hatched.rarity,
          eye: hatched.eye,
          hat: hatched.hat,
          shiny: hatched.shiny,
          name: hatched.name,
          hatchedAt: hatched.hatchedAt,
          seed: hatched.seed,
        };
        await this.plugin.saveSettings();
        // v2.1.0-iter10: 标记"刚孵化"——下一次 renderSidebar 时给宠物卡加
        //   .is-just-hatched class，触发"破壳而出"动画。后续再切视图就不会再播放。
        this.buddyJustHatched = true;
        this.renderSidebar();
        })().catch((err) => {
          console.error("[Mote] Failed to hatch buddy:", err);
        });
      });
      return;
    }

    // 已孵化 → 渲染宠物
    const buddy: HatchedBuddy = {
      species: data.species as HatchedBuddy["species"],
      rarity: data.rarity as HatchedBuddy["rarity"],
      eye: data.eye as HatchedBuddy["eye"],
      hat: data.hat as HatchedBuddy["hat"],
      shiny: data.shiny,
      name: data.name,
      hatchedAt: data.hatchedAt,
      seed: data.seed,
    };
    // v2.1.0-iter6: 气泡文案只在"真正有意义的时机"重算 —— 见 buddyQuipCache 注释。
    //   触发重算条件：cache 为 null（首次打开 view）或笔记总数增加（用户新写了笔记）
    const memoCountIncreased =
      this.buddyLastMemoCount >= 0 && memos.length > this.buddyLastMemoCount;
    if (this.buddyQuipCache === null || memoCountIncreased) {
      this.buddyQuipCache = pickQuip(buddy, memos);
    }
    this.buddyLastMemoCount = memos.length;
    // v2.1.0-iter10: 注入重命名回调 + 刚孵化标记
    //   故意不提供"重置/重抽"功能 —— 宠物长啥样是命中注定的，这才是真正的陪伴感。
    //   名字可以改（取错了是真痛点），外观一旦孵化就锁死。
    const justHatched = this.buddyJustHatched;
    this.buddyJustHatched = false; // 标记"消费"掉，后续切视图不再播动画
    renderBuddy(parent, buddy, memos, this.buddyQuipCache, {
      onRename: () => {
        void this.openBuddyRename(buddy.name).catch((err) => {
          console.error("[Mote] Failed to rename buddy:", err);
        });
      },
      justHatched,
    });
  }

  /** v2.1.0-iter10: 双击宠物名打开重命名弹窗 */
  private async openBuddyRename(currentName: string): Promise<void> {
    const newName = await this.promptAsync(t("buddy.rename.title"), currentName);
    if (newName === null) return; // 取消
    const trimmed = newName.trim();
    if (!trimmed || trimmed === currentName) return; // 空或没改
    if (!this.settings.buddy) return;
    this.settings.buddy.name = trimmed.slice(0, 20); // 同 maxlength
    await this.plugin.saveSettings();
    this.renderSidebar();
  }

  /** v2.1.0-iter10: 异步输入弹窗（基于 confirmAsync 改造）—— 比浏览器原生 prompt() 不劫持焦点 */
  private promptAsync(title: string, defaultValue: string): Promise<string | null> {
    return new Promise((resolve) => {
      const backdrop = activeDocument.body.createDiv({ cls: "memoria-modal-backdrop" });
      const box = backdrop.createDiv({ cls: "memoria-modal memoria-confirm" });
      box.createDiv({ cls: "memoria-modal-title", text: title });
      const input = box.createEl("input", {
        cls: "memoria-buddy-egg-input",
        attr: { type: "text", maxlength: "20", value: defaultValue },
      });
      const btns = box.createDiv({ cls: "memoria-modal-btns" });
      const cancel = btns.createEl("button", { text: t("buddy.rename.cancel") });
      const ok = btns.createEl("button", {
        text: t("buddy.rename.save"),
        cls: "mod-cta",
      });

      let settled = false;
      let pendingMouseUp: ((ev: MouseEvent) => void) | null = null;
      const cleanup = () => {
        if (pendingMouseUp) {
          activeDocument.removeEventListener("mouseup", pendingMouseUp, true);
          pendingMouseUp = null;
        }
      };
      this.register(() => {
        if (settled) return;
        settled = true;
        backdrop.remove();
        activeDocument.removeEventListener("keydown", onKey, true);
        cleanup();
        window.setTimeout(() => resolve(null), 0);
      });
      const close = (result: string | null) => {
        if (settled) return;
        settled = true;
        backdrop.remove();
        activeDocument.removeEventListener("keydown", onKey, true);
        cleanup();
        window.setTimeout(() => resolve(result), 0);
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          close(null);
        } else if (e.key === "Enter") {
          e.preventDefault();
          close(input.value);
        }
      };
      cancel.addEventListener("click", () => close(null));
      ok.addEventListener("click", () => close(input.value));
      backdrop.addEventListener("mousedown", (e) => {
        if (e.target !== backdrop) return;
        cleanup();
        const up = (ev: MouseEvent) => {
          activeDocument.removeEventListener("mouseup", up, true);
          pendingMouseUp = null;
          if (ev.target === backdrop) close(null);
        };
        pendingMouseUp = up;
        activeDocument.addEventListener("mouseup", up, true);
      });
      activeDocument.addEventListener("keydown", onKey, true);
      // 自动聚焦 + 全选（方便直接覆盖）
      window.setTimeout(() => {
        input.focus();
        input.select();
      }, 50);
    });
  }

  /** 侧栏的每日回顾入口：一条规则线上的紧凑按钮 + 剩余张数。 */
  private renderDailyReviewEntry(parent: HTMLElement, memos: Memo[]): void {
    const config = this.settings.dailyReview ?? DEFAULT_DAILY_REVIEW;
    if (!config.enabled) return;
    const todayStr = fmtDateLocal(new Date());
    const vaultKey = this.app.vault.getName();
    // 启动扫描还没跑完时不能抽牌：候选池是空的，会把"今天"锁死成一副空牌。
    const loaded =
      typeof this.store?.isLoaded === "function" ? this.store.isLoaded() : true;
    const syncStore = this.plugin?.reviewSync;
    // 完成对勾要认同步状态：别的设备（或别的规则）今天翻完的牌组只在
    // _review-state.json 里，localStorage 里压根没有。
    const hasTodayDeck =
      loaded &&
      getReviewRules(config).some((rule) => {
        const ruleDeck = readDailyDeck(
          syncStore ? syncStore.asReviewStorage(rule.id) : undefined,
          vaultKey,
          rule.id
        );
        return Boolean(
          ruleDeck && ruleDeck.date === todayStr && ruleDeck.files.length > 0
        );
      });
    const remaining = loaded
      ? getTotalRemainingReviewCount(
          memos,
          config,
          todayStr,
          this.settings.enableSmartReview,
          undefined,
          vaultKey,
          syncStore
        )
      : 0;
    const btn = parent.createEl("button", {
      cls: "memoria-nav-item memoria-daily-review-entry",
      attr: { type: "button" },
    });
    setIcon(btn.createSpan({ cls: "memoria-daily-review-entry-icon" }), "book-open-check");
    btn.createSpan({
      cls: "memoria-daily-review-entry-label",
      text: t("dailyReview.entry"),
    });
    if (remaining > 0) {
      btn.createSpan({
        cls: "memoria-daily-review-entry-count",
        text: String(remaining),
      });
    } else if (hasTodayDeck) {
      setIcon(btn.createSpan({ cls: "memoria-daily-review-entry-done" }), "check");
    }
    btn.addEventListener("click", () => {
      this.closeSidebarAfterPick();
      this.openDailyReview();
    });
  }

  /** 打开沉浸式每日回顾弹窗（命令面板入口也走这里）。 */
  public openDailyReview(): void {
    const handle = openDailyReviewModal({
      app: this.app,
      store: this.store,
      settings: this.settings,
      saveSettings: () => this.plugin.saveSettings(),
      onClose: () => {
        this.renderSidebar();
        // 弹窗里翻卡不触发 store 变化：侧栏靠这里重绘，状态栏也得跟着走。
        this.plugin?.refreshReviewStatusBar?.();
      },
      vaultKey: this.app.vault.getName(),
      sendHotkey: this.settings.sendHotkey,
      onStoreChange: (cb) => this.store.onChange(cb),
      syncStore: this.plugin?.reviewSync,
      enhanceCardBody: (bodyEl, memo) => {
        this.wrapWideTables(bodyEl);
        this.bindInternalLinks(bodyEl, memo);
        this.bindTaskCheckboxes(bodyEl, memo, bodyEl.textContent ?? "");
      },
    });
    this.trackModalCloser(handle.close);
  }

  /** 登记一个弹窗的关闭函数：视图卸载时统一关掉，避免留下幽灵蒙版。 */
  private trackModalCloser(close: (() => void) | null | undefined): void {
    if (typeof close !== "function") return;
    const wrapped = () => {
      this.modalClosers.delete(wrapped);
      try {
        close();
      } catch (error) {
        console.error("[Mote] Failed to close modal:", error);
      }
    };
    this.modalClosers.add(wrapped);
  }

  /**
   * 每日进度条 + 右侧概览切换按钮。
   *
   * 布局：
   *   [═══════ 进度条 ═══════]  [概览]
   *   └── 点击跳"今天"  hover tooltip  打开视图菜单直接选择
   *
   * 达成目标首次 Notice（同一天只弹一次）。
   */
  private renderDailyGoal(parent: HTMLElement, memos: Memo[]): void {
    const goal = Math.max(1, this.settings.dailyGoal || 5);
    const todayStr = fmtDateLocal(new Date());
    let todayCount = 0;
    for (const m of memos) {
      if (m.date === todayStr) todayCount++;
    }
    const pct = Math.min(100, Math.round((todayCount / goal) * 100));
    const isDone = todayCount >= goal;

    // 首次达成目标 → 弹 Notice（当天只弹一次）
    if (isDone && this.dailyGoalNoticedDate !== todayStr) {
      this.dailyGoalNoticedDate = todayStr;
      // 延迟一点让 Notice 显示在侧栏渲染完成之后（避免和初始化的其他 Notice 挤在一起）
      window.setTimeout(() => {
        new Notice(t("notice.dailyGoalDone", { n: todayCount }));
      }, 200);
    }
    // 如果当天还没达成，但 noticedDate 是今天，不重置（可能是用户手动删了条笔记，不必再提醒）
    // 但如果 noticedDate 是昨天或更早，允许清空（新的一天重新来）
    if (this.dailyGoalNoticedDate && this.dailyGoalNoticedDate !== todayStr) {
      this.dailyGoalNoticedDate = null;
    }

    // 进度条和概览按钮共用同一条 tooltip 文案
    const goalTooltip = isDone
      ? t("list.dailyGoalExceed", {
          goal,
          done: todayCount,
          extra: todayCount - goal,
        })
      : t("list.dailyGoalDone", { goal, done: todayCount });

    // 外层 row：2px 极简进度线
    const row = parent.createDiv({
      cls: `memoria-daily-goal-row${isDone ? " is-done" : ""}`,
    });

    // 进度条（可点击跳今天视图）
    const barWrap = row.createDiv({
      cls: "memoria-daily-goal",
      attr: {
        // v1.4.2: 只用 aria-label（Obsidian 会转成气泡），删掉 title 避免双层 tooltip
        "aria-label": goalTooltip,
      },
    });
    barWrap.addEventListener("click", () => {
      this.filter.preset = "today";
      this.filter.tag = null;
      this.filter.date = null;
      this.pageLimit = this.getInitialPageLimit();
      this.renderAll();
      this.closeSidebarAfterPick();
    });
    const bar = barWrap.createDiv({ cls: "memoria-daily-goal-bar" });
    const fill = bar.createDiv({ cls: "memoria-daily-goal-fill" });
    fill.style.width = `${pct}%`;
  }

  private renderHeatmap(parent: HTMLElement, memos: Memo[]): void {
    const weeks = 14;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const curDow = today.getDay();
    const endSunday = new Date(today);
    endSunday.setDate(today.getDate() - curDow);
    const startSunday = new Date(endSunday);
    startSunday.setDate(endSunday.getDate() - (weeks - 1) * 7);

    const dayMap = new Map<string, number>();
    for (const m of memos) dayMap.set(m.date, (dayMap.get(m.date) ?? 0) + 1);

    const grid = parent.createDiv({ cls: "memoria-heatmap" });
    for (let w = 0; w < weeks; w++) {
      const col = grid.createDiv({ cls: "memoria-heatmap-col" });
      for (let d = 0; d < 7; d++) {
        const day = new Date(startSunday);
        day.setDate(startSunday.getDate() + w * 7 + d);
        const key = fmtDateLocal(day);
        const count = dayMap.get(key) ?? 0;
        const level =
          count === 0 ? 0 : count < 2 ? 1 : count < 4 ? 2 : count < 7 ? 3 : 4;
        const cell = col.createDiv({
          cls: `memoria-heatmap-cell level-${level}`,
        });
        if (day > today) cell.addClass("future");
        // v2.0.0: 热力图 hover 增强 —— 显示那天的首条笔记预览
        // v2.0.4: 有笔记的格子不设原生 title（否则会和自定义 tooltip 重叠）；
        //   空格子用原生 title 只显示"日期 0 memos"，便宜又安静
        if (count > 0) {
          const dayMemos = memos.filter((m) => m.date === key);
          // 触屏没有 hover：mouseenter 会被点按合成出来，但 mouseleave 永远不来，
          // 浮层就永久糊在屏幕上。点一下本来就会跳到那天，这里直接不挂。
          if (!Platform.isMobile) {
            cell.addEventListener("mouseenter", () => {
              this.showHeatmapTooltip(cell, key, dayMemos);
            });
            cell.addEventListener("mouseleave", () => {
              this.hideHeatmapTooltip();
            });
          }
          // 点击跳到那天
          cell.addEventListener("click", () => {
            this.calendarDisplay = {
              year: Number(key.slice(0, 4)),
              month: Number(key.slice(5, 7)) - 1,
            };
            this.filter.date = key;
            this.filter.preset = "all";
            this.renderList();
            this.closeSidebarAfterPick();
          });
          cell.addClass("memoria-clickable");
        } else {
          cell.setAttr(
            "title",
            `${key} ${t("list.totalCount", { n: count })}`
          );
        }
      }
    }
  }

  /** v2.0.0: 热力图格子的 hover tooltip（含那天的笔记数 + 首条预览） */
  private heatmapTooltipEl: HTMLElement | null = null;
  private showHeatmapTooltip(
    anchor: HTMLElement,
    dateKey: string,
    memos: Memo[]
  ): void {
    this.hideHeatmapTooltip();
    const tip = activeDocument.body.createDiv({ cls: "memoria-heatmap-tooltip" });
    const head = tip.createDiv({ cls: "memoria-heatmap-tooltip-head" });
    head.createSpan({ text: dateKey });
    head.createSpan({
      cls: "memoria-heatmap-tooltip-count",
      text: t("list.totalCount", { n: memos.length }),
    });
    // 首条 + 最多 2 条预览
    const preview = memos.slice(0, 2);
    for (const m of preview) {
      const row = tip.createDiv({ cls: "memoria-heatmap-tooltip-row" });
      row.createSpan({ cls: "memoria-heatmap-tooltip-time", text: m.time });
      // 取前 50 字的纯内容（剥掉标签和图片语法）
      const imgTag = t("list.imageHolder");
      const snippet = m.content
        .replace(/!\[[^\]]*\]\([^)]+\)/g, imgTag)
        .replace(/!\[\[[^\]]+\]\]/g, imgTag)
        .replace(/#[^\s#]+/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 50);
      row.createSpan({
        cls: "memoria-heatmap-tooltip-text",
        text: snippet || t("list.noText"),
      });
    }
    if (memos.length > 2) {
      tip.createDiv({
        cls: "memoria-heatmap-tooltip-more",
        text: t("list.heatmapMore", { n: memos.length - 2 }),
      });
    }

    // 定位：在格子右上方显示，视口边缘防溢出
    const rect = anchor.getBoundingClientRect();
    tip.setCssStyles({
      position: "fixed",
      left: Math.min(rect.right + 8, window.innerWidth - 280) + "px",
      top: Math.max(8, rect.top - 4) + "px",
      zIndex: "1000",
    });
    this.heatmapTooltipEl = tip;
  }
  private hideHeatmapTooltip(): void {
    if (this.heatmapTooltipEl) {
      this.heatmapTooltipEl.remove();
      this.heatmapTooltipEl = null;
    }
  }

  private buildTagTree(counts: Map<string, number>): TagNode {
    const root: TagNode = {
      name: "",
      full: "",
      count: 0,
      self: 0,
      children: new Map(),
    };
    for (const [tag, c] of counts) {
      const parts = tag.split("/");
      let node = root;
      let acc = "";
      for (const p of parts) {
        acc = acc ? `${acc}/${p}` : p;
        if (!node.children.has(p)) {
          node.children.set(p, {
            name: p,
            full: acc,
            count: 0,
            self: 0,
            children: new Map(),
          });
        }
        node = node.children.get(p)!;
      }
      node.self += c;
    }
    this.sumTag(root);
    return root;
  }

  private sumTag(node: TagNode): number {
    let total = node.self;
    for (const c of node.children.values()) total += this.sumTag(c);
    node.count = total;
    return total;
  }

  private renderTagTree(
    parent: HTMLElement,
    node: TagNode,
    depth: number
  ): void {
    const children = [...node.children.values()].sort(
      (a, b) => b.count - a.count
    );
    for (const c of children) {
      // Bug fix (v1.1.2): 之前子节点 renderTagTree 的 parent 传的是顶层 sidebarEl，
      //   导致深层标签（如 #A/B/C）全部挤在列表末尾，视觉嵌套关系错乱。
      //   现在给每个节点套一个 wrap，子节点渲染到 wrap 里紧跟父节点下方。
      const wrap = parent.createDiv({ cls: "memoria-tag-node" });
      const el = wrap.createDiv({
        cls:
          "memoria-nav-item memoria-tag-item" +
          (this.filter.tag === c.full ? " active" : ""),
      });
      el.style.paddingLeft = `${12 + depth * 14}px`;
      const icon = el.createDiv({ cls: "memoria-nav-icon" });
      icon.setText("#");
      el.createSpan({ cls: "memoria-nav-text", text: c.name });
      el.createSpan({ cls: "memoria-nav-count", text: String(c.count) });
      el.addEventListener("click", () => {
        this.filter.tag = this.filter.tag === c.full ? null : c.full;
        this.filter.preset = "all";
        this.pageLimit = this.getInitialPageLimit();
        this.renderAll();
        this.closeSidebarAfterPick();
      });
      el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.showTagMenu(e, c.full);
      });
      if (c.children.size) this.renderTagTree(wrap, c, depth + 1);
    }
  }

  // ====================== 标签治理 ======================

  /** 非保留标签 → 出现次数。 */
  private collectTagCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const memo of this.store.getAll()) {
      for (const tag of memo.tags) {
        if (RESERVED_TAGS.has(tag)) continue;
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return counts;
  }

  public openTagManage(): void {
    const tags = [...this.collectTagCounts().entries()].map(([tag, count]) => ({
      tag,
      count,
    }));
    const handle = openTagManageModal({
      tags,
      pinnedTags: this.settings.pinnedTags ?? [],
      onTogglePin: (tag) => {
        void this.togglePinnedTag(tag);
      },
      onRename: (oldTag, newTag, includeChildren) => {
        void this.runTagRename(oldTag, newTag, includeChildren);
      },
      onRemove: (tag, includeChildren) => {
        void this.runTagRemove(tag, includeChildren);
      },
    });
    this.trackModalCloser(handle.close);
  }

  private showTagMenu(evt: MouseEvent, tag: string): void {
    const menu = new Menu();
    const isPinned = (this.settings.pinnedTags ?? []).includes(tag);
    menu.addItem((item) =>
      item
        .setTitle(isPinned ? t("tags.manage.unpin") : t("tags.manage.pin"))
        .setIcon(isPinned ? "pin-off" : "pin")
        .onClick(() => {
          void this.togglePinnedTag(tag);
        })
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(t("tags.manage.rename"))
        .setIcon("pencil")
        .onClick(() => {
          const handle = openTagRenameModal(
            tag,
            [...this.collectTagCounts().keys()],
            (newTag, includeChildren) => {
              void this.runTagRename(tag, newTag, includeChildren);
            }
          );
          this.trackModalCloser(handle.close);
        })
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(t("tags.manage.remove"))
        .setIcon("trash-2")
        .onClick(() => {
          void (async () => {
            const memos = this.store.getAll();
            const matches = (candidate: string): boolean =>
              candidate === tag || candidate.startsWith(`${tag}/`);
            const count = memos.filter((memo) =>
              memo.tags.some(matches)
            ).length;
            const hasChildTags = memos.some((memo) =>
              memo.tags.some((candidate) => candidate.startsWith(`${tag}/`))
            );
            // 从所有笔记里摘标签不可撤销：必须先明确确认。
            const ok = await this.confirmAsync(
              t(
                hasChildTags ? "tags.removeConfirm" : "tags.removeConfirmOnly",
                { n: count, tag }
              ),
              { confirmText: t("tags.removeOk"), warning: true }
            );
            if (!ok) return;
            await this.runTagRemove(tag, true);
          })().catch((error: unknown) => {
            console.error("[Mote] Failed to remove tag:", error);
          });
        })
    );
    menu.showAtMouseEvent(evt);
  }

  private async togglePinnedTag(tag: string): Promise<void> {
    const current = this.settings.pinnedTags ?? [];
    this.settings.pinnedTags = current.includes(tag)
      ? current.filter((x) => x !== tag)
      : [...current, tag];
    try {
      await this.plugin.saveSettings();
    } catch (error) {
      console.error("[Mote] Failed to save pinned tags:", error);
    }
    this.renderSidebar();
  }

  /** 标签改名 / 移除后，把所有引用这个标签的设置一起迁移：
   *  置顶标签、每日回顾的包含 / 排除标签、保存的筛选查询，以及当前生效的筛选。 */
  private migrateTagGovernanceSettings(
    oldTag: string,
    newTag: string | null,
    includeChildren: boolean
  ): void {
    this.settings.pinnedTags = migrateTagInList(
      this.settings.pinnedTags ?? [],
      oldTag,
      newTag,
      includeChildren
    );

    const review = cloneDailyReviewConfig(this.settings.dailyReview);
    this.settings.dailyReview = {
      ...review,
      includeTags: migrateTagInList(
        review.includeTags,
        oldTag,
        newTag,
        includeChildren
      ),
      excludeTags: migrateTagInList(
        review.excludeTags,
        oldTag,
        newTag,
        includeChildren
      ),
    };

    this.settings.savedFilters = (this.settings.savedFilters ?? []).map(
      (saved) => ({
        ...saved,
        query: migrateTagInQuery(
          saved.query ?? "",
          oldTag,
          newTag,
          includeChildren
        ),
      })
    );

    const remap = (current: string | null): string | null => {
      if (!current) return current;
      const hit =
        current === oldTag ||
        (includeChildren && current.startsWith(`${oldTag}/`));
      if (!hit) return current;
      if (newTag === null) return null;
      return newTag + current.slice(oldTag.length);
    };
    this.filter.tag = remap(this.filter.tag);
    this.reviewFilters.tag = remap(this.reviewFilters.tag) ?? "";
  }

  private async runTagRename(
    oldTag: string,
    newTag: string,
    includeChildren: boolean
  ): Promise<void> {
    try {
      const result = await renameTagAcrossStore(
        this.store,
        oldTag,
        newTag,
        includeChildren
      );
      this.migrateTagGovernanceSettings(oldTag, newTag, includeChildren);
      await this.plugin.saveSettings();
      const failed = result.failed?.length ?? 0;
      new Notice(
        failed > 0
          ? t("batch.partialFailed", { ok: result.updated, fail: failed })
          : result.updated > 0
            ? t("tags.renamed", { from: oldTag, to: newTag, n: result.updated })
            : t("tags.noChange", { tag: oldTag })
      );
      this.renderAll();
    } catch (error) {
      console.error("[Mote] Failed to rename tag:", error);
      new Notice(t("tags.failed", { msg: (error as Error).message }));
    }
  }

  private async runTagRemove(
    tag: string,
    includeChildren: boolean
  ): Promise<void> {
    try {
      const result = await removeTagAcrossStore(
        this.store,
        tag,
        includeChildren
      );
      this.migrateTagGovernanceSettings(tag, null, includeChildren);
      await this.plugin.saveSettings();
      const failed = result.failed?.length ?? 0;
      new Notice(
        failed > 0
          ? t("batch.partialFailed", { ok: result.updated, fail: failed })
          : result.updated > 0
            ? t("tags.removed", { tag, n: result.updated })
            : t("tags.noChange", { tag })
      );
      this.renderAll();
    } catch (error) {
      console.error("[Mote] Failed to remove tag:", error);
      new Notice(t("tags.failed", { msg: (error as Error).message }));
    }
  }

  // ====================== 保存的筛选 ======================

  /** 侧栏标签树 / 日期选中的条件合并进查询，这样保存下来的筛选能完整复现当前列表。 */
  private getEffectiveSearchQuery(): string {
    const keyword = this.filter.keyword.trim();
    const parts: string[] = [];
    if (this.filter.tag) {
      const token = `#${this.filter.tag}`;
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // 关键词里已经有同一个 #tag token 就不重复前置。
      const alreadyThere = new RegExp(`(^|\\s)${escaped}(?=\\s|$)`).test(
        keyword
      );
      if (!alreadyThere) parts.push(token);
    }
    if (this.filter.date) parts.push(`date:${this.filter.date}`);
    else if (this.filter.year) parts.push(`date:${this.filter.year}`);
    if (keyword) parts.push(keyword);
    return parts.join(" ").trim();
  }

  private currentSavedFilterPreset(): NonNullable<SavedFilter["preset"]> {
    const preset = this.filter.preset as NonNullable<SavedFilter["preset"]>;
    return SAVED_FILTER_PRESETS.includes(preset) ? preset : "all";
  }

  private syncSaveFilterButton(): void {
    const btn = this.saveFilterBtnEl;
    if (!btn) return;
    // 回顾预设是随机抽样，保存下来没法复现同一批笔记，不给存。
    const isReviewPreset =
      this.filter.preset === "random" || this.filter.preset === "on-this-day";
    const saveable =
      !isReviewPreset &&
      (this.filter.keyword.trim().length > 0 ||
        !!this.filter.tag ||
        !!this.filter.year ||
        !!this.filter.date ||
        this.filter.preset !== "all");
    btn.toggleClass("memoria-hidden", !saveable);
  }

  private openSaveFilter(existing: SavedFilter | null): void {
    const wasActive = existing ? this.isSavedFilterActive(existing) : false;
    const handle = openSaveFilterModal(
      existing ? existing.query : this.getEffectiveSearchQuery(),
      existing ? existing.preset ?? "all" : this.currentSavedFilterPreset(),
      existing,
      (saved) => {
        void (async () => {
          const list = [...(this.settings.savedFilters ?? [])];
          let updatedFilter: SavedFilter | null = null;
          if (existing) {
            const idx = list.findIndex((f) => f.id === existing.id);
            if (idx >= 0) {
              updatedFilter = { ...existing, ...saved };
              list[idx] = updatedFilter;
            }
          } else {
            updatedFilter = {
              id: `sf-${Date.now().toString(36)}-${Math.random()
                .toString(36)
                .slice(2, 6)}`,
              ...saved,
            };
            list.push(updatedFilter);
          }
          this.settings.savedFilters = list;
          try {
            await this.plugin.saveSettings();
          } catch (error) {
            console.error("[Mote] Failed to save filter:", error);
          }
          new Notice(t("filters.saved", { name: saved.name }));
          // 正在用的那条被改过：把改完的结果重新套用一遍，别让列表和侧栏高亮对不上。
          if (wasActive && updatedFilter) {
            this.applySavedFilter(updatedFilter);
          } else {
            this.renderSidebar();
          }
        })().catch((error) => {
          console.error("[Mote] Failed to save filter:", error);
        });
      }
    );
    this.trackModalCloser(handle.close);
  }

  private isSavedFilterActive(saved: SavedFilter): boolean {
    return (
      this.filter.preset === (saved.preset ?? "all") &&
      this.filter.keyword === saved.query.trim() &&
      !this.filter.tag &&
      !this.filter.year &&
      !this.filter.date
    );
  }

  private applySavedFilter(saved: SavedFilter): void {
    this.filter.preset = saved.preset ?? "all";
    this.filter.tag = null;
    this.filter.year = null;
    this.filter.date = null;
    this.filter.keyword = saved.query.trim();
    if (this.searchEl) this.searchEl.value = this.filter.keyword;
    this.pageLimit = this.getInitialPageLimit();
    this.renderAll();
  }

  private showSavedFilterMenu(evt: MouseEvent, saved: SavedFilter): void {
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle(t("filters.menu.edit"))
        .setIcon("pencil")
        .onClick(() => this.openSaveFilter(saved))
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(t("filters.menu.delete"))
        .setIcon("trash-2")
        .onClick(() => {
          void (async () => {
            this.settings.savedFilters = (
              this.settings.savedFilters ?? []
            ).filter((f) => f.id !== saved.id);
            try {
              await this.plugin.saveSettings();
            } catch (error) {
              console.error("[Mote] Failed to delete filter:", error);
            }
            new Notice(t("filters.deleted", { name: saved.name }));
            this.renderSidebar();
          })().catch((error) => {
            console.error("[Mote] Failed to delete filter:", error);
          });
        })
    );
    menu.showAtMouseEvent(evt);
  }

  // ====================== 批量选择 ======================

  private enterBatchMode(memo?: Memo): void {
    this.batchMode = true;
    this.selectedFiles.clear();
    if (memo) this.selectedFiles.add(memo.file);
    this.contentEl.addClass("is-batch-mode");
    this.renderList();
  }

  private exitBatchMode(): void {
    if (!this.batchMode && this.selectedFiles.size === 0) return;
    this.batchMode = false;
    this.selectedFiles.clear();
    this.contentEl.removeClass("is-batch-mode");
    this.renderList();
  }

  private getSelectedMemos(): Memo[] {
    return this.store.getAll().filter((m) => this.selectedFiles.has(m.file));
  }

  /** 批量结果统一播报：有失败就不能只报"成功"。 */
  private reportBatchOutcome(result: BatchResult, successText: string): void {
    const failed = result.failed?.length ?? 0;
    if (failed > 0) {
      new Notice(
        result.updated > 0
          ? t("batch.partialFailed", { ok: result.updated, fail: failed })
          : t("batch.failed", {
              msg: result.failed?.[0]?.error ?? String(failed),
            })
      );
      return;
    }
    new Notice(successText);
  }

  private syncBatchBar(): void {
    const bar = this.batchBarEl;
    if (!bar) return;
    if (!this.batchMode) {
      bar.addClass("memoria-hidden");
      bar.empty();
      return;
    }
    // 选中集合只允许包含"当前筛选里还看得见"的笔记：
    // 切了筛选之后留下的幽灵选中会在看不见的情况下被合并 / 删除。
    const filtered = this.getFilteredMemos();
    const filteredSet = new Set(filtered.map((m) => m.file));
    for (const file of [...this.selectedFiles]) {
      if (!filteredSet.has(file)) this.selectedFiles.delete(file);
    }

    bar.empty();
    bar.removeClass("memoria-hidden");
    bar.createSpan({
      cls: "memoria-batch-count",
      text: t("batch.selected", { n: this.selectedFiles.size }),
    });
    const actions = bar.createDiv({ cls: "memoria-batch-actions" });
    const addButton = (
      icon: string,
      label: string,
      handler: () => void,
      opts?: { cls?: string; disabled?: boolean }
    ) => {
      const btn = actions.createEl("button", {
        cls: "memoria-meta-btn" + (opts?.cls ? ` ${opts.cls}` : ""),
        attr: { type: "button" },
      });
      setIcon(btn.createSpan(), icon);
      btn.createSpan({ text: label });
      btn.disabled = opts?.disabled === true;
      btn.addEventListener("click", handler);
    };

    // "全选当前"只管当前这一页真正渲染出来的卡片，不是整个筛选结果。
    const visible = filtered.slice(0, this.pageLimit);
    const allVisibleSelected =
      visible.length > 0 &&
      visible.every((memo) => this.selectedFiles.has(memo.file));
    addButton(
      allVisibleSelected ? "x" : "check-check",
      allVisibleSelected ? t("batch.deselectAll") : t("batch.selectAll"),
      () => {
        for (const memo of visible) {
          if (allVisibleSelected) this.selectedFiles.delete(memo.file);
          else this.selectedFiles.add(memo.file);
        }
        this.renderList();
      }
    );
    const noneSelected = this.selectedFiles.size === 0;
    addButton("tag", t("batch.addTag"), () => this.openBulkAddTag(), {
      disabled: noneSelected || this.batchBusy,
    });
    addButton(
      "git-merge",
      t("batch.merge"),
      () => {
        void this.runBatchMerge();
      },
      { disabled: this.selectedFiles.size < 2 || this.batchBusy }
    );
    addButton(
      "trash-2",
      t("batch.delete"),
      () => {
        void this.runBatchDelete();
      },
      {
        cls: "memoria-batch-danger",
        disabled: noneSelected || this.batchBusy,
      }
    );
    addButton("x", t("batch.cancel"), () => this.exitBatchMode());
  }

  private openBulkAddTag(): void {
    if (this.batchBusy) return;
    const selected = this.getSelectedMemos();
    if (!selected.length) {
      new Notice(t("batch.nothingSelected"));
      return;
    }
    const handle = openBulkAddTagModal([...this.collectTagCounts().keys()], (tag) => {
      void (async () => {
        if (this.batchBusy) return;
        this.batchBusy = true;
        this.syncBatchBar();
        try {
          // 弹窗开着的时候列表可能已经变了：确认之后再读一次选中集合。
          const freshSelected = this.getSelectedMemos();
          if (!freshSelected.length) {
            new Notice(t("batch.nothingSelected"));
            return;
          }
          const result = await bulkAddTag(this.store, freshSelected, tag);
          this.reportBatchOutcome(
            result,
            t("batch.tagged", { n: result.updated, tag })
          );
          this.exitBatchMode();
        } catch (error) {
          console.error("[Mote] Failed to add tag to selection:", error);
          new Notice(t("batch.failed", { msg: (error as Error).message }));
        } finally {
          this.batchBusy = false;
          this.syncBatchBar();
        }
      })().catch((error: unknown) => {
        console.error("[Mote] Failed to add tag to selection:", error);
      });
    });
    this.trackModalCloser(handle.close);
  }

  private async runBatchMerge(): Promise<void> {
    if (this.batchBusy) return;
    const selected = this.getSelectedMemos();
    if (selected.length < 2) {
      new Notice(t("batch.needTwo"));
      return;
    }
    const connIndex = this.getConnectionIndex();
    const linkedCount = selected.filter(
      (memo) => connIndex.getConnections(memo).totalCount > 0
    ).length;
    const ok = await this.confirmAsync(
      linkedCount > 0
        ? t("batch.mergeBacklinkWarn", {
            n: selected.length,
            linked: linkedCount,
          })
        : t("batch.confirmMerge", { n: selected.length }),
      { confirmText: t("batch.mergeOk"), warning: false }
    );
    if (!ok) return;
    this.batchBusy = true;
    this.syncBatchBar();
    try {
      const freshSelected = this.getSelectedMemos();
      if (freshSelected.length < 2) {
        new Notice(t("batch.needTwo"));
        return;
      }
      const result = await mergeSelectedMemos(this.store, freshSelected);
      this.reportBatchOutcome(result, t("batch.merged", { n: result.updated }));
      this.exitBatchMode();
    } catch (error) {
      console.error("[Mote] Failed to merge selection:", error);
      new Notice(t("batch.failed", { msg: (error as Error).message }));
    } finally {
      this.batchBusy = false;
      this.syncBatchBar();
    }
  }

  private async runBatchDelete(): Promise<void> {
    if (this.batchBusy) return;
    const selected = this.getSelectedMemos();
    if (!selected.length) {
      new Notice(t("batch.nothingSelected"));
      return;
    }
    const ok = await this.confirmAsync(
      t("batch.confirmDelete", { n: selected.length })
    );
    if (!ok) return;
    this.batchBusy = true;
    this.syncBatchBar();
    try {
      const freshSelected = this.getSelectedMemos();
      if (!freshSelected.length) {
        new Notice(t("batch.nothingSelected"));
        return;
      }
      const result = await bulkDeleteMemos(this.store, freshSelected);
      this.reportBatchOutcome(
        result,
        t("batch.deleted", { n: result.updated })
      );
      this.exitBatchMode();
    } catch (error) {
      console.error("[Mote] Failed to delete selection:", error);
      new Notice(t("batch.failed", { msg: (error as Error).message }));
    } finally {
      this.batchBusy = false;
      this.syncBatchBar();
    }
  }

  // ====================== 过滤逻辑 ======================


  private applyReviewFilters(memos: Memo[]): Memo[] {
    const rf = this.reviewFilters;
    let result = memos;

    if (rf.year) result = result.filter((m) => m.date.startsWith(rf.year));

    if (rf.tag) {
      result = result.filter((m) =>
        m.tags.some((tag) => tag === rf.tag || tag.startsWith(rf.tag + "/"))
      );
    }

    if (rf.type === "starred") result = result.filter((m) => m.isStarred);
    else if (rf.type === "pinned") result = result.filter((m) => m.isPinned);
    else if (rf.type === "with-image") result = result.filter((m) => m.hasImage);
    else if (rf.type === "todo") result = result.filter((m) => m.hasOpenTask);

    const keyword = rf.keyword.trim().toLocaleLowerCase();
    if (keyword) {
      result = result.filter((m) => {
        const contentHit = m.content.toLocaleLowerCase().includes(keyword);
        const tagHit = m.tags.some((tag) => tag.toLocaleLowerCase().includes(keyword));
        return contentHit || tagHit || m.date.includes(keyword);
      });
    }

    return result;
  }

  private getReviewFilterPoolCount(): number {
    // 候选池只数精确层，和 getFilteredMemos 里回顾预设实际抽卡的池子保持一致。
    return this.applyReviewFilters(this.searchExact).length;
  }

  private renderReviewToolbar(parent: HTMLElement): void {
    const bar = parent.createDiv({ cls: "memoria-review-toolbar" });

    const makeSelect = <T extends string>(
      label: string,
      value: T,
      options: Array<{ value: T; label: string }>,
      onChange: (value: T) => void
    ): void => {
      const wrap = bar.createDiv({ cls: "memoria-review-control" });
      const selectWrap = wrap.createDiv({ cls: "memoria-review-select-wrap" });
      const select = selectWrap.createEl("select", {
        cls: "memoria-review-select",
        attr: { "aria-label": label },
      });
      const chevron = selectWrap.createDiv({ cls: "memoria-review-select-icon" });
      setIcon(chevron, "chevron-down");
      for (const option of options) {
        select.createEl("option", {
          text: option.label,
          attr: { value: option.value },
        });
      }
      select.value = value;
      select.addEventListener("change", () => {
        onChange(select.value as T);
        this.filter.preset = "random";
        this.filter.randomSeed = Date.now();
        this.pageLimit = this.getInitialPageLimit();
        this.renderList();
      });
    };

    const memos = this.store.getAll();
    const years = Array.from(new Set(memos.map((m) => m.date.substring(0, 4))))
      .sort((a, b) => (a < b ? 1 : -1));
    const tags = Array.from(
      new Set(memos.flatMap((m) => m.tags.filter((tag) => !RESERVED_TAGS.has(tag))))
    ).sort((a, b) => a.localeCompare(b));

    makeSelect<string>(
      t("review.filter.year"),
      this.reviewFilters.year,
      [
        { value: "", label: t("review.filter.allYears") },
        ...years.map((year) => ({ value: year, label: year })),
      ],
      (value) => {
        this.reviewFilters.year = value;
      }
    );

    makeSelect<string>(
      t("review.filter.tag"),
      this.reviewFilters.tag,
      [
        { value: "", label: t("review.filter.allTags") },
        ...tags.map((tag) => ({ value: tag, label: `#${tag}` })),
      ],
      (value) => {
        this.reviewFilters.tag = value;
      }
    );

    makeSelect<ReviewTypeFilter>(
      t("review.filter.type"),
      this.reviewFilters.type,
      [
        { value: "all", label: t("review.type.all") },
        { value: "starred", label: t("review.type.starred") },
        { value: "pinned", label: t("review.type.pinned") },
        { value: "with-image", label: t("review.type.withImage") },
        { value: "todo", label: t("review.type.todo") },
      ],
      (value) => {
        this.reviewFilters.type = value;
      }
    );

    const keywordWrap = bar.createDiv({ cls: "memoria-review-control memoria-review-keyword" });
    const keywordBox = keywordWrap.createDiv({ cls: "memoria-review-search-wrap" });
    const keywordIcon = keywordBox.createDiv({ cls: "memoria-review-search-icon" });
    setIcon(keywordIcon, "search");
    const keywordInput = keywordBox.createEl("input", {
      cls: "memoria-review-input",
      attr: {
        type: "text",
        placeholder: t("review.keyword.placeholder"),
        "aria-label": t("review.filter.keyword"),
      },
    });
    keywordInput.value = this.reviewFilters.keyword;
    let isComposingKeyword = false;
    const applyKeywordNow = () => {
      const cursor = keywordInput.selectionStart ?? keywordInput.value.length;
      this.reviewFilters.keyword = keywordInput.value.trim();
      this.filter.preset = "random";
      this.filter.randomSeed = Date.now();
      this.pageLimit = this.getInitialPageLimit();
      this.renderList();
      const nextInput = this.listEl.querySelector<HTMLInputElement>(".memoria-review-input");
      nextInput?.focus();
      nextInput?.setSelectionRange(cursor, cursor);
    };
    const applyKeyword = debounce(() => {
      if (!isComposingKeyword) applyKeywordNow();
    }, 180);
    keywordInput.addEventListener("compositionstart", () => {
      isComposingKeyword = true;
    });
    keywordInput.addEventListener("compositionend", () => {
      isComposingKeyword = false;
      applyKeywordNow();
    });
    keywordInput.addEventListener("input", () => {
      if (!isComposingKeyword) applyKeyword();
    });

    const actions = bar.createDiv({ cls: "memoria-review-actions" });
    const rerollBtn = actions.createEl("button", { cls: "memoria-meta-btn" });
    setIcon(rerollBtn.createSpan(), "shuffle");
    rerollBtn.createSpan({ text: t("meta.reroll") });
    rerollBtn.addEventListener("click", () => {
      this.filter.preset = "random";
      this.filter.randomSeed = Date.now();
      this.renderList();
    });

    const resetBtn = actions.createEl("button", { cls: "memoria-meta-btn" });
    setIcon(resetBtn.createSpan(), "rotate-ccw");
    resetBtn.createSpan({ text: t("review.filter.reset") });
    resetBtn.addEventListener("click", () => {
      this.reviewFilters = { tag: "", year: "", type: "all", keyword: "" };
      this.filter.randomSeed = Date.now();
      this.renderList();
    });

    const backBtn = actions.createEl("button", { cls: "memoria-meta-btn" });
    setIcon(backBtn.createSpan(), "history");
    backBtn.createSpan({ text: t("meta.backToOnThisDay") });
    backBtn.addEventListener("click", () => {
      this.filter.preset = "on-this-day";
      this.renderList();
    });
  }

  /**
   * 关键词之前的结构化候选集：年份 / 指定日期 / 侧栏标签 / 预设视图。
   *
   * v2.0.0 的高级搜索语法（`量子 工作室`、`-关键词`、`-#标签`、`after:` / `before:` / `date:`）
   * 不在这里处理 —— 它由 runSearch 交给混合搜索，两层召回共用同一套结构化硬过滤。
   */
  private getBaseFilteredMemos(): Memo[] {
    const all = this.store.getAll();

    let result = all.filter((memo) => {
      if (this.filter.year && !memo.date.startsWith(this.filter.year))
        return false;
      if (this.filter.date && memo.date !== this.filter.date) return false;

      // 侧栏"标签树"点击的 tag（单个）作为 AND 附加条件合并到 query
      if (this.filter.tag) {
        const hit = memo.tags.some(
          (mt) =>
            mt === this.filter.tag || mt.startsWith(this.filter.tag + "/")
        );
        if (!hit) return false;
      }
      return true;
    });

    const todayStr = fmtDateLocal(new Date());
    if (this.filter.preset === "today") {
      result = result.filter((m) => m.date === todayStr);
    } else if (this.filter.preset === "week") {
      const now = new Date();
      const monday = new Date(now);
      const dow = (now.getDay() + 6) % 7;
      monday.setDate(now.getDate() - dow);
      monday.setHours(0, 0, 0, 0);
      result = result.filter((m) => m.datetime >= monday);
    } else if (this.filter.preset === "on-this-day") {
      // v1.1.7: 过去的今天 —— 往年同月同日（不含今年今天本身）
      const now = new Date();
      const mo = String(now.getMonth() + 1).padStart(2, "0");
      const day = String(now.getDate()).padStart(2, "0");
      const mmdd = `${mo}-${day}`;
      result = result.filter(
        (m) => m.date.slice(5) === mmdd && m.date !== todayStr
      );
    } else if (this.filter.preset === "no-tag") {
      result = result.filter(
        (m) => m.tags.filter((t) => !RESERVED_TAGS.has(t)).length === 0
      );
    } else if (this.filter.preset === "with-image") {
      result = result.filter((m) => m.hasImage);
    } else if (this.filter.preset === "with-link") {
      result = result.filter((m) => m.hasLink);
    } else if (this.filter.preset === "pinned") {
      result = result.filter((m) => m.isPinned);
    } else if (this.filter.preset === "starred") {
      result = result.filter((m) => m.isStarred);
    } else if (this.filter.preset === "todo") {
      result = result.filter((m) => m.hasOpenTask);
    }
    return result;
  }

  /**
   * 在结构化候选集上跑混合搜索：精确子串命中永远排前面，模糊命中（BM25 词法 +
   * 语义向量，RRF 融合）接在后面。关键词为空时就是候选集本身。
   */
  private runSearch(base: Memo[]): HybridSearchResult {
    const keyword = this.filter.keyword;
    this.currentQuery = parseSearchQuery(keyword);

    const controller = this.getHybridSearch();
    const result = controller.searchSync(keyword, base);

    // 语义召回只在关键词变了才重新发请求：同一个关键词反复重绘不该反复 embedding。
    if (keyword !== this.semanticScheduledFor) {
      this.semanticScheduledFor = keyword;
      controller.scheduleSemantic(keyword, base, () => {
        // 向量已经进了控制器缓存，下一次 searchSync 会同步带上语义路；
        // 关键词对不上说明用户已经改口，直接丢弃这次迟到的结果。
        if (this.filter.keyword !== keyword) return;
        this.renderList();
      });
    }
    return result;
  }

  private getFilteredMemos(): Memo[] {
    const base = this.getBaseFilteredMemos();
    const result = this.runSearch(base);
    this.searchExact = result.exact;
    const todayStr = fmtDateLocal(new Date());
    if (this.filter.preset === "random" || this.filter.preset === "on-this-day") {
      // 回顾预设只抽 5 张：再补一层模糊命中只会把牌组搅乱，所以只认精确层。
      const pool = this.applyReviewFilters(result.exact);
      this.searchSmartHits = [];
      if (!pool.length) return pool;
      if (this.settings.enableSmartReview) {
        const todayMemos = this.store.getAll().filter((m) => m.date === todayStr);
        return pickSmartReview(pool, {
          count: Math.min(5, pool.length),
          todayStr,
          todayMemos,
        });
      }
      const seed = this.filter.randomSeed ?? 1;
      return seededSample(pool, Math.min(5, pool.length), seed);
    }
    this.searchSmartHits = result.smart;
    return result.all;
  }
  private clearConnectionDrawers(): void {
    for (const cleanup of this.connectionDrawerCleanups.values()) {
      cleanup();
    }
    this.connectionDrawerCleanups.clear();
  }

  private renderList(): void {
    // 抽屉与追记框马上要被整列表重建干掉：先记住哪些是展开的，渲染完原样恢复。
    const reopenDrawers = new Map(this.openDrawers);
    this.clearConnectionDrawers();
    const reopenFollowUps = new Set(this.openFollowUpFiles);
    closeAllInlineFollowUps(this.listEl);
    // 原地编辑框连同它的三个联想一起销毁，否则列表重建后监听会一直挂着。
    closeAllInlineEditors(this.contentEl);
    this.inlineEditingFile = null;
    this.listEl.empty();
    this.childComponent.unload();
    this.childComponent = new Component();
    this.childComponent.load();

    // v2.0.0: 根据 settings.density 切换紧凑/宽松 class
    this.listEl.toggleClass("is-compact", this.settings.density === "compact");

    // v2.0.13: filter.tag 变化时同步 placeholder 提示
    //   （在 renderList 这个统一入口里调，所有 filter 变更路径都能覆盖）
    this.updateEditBanner();
    this.syncSaveFilterButton();
    this.syncBatchBar();

    const memos = this.getFilteredMemos();
    this.syncContextHeader(memos.length);
    const countsMap = this.getConnectionIndex().getCountsMap();
    if (reopenDrawers.size > 0) {
      const visible = new Set(memos.map((memo) => memo.file));
      for (const file of [...this.openDrawers.keys()]) {
        if (!visible.has(file)) this.openDrawers.delete(file);
      }
    }

    const isReview =
      this.filter.preset === "random" || this.filter.preset === "on-this-day";
    if (isReview) {
      const meta = this.listEl.createDiv({ cls: "memoria-list-meta" });
      meta.createDiv({
        cls: "memoria-list-meta-left",
        text: this.describeFilter(),
      });
      const metaRight = meta.createDiv({ cls: "memoria-list-meta-right" });
      metaRight.createSpan({
        text: t("review.poolCount", { n: this.getReviewFilterPoolCount() }),
      });
      const hasActiveFilters =
        this.reviewFilters.year !== "" ||
        this.reviewFilters.tag !== "" ||
        this.reviewFilters.type !== "all" ||
        this.reviewFilters.keyword !== "";
      const filtersBtn = metaRight.createEl("button", {
        cls:
          "memoria-meta-btn memoria-review-toggle" +
          (hasActiveFilters ? " is-active" : ""),
        attr: {
          "aria-expanded": String(this.reviewFiltersOpen),
          "aria-label": t("review.filters"),
        },
      });
      setIcon(filtersBtn.createSpan(), "sliders-horizontal");
      filtersBtn.createSpan({ text: t("review.filtersToggle") });
      filtersBtn.addEventListener("click", () => {
        this.reviewFiltersOpen = !this.reviewFiltersOpen;
        this.renderList();
      });
    }
    if (isReview && this.reviewFiltersOpen) {
      this.renderReviewToolbar(this.listEl);
    }
    if (memos.length === 0) {
      const empty = this.listEl.createDiv({ cls: "memoria-empty" });
      // v1.1.19: 在"回顾-每日"模式下给随机 5 条的跳转，避免死页面
      if (this.filter.preset === "on-this-day") {
        empty.createDiv({
          cls: "memoria-empty-text",
          text: t("empty.onThisDay"),
        });
        const jumpBtn = empty.createEl("button", {
          cls: "memoria-empty-btn",
        });
        setIcon(jumpBtn.createSpan(), "shuffle");
        jumpBtn.createSpan({ text: t("empty.onThisDayBtn") });
        jumpBtn.addEventListener("click", () => {
          this.filter.preset = "random";
          this.filter.randomSeed = Date.now();
          this.renderList();
        });
        return;
      }
      // v1.5.0: "待办"视图的友好 empty state —— 所有待办都已勾完才是最棒的结局
      if (this.filter.preset === "todo") {
        empty.createDiv({
          cls: "memoria-empty-text",
          text: t("empty.todo"),
        });
        empty.createDiv({
          cls: "memoria-empty-sub",
          text: t("empty.todoSub"),
        });
        return;
      }
      empty.createDiv({
        cls: "memoria-empty-text",
        text: t("empty.default"),
      });
      empty.createDiv({
        cls: "memoria-empty-sub",
        text: t("empty.defaultSub"),
      });
      return;
    }

    // 分离置顶笔记和其他笔记
    const visible = memos.slice(0, this.pageLimit);
    // 模糊命中走独立分区，不混进日期分组（它们本来就不是"同一天"的阅读流）。
    const smartFiles = new Set(this.searchSmartHits.map((hit) => hit.memo.file));
    const smartVisible = this.searchSmartHits.filter((hit) =>
      visible.includes(hit.memo)
    );
    const exactVisible = visible.filter((m) => !smartFiles.has(m.file));
    const pinnedMemos = exactVisible.filter((m) => m.isPinned);
    const normalMemos = exactVisible.filter((m) => !m.isPinned);

    // 1) 先渲染"置顶"分组（不分日期，所有置顶一起）
    if (pinnedMemos.length) {
      const pinGroup = this.listEl.createDiv({
        cls: "memoria-day-group memoria-pin-group",
      });
      const pinHead = pinGroup.createDiv({
        cls: "memoria-day-head memoria-pin-head",
      });
      const labelWrap = pinHead.createSpan({ cls: "memoria-day-head-label" });
      const pinIcon = labelWrap.createSpan({ cls: "memoria-pin-head-icon" });
      setIcon(pinIcon, "pin");
      labelWrap.createSpan({ text: t("sidebar.pinned") });
      pinHead.createSpan({
        cls: "memoria-day-head-count",
        text: t("list.groupCount", { n: pinnedMemos.length }),
      });
      for (const m of pinnedMemos) {
        this.renderMemoCard(pinGroup, m, countsMap.get(m.file) ?? 0, false);
      }
    }

    // 2) 普通笔记按天分组（先统计全量筛选结果中每天的总条数，保证分页时不失真）
    const dayTotalMap = new Map<string, number>();
    for (const m of memos) {
      if (m.isPinned || smartFiles.has(m.file)) continue;
      dayTotalMap.set(m.date, (dayTotalMap.get(m.date) ?? 0) + 1);
    }

    const groups = new Map<string, Memo[]>();
    for (const m of normalMemos) {
      const arr = groups.get(m.date) ?? [];
      arr.push(m);
      groups.set(m.date, arr);
    }

    // v1.1.14: 把 today / yesterday 字符串计算移到循环外（原来每个日期组都
    //   会 new Date() 两次 + fmtDateLocal() 一次，对 600+ 个日期组会产生 1200+ 次冗余对象构造）
    // v2.0.3: 视图层的周几标签走 i18n（md 文件里依然是中文「周五」不变）
    const todayStr = fmtDateLocal(new Date());
    const ydDate = new Date();
    ydDate.setDate(ydDate.getDate() - 1);
    const yesterdayStr = fmtDateLocal(ydDate);

    for (const [date, list] of groups) {
      const group = this.listEl.createDiv({ cls: "memoria-day-group" });
      // v2.0.3: 给分组标记日期 dataset，方便增量追加时识别"是否可合并到这个 group"
      group.dataset.date = date;
      const head = group.createDiv({ cls: "memoria-day-head" });
      const d = new Date(date + "T00:00:00");
      const wd = t(`weekday.${d.getDay()}`);
      let label = `${date} ${wd}`;
      if (date === todayStr) label = `${t("date.today")} ${wd}`;
      else if (date === yesterdayStr) label = `${t("date.yesterday")} ${wd}`;
      head.createSpan({ cls: "memoria-day-head-label", text: label });
      head.createSpan({
        cls: "memoria-day-head-count",
        text: t("list.groupCount", { n: dayTotalMap.get(date) ?? list.length }),
      });
      for (const m of list) {
        this.renderMemoCard(group, m, countsMap.get(m.file) ?? 0, true);
      }
    }

    // 3) 模糊命中分区：精确结果之后，用一条档案式细线切开，按相关度排序。
    if (smartVisible.length > 0) {
      const smartGroup = this.listEl.createDiv({
        cls: "memoria-day-group memoria-search-smart-group",
      });
      const head = smartGroup.createDiv({
        cls: "memoria-day-head memoria-search-smart-head",
      });
      head.createSpan({
        cls: "memoria-day-head-label",
        text: t("search.smartSection", { n: this.searchSmartHits.length }),
      });
      for (const hit of smartVisible) {
        this.renderMemoCard(
          smartGroup,
          hit.memo,
          countsMap.get(hit.memo.file) ?? 0,
          false,
          hit
        );
      }
    }

    if (this.pageLimit < memos.length) {
      const more = this.listEl.createDiv({ cls: "memoria-load-more" });
      more.setText(t("list.loadMore", { n: memos.length - this.pageLimit }));
    }

    // 后台重绘打断过的追记框：只要这张卡片还在，就静默恢复（不 toggle）。
    for (const file of reopenFollowUps) {
      const memo = memos.find((m) => m.file === file);
      if (!memo) continue;
      const card = this.findMemoCard(memo);
      if (!card) continue;
      const btn = card.querySelector<HTMLButtonElement>(
        ".memoria-card-followup"
      );
      this.openCardFollowUp(card, memo, btn ?? undefined, false);
    }

    // 同理恢复打开着的关联 / 发现抽屉（不滚动，避免打断阅读位置）。
    for (const [file, tab] of reopenDrawers) {
      const memo = memos.find((m) => m.file === file);
      if (!memo) continue;
      const card = this.findMemoCard(memo);
      if (!card) continue;
      this.openConnectionsDrawer(card, memo, tab, false);
    }
  }

  /** 打开 / 收起某张卡片上的原地追记框；草稿与展开态都由 view 记住，
   *  这样列表被后台重绘之后还能原样恢复。 */
  private openCardFollowUp(
    card: HTMLElement,
    memo: Memo,
    followUpBtn?: HTMLButtonElement,
    toggle = true
  ): void {
    openInlineFollowUp(card, memo, {
      app: this.app,
      sendHotkey: this.settings.sendHotkey ?? "ctrl-enter",
      toggle,
      initialDraft: this.followUpDrafts.get(memo.file) ?? "",
      onDraftChange: (draft) => {
        if (draft) this.followUpDrafts.set(memo.file, draft);
        else this.followUpDrafts.delete(memo.file);
      },
      onStateChange: (open) => {
        if (open) this.openFollowUpFiles.add(memo.file);
        else this.openFollowUpFiles.delete(memo.file);
        followUpBtn?.toggleClass("is-active", open);
        followUpBtn?.setAttr("aria-expanded", String(open));
      },
      onSubmit: async (body) => {
        this.followUpDrafts.delete(memo.file);
        this.openFollowUpFiles.delete(memo.file);
        await this.store.addMemo(body);
      },
      onEscalateToMain: (draft) => this.escalateFollowUpToComposer(memo, draft),
    });
  }

  /** 追记框里的「转到顶部编辑」：把草稿搬进主输入框，引用头保留在卡片上。 */
  private escalateFollowUpToComposer(memo: Memo, draft: string): void {
    this.followUpDrafts.delete(memo.file);
    this.openFollowUpFiles.delete(memo.file);
    const card = this.findMemoCard(memo);
    if (card) closeInlineFollowUp(card);

    this.quoteSource(memo.file);

    const text = draft.trim();
    if (!text) return;
    const current = this.inputEl.value.replace(/\s+$/, "");
    setTextareaValue(this.inputEl, current ? `${current}\n\n${text}` : text);
    this.inputEl.focus();
    const pos = this.inputEl.value.length;
    this.inputEl.setSelectionRange(pos, pos);
    this.autoResizeInput();
    this.syncInputCardContentState();
    if (!this.editingMemo) this.saveDraft(this.inputEl.value);
    this.writingEcho?.schedule();
  }

  /**
   * v2.0.3: 增量追加更多笔记，避免 renderList 全清重建带来的滚动闪烁。
   *
   * 问题背景：
   *   原实现滚动到底时调用 renderList() → listEl.empty() → 全部重建。
   *   用户看到视野内的卡片被销毁一瞬间再重新渲染，像"跳一下"。
   *
   * 新实现：
   *   1. 移除旧的 "load-more" 提示和 empty 占位（如果有）
   *   2. 从 memos[prevLimit..newLimit] 取切片，按日期分组追加到 listEl 末尾
   *   3. 如果新切片第一天的日期 === listEl 里最后一个 day-group 的日期 →
   *      **把那一天的剩余 memo 追加到已有 group**（不新建 day-head）
   *   4. 之后每个新日期都建新 day-group
   *   5. 最后加回 "load-more" 提示（如果还有更多）
   *
   * 限制：
   *   - 只用于"普通分组"的追加。置顶分组不参与分页（永远一次性渲染在顶）。
   *   - filter.preset === "random" 时禁用（随机列表不分页）。
   */
  private appendMoreMemos(
    allMemos: Memo[],
    prevLimit: number,
    newLimit: number
  ): void {
    // 模糊命中分区固定在精确分组之后：增量追加会把它拆散，直接整列表重绘。
    if (this.searchSmartHits.length > 0) {
      this.renderList();
      return;
    }
    // 移除旧的 load-more 提示和 empty
    const oldMore = this.listEl.querySelector(".memoria-load-more");
    oldMore?.remove();
    const oldEmpty = this.listEl.querySelector(".memoria-empty");
    oldEmpty?.remove();

    // 取新切片；只考虑"非置顶"部分（置顶已经一次性渲染在顶上）
    const slice = allMemos.slice(prevLimit, newLimit).filter((m) => !m.isPinned);
    if (slice.length === 0) return;

    const countsMap = this.getConnectionIndex().getCountsMap();
    const dayTotalMap = new Map<string, number>();
    for (const m of allMemos) {
      if (m.isPinned) continue;
      dayTotalMap.set(m.date, (dayTotalMap.get(m.date) ?? 0) + 1);
    }

    // 按日期分组
    const groups = new Map<string, Memo[]>();
    for (const m of slice) {
      const arr = groups.get(m.date) ?? [];
      arr.push(m);
      groups.set(m.date, arr);
    }

    const todayStr = fmtDateLocal(new Date());
    const ydDate = new Date();
    ydDate.setDate(ydDate.getDate() - 1);
    const yesterdayStr = fmtDateLocal(ydDate);

    // 找到当前列表最后一个 day-group，取其日期（通过 data 属性反查不方便，
    // 我们靠"第一个新日期"是否等于最后一个已渲染 group 的日期）
    const allGroups = this.listEl.querySelectorAll<HTMLElement>(
      ".memoria-day-group:not(.memoria-pin-group)"
    );
    const lastGroup =
      allGroups.length > 0 ? allGroups[allGroups.length - 1] : null;
    const lastGroupDate = lastGroup?.dataset.date ?? null;

    let isFirstGroup = true;
    for (const [date, list] of groups) {
      // 如果第一个新日期 === 最后一个已渲染 group 的日期 → 合并进去
      if (isFirstGroup && lastGroup && date === lastGroupDate) {
        for (const m of list) {
          this.renderMemoCard(lastGroup, m, countsMap.get(m.file) ?? 0, true);
        }
      } else {
        const group = this.listEl.createDiv({ cls: "memoria-day-group" });
        group.dataset.date = date;
        const head = group.createDiv({ cls: "memoria-day-head" });
        const d = new Date(date + "T00:00:00");
        const wd = t(`weekday.${d.getDay()}`);
        let label = `${date} ${wd}`;
        if (date === todayStr) label = `${t("date.today")} ${wd}`;
        else if (date === yesterdayStr) label = `${t("date.yesterday")} ${wd}`;
        head.createSpan({ cls: "memoria-day-head-label", text: label });
        head.createSpan({
          cls: "memoria-day-head-count",
          text: t("list.groupCount", { n: dayTotalMap.get(date) ?? list.length }),
        });
        for (const m of list) {
          this.renderMemoCard(group, m, countsMap.get(m.file) ?? 0, true);
        }
      }
      isFirstGroup = false;
    }

    // 重新加 load-more 提示（如果还有）
    if (this.pageLimit < allMemos.length) {
      const more = this.listEl.createDiv({ cls: "memoria-load-more" });
      more.setText(t("list.loadMore", { n: allMemos.length - this.pageLimit }));
    }
  }

  private describeFilter(): string {
    const parts: string[] = [];
    const presetMap: Record<string, string> = {
      today: t("sidebar.today"),
      week: t("sidebar.week"),
      random: t("list.presetRandom"),
      "on-this-day": t("list.presetOnThisDay"),
      "no-tag": t("sidebar.noTag"),
      "with-image": t("sidebar.withImage"),
      "with-link": t("sidebar.withLink"),
      pinned: t("list.presetPinned"),
      starred: t("list.presetStarred"),
      todo: t("sidebar.todo"),
    };
    if (this.filter.preset !== "all") parts.push(presetMap[this.filter.preset]);
    if (this.filter.year) parts.push(this.filter.year);
    if (this.filter.date) parts.push(this.filter.date);
    if (this.filter.tag) parts.push(`#${this.filter.tag}`);
    if (this.filter.keyword) parts.push(`「${this.filter.keyword}」`);
    const separator = getCurrentLocale() === "en-US" ? ", " : "，";
    return parts.length ? parts.join(separator) : t("export.desc.all");
  }

  private getContextIcon(): string {
    if (this.filter.tag) return "hash";
    if (this.filter.year || this.filter.date) return "calendar";
    if (this.filter.keyword) return "search";
    const presetIcons: Record<Filter["preset"], string> = {
      all: "layout-grid",
      today: "calendar",
      week: "calendar-days",
      pinned: "pin",
      starred: "star",
      todo: "check-square",
      "on-this-day": "history",
      random: "shuffle",
      "no-tag": "tag",
      "with-image": "image",
      "with-link": "link",
    };
    return presetIcons[this.filter.preset] ?? "layout-grid";
  }

  private syncContextHeader(count: number): void {
    if (!this.contextTitleEl || !this.contextIconEl || !this.contextCountEl) {
      return;
    }
    const isDefaultAll =
      this.filter.preset === "all" &&
      !this.filter.tag &&
      !this.filter.year &&
      !this.filter.date &&
      !this.filter.keyword;
    const title = isDefaultAll ? t("sidebar.all") : this.describeFilter();
    setIcon(this.contextIconEl, this.getContextIcon());
    this.contextTitleEl.setText(title);
    this.contextCountEl.setText(count.toLocaleString());
  }

  private findMemoCard(memo: Memo): HTMLElement | null {
    const key = memoCardKey(memo);
    const cards = this.listEl?.querySelectorAll<HTMLElement>(".memoria-card");
    if (!cards) return null;
    return Array.from(cards).find((el) => el.dataset.memoKey === key) ?? null;
  }

  private renderMemoCard(
    parent: HTMLElement,
    memo: Memo,
    connectionCount = 0,
    inDayGroup = false,
    smartHit?: SmartSearchHit
  ): void {
    const card = parent.createDiv({
      cls:
        "memoria-card" +
        (memo.isPinned ? " is-pinned" : "") +
        (memo.isStarred ? " is-starred" : "") +
        (this.editingMemo === memo ? " is-editing" : ""),
    });
    card.dataset.memoKey = memoCardKey(memo);
    card.dataset.file = memo.file;
    // Desktop drag selects text; double-click still edits. Mobile keeps native selection.
    card.addEventListener("dblclick", (e) => {
      // 批量模式下双击只应该选文本，绝不能误入编辑模式。
      if (this.batchMode) return;
      if (Platform.isMobile) return;
      const target = e.target as Element;
      if (
        target.closest(
          "a, button, input, textarea, select, img, .memoria-img-cell, .memoria-tag-pill, .memoria-reply-context, .memoria-connections-drawer, .memoria-inline-followup, .memoria-batch-check"
        )
      )
        return;
      this.enterEditMode(memo);
    });
    if (this.batchMode === true) {
      // 批量模式下整张卡片都是勾选热区（排除交互控件与正在划选文本的情况）。
      card.addEventListener("click", (e) => {
        const target = e.target as Element | null;
        if (
          target?.closest?.(
            "a, button, input, textarea, select, img, .memoria-img-cell, .memoria-tag-pill, .memoria-reply-context, .memoria-card-actions, .memoria-connections-drawer, .memoria-inline-followup, .memoria-batch-check"
          )
        ) {
          return;
        }
        const selection =
          activeDocument.defaultView?.getSelection()?.toString() ?? "";
        if (selection.trim()) return;
        const selected = !this.selectedFiles.has(memo.file);
        if (selected) this.selectedFiles.add(memo.file);
        else this.selectedFiles.delete(memo.file);
        card.toggleClass("is-batch-selected", selected);
        const check = card.querySelector<HTMLInputElement>(".memoria-batch-check");
        if (check) check.checked = selected;
        this.syncBatchBar();
      });
    }

    // Col 1: 纯净时间锚点（不显示冗余 .md 文件名）
    const timeCol = card.createDiv({ cls: "memoria-card-time-col" });
    if (this.batchMode === true) {
      const check = timeCol.createEl("input", {
        cls: "memoria-batch-check",
        attr: { type: "checkbox", "aria-label": t("batch.select") },
      });
      check.checked = this.selectedFiles.has(memo.file);
      if (check.checked) card.addClass("is-batch-selected");
      check.addEventListener("click", (e) => e.stopPropagation());
      check.addEventListener("change", (e) => {
        e.stopPropagation();
        if (check.checked) this.selectedFiles.add(memo.file);
        else this.selectedFiles.delete(memo.file);
        card.toggleClass("is-batch-selected", check.checked);
        this.syncBatchBar();
      });
    }
    timeCol.createSpan({
      cls: "memoria-card-time",
      text: memo.time,
      attr: {
        "aria-label": `${memo.date} ${memo.time}`,
        title: `${memo.date} ${memo.time}`,
      },
    });
    if (!inDayGroup) {
      timeCol.createSpan({
        cls: "memoria-card-date-sub",
        text: memo.date.slice(5),
      });
    }
    if (memo.isPinned || memo.isStarred) {
      const marks = timeCol.createDiv({ cls: "memoria-card-marks" });
      if (memo.isPinned) {
        const pinIcon = marks.createSpan({ cls: "memoria-card-pin" });
        setIcon(pinIcon, "pin");
        pinIcon.setAttr("aria-label", t("card.pinnedMark"));
      }
      if (memo.isStarred) {
        const starIcon = marks.createSpan({ cls: "memoria-card-star" });
        setIcon(starIcon, "star");
        starIcon.setAttr("aria-label", t("card.starredMark"));
      }
    }

    // 引用上下文头：永远从 ConnectionIndex 现算，不进 mdCache，
    // 否则父笔记被编辑 / 删除后这里会一直显示旧文本。
    const lead = extractLeadingQuote(memo.content);
    const contentForCard = lead ? lead.bodyWithoutLead : memo.content;
    if (lead) {
      const resolved = this.getConnectionIndex().resolveQuoteTarget(
        lead.target,
        memo.file
      );
      if (resolved.kind === "memo") {
        const ctxBtn = card.createEl("button", {
          cls: "memoria-reply-context",
          attr: { type: "button" },
        });
        setIcon(
          ctxBtn.createSpan({ cls: "memoria-reply-context-icon" }),
          "corner-down-right"
        );
        ctxBtn.createSpan({
          cls: "memoria-reply-context-time",
          text: `${resolved.memo.date.slice(5)} ${resolved.memo.time}`,
        });
        const excerptText =
          formatExcerptLinks(cleanMemoText(resolved.memo.content, 80)) ||
          (resolved.memo.hasImage ? t("list.imageHolder") : t("list.noText"));
        ctxBtn.createSpan({
          cls: "memoria-reply-context-excerpt",
          text: excerptText,
        });
        ctxBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.revealMemo({ file: resolved.memo.file });
        });
      } else if (resolved.kind === "insight") {
        const ctxBtn = card.createEl("button", {
          cls: "memoria-reply-context",
          attr: { type: "button" },
        });
        setIcon(
          ctxBtn.createSpan({ cls: "memoria-reply-context-icon" }),
          "sparkles"
        );
        ctxBtn.createSpan({
          cls: "memoria-reply-context-excerpt",
          text: resolved.title,
        });
        ctxBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void openInsightPage(this.app, {
            scopeMemos: this.getInsightScopeMemos(),
            scopeFilter: this.getInsightScopeFilter(),
            scopeDescription: this.describeInsightScope(),
            historyFile: resolved.file,
            keepCurrent: true,
          }).catch((err: unknown) => {
            console.error("[Mote] Failed to open insight:", err);
          });
        });
      } else {
        const missing = card.createDiv({
          cls: "memoria-reply-context is-missing",
        });
        setIcon(
          missing.createSpan({ cls: "memoria-reply-context-icon" }),
          "corner-down-right"
        );
        missing.createSpan({
          cls: "memoria-reply-context-excerpt",
          text: t("card.replyMissing"),
        });
      }
    }

    // 1) 先把所有 #tag 剥离（剥的是去掉首行引用之后的正文）
    const { text: textNoTags, tags } = this.stripTags(contentForCard);
    // 2) 再把所有图片引用剥离
    const { text: textForMd, images } = extractImages(
      this.app,
      textNoTags,
      memo.file
    );

    // v1.3.5: 移除字数徽章 —— 碎片笔记不应鼓励字数统计，且容易让用户有"内容太长"的心理压力。
    //   折叠功能已经提供了"笔记长度"的直观感知。参考 flomo / 微信朋友圈，它们都不显示字数。

    // 3) 渲染纯文本部分
    if (textForMd.trim()) {
      const body = card.createDiv({ cls: "memoria-card-body" });
      // 预处理：给块级语法前后补空行，让 MarkdownRenderer 能正确识别
      // 代码块/表格/callout/标题/分隔线 这些不补空行的话渲染会出错
      const normalizedMd = normalizeForRender(textForMd);
      // v1.4.11: HTML 缓存优先 —— 内容没变过的卡片直接复用 HTML 片段，
      //   避免 MarkdownRenderer.render 每次都走完整渲染管线。
      //   cache key 用 normalizedMd（规范化后的 md）而不是原 textForMd，
      //   这样不同但规范化后等价的内容也能命中。
      // v1.4.15: 缓存值从 innerHTML 字符串改为 DocumentFragment（DOM 克隆）。
      //   命中时 cloneNode(true) 再 appendChild，零 innerHTML 调用，
      //   对 Obsidian 社区插件审核更友好。
      const cacheKey = normalizedMd;
      const cached = this.mdCache.get(cacheKey);
      if (cached !== undefined) {
        body.appendChild(cached.cloneNode(true));
        this.decorateMemoSources(body, memo);
        // LRU：命中后重新插入 map 末尾
        this.mdCache.delete(cacheKey);
        this.mdCache.set(cacheKey, cached);
      } else {
        void MarkdownRenderer.render(
          this.app,
          normalizedMd,
          body,
          memo.file,
          this.childComponent
        ).then(() => {
          // render 是异步的，完成后把当前 body 里的所有子节点克隆一份存到缓存。
          // 用 DocumentFragment 承载（轻量，没有多余包装元素）。
          const frag = activeDocument.createDocumentFragment();
          for (const child of Array.from(body.childNodes)) {
            frag.appendChild(child.cloneNode(true));
          }
          this.mdCache.set(cacheKey, frag);
          if (this.mdCache.size > MemoriaView.MD_CACHE_MAX) {
            // 丢最老的一条（Map 保持插入顺序）
            const first = this.mdCache.keys().next();
            if (!first.done) this.mdCache.delete(first.value);
          }
          if (body.isConnected) this.decorateMemoSources(body, memo);
        }).catch((err) => {
          console.error("[Mote] Failed to render markdown:", err);
        });
      }
      // 给任务列表复选框接入点击 → 修改原 md
      this.bindTaskCheckboxes(body, memo, textForMd);
      // 给表格外层加可横向滚动容器，避免宽表格撑破卡片
      this.wrapWideTables(body);
      // v1.4.17: 给 [[双链]] 和外链接入点击跳转。
      //   MarkdownRenderer.render 只生成 <a class="internal-link"> 的 DOM，
      //   不自动绑点击事件——我们得用事件委托自己把点击转给 workspace.openLinkText。
      this.bindInternalLinks(body, memo);
      // v2.0.0: 搜索高亮 —— 遍历 body 里所有文本节点，把命中关键词包进 <mark>
      //   只在有搜索词时执行，无搜索词时零开销。
      //   放在 bindInternalLinks 后是因为我们不想高亮 <a> 内部（避免破坏链接）。
      //   模糊命中没有逐字命中整个关键词，只高亮真正命中的检索词。
      const highlightTerms = smartHit
        ? smartHit.matchedTerms
        : this.currentQuery.includeTerms;
      if (highlightTerms.length > 0) {
        this.highlightSearchTerms(body, highlightTerms);
      }
    }

    // 4) 渲染图片网格
    if (images.length) {
      renderImageGrid(card, images, (idx) => openLightbox(images, idx));
    }

    // Col 2 底部脚标区（标签 + 显式关联 + 触屏/窄栏下的操作栏）
    const visibleTags = tags.filter((tag) => !RESERVED_TAGS.has(tag));
    const hasFooterMeta =
      visibleTags.length > 0 || connectionCount > 0 || Boolean(smartHit);
    const foot = card.createDiv({
      cls: "memoria-card-foot" + (hasFooterMeta ? "" : " is-actions-only"),
    });
    if (smartHit) {
      // 命中来源角标：安静的小字标签，说明这条为什么出现在精确结果之外。
      foot.createSpan({
        cls: "memoria-search-match-badge",
        text: t(`search.badge.${smartHit.kind}`),
      });
    }
    if (visibleTags.length) {
      const tagRow = foot.createDiv({ cls: "memoria-card-tags" });
      for (const tagName of visibleTags) {
        const pill = tagRow.createSpan({
          cls: "memoria-tag-pill",
          text: `#${tagName}`,
        });
        pill.addEventListener("click", () => {
          this.filter.tag = tagName;
          this.filter.preset = "all";
          this.pageLimit = this.getInitialPageLimit();
          this.renderAll();
        });
        // 右键直接进标签治理：侧栏标签树关掉时也照样能管理标签。
        pill.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.showTagMenu(e, tagName);
        });
      }
    }

    if (connectionCount > 0) {
      // 只有一条关联时 aria / Ctrl+点击才能指向那个唯一目标。
      const conn = this.getConnectionIndex().getConnections(memo);
      const single = singleConnectionTarget(conn, memo.file);
      const aria = single
        ? t("card.connectionOneAria", { title: single.title })
        : t("card.connectionsAria", { n: connectionCount });
      const linkBtn = foot.createEl("button", {
        cls: "memoria-card-connections",
        attr: {
          type: "button",
          "aria-expanded": "false",
          "aria-label": aria,
          title: aria,
        },
      });
      const linkIcon = linkBtn.createSpan({ cls: "memoria-card-connections-icon" });
      setIcon(linkIcon, "link-2");
      linkBtn.createSpan({
        cls: "memoria-card-connections-count",
        text: String(connectionCount),
      });
      linkBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (single && (e.ctrlKey || e.metaKey)) {
          if (single.memo) this.revealMemo({ file: single.memo.file });
          else if (single.external) {
            this.openExternalConnection(single.external, memo.file, true);
          }
          return;
        }
        this.openConnectionsDrawer(card, memo, "links", false);
      });
    }

    const actions = foot.createDiv({ cls: "memoria-card-actions" });
    const followUpBtn = actions.createEl("button", {
      cls: "memoria-icon-btn memoria-card-followup",
      attr: {
        type: "button",
        "aria-expanded": "false",
        "aria-label": t("card.followup"),
        title: t("card.followup"),
      },
    });
    setIcon(followUpBtn, "message-square-plus");
    followUpBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openCardFollowUp(card, memo, followUpBtn, true);
    });

    const discoverBtn = actions.createEl("button", {
      cls: "memoria-icon-btn memoria-card-discover",
      attr: {
        type: "button",
        "aria-expanded": "false",
        "aria-label": t("card.discover"),
        title: t("card.discover"),
      },
    });
    setIcon(discoverBtn, "compass");
    discoverBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openConnectionsDrawer(card, memo, "discover", true);
    });

    if (this.settings.aiEnabled) {
      const insightBtn = actions.createEl("button", {
        cls: "memoria-icon-btn memoria-card-insight",
        attr: { "aria-label": t("insight.action.note") },
      });
      setIcon(insightBtn, "sparkles");
      insightBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.openInsight([memo], memo);
      });
    }

    const menuBtn = actions.createEl("button", {
      cls: "memoria-icon-btn",
      attr: { "aria-label": t("toolbar.more") },
    });
    setIcon(menuBtn, "more-horizontal");
    menuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.showMemoMenu(e, memo);
    });

    // 长笔记折叠：按钮直接挂载到卡片第 2 列底部
    if (textForMd.trim()) {
      const body = card.querySelector<HTMLElement>(".memoria-card-body");
      if (body) this.applyCollapseIfNeeded(body, card);
    }
  }

  /**
   * 让 markdown 渲染产生的复选框可点击 —— 同步回写到 memo.content
   *
   * 注意：这里的 renderedText 是「已剥离标签、已剥离图片」的文本，
   * 它和 memo.content 的行号并不完全一致（因为剥离后的空行折叠会导致行错位）。
   * Bug fix (v1.1.2): 所以我们直接在 memo.content 原文里**精确定位第 N 条任务行**（第 N 个出现的 `- [ ]/[x]` 行），
   * 而不是用 indexOf(original) —— 后者遇到多条相同任务（比如两条 `- [ ] 读书`）只会改第一个。
   */
  private bindTaskCheckboxes(
    body: HTMLElement,
    memo: Memo,
    renderedText: string
  ): void {
    const boxes = body.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]'
    );
    if (!boxes.length) return;

    // 在 memo.content 原文里定位所有任务行（第 N 个任务 ↔ 第 N 个 checkbox）
    // v1.1.15: 过滤掉 code fence 内的 "- [ ]" —— 之前这些示例任务行会混进 taskLineNums，
    //   而 MarkdownRenderer 不会把它们渲染成可点 checkbox，两边数量虽然对得上（或不上）
    //   但语义错位：勾第 N 个 checkbox 实际改的是代码块里的示例行。
    const taskRe = /^(\s*[-*]\s+\[)( |x|X)(\]\s)/;
    const fenceRe = /^\s*(?:```|~~~)/;
    const contentLines = memo.content.split("\n");
    const taskLineNums: number[] = [];
    let inFence = false;
    contentLines.forEach((ln, idx) => {
      if (fenceRe.test(ln)) {
        inFence = !inFence;
        return;
      }
      if (inFence) return;
      if (taskRe.test(ln)) taskLineNums.push(idx);
    });

    if (boxes.length !== taskLineNums.length) {
      // 数量对不上（例如内容里包含 [ ] 但不是任务行），保守退出不绑定
      return;
    }

    boxes.forEach((box, i) => {
      box.disabled = false;
      box.addClass("memoria-clickable");
      box.addEventListener("click", (e) => {
        void (async () => {
        e.stopPropagation();
        const lineNum = taskLineNums[i];
        const lines = memo.content.split("\n");
        const original = lines[lineNum];
        const m = original.match(taskRe);
        if (!m) return;
        const checked = /[xX]/.test(m[2]);
        // 只替换这一行的 [ ] / [x]，不影响内容其他部分
        lines[lineNum] = original.replace(
          taskRe,
          checked ? "$1 $3" : "$1x$3"
        );
        const newContent = lines.join("\n");
        try {
          await this.store.editMemo(memo, newContent);
        } catch (err) {
          console.error("[Mote] 任务勾选失败:", err);
          new Notice(t("notice.checkFailed", { msg: (err as Error).message }));
        }
        })();
      });
    });
  }

  /**
   * 给表格外层加一个可横向滚动的容器，避免宽表格撑破卡片布局。
   */
  private wrapWideTables(body: HTMLElement): void {
    const tables = body.querySelectorAll<HTMLTableElement>("table");
    tables.forEach((tb) => {
      const parent = tb.parentElement;
      if (!parent) return;
      if (parent.hasClass("memoria-table-wrap")) return;
      const wrap = createDiv({ cls: "memoria-table-wrap" });
      parent.insertBefore(wrap, tb);
      wrap.appendChild(tb);
    });
  }

  /**
   * v1.4.17: 给 Markdown 渲染出来的 [[双链]] 和 http(s):// 外链接入点击跳转。
   *
   * 背景：
   *   MarkdownRenderer.render() 只生成静态 DOM（`<a class="internal-link">`
   *   等），不会自动绑点击事件——OB 原生 editor / preview 是靠
   *   MarkdownView 内部的事件委托做的。自定义 ItemView 里用
   *   MarkdownRenderer.render 必须自己补点击处理，否则点 [[笔记名]] 毫无反应。
   *
   * 行为：
   *   - 单击：在当前 tab 打开对应笔记（mod-click 或 middle-click 新 tab）
   *   - 点 #标签：OB 原生 search 面板按 tag 搜索
   *   - 外链（http/https）：走 OB 的外链处理（尊重用户的"在浏览器打开"偏好）
   *
   * 用事件委托挂一次，所有当前/未来子节点的点击都走这里，性能零开销。
   */
  private bindInternalLinks(body: HTMLElement, memo: Memo): void {
    body.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      if (!target) return;

      // 1) [[双链]]：渲染为 <a class="internal-link" href="笔记名">
      const internal = target.closest<HTMLAnchorElement>("a.internal-link");
      if (internal) {
        e.preventDefault();
        e.stopPropagation();
        const href =
          internal.getAttribute("data-href") ||
          internal.getAttribute("href") ||
          "";
        if (!href) return;
        // 按住 Ctrl/Cmd 或中键 → 新 tab 打开；否则当前 tab
        const newLeaf =
          (e).ctrlKey ||
          (e).metaKey ||
          (e).button === 1;
        void this.app.workspace.openLinkText(href, memo.file, newLeaf);
        return;
      }

      // 2) #标签：渲染为 <a class="tag" href="#xxx">
      const tagLink = target.closest<HTMLAnchorElement>("a.tag");
      if (tagLink) {
        e.preventDefault();
        e.stopPropagation();
        const tag = (tagLink.getAttribute("href") || "").replace(/^#/, "");
        if (!tag) return;
        // 调用 OB 原生 global search 按标签搜索
        // 等价于用户点侧栏的"全局搜索"然后输入 "tag:#xxx"
        const search = (this.app as unknown as {
          internalPlugins?: {
            getPluginById: (id: string) => {
              instance?: {
                openGlobalSearch?: (q: string) => void;
              };
            } | null;
          };
        }).internalPlugins?.getPluginById("global-search");
        search?.instance?.openGlobalSearch?.(`tag:#${tag}`);
        return;
      }

      // 3) 外链 http(s)：交给浏览器 / OB 的外链处理（默认 anchor 行为已 OK）
      //    不 preventDefault，让 OB 自己处理；但阻止冒泡避免被卡片双击等吃掉
      const external = target.closest<HTMLAnchorElement>("a.external-link");
      if (external) {
        e.stopPropagation();
        return;
      }
    });
  }

  /**
   * v2.0.0: 搜索关键词高亮。
   *
   * 遍历 body 下所有**文本节点**（不碰 <a>、<code>、<pre> 内部），
   * 对每个节点做关键词替换 → 用 <mark class="memoria-search-hit"> wrap。
   *
   * 为什么不在 MarkdownRenderer 之前改 md 源文本？
   *   因为会破坏 markdown 语法（比如关键词如果是 "代码"，替换后变 "<mark>代码</mark>"
   *   会让本来应该被渲染成 **加粗** 的 markdown 不工作）。
   * 在渲染后的 DOM 上处理是最安全的方式。
   *
   * 性能：只在搜索有关键词时才调用，单条卡片 ~0.5-1ms。
   */
  private highlightSearchTerms(body: HTMLElement, terms: string[]): void {
    if (terms.length === 0) return;
    // 预编译正则（长的优先匹配，避免 "AI" 抢走 "AI工具" 的命中）
    const sorted = [...terms].sort((a, b) => b.length - a.length);
    const escaped = sorted.map((t) =>
      t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    );
    const re = new RegExp(`(${escaped.join("|")})`, "gi");

    // 不碰这些 tag 内部（避免破坏链接、代码块等）
    const SKIP_TAGS = new Set(["A", "CODE", "PRE", "MARK", "SCRIPT", "STYLE"]);

    const walk = (node: Node): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent ?? "";
        if (!re.test(text)) return;
        re.lastIndex = 0;
        // 把命中位置切开，在命中处插入 <mark>
        const frag = activeDocument.createDocumentFragment();
        let lastIdx = 0;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
          if (m.index > lastIdx) {
            frag.appendChild(
              activeDocument.createTextNode(text.slice(lastIdx, m.index))
            );
          }
          const mark = activeDocument.createElement("mark");
          mark.className = "memoria-search-hit";
          mark.textContent = m[0];
          frag.appendChild(mark);
          lastIdx = m.index + m[0].length;
        }
        if (lastIdx < text.length) {
          frag.appendChild(activeDocument.createTextNode(text.slice(lastIdx)));
        }
        node.parentNode?.replaceChild(frag, node);
        return;
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as Element;
        if (SKIP_TAGS.has(el.tagName)) return;
        // 克隆 childNodes 到数组，避免边遍历边改树
        const children = Array.from(node.childNodes);
        for (const ch of children) walk(ch);
      }
    };
    walk(body);
  }





  /**
   * v1.3.0 → v1.3.6: 长笔记折叠
   *
   * 思路演进：
   *   v1.3.0：按钮作为 body 的兄弟，全宽大横条
   *   v1.3.4：按钮 appendChild 到 body 内部，绝对定位到 body 右下角
   *   v1.3.6：按钮永远挂在**卡片最后一个元素**（tagRow / imgGrid / body）的末尾，
   *           通过 `margin-left: auto` 右对齐，和该元素的最后一行水平对齐。
   *           这样不论有没有图片/标签，按钮都在"卡片最后一行"的右边。
   */
  private applyCollapseIfNeeded(body: HTMLElement, card: HTMLElement): void {
    const compact = this.settings.density === "compact";
    const lineLimit = this.settings.collapseLineLimit || 0;
    if (!compact && lineLimit <= 0) return;

    // 等两帧让 markdown / 代码块 / 表格 都 layout 完
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const style = window.getComputedStyle(body);
        let lineH = parseFloat(style.lineHeight);
        if (!isFinite(lineH) || lineH <= 0) {
          lineH = parseFloat(style.fontSize) * 1.5;
        }
        if (!isFinite(lineH) || lineH <= 0) lineH = 24;

        const full = body.scrollHeight;
        // Compact previews cap at 8 lines (or a smaller explicit lineLimit), instead of an overly tight 6em box.
        const compactLines = lineLimit > 0 ? Math.min(lineLimit, 8) : 8;
        const thresholdPx = compact
          ? lineH * compactLines
          : lineH * lineLimit;
        if (full <= thresholdPx + 12) return;

        // 触发折叠
        body.addClass("is-collapsed");
        body.style.setProperty("--memoria-collapse-max", `${thresholdPx}px`);

        // 创建按钮
        const btn = createEl("button", {
          cls: "memoria-collapse-toggle",
        });
        const label = btn.createSpan({
          cls: "memoria-collapse-label",
          text: t("card.collapseFull"),
        });
        const iconSpan = btn.createSpan({ cls: "memoria-collapse-icon" });
        setIcon(iconSpan, "chevron-down");

        // v1.3.6 定位策略：
        //   把按钮挂在 card 的**最后一个可见元素**里，作为其最后一个 inline 子元素
        //   margin-left: auto 让按钮在该行右侧
        //   这样按钮永远和"卡片最后一行"视觉对齐 —— 不管那一行是标签、图片还是文字
        // v2.1.3: imgGrid 不再作为 host 候选 —— imgGrid 自身有 max-width: 380px
        //   （单图甚至 260px），按钮挂进去 grid-column: 1/-1 + justify-self: end
        //   只能贴 imgGrid 的右边缘，离卡片右边缘有 ~600px 距离，看起来像"全文"
        //   按钮浮在卡片中部偏左。改为：无 tagRow 时直接挂 card（不是 body 也不
        //   是 imgGrid），让按钮跟卡片同宽，再用 block 级 margin-left: auto 贴右。
        card.appendChild(btn);

        let expanded = false;
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          expanded = !expanded;
          if (expanded) {
            body.removeClass("is-collapsed");
            setIcon(iconSpan, "chevron-up");
            label.setText(t("card.collapseFold"));
          } else {
            body.addClass("is-collapsed");
            setIcon(iconSpan, "chevron-down");
            label.setText(t("card.collapseFull"));
            card.scrollIntoView({ block: "nearest", behavior: "smooth" });
          }
        });
      });
    });
  }

  private stripTags(content: string): { text: string; tags: string[] } {
    const { text, tags } = stripMemoTags(content);
    return {
      text: text
        .split("\n")
        .map((l) => l.replace(/\s+$/, ""))
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim(),
      tags,
    };
  }

  private reportMemoActionError(error: unknown): void {
    console.error("[Mote] Memo operation failed:", error);
    new Notice(t("notice.actionFailed", { msg: error instanceof Error ? error.message : String(error) }));
  }

  private showMemoMenu(evt: MouseEvent, memo: Memo): void {
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle(memo.isPinned ? t("card.unpin") : t("card.pin"))
        .setIcon(memo.isPinned ? "pin-off" : "pin")
        .onClick(async () => {
          try {
            await this.store.togglePinned(memo);
            new Notice(memo.isPinned ? t("notice.unpinned") : t("notice.pinned"));
          } catch (error) {
            this.reportMemoActionError(error);
          }
        })
    );
    menu.addItem((item) =>
      item
        .setTitle(memo.isStarred ? t("card.unstar") : t("card.star"))
        .setIcon(memo.isStarred ? "star-off" : "star")
        .onClick(async () => {
          try {
            await this.store.toggleStarred(memo);
            new Notice(
              memo.isStarred ? t("notice.unstarred") : t("notice.starred")
            );
          } catch (error) {
            this.reportMemoActionError(error);
          }
        })
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(t("card.edit"))
        .setIcon("pencil")
        .onClick(() => this.enterEditMode(memo))
    );
    menu.addItem((item) =>
      item
        .setTitle(t("card.quoteToComposer"))
        .setIcon("quote")
        .onClick(() => this.quoteMemo(memo))
    );
    // v1.2.1: 菜单里的"相关笔记"已提到卡片操作栏，避免重复
    menu.addItem((item) =>
      item
        .setTitle(t("card.openSource"))
        .setIcon("file-text")
        .onClick(() => this.openInFile(memo))
    );
    menu.addItem((item) =>
      item
        .setTitle(t("card.copySource"))
        .setIcon("copy")
        .onClick(async () => {
          await navigator.clipboard.writeText(memo.content);
          new Notice(t("notice.copied"));
        })
    );
    // v1.1.19: 保存为图片（轻量版 —— SVG foreignObject + canvas，零依赖 ~3KB）
    menu.addItem((item) =>
      item
        .setTitle(t("card.exportImage"))
        .setIcon("image-down")
        .onClick(async () => {
          try {
            await this.exportMemoAsPng(memo);
          } catch (err) {
            console.error("[Mote] 导出图片失败:", err);
            new Notice(t("notice.exportFailed", { msg: (err as Error).message }));
          }
        })
    );
    // 批量选择是"对这条笔记做批量操作"，放在导出之后、删除分隔线之前。
    menu.addItem((item) =>
      item
        .setTitle(t("batch.cardMenu"))
        .setIcon("list-checks")
        .onClick(() => this.enterBatchMode(memo))
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(t("card.delete"))
        .setIcon("trash-2")
        .onClick(async () => {
          // 使用自定义确认浮层（替代浏览器原生 confirm()）
          // 原因：原生 confirm() 是 modal blocking 弹窗，关闭后会把焦点还给
          //       activeDocument.body，导致输入框 textarea 需要再点击一次才能获得光标。
          const ok = await this.confirmAsync(t("notice.confirmDelete"));
          if (!ok) return;
          try {
            await this.store.deleteMemo(memo);
            new Notice(t("notice.deleted"));
            // 保险：让 textarea 失焦再聚焦，避免 DOM 重建导致的焦点丢失
            this.restoreInputFocus();
          } catch (error) {
            this.reportMemoActionError(error);
          }
        })
    );
    menu.showAtMouseEvent(evt);
  }

  // ================= 相关笔记 =================

  private getRelatedService(): RelatedService {
    if (this.plugin.related) return this.plugin.related;
    if (!this.fallbackRelated) {
      this.fallbackRelated = new RelatedService(
        this.app,
        this.store,
        this.settings,
        () => this.plugin.manifest?.dir ?? `${this.app.vault.configDir}/plugins/mote`
      );
    }
    return this.fallbackRelated;
  }

  /** 混合搜索控制器：懒建，视图关闭时销毁（丢弃挂起的向量请求与缓存）。 */
  private getHybridSearch(): HybridSearchController {
    if (!this.hybridSearch) {
      this.hybridSearch = new HybridSearchController({
        isSmartEnabled: () => this.settings.enableSmartSearch !== false,
        isSemanticEnabled: () =>
          Boolean(
            this.settings.aiEnabled &&
              this.settings.aiConsent &&
              this.settings.aiEmbeddingModel?.trim()
          ),
        getLexicalIndex: () => this.getRelatedService().getLexicalIndex(),
        getVectors: () => this.getRelatedService().getSemanticIndex().vectors(),
        ensureSemanticLoaded: () =>
          this.getRelatedService().ensureSemanticLoaded(),
        embedQuery: (text) => this.getRelatedService().embedDraft(text),
      });
    }
    return this.hybridSearch;
  }

  private closeConnectionsDrawer(card: HTMLElement, memoFile: string): void {
    const cleanup = this.connectionDrawerCleanups.get(card);
    if (cleanup) {
      cleanup();
      this.connectionDrawerCleanups.delete(card);
    }
    card.querySelector(".memoria-connections-drawer")?.remove();
    const linkBtn = card.querySelector<HTMLButtonElement>(".memoria-card-connections");
    if (linkBtn) {
      linkBtn.removeClass("is-expanded");
      linkBtn.setAttr("aria-expanded", "false");
    }
    const discoverBtn = card.querySelector<HTMLButtonElement>(".memoria-card-discover");
    if (discoverBtn) {
      discoverBtn.removeClass("is-active");
      discoverBtn.setAttr("aria-expanded", "false");
    }
    this.openDrawers.delete(memoFile);
  }

  /**
   * 关联 / 发现 二选一抽屉。数据永远现取（不接受缓存的 backlinks 参数），
   * 「发现」严格排除已经出现在「关联」里的笔记，两栏永不重复。
   */
  private openConnectionsDrawer(
    card: HTMLElement,
    memo: Memo,
    initialTab: "links" | "discover",
    scrollIntoView = false
  ): void {
    const existing = card.querySelector<HTMLElement>(".memoria-connections-drawer");
    if (existing) {
      const sameTab = existing.dataset.tab === initialTab;
      this.closeConnectionsDrawer(card, memo.file);
      if (sameTab) return;
    }

    const conn = this.getConnectionIndex().getConnections(memo);

    const drawer = card.createDiv({ cls: "memoria-connections-drawer" });
    drawer.dataset.tab = initialTab;
    this.openDrawers.set(memo.file, initialTab);

    const linkBtn = card.querySelector<HTMLButtonElement>(".memoria-card-connections");
    if (linkBtn) {
      linkBtn.toggleClass("is-expanded", initialTab === "links");
      linkBtn.setAttr("aria-expanded", initialTab === "links" ? "true" : "false");
    }
    const discoverBtn = card.querySelector<HTMLButtonElement>(".memoria-card-discover");
    if (discoverBtn) {
      discoverBtn.toggleClass("is-active", initialTab === "discover");
      discoverBtn.setAttr("aria-expanded", initialTab === "discover" ? "true" : "false");
    }

    const head = drawer.createDiv({ cls: "memoria-connections-head" });
    const tabs = head.createDiv({
      cls: "memoria-connections-tabs",
      attr: { role: "tablist" },
    });
    const linksTab = tabs.createEl("button", {
      cls: "memoria-connections-tab" + (initialTab === "links" ? " is-active" : ""),
      text:
        conn.totalCount > 0
          ? t("connections.tabLinks", { n: conn.totalCount })
          : t("connections.tabLinksEmpty"),
      attr: {
        type: "button",
        role: "tab",
        "aria-selected": initialTab === "links" ? "true" : "false",
      },
    });
    linksTab.addEventListener("click", (e) => {
      e.stopPropagation();
      if (initialTab !== "links") {
        this.openConnectionsDrawer(card, memo, "links", false);
      }
    });

    const discoverTab = tabs.createEl("button", {
      cls: "memoria-connections-tab" + (initialTab === "discover" ? " is-active" : ""),
      text: t("connections.tabDiscover"),
      attr: {
        type: "button",
        role: "tab",
        "aria-selected": initialTab === "discover" ? "true" : "false",
      },
    });
    discoverTab.addEventListener("click", (e) => {
      e.stopPropagation();
      if (initialTab !== "discover") {
        this.openConnectionsDrawer(card, memo, "discover", false);
      }
    });

    const closeBtn = head.createEl("button", {
      cls: "memoria-connections-close",
      attr: {
        type: "button",
        "aria-label": t("card.connectionsClose"),
        title: t("card.connectionsClose"),
      },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.closeConnectionsDrawer(card, memo.file);
    });

    const bodyEl = drawer.createDiv({ cls: "memoria-connections-body" });

    // 抽屉里的「继续追记」只展开，不 toggle（已经开着就聚焦）。
    const followUpFromDrawer = (): void => {
      const btn = card.querySelector<HTMLButtonElement>(".memoria-card-followup");
      this.openCardFollowUp(card, memo, btn ?? undefined, false);
    };

    if (initialTab === "links") {
      if (conn.totalCount === 0) {
        bodyEl.createDiv({
          cls: "memoria-connections-empty",
          text: t("connections.emptyLinks"),
        });
        const foot = bodyEl.createDiv({ cls: "memoria-thread-foot" });
        const continueBtn = foot.createEl("button", {
          cls: "memoria-thread-continue",
          attr: {
            type: "button",
            "aria-label": t("thread.continue"),
            title: t("thread.continue"),
          },
        });
        setIcon(
          continueBtn.createSpan({ cls: "memoria-thread-continue-icon" }),
          "message-square-plus"
        );
        continueBtn.createSpan({ text: t("thread.continue") });
        continueBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          followUpFromDrawer();
        });
      } else {
        if (conn.lineage.nodes.length >= 2) {
          if (conn.external.length > 0) {
            bodyEl.createDiv({
              cls: "memoria-connections-group-head",
              text: t("connections.sectionThread"),
            });
          }
          renderLineageTimeline(bodyEl, conn.lineage, memo, {
            onReveal: (file) => this.revealMemo({ file }),
            onFollowUp: followUpFromDrawer,
          });
        }
        if (conn.external.length > 0) {
          if (conn.lineage.nodes.length >= 2) {
            bodyEl.createDiv({
              cls: "memoria-connections-group-head",
              text: t("connections.sectionExternal"),
            });
          }
          const list = bodyEl.createDiv({ cls: "memoria-connections-list" });
          for (const entry of conn.external) {
            const item = list.createEl("button", {
              cls: "memoria-connections-item",
              attr: { type: "button" },
            });
            const meta = item.createDiv({ cls: "memoria-connections-item-meta" });
            meta.createSpan({
              cls: `memoria-connections-kind is-${entry.kind}`,
              text:
                entry.kind === "insight"
                  ? t("card.kindInsight")
                  : t("card.kindNote"),
            });
            meta.createSpan({
              cls: "memoria-connections-dir",
              text:
                entry.direction === "in"
                  ? t("connections.dirIn")
                  : entry.direction === "out"
                    ? t("connections.dirOut")
                    : t("connections.dirBoth"),
            });
            meta.createSpan({
              cls: "memoria-connections-item-title",
              text: entry.title,
            });
            if (entry.folder) {
              meta.createSpan({
                cls: "memoria-connections-item-folder",
                text: entry.folder,
              });
            }

            const excerptEl = item.createDiv({
              cls: "memoria-connections-item-excerpt",
              text: t("card.contextLoading"),
            });
            const abstract = this.app?.vault?.getAbstractFileByPath(entry.file);
            if (abstract instanceof TFile) {
              void this.app.vault
                .cachedRead(abstract)
                .then((raw) => {
                  if (!drawer.isConnected) return;
                  const context = extractBacklinkContext(raw, memo.file);
                  if (context) excerptEl.setText(context);
                  else excerptEl.remove();
                })
                .catch(() => {
                  if (drawer.isConnected) excerptEl.remove();
                });
            } else {
              excerptEl.remove();
            }

            item.addEventListener("click", (e) => {
              e.stopPropagation();
              const newLeaf = e.ctrlKey || e.metaKey || e.button === 1;
              this.openExternalConnection(entry, memo.file, newLeaf);
            });
          }
        }
      }
    } else {
      const related = this.getRelatedService();
      const semantic = related.getSemanticIndex();
      const footEl = drawer.createDiv({ cls: "memoria-connections-foot" });
      let refreshTimer: number | null = null;
      let unsubscribe: (() => void) | null = null;

      const renderDiscoverBody = (): void => {
        if (!drawer.isConnected) return;
        bodyEl.empty();

        const items = related.findForMemo(memo, {
          mode: "card",
          limit: 6,
          // 「关联」里出现过的笔记一律不进「发现」，两栏永不重复。
          excludeFiles: conn.allLinkedMemoFiles,
        });

        if (items.length === 0) {
          bodyEl.createDiv({
            cls: "memoria-connections-empty",
            text: t("discover.empty"),
          });
        } else {
          const list = bodyEl.createDiv({ cls: "memoria-connections-list" });
          for (const item of items) {
            const rowWrap = list.createDiv({ cls: "memoria-connections-row" });
            const row = rowWrap.createEl("button", {
              cls: "memoria-connections-item",
              attr: { type: "button" },
            });
            const meta = row.createDiv({ cls: "memoria-connections-item-meta" });
            meta.createSpan({
              cls: "memoria-connections-item-title",
              text: `${item.memo.date} ${item.memo.time}`,
            });
            const excerpt = formatExcerptLinks(cleanMemoText(item.memo.content, 160));
            if (excerpt) {
              row.createDiv({
                cls: "memoria-connections-item-excerpt",
                text: excerpt,
              });
            }
            const reasons = row.createDiv({ cls: "memoria-connections-reasons" });
            const chip = (text: string, cls = ""): void => {
              reasons.createSpan({
                cls: `memoria-connections-chip ${cls}`.trim(),
                text,
              });
            };
            for (const tagName of item.reasons.tags) chip(`#${tagName}`, "is-tag");
            for (const term of item.reasons.terms) chip(term);
            if (item.reasons.semantic) chip(t("related.reason.semantic"), "is-semantic");

            row.addEventListener("click", (e) => {
              e.stopPropagation();
              this.revealMemo({ file: item.memo.file });
            });

            const quoteBtn = rowWrap.createEl("button", {
              cls: "memoria-connections-quote-btn",
              attr: {
                type: "button",
                "aria-label": t("related.quoteAction"),
                title: t("related.quoteAction"),
              },
            });
            setIcon(quoteBtn, "quote");
            quoteBtn.addEventListener("click", (e) => {
              e.stopPropagation();
              this.quoteMemo(item.memo);
            });
          }
        }

        const status = semantic.status();
        if (status.state === "off") {
          footEl.setText(t("related.semantic.off"));
        } else if (status.state === "idle") {
          footEl.setText(t("related.semantic.idle"));
        } else if (status.state === "syncing") {
          footEl.setText(
            t("related.semantic.syncing", {
              done: String(status.done),
              total: String(status.total),
            })
          );
        } else if (status.state === "error") {
          footEl.setText(t("related.semantic.error", { msg: status.error ?? "" }));
        } else {
          footEl.setText(t("related.semantic.ready", { n: String(status.count) }));
        }
      };

      renderDiscoverBody();
      unsubscribe = semantic.onUpdate(() => {
        if (!drawer.isConnected || refreshTimer !== null) return;
        refreshTimer = window.setTimeout(() => {
          refreshTimer = null;
          renderDiscoverBody();
        }, 400);
      });
      this.connectionDrawerCleanups.set(card, () => {
        unsubscribe?.();
        unsubscribe = null;
        if (refreshTimer !== null) {
          window.clearTimeout(refreshTimer);
          refreshTimer = null;
        }
      });
      void semantic.sync(this.store.getAll(), memo.file).catch((err: unknown) => {
        console.error("[Mote] Semantic index sync failed:", err);
      });
    }

    if (scrollIntoView) {
      drawer.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }

  /** 外部连接必须先过「文件真的还在」这道闸，否则 openLinkText 会开出空标签页。 */
  private openExternalConnection(
    entry: ExternalConnection,
    sourcePath: string,
    newLeaf: boolean
  ): void {
    const file = this.app?.vault?.getAbstractFileByPath(entry.file);
    if (!(file instanceof TFile)) {
      new Notice(t("insight.history.sourceMissing"));
      return;
    }
    if (entry.kind === "insight" && !newLeaf) {
      void openInsightPage(this.app, {
        scopeMemos: this.getInsightScopeMemos(),
        scopeFilter: this.getInsightScopeFilter(),
        scopeDescription: this.describeInsightScope(),
        historyFile: entry.file,
        keepCurrent: true,
      }).catch((err: unknown) => {
        console.error("[Mote] Failed to open insight:", err);
      });
      return;
    }
    void this.app.workspace.openLinkText(entry.file, sourcePath, newLeaf);
  }

  /**
   * 自定义异步确认浮层（替代浏览器原生 confirm()，避免焦点劫持）。
   * `options.confirmText` 换掉按钮文案；`options.warning === false` 用普通主按钮
   * （合并这类"可恢复"操作），默认仍是醒目的警告按钮。
   */
  private confirmAsync(
    message: string,
    options?: { confirmText?: string; warning?: boolean }
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const backdrop = activeDocument.body.createDiv({
        cls: "memoria-modal-backdrop",
      });
      const box = backdrop.createDiv({ cls: "memoria-modal memoria-confirm" });
      box.createDiv({ cls: "memoria-modal-title", text: message });
      const btns = box.createDiv({ cls: "memoria-modal-btns" });
      const cancel = btns.createEl("button", { text: t("input.cancel") });
      const ok = btns.createEl("button", {
        text: options?.confirmText ?? t("notice.confirmDeleteOk"),
        cls: options?.warning === false ? "mod-cta" : "mod-warning",
      });

      // v1.1.15: 视图关闭时自动清理 —— 之前弹窗出现后切视图 / 关插件，
      //   backdrop 会作为幽灵蒙版留在 DOM 上。
      // v2.0.19: 同时清理 mousedown 里挂出的 pending mouseup listener
      //   （场景同 main.ts quickCapture 的 v1.4.11 修复：用户 mousedown 后拖出窗口
      //   松开，mouseup 永远触发不了；原实现会导致这个 listener 永久残留在 activeDocument 上）
      let settled = false;
      let pendingMouseUp: ((ev: MouseEvent) => void) | null = null;
      const cleanupPendingMouseUp = () => {
        if (pendingMouseUp) {
          activeDocument.removeEventListener("mouseup", pendingMouseUp, true);
          pendingMouseUp = null;
        }
      };
      this.register(() => {
        if (settled) return;
        settled = true;
        backdrop.remove();
        activeDocument.removeEventListener("keydown", onKey, true);
        cleanupPendingMouseUp();
        window.setTimeout(() => resolve(false), 0);
      });

      const close = (result: boolean) => {
        if (settled) return;
        settled = true;
        backdrop.remove();
        activeDocument.removeEventListener("keydown", onKey, true);
        cleanupPendingMouseUp();
        // 延后一帧再 resolve，确保 DOM 卸载完成
        window.setTimeout(() => resolve(result), 0);
      };
      const onKey = (e: KeyboardEvent) => {
        // 只认 Esc。确认按钮不默认聚焦，Enter 绝不能替用户按下"确认删除"。
        if (e.key === "Escape") {
          e.preventDefault();
          close(false);
        }
      };

      cancel.addEventListener("click", () => close(false));
      ok.addEventListener("click", () => close(true));
      // v1.1.14: 参考 v1.1.10 quickCapture 的修复 —— 不用 click（会把"按钮内按下、
      //   背景上松开"的拖拽误判为点背景取消）。改为 mousedown 起点 + mouseup 终点
      //   都在 backdrop 自身才关闭。
      // v2.0.19: 新的 mousedown 覆盖前先清理上一个 pending mouseup（slot 模式），
      //   避免连击时累积 listener。
      backdrop.addEventListener("mousedown", (e) => {
        if (e.target !== backdrop) return;
        cleanupPendingMouseUp();
        const up = (ev: MouseEvent) => {
          activeDocument.removeEventListener("mouseup", up, true);
          pendingMouseUp = null;
          if (ev.target === backdrop) close(false);
        };
        pendingMouseUp = up;
        activeDocument.addEventListener("mouseup", up, true);
      });
      activeDocument.addEventListener("keydown", onKey, true);
      // 默认聚焦「取消」：破坏性操作必须由用户主动点确认（或 Tab 到确认按钮再回车）。
      window.setTimeout(() => cancel.focus(), 20);
    });
  }

  /**
   * 恢复输入框的"可点击输入"状态。
   *
   * 一些浏览器在大规模 DOM 重建后 textarea 的焦点状态会进入怪异模式，
   * 鼠标悬停不会触发光标显示，必须先点到外部再点回来才行。
   * 显式 blur + 微延时 focus 可以重置这个状态。
   */
  private restoreInputFocus(): void {
    if (!this.inputEl) return;
    try {
      this.inputEl.blur();
    } catch {
      // Best effort only; the element may already be detached.
    }
    window.setTimeout(() => {
      try {
        // 不强抢焦点，只是"激活"一次 textarea 让它后续能正常响应
        this.inputEl.setSelectionRange(
          this.inputEl.value.length,
          this.inputEl.value.length
        );
      } catch {
        // Best effort only; the view may close before this timer runs.
      }
    }, 20);
  }

  private async openInFile(memo: Memo): Promise<void> {
    const leaf = this.app.workspace.getLeaf(false);
    const file = this.app.vault.getAbstractFileByPath(memo.file);
    if (file instanceof TFile) {
      await leaf.openFile(file);
    }
  }

  private openInsight(scopeMemos: Memo[], seed?: Memo): void {
    if (!this.settings.aiEnabled) {
      new Notice(t("insight.setup.disabled"));
      return;
    }
    void openInsightPage(this.app, {
      seed,
      scopeMemos,
      scopeFilter: seed ? undefined : this.getInsightScopeFilter(),
      scopeDescription: seed
        ? t("insight.scope.single")
        : this.describeInsightScope(),
    }).catch((err: unknown) => {
      console.error("[Mote] Failed to open insight:", err);
    });
  }

  /** Snapshot of the list filter, mapped to the scope editor's fields. The
   *  initial memo list still comes from the view so review sampling stays intact. */
  private getInsightScopeFilter(): InsightScopeFilter {
    const isReview =
      this.filter.preset === "random" || this.filter.preset === "on-this-day";
    if (isReview) {
      const typeMap: Record<ReviewTypeFilter, ScopeType> = {
        all: "all",
        starred: "starred",
        pinned: "pinned",
        "with-image": "with-image",
        todo: "todo",
      };
      return {
        type: typeMap[this.reviewFilters.type],
        year: this.reviewFilters.year || null,
        date: null,
        tag: this.reviewFilters.tag || null,
        keyword: this.reviewFilters.keyword,
      };
    }
    const presetMap: Partial<Record<Filter["preset"], ScopeType>> = {
      today: "today",
      week: "week",
      "no-tag": "no-tag",
      "with-image": "with-image",
      "with-link": "with-link",
      pinned: "pinned",
      starred: "starred",
      todo: "todo",
    };
    return {
      type: presetMap[this.filter.preset] ?? "all",
      year: this.filter.year,
      date: this.filter.date,
      tag: this.filter.tag,
      keyword: this.filter.keyword,
    };
  }

  private getInsightScopeMemos(): Memo[] {
    const isReview =
      this.filter.preset === "random" || this.filter.preset === "on-this-day";
    // 回顾预设下洞察的范围是整个候选池（不是抽出来的 5 张），且只算精确层。
    if (isReview) return this.applyReviewFilters(this.searchExact);
    return this.getFilteredMemos();
  }

  private describeInsightScope(): string {
    const isReview =
      this.filter.preset === "random" || this.filter.preset === "on-this-day";
    if (!isReview) return this.describeFilter();

    const parts: string[] = [];
    const rf = this.reviewFilters;
    const typeKeys: Record<Exclude<ReviewTypeFilter, "all">, string> = {
      starred: "review.type.starred",
      pinned: "review.type.pinned",
      "with-image": "review.type.withImage",
      todo: "review.type.todo",
    };
    if (this.filter.tag) parts.push(`#${this.filter.tag}`);
    if (this.filter.year) parts.push(this.filter.year);
    if (this.filter.date) parts.push(this.filter.date);
    if (this.filter.keyword) parts.push(`「${this.filter.keyword}」`);
    if (rf.year && rf.year !== this.filter.year) parts.push(rf.year);
    if (rf.tag && rf.tag !== this.filter.tag) parts.push(`#${rf.tag}`);
    if (rf.type !== "all") parts.push(t(typeKeys[rf.type]));
    if (rf.keyword && rf.keyword !== this.filter.keyword) {
      parts.push(`「${rf.keyword}」`);
    }
    if (parts.length === 0) parts.push(t("export.desc.all"));
    const separator = getCurrentLocale() === "en-US" ? ", " : "，";
    return parts.join(separator);
  }

  private decorateMemoSources(body: HTMLElement, memo: Memo): void {
    decorateSourceLinks(body, this.app, memo.file, this.settings.folder, (file) => {
      if (file.includes("/_insights/")) {
        void openInsightPage(this.app, {
          scopeMemos: this.getInsightScopeMemos(),
          scopeFilter: this.getInsightScopeFilter(),
          scopeDescription: this.describeInsightScope(),
          historyFile: file,
          keepCurrent: true,
        }).catch((err: unknown) => {
          console.error("[Mote] Failed to open insight:", err);
        });
      } else {
        this.revealMemo({ file });
      }
    });
  }

  /** Insert a compact source link; its preview reads the current source content. */
  private quoteMemo(memo: Memo): void {
    this.quoteSource(memo.file);
  }

  /** 引用联想的数据源：全部 memo + `_insights/` 下的洞察，按时间倒序。
   *  snippet 传全文（而不是摘要），搜索才能命中文末的内容；显示时再截断。 */
  private async collectQuoteCandidates(): Promise<QuoteCandidate[]> {
    const memos: QuoteCandidate[] = this.store.getAll().map((memo) => ({
      file: memo.file,
      title: `${memo.date} ${memo.time}`,
      snippet: memo.content,
      kind: "memo",
      time: memo.datetime.getTime(),
    }));
    let insights: QuoteCandidate[] = [];
    try {
      insights = (await loadInsightRecords(this.app, this.settings)).map(
        (record) => ({
          file: record.file,
          title: record.title,
          // 剥掉正文里的 `# 标题`，否则摘要一开头和标题重复
          snippet: stripLeadingTitle(record.markdown),
          kind: "insight" as const,
          time: record.createdAt,
        })
      );
    } catch (error) {
      console.error("[Mote] Failed to load insights for quote suggest:", error);
    }
    return [...memos, ...insights].sort((a, b) => b.time - a.time);
  }

  public quoteSource(file: string): void {
    void this.app.workspace.revealLeaf(this.leaf);
    // 先退出编辑模式（如果有）
    if (this.editingMemo) this.exitEditMode();
    // 手机上输入卡片可能还收着：引用来源必须能立刻看到输入框。
    if (this.isFabMode() && !this.contentEl.hasClass("is-fab-expanded")) {
      this.expandFabInput();
    }

    const block = `[[${file.replace(/\.md$/, "")}|↗]]\n\n`;

    // 如果输入框已有内容，追加；否则直接填入
    // v2.1.0-iter8: 用 setTextareaValue 保留 undo（用户能 Ctrl+Z 撤销引用插入）
    if (this.inputEl.value.trim()) {
      const trimmed = this.inputEl.value.replace(/\s+$/, "");
      setTextareaValue(this.inputEl, trimmed + "\n\n" + block);
    } else {
      setTextareaValue(this.inputEl, block);
    }
    this.inputEl.focus();
    // 光标移到末尾
    const pos = this.inputEl.value.length;
    this.inputEl.setSelectionRange(pos, pos);
    // v1.1.8: 引用块很可能多行，重算高度
    this.autoResizeInput();
    // v2.0.17: 引用一定使输入框有内容 → 保持展开态
    this.syncInputCardContentState();
    this.writingEcho?.schedule();
    new Notice(t("notice.quoted"));
  }

  /** 往日回响里的"引用"按钮：在光标处插入紧凑双链，不抢走输入框焦点。 */
  private insertEchoQuote(memo: Memo): void {
    const el = this.inputEl;
    const block = `[[${memo.file.replace(/\.md$/, "")}|↗]] `;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    replaceTextareaRange(el, start, end, block);
    const pos = start + block.length;
    el.focus();
    el.setSelectionRange(pos, pos);
    if (!this.editingMemo) this.saveDraft(el.value);
    this.autoResizeInput();
    this.syncInputCardContentState();
    new Notice(t("notice.quoted"));
  }

  /** 外部入口（库内摘录命令）把一段内容塞进输入框，行为与引用来源一致。 */
  public prefillInput(text: string): void {
    void this.app.workspace.revealLeaf(this.leaf);
    if (this.editingMemo) this.exitEditMode();
    if (this.isFabMode() && !this.contentEl.hasClass("is-fab-expanded")) {
      this.expandFabInput();
    }

    const block = text.replace(/\s+$/, "");
    if (!block) return;
    if (this.inputEl.value.trim()) {
      const trimmed = this.inputEl.value.replace(/\s+$/, "");
      setTextareaValue(this.inputEl, `${trimmed}\n\n${block}`);
    } else {
      setTextareaValue(this.inputEl, block);
    }
    this.inputEl.focus();
    const pos = this.inputEl.value.length;
    this.inputEl.setSelectionRange(pos, pos);
    this.autoResizeInput();
    if (!this.editingMemo) this.saveDraft(this.inputEl.value);
    this.syncInputCardContentState();
    this.writingEcho?.schedule();
  }

  /**
   * v1.2.2 重写：保存 memo 为 PNG 图片（纯 SVG <text>，彻底根治 tainted canvas）
   * v1.2.3: 主题色板 + 粗虚线分割 + 羽毛笔 SVG 图标
   */
  private async exportMemoAsPng(memo: Memo): Promise<void> {
    const WIDTH = 640;
    const PAD_X = 48;
    const PAD_TOP = 56;
    const PAD_BOTTOM = 40;

    const isDark =
      activeDocument.body.hasClass("theme-dark") ||
      activeDocument.documentElement.hasClass("theme-dark");

    // ========== 主题色板（v1.2.3） ==========
    type Palette = {
      bg: string;
      fg: string;
      muted: string;
      accent1: string;
      accent2: string;
      tagBg: string;
      tagFg: string;
      border: string;
    };
    const palettes: Record<string, Palette> = {
      paper: {
        bg: "#fdfdfd",
        fg: "#1a1a1c",
        muted: "#8a8a8e",
        accent1: "#7c3aed",
        accent2: "#3b82f6",
        tagBg: "rgba(124,58,237,0.08)",
        tagFg: "#6d28d9",
        border: "#c8c8cc",
      },
      kraft: {
        bg: "#f5ebd8",
        fg: "#3d2f1e",
        muted: "#8a6f4a",
        accent1: "#b45309",
        accent2: "#d97706",
        tagBg: "rgba(180,83,9,0.12)",
        tagFg: "#92400e",
        border: "#c8a876",
      },
      mint: {
        bg: "#e8f5ec",
        fg: "#1a3a28",
        muted: "#5a8368",
        accent1: "#059669",
        accent2: "#10b981",
        tagBg: "rgba(5,150,105,0.12)",
        tagFg: "#047857",
        border: "#95c8a5",
      },
      peach: {
        bg: "#fde8e1",
        fg: "#3d1f18",
        muted: "#a77363",
        accent1: "#ea580c",
        accent2: "#f97316",
        tagBg: "rgba(234,88,12,0.12)",
        tagFg: "#c2410c",
        border: "#ecab93",
      },
      sky: {
        bg: "#e0f2fe",
        fg: "#0c2a3e",
        muted: "#5a7a95",
        accent1: "#0284c7",
        accent2: "#0ea5e9",
        tagBg: "rgba(2,132,199,0.12)",
        tagFg: "#0369a1",
        border: "#84bcd8",
      },
      lavender: {
        bg: "#eee7fa",
        fg: "#2a1a3e",
        muted: "#7a6a95",
        accent1: "#7c3aed",
        accent2: "#a78bfa",
        tagBg: "rgba(124,58,237,0.12)",
        tagFg: "#6d28d9",
        border: "#bba9de",
      },
      midnight: {
        bg: "#1a2238",
        fg: "#e8e8ea",
        muted: "#8a95b0",
        accent1: "#60a5fa",
        accent2: "#a78bfa",
        tagBg: "rgba(167,139,250,0.18)",
        tagFg: "#c4b5fd",
        border: "#3a4568",
      },
      charcoal: {
        bg: "#1a1b1e",
        fg: "#e8e8ea",
        muted: "#8a8a90",
        accent1: "#a78bfa",
        accent2: "#60a5fa",
        tagBg: "rgba(167,139,250,0.14)",
        tagFg: "#c4b5fd",
        border: "#3a3a40",
      },
    };

    // 解析当前使用的主题（auto / random / 具体id）
    let themeId = this.settings.exportTheme || "auto";
    if (themeId === "auto") {
      themeId = isDark ? "charcoal" : "paper";
    } else if (themeId === "random") {
      const keys = Object.keys(palettes);
      themeId = keys[Math.floor(Math.random() * keys.length)];
    }
    const P = palettes[themeId] || palettes.paper;
    const bg = P.bg;
    const fg = P.fg;
    const muted = P.muted;
    const accent1 = P.accent1;
    const accent2 = P.accent2;
    const tagBg = P.tagBg;
    const tagFg = P.tagFg;
    const borderClr = P.border;

    // ========== 文本准备 ==========
    const { text: contentText, tags } = this.stripTags(memo.content);
    const cleanText = contentText
      .replace(/!\[\[[^\]]+\]\]/g, "")
      .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
      .trim();
    const effectiveTags = tags.filter((t) => !RESERVED_TAGS.has(t));

    // XML 转义
    const esc = (s: string): string =>
      s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");

    // ========== 正文按宽度换行 ==========
    const FONT_SIZE = 16;
    const LINE_HEIGHT = 28; // 1.75x
    const textWidth = WIDTH - PAD_X * 2;

    // 估算每个字符的宽度（px）：CJK 全角约 1em，ASCII 约 0.55em
    const charWidth = (ch: string, scale: number = 1): number => {
      const code = ch.charCodeAt(0);
      // CJK 统一汉字 + 日文假名 + 韩文 + 全角标点
      if (
        (code >= 0x4e00 && code <= 0x9fff) ||
        (code >= 0x3400 && code <= 0x4dbf) ||
        (code >= 0x3040 && code <= 0x30ff) ||
        (code >= 0xac00 && code <= 0xd7af) ||
        (code >= 0xff00 && code <= 0xffef)
      ) {
        return FONT_SIZE * scale;
      }
      return FONT_SIZE * 0.55 * scale;
    };

    // ========== Markdown 渲染支持（v1.2.5） ==========
    // 块级类型
    // v1.4.11: 补全类型，之前少了 h4/h5/h6/code/task 五种，虽然因为 tsconfig 没开 strict
    //   不会编译报错，但 IDE/重构工具会看不出问题，未来埋坑。
    type BlockKind =
      | "para"
      | "h1"
      | "h2"
      | "h3"
      | "h4"
      | "h5"
      | "h6"
      | "li"
      | "ol"
      | "task"
      | "quote"
      | "hr"
      | "code";
    // 行内 span（样式片段）
    type InlineSpan = {
      text: string;
      bold?: boolean;
      italic?: boolean;
      code?: boolean;
      strike?: boolean;
      link?: boolean;
    };
    // 块结构
    type Block = {
      kind: BlockKind;
      indent: number; // 内容区左侧偏移（相对 PAD_X）
      prefix?: { text: string; bold?: boolean }; // 列表项/引用的前缀符号
      checked?: boolean; // v1.2.6: 任务列表是否勾选
      codeLines?: string[]; // v1.2.6: 代码块内容（已按 \n 切分好）
      spans: InlineSpan[]; // 一行内可能多种样式混合
      fontSize: number;
      bold: boolean; // 整行默认粗体（如标题）
    };

    // 行内解析：把一段纯文本按 markdown 规则切成 InlineSpan[]
    // 支持：**bold**  *italic*  _italic_  `code`  ~~strike~~  [text](url)
    const parseInline = (src: string): InlineSpan[] => {
      const out: InlineSpan[] = [];
      let i = 0;
      const push = (text: string, style: Partial<InlineSpan> = {}) => {
        if (!text) return;
        out.push({ text, ...style });
      };
      while (i < src.length) {
        // 代码 `code`
        if (src[i] === "`") {
          const end = src.indexOf("`", i + 1);
          if (end > i) {
            push(src.slice(i + 1, end), { code: true });
            i = end + 1;
            continue;
          }
        }
        // 粗体 **bold**
        if (src[i] === "*" && src[i + 1] === "*") {
          const end = src.indexOf("**", i + 2);
          if (end > i) {
            const inner = src.slice(i + 2, end);
            // 粗体内部可以有斜体 / 代码吗？为简化 —— 再跑一次解析
            for (const s of parseInline(inner)) {
              push(s.text, { ...s, bold: true });
            }
            i = end + 2;
            continue;
          }
        }
        // 删除线 ~~strike~~
        if (src[i] === "~" && src[i + 1] === "~") {
          const end = src.indexOf("~~", i + 2);
          if (end > i) {
            push(src.slice(i + 2, end), { strike: true });
            i = end + 2;
            continue;
          }
        }
        // 斜体 *italic*  _italic_
        if ((src[i] === "*" || src[i] === "_") && src[i + 1] !== src[i]) {
          const marker = src[i];
          const end = src.indexOf(marker, i + 1);
          if (end > i && /\S/.test(src.slice(i + 1, end))) {
            push(src.slice(i + 1, end), { italic: true });
            i = end + 1;
            continue;
          }
        }
        // 链接 [text](url)
        if (src[i] === "[") {
          const close = src.indexOf("](", i);
          const rp = close > 0 ? src.indexOf(")", close + 2) : -1;
          if (close > i && rp > close) {
            push(src.slice(i + 1, close), { link: true });
            i = rp + 1;
            continue;
          }
        }
        // 普通字符：累积到下一个特殊符号
        let j = i;
        while (
          j < src.length &&
          src[j] !== "`" &&
          !(src[j] === "*") &&
          !(src[j] === "_" && j > 0 && /\s/.test(src[j - 1] || " ")) &&
          !(src[j] === "~" && src[j + 1] === "~") &&
          src[j] !== "["
        ) {
          j++;
        }
        if (j === i) j++; // 安全：至少推进一格
        push(src.slice(i, j));
        i = j;
      }
      return out;
    };

    // 块级识别：把整段文本切成 Block[]（每个 Block 是一个"逻辑行"，后面还会按宽度折成多个视觉行）
    const parseBlocks = (src: string): Block[] => {
      const blocks: Block[] = [];
      const lines = src.split("\n");
      let idx = 0;
      while (idx < lines.length) {
        const raw = lines[idx];

        // v1.2.6: 代码块 ``` ... ``` （整块吃掉）
        const fenceM = raw.match(/^\s*```(.*)$/);
        if (fenceM) {
          const codeLines: string[] = [];
          idx++; // 跳过开头 ```
          while (idx < lines.length && !/^\s*```/.test(lines[idx])) {
            codeLines.push(lines[idx]);
            idx++;
          }
          idx++; // 跳过结尾 ```
          blocks.push({
            kind: "code",
            indent: 0,
            codeLines,
            spans: [],
            fontSize: 14,
            bold: false,
          });
          continue;
        }

        // 保留空行作为段落分隔
        if (raw.trim() === "") {
          blocks.push({
            kind: "para",
            indent: 0,
            spans: [{ text: "" }],
            fontSize: FONT_SIZE,
            bold: false,
          });
          idx++;
          continue;
        }
        // 水平线 --- *** ___
        if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(raw)) {
          blocks.push({
            kind: "hr",
            indent: 0,
            spans: [],
            fontSize: FONT_SIZE,
            bold: false,
          });
          idx++;
          continue;
        }
        // 标题 # ~ ###### （v1.2.6: 扩展到 H1-H6）
        let m = raw.match(/^(#{1,6})\s+(.+)$/);
        if (m) {
          const level = m[1].length;
          // 逐级递减：H1 22 → H2 19 → H3 17 → H4 16 → H5 15 → H6 14
          const sizes = [0, 22, 19, 17, 16, 15, 14];
          const kindMap: Record<number, BlockKind> = {
            1: "h1",
            2: "h2",
            3: "h3",
            4: "h4",
            5: "h5",
            6: "h6",
          };
          blocks.push({
            kind: kindMap[level],
            indent: 0,
            spans: parseInline(m[2]),
            fontSize: sizes[level],
            bold: true,
          });
          idx++;
          continue;
        }
        // 引用 > text
        m = raw.match(/^>\s?(.*)$/);
        if (m) {
          blocks.push({
            kind: "quote",
            indent: 16,
            spans: parseInline(m[1]),
            fontSize: FONT_SIZE,
            bold: false,
          });
          idx++;
          continue;
        }
        // v1.2.6: 任务列表 - [ ] / - [x]（必须在无序列表识别前面，否则 - [ ] 会被当作普通 - 列表项）
        m = raw.match(/^(\s*)[-*]\s+\[([ xX])\]\s+(.*)$/);
        if (m) {
          blocks.push({
            kind: "task",
            indent: 24 + m[1].length * 8,
            checked: m[2].toLowerCase() === "x",
            spans: parseInline(m[3]),
            fontSize: FONT_SIZE,
            bold: false,
          });
          idx++;
          continue;
        }
        // 无序列表 - item / * item
        m = raw.match(/^(\s*)[-*]\s+(.+)$/);
        if (m) {
          blocks.push({
            kind: "li",
            indent: 18 + m[1].length * 8,
            prefix: { text: "•" },
            spans: parseInline(m[2]),
            fontSize: FONT_SIZE,
            bold: false,
          });
          idx++;
          continue;
        }
        // 有序列表 1. item
        m = raw.match(/^(\s*)(\d+)\.\s+(.+)$/);
        if (m) {
          blocks.push({
            kind: "ol",
            indent: 22 + m[1].length * 8,
            prefix: { text: m[2] + "." },
            spans: parseInline(m[3]),
            fontSize: FONT_SIZE,
            bold: false,
          });
          idx++;
          continue;
        }
        // 普通段落
        blocks.push({
          kind: "para",
          indent: 0,
          spans: parseInline(raw),
          fontSize: FONT_SIZE,
          bold: false,
        });
        idx++;
      }
      return blocks;
    };

    // 把一个 Block 按可用宽度拆成多个视觉行。
    // 输出是 Array<Array<InlineSpan>>，每个子数组就是一行要绘制的 span 序列
    const wrapBlock = (
      block: Block,
      maxW: number
    ): InlineSpan[][] => {
      const out: InlineSpan[][] = [];
      let line: InlineSpan[] = [];
      let w = 0;

      const spanWidth = (ch: string, span: InlineSpan): number => {
        const scale = (block.fontSize / FONT_SIZE) * (span.bold || block.bold ? 1.05 : 1);
        return charWidth(ch, scale);
      };

      // 把一个 span 里的字符逐个试着加到 line 里，超宽就换行
      const pushSpan = (span: InlineSpan) => {
        if (span.text === "") {
          if (line.length === 0) line.push({ text: "" });
          return;
        }
        let buf = "";
        for (const ch of span.text) {
          const cw = spanWidth(ch, span);
          if (w + cw > maxW && (line.length > 0 || buf.length > 0)) {
            // flush buf to line, then break line
            if (buf) {
              line.push({ ...span, text: buf });
              buf = "";
            }
            if (line.length === 0) line.push({ text: "" });
            out.push(line);
            line = [];
            w = 0;
          }
          buf += ch;
          w += cw;
        }
        if (buf) line.push({ ...span, text: buf });
      };

      for (const s of block.spans) pushSpan(s);
      if (line.length > 0 || out.length === 0) {
        if (line.length === 0) line.push({ text: "" });
        out.push(line);
      }
      return out;
    };

    // 解析整篇 + 铺开每个 block 的所有视觉行
    type VisualLine = {
      block: Block;
      spans: InlineSpan[];
      isFirstOfBlock: boolean;
    };
    const blocks = cleanText
      ? parseBlocks(cleanText)
      : [
          {
            kind: "para" as BlockKind,
            indent: 0,
            spans: [{ text: "" }],
            fontSize: FONT_SIZE,
            bold: false,
          },
        ];
    const visualLines: VisualLine[] = [];
    for (const blk of blocks) {
      if (blk.kind === "hr") {
        visualLines.push({ block: blk, spans: [], isFirstOfBlock: true });
        continue;
      }
      // v1.2.6: 代码块 —— 每个 codeLine 算一个视觉行，span 里放该行的原始文本
      if (blk.kind === "code") {
        const codeLines = blk.codeLines || [""];
        codeLines.forEach((ln, i) =>
          visualLines.push({
            block: blk,
            spans: [{ text: ln, code: true }],
            isFirstOfBlock: i === 0,
          })
        );
        continue;
      }
      const wrapped = wrapBlock(blk, textWidth - blk.indent);
      wrapped.forEach((ln, idx) =>
        visualLines.push({
          block: blk,
          spans: ln,
          isFirstOfBlock: idx === 0,
        })
      );
    }

    // ========== 标签胶囊布局（SVG 原生）==========
    // 每个胶囊：左右 padding 12, 文本 13px, 高 26, 间距 8, 自动换行
    const TAG_FONT = 13;
    const TAG_HEIGHT = 26;
    const TAG_PAD_X = 12;
    const TAG_GAP = 8;
    const tagLayout: Array<{ text: string; x: number; y: number; w: number }> =
      [];
    if (effectiveTags.length > 0) {
      let cx = 0;
      let cy = 0;
      for (const t of effectiveTags) {
        const label = "#" + t;
        // 标签文本宽度估算（稍宽一点给个 safety padding）
        let tw = 0;
        for (const ch of label) tw += charWidth(ch) * (TAG_FONT / FONT_SIZE);
        const boxW = tw + TAG_PAD_X * 2;
        if (cx + boxW > textWidth && cx > 0) {
          cx = 0;
          cy += TAG_HEIGHT + TAG_GAP;
        }
        tagLayout.push({ text: label, x: cx, y: cy, w: boxW });
        cx += boxW + TAG_GAP;
      }
    }
    const tagsBlockH =
      effectiveTags.length > 0
        ? (tagLayout[tagLayout.length - 1].y + TAG_HEIGHT)
        : 0;

    // ========== 计算总高度 ==========
    const quoteH = 32;           // 装饰引号占高
    const quoteGap = 8;
    // 每个视觉行的高度：hr 用 20；标题按 fontSize * 1.6；代码行 20；其他用 LINE_HEIGHT
    const visualLineHeight = (vl: VisualLine): number => {
      if (vl.block.kind === "hr") return 20;
      if (
        vl.block.kind === "h1" ||
        vl.block.kind === "h2" ||
        vl.block.kind === "h3" ||
        vl.block.kind === "h4" ||
        vl.block.kind === "h5" ||
        vl.block.kind === "h6"
      ) {
        return Math.round(vl.block.fontSize * 1.6);
      }
      if (vl.block.kind === "code") return 20; // 代码行紧凑
      return LINE_HEIGHT;
    };
    // 块之间的额外间距：标题/引用/列表/代码块首行前加一点呼吸
    const blockTopGap = (vl: VisualLine, prev: VisualLine | null): number => {
      if (!vl.isFirstOfBlock) return 0;
      if (!prev) return 0;
      if (vl.block.kind === "h1") return 14;
      if (vl.block.kind === "h2") return 12;
      if (vl.block.kind === "h3") return 10;
      if (vl.block.kind === "h4") return 8;
      if (vl.block.kind === "h5") return 6;
      if (vl.block.kind === "h6") return 6;
      if (vl.block.kind === "code") return 8; // v1.2.6
      if (vl.block.kind === "quote" && prev.block.kind !== "quote") return 4;
      const isListKind = (k: BlockKind) => k === "li" || k === "ol" || k === "task";
      if (isListKind(vl.block.kind) && !isListKind(prev.block.kind)) return 4;
      return 0;
    };

    let bodyH = 0;
    let prevVl: VisualLine | null = null;
    for (const vl of visualLines) {
      bodyH += blockTopGap(vl, prevVl) + visualLineHeight(vl);
      prevVl = vl;
    }
    bodyH = Math.max(bodyH, LINE_HEIGHT);

    const bodyToTagsGap = effectiveTags.length > 0 ? 24 : 0;
    const tagsToFooterGap = 32;
    const footerLineH = 1;
    const footerGap = 18;
    const footerH = 48; // 日期 + 时间两行
    const contentH =
      quoteH +
      quoteGap +
      bodyH +
      bodyToTagsGap +
      tagsBlockH +
      tagsToFooterGap +
      footerLineH +
      footerGap +
      footerH;
    const HEIGHT = PAD_TOP + contentH + PAD_BOTTOM;

    // ========== 构建 SVG ==========
    let y = PAD_TOP;

    // 顶部左上角 4px 渐变装饰条
    const topBarW = 48;
    const topBarH = 4;

    // 装饰引号位置
    const quoteX = PAD_X;
    const quoteY = y + 22; // 基线
    y += quoteH + quoteGap;

    // 正文位置：遍历 visualLines 生成带 markdown 样式的 SVG 片段
    const bodyStartY = y; // 正文区域顶部 y
    const codeFont = "'SF Mono','Consolas','Monaco',monospace";
    const quoteMarks: string[] = []; // 引用块左侧竖线（SVG 片段集合）

    let cy2 = bodyStartY; // 当前行顶部 y
    let prevVl2: VisualLine | null = null;
    const bodySvgParts: string[] = [];

    for (const vl of visualLines) {
      cy2 += blockTopGap(vl, prevVl2);

      if (vl.block.kind === "hr") {
        const midY = cy2 + 10;
        bodySvgParts.push(
          `<line x1="${PAD_X}" y1="${midY}" x2="${
            WIDTH - PAD_X
          }" y2="${midY}" stroke="${borderClr}" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="4 3"/>`
        );
        cy2 += 20;
        prevVl2 = vl;
        continue;
      }

      // v1.2.6: 代码块 —— 每一行都铺灰底，文字用等宽字体；收尾会画一个整块的外描边圆角框
      if (vl.block.kind === "code") {
        const lineH = visualLineHeight(vl);
        const codeLine = vl.spans[0]?.text || "";
        // 整块灰底：每行画一个矩形（连起来看就是一整块）
        bodySvgParts.push(
          `<rect x="${PAD_X}" y="${cy2}" width="${
            WIDTH - PAD_X * 2
          }" height="${lineH}" fill="${tagBg}" ${
            vl.isFirstOfBlock ? `rx="0"` : ""
          }/>`
        );
        // 文字
        if (codeLine.length > 0) {
          // 代码行不做 markdown 解析，原样显示；超长则截断加省略
          const maxChars = Math.floor(
            (WIDTH - PAD_X * 2 - 20) / (14 * 0.6) // 14px 等宽字体 ASCII 约 0.6em
          );
          const displayed =
            codeLine.length > maxChars
              ? codeLine.slice(0, maxChars - 1) + "…"
              : codeLine;
          const baselineY = cy2 + 14;
          bodySvgParts.push(
            `<text x="${PAD_X + 10}" y="${baselineY}" font-family="${codeFont}" font-size="13" fill="${tagFg}" xml:space="preserve">${esc(
              displayed
            )}</text>`
          );
        }
        cy2 += lineH;
        prevVl2 = vl;
        continue;
      }

      const lineH = visualLineHeight(vl);
      const baselineY = cy2 + vl.block.fontSize + (lineH - vl.block.fontSize) / 2 - 4;
      const startX = PAD_X + vl.block.indent;

      // 引用块：左侧 3px 竖线
      if (vl.block.kind === "quote") {
        quoteMarks.push(
          `<rect x="${PAD_X}" y="${cy2}" width="3" height="${lineH}" rx="1.5" fill="${accent1}" opacity="0.5"/>`
        );
      }

      // 列表前缀（项目符号 / 序号），只在块的首行画
      let cursorX = startX;
      if (vl.isFirstOfBlock && vl.block.prefix) {
        const pfx = vl.block.prefix.text;
        const pfxColor = vl.block.kind === "ol" ? fg : accent1;
        bodySvgParts.push(
          `<text x="${PAD_X + 6}" y="${baselineY}" font-size="${
            vl.block.fontSize
          }" fill="${pfxColor}" font-weight="${
            vl.block.kind === "ol" ? 600 : 700
          }">${esc(pfx)}</text>`
        );
      }
      // v1.2.6: 任务列表 —— 画一个 SVG 方框（可选勾），代替普通项目符号
      if (vl.isFirstOfBlock && vl.block.kind === "task") {
        const checkedFill = vl.block.checked ? accent1 : "transparent";
        const checkboxY = cy2 + (lineH - 14) / 2;
        bodySvgParts.push(
          `<rect x="${PAD_X + 4}" y="${checkboxY}" width="14" height="14" rx="3" ry="3" fill="${checkedFill}" stroke="${
            vl.block.checked ? accent1 : muted
          }" stroke-width="1.5"/>`
        );
        if (vl.block.checked) {
          // 勾：SVG polyline
          bodySvgParts.push(
            `<polyline points="${PAD_X + 7.5},${checkboxY + 7.5} ${
              PAD_X + 10
            },${checkboxY + 10} ${PAD_X + 14.5},${
              checkboxY + 4.5
            }" fill="none" stroke="${bg}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`
          );
        }
      }

      // 同一行内多 span 逐个接 tspan：SVG 没有直接 "auto x 流式" 的概念，
      // 我们手动累计 x，用绝对 x 定位每个 tspan
      const tspans: string[] = [];
      let runX = cursorX;
      for (const sp of vl.spans) {
        if (!sp.text) continue;

        // 代码片段：先画一个圆角浅色底（比裸文字多一点左右 padding）
        if (sp.code) {
          let cw = 0;
          for (const ch of sp.text) cw += charWidth(ch, 0.95);
          const boxW = cw + 8;
          bodySvgParts.push(
            `<rect x="${runX - 2}" y="${cy2 + (lineH - vl.block.fontSize) / 2 - 2}" width="${boxW}" height="${
              vl.block.fontSize + 4
            }" rx="4" fill="${tagBg}"/>`
          );
          tspans.push(
            `<tspan x="${runX + 2}" y="${baselineY}" font-family="${codeFont}" fill="${tagFg}" font-size="${Math.round(
              vl.block.fontSize * 0.95
            )}">${esc(sp.text)}</tspan>`
          );
          runX += boxW;
          continue;
        }

        // 普通 span：根据样式组装属性
        const attrs: string[] = [];
        const isBold = sp.bold || vl.block.bold;
        if (isBold) attrs.push(`font-weight="700"`);
        if (sp.italic) attrs.push(`font-style="italic"`);
        // v1.2.6: 已勾选的 task 行，文字显示为删除线灰色
        const taskDone =
          vl.block.kind === "task" && vl.block.checked === true;
        if (sp.link) {
          attrs.push(`fill="${accent1}"`);
          attrs.push(`text-decoration="underline"`);
        } else if (sp.strike || taskDone) {
          attrs.push(`text-decoration="line-through"`);
          attrs.push(`fill="${muted}"`);
        }
        tspans.push(
          `<tspan x="${runX}" y="${baselineY}" ${attrs.join(
            " "
          )}>${esc(sp.text)}</tspan>`
        );
        // 累计 x 以供下一个 span 定位
        const scale = (vl.block.fontSize / FONT_SIZE) * (isBold ? 1.05 : 1);
        for (const ch of sp.text) runX += charWidth(ch, scale);
      }

      // 如果这一行完全空（仅段落分隔），也要占一行高度
      if (tspans.length === 0 && !vl.block.prefix) {
        // 不画任何 tspan，但 cy2 推进
      } else if (tspans.length > 0) {
        bodySvgParts.push(
          `<text font-size="${vl.block.fontSize}" fill="${fg}">${tspans.join(
            ""
          )}</text>`
        );
      }

      cy2 += lineH;
      prevVl2 = vl;
    }

    const textLines = bodySvgParts.join("\n  ") + "\n  " + quoteMarks.join("\n  ");
    y += bodyH;

    // 标签
    y += bodyToTagsGap;
    const tagsStartY = y;
    const tagsSvg = tagLayout
      .map(
        (t) =>
          `<g>
    <rect x="${PAD_X + t.x}" y="${tagsStartY + t.y}" width="${
            t.w
          }" height="${TAG_HEIGHT}" rx="13" ry="13" fill="${tagBg}"/>
    <text x="${PAD_X + t.x + t.w / 2}" y="${
            tagsStartY + t.y + TAG_HEIGHT / 2 + TAG_FONT * 0.35
          }" text-anchor="middle" font-size="${TAG_FONT}" fill="${tagFg}" font-weight="500">${esc(
            t.text
          )}</text>
  </g>`
      )
      .join("\n  ");
    y += tagsBlockH;

    // 分割线
    y += tagsToFooterGap;
    const lineY = y;
    y += footerLineH + footerGap;

    // 日期（大号）
    const dateStr = memo.date.replace(/-/g, ".");
    const dateY = y + 20;
    const timeY = dateY + 20;

    // SVG font-family 串：优先系统中文字体
    const fontFamily =
      "-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB','Microsoft YaHei','微软雅黑',sans-serif";

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="${fontFamily}">
  <defs>
    <linearGradient id="topBar" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="${accent1}"/>
      <stop offset="100%" stop-color="${accent2}"/>
    </linearGradient>
  </defs>

  <!-- 背景 -->
  <rect width="100%" height="100%" fill="${bg}"/>

  <!-- 顶部左上角渐变装饰条 -->
  <rect x="${PAD_X}" y="0" width="${topBarW}" height="${topBarH}" fill="url(#topBar)"/>

  <!-- 装饰引号 -->
  <text x="${quoteX}" y="${quoteY}" font-size="54" font-family="Georgia,'Times New Roman',serif" fill="${accent1}" opacity="0.25" font-weight="700">&#8220;</text>

  <!-- 正文（v1.2.5: markdown 渲染，bodySvgParts 已经是完整的 text/rect/line 元素） -->
  ${textLines}

  ${tagsSvg ? `<!-- 标签胶囊 -->\n  ${tagsSvg}` : ""}

  <!-- 分割线（v1.2.5: 细一档的虚线，纸卡折痕感） -->
  <line x1="${PAD_X}" y1="${lineY}" x2="${WIDTH - PAD_X}" y2="${lineY}" stroke="${borderClr}" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="5 4"/>

  <!-- 日期 -->
  <text x="${PAD_X}" y="${dateY}" font-size="18" fill="${fg}" font-weight="600" letter-spacing="1">${esc(
      dateStr
    )}</text>
  <text x="${PAD_X}" y="${timeY}" font-size="13" fill="${muted}">${esc(
      memo.time
    )}</text>

  <!-- 右下角：羽毛笔 SVG 图标 + MEMORIA 水印（v1.2.5: 更贴近 MEMORIA） -->
  <!-- MEMORIA 实测 12px 粗体+字距2，约 72px 宽；图标 17.5 + 间距 4 ≈ 94 -->
  <g transform="translate(${WIDTH - PAD_X - 94}, ${timeY - 16}) scale(1.3)" fill="${muted}" opacity="0.85">
    <!-- 羽毛笔：主杆 + 羽片 + 笔尖，纯 path，100% 跨平台 -->
    <path d="M13.5 0.5 C11 2.5, 8 5, 5.5 8 C3.5 10.5, 2 12.5, 1.2 14 L3 14.5 L13.5 4 Z M5 6.5 L3.5 9 L5.5 9.2 Z M8 3.5 L6.5 6 L8.5 6.2 Z M10.5 1.2 L9 3.6 L11 3.8 Z M1 14.2 L0 15.5 L1 15.5 Z"/>
  </g>
  <text x="${WIDTH - PAD_X}" y="${timeY}" font-size="12" fill="${muted}" text-anchor="end" letter-spacing="2" font-weight="600">MEMORIA</text>
</svg>`;

    const baseName = `memoria-${memo.date}-${memo.time.replace(":", "")}`;

    // 尝试 PNG（纯 SVG，这次不会 taint）
    try {
      const pngBlob = await this.svgToPngBlob(svg, WIDTH, HEIGHT, 2);
      this.downloadBlob(pngBlob, `${baseName}.png`);
      new Notice(t("notice.cardImageSaved", { name: `${baseName}.png` }));
      return;
    } catch (err) {
      console.warn("[Mote] PNG 导出失败，降级为 SVG：", err);
    }

    // 万一仍然失败，降级保存 SVG
    const svgBlob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    this.downloadBlob(svgBlob, `${baseName}.svg`);
    new Notice(t("notice.cardImageSvgFallback", { name: `${baseName}.svg` }));
  }

  /** SVG 字符串 → PNG Blob（可能因 tainted canvas 抛错） */
  private async svgToPngBlob(
    svg: string,
    width: number,
    height: number,
    scale: number
  ): Promise<Blob> {
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.width = width;
      img.height = height;
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("SVG 渲染失败"));
        img.src = url;
      });
      const canvas = activeDocument.createElement("canvas");
      canvas.width = width * scale;
      canvas.height = height * scale;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("canvas 不可用");
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, width, height);
      return await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((result) => {
          if (result) resolve(result);
          else reject(new Error("canvas.toBlob 返回 null（通常是 tainted canvas）"));
        }, "image/png");
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** 触发浏览器下载一个 Blob */
  private downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = activeDocument.createElement("a");
    a.href = url;
    a.download = filename;
    activeDocument.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

interface TagNode {
  name: string;
  full: string;
  count: number;
  self: number;
  children: Map<string, TagNode>;
}

function fmtDateLocal(d: Date): string {
  const y = d.getFullYear();
  const m = (d.getMonth() + 1).toString().padStart(2, "0");
  const day = d.getDate().toString().padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function memoCardKey(memo: Memo): string {
  // 一 memo 一文件：路径即唯一身份，直接当 DOM key。
  return memo.file;
}

/**
 * 恰好一条关联时的唯一目标：脉络里那条邻居 memo，或唯一的外部连接。
 * 有它才能给出精确的 aria 文案，并让 Ctrl/Cmd+点击直达。
 */
function singleConnectionTarget(
  conn: MemoConnections,
  selfFile: string
): { title: string; memo?: Memo; external?: ExternalConnection } | null {
  if (conn.totalCount !== 1) return null;
  if (conn.lineage.nodes.length === 2) {
    const other = conn.lineage.nodes.find((node) => node.memo.file !== selfFile);
    if (other) {
      return { title: `${other.memo.date} ${other.memo.time}`, memo: other.memo };
    }
  }
  if (conn.external.length === 1) {
    return { title: conn.external[0].title, external: conn.external[0] };
  }
  return null;
}

/**
 * 基于 seed 的确定性采样：从数组里不重复地抽 n 个元素。
 * 同样的 seed + 同样的输入 → 同样的输出，保证 renderList 反复调用结果一致。
 * 使用 mulberry32 伪随机 + Fisher–Yates 洗牌的前 n 项。
 */
function seededSample<T>(arr: T[], n: number, seed: number): T[] {
  if (n >= arr.length) return [...arr];
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const copy = [...arr];
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(rand() * (copy.length - i));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, n);
}

/**
 * 给 MarkdownRenderer 输入前做"块级语法"前后补空行规范化。
 *
 * 问题背景：Obsidian 的 MarkdownRenderer 对 CommonMark 严格遵循，
 * 某些块级语法（代码块围栏、表格、callout/blockquote、标题、分隔线）
 * 前后必须有空行，否则会被误识别为段落的一部分。
 *
 * 我们不修改 md 存储，只在渲染前做一份临时规范化，保证显示效果正确。
 */
function normalizeForRender(raw: string): string {
  const lines = raw.split("\n");
  const out: string[] = [];
  let inFence = false;

  const isTableLine = (s: string) => /^\s*\|.*\|\s*$/.test(s);
  const isHeading = (s: string) => /^#{1,6}\s/.test(s);
  const isHr = (s: string) => /^\s*(?:---|\*\*\*|___)\s*$/.test(s);
  const isCallout = (s: string) => /^\s*>/.test(s);
  const isFence = (s: string) => /^\s*(?:```|~~~)/.test(s);

  const lastNonEmpty = () => {
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].trim() !== "") return out[i];
    }
    return "";
  };
  const pushBlank = () => {
    if (out.length > 0 && out[out.length - 1].trim() !== "") out.push("");
  };

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const prev = i > 0 ? lines[i - 1] : "";
    const next = i < lines.length - 1 ? lines[i + 1] : "";

    // 代码块围栏：开/关
    if (isFence(ln) && !inFence) {
      pushBlank();
      out.push(ln);
      inFence = true;
      continue;
    }
    if (inFence) {
      out.push(ln);
      if (isFence(ln)) {
        inFence = false;
        // 围栏结束后若下一行非空，补一个空行
        if (next.trim() !== "") out.push("");
      }
      continue;
    }

    // 标题
    if (isHeading(ln)) {
      pushBlank();
      out.push(ln);
      if (next.trim() !== "") out.push("");
      continue;
    }

    // 分隔线
    if (isHr(ln) && prev.trim() !== "" && !isHeading(lastNonEmpty())) {
      pushBlank();
      out.push(ln);
      if (next.trim() !== "") out.push("");
      continue;
    }

    // 表格起始：前一行非空且非表格行 → 补空行
    if (isTableLine(ln) && prev.trim() !== "" && !isTableLine(prev)) {
      pushBlank();
      out.push(ln);
      continue;
    }
    // 表格结束：当前是表格行但下一行非空也非表格 → 在结束后补空行
    if (isTableLine(ln)) {
      out.push(ln);
      if (next.trim() !== "" && !isTableLine(next)) out.push("");
      continue;
    }

    // callout / blockquote 前补空行（避免被上段吞掉）
    if (isCallout(ln) && prev.trim() !== "" && !isCallout(prev)) {
      pushBlank();
      out.push(ln);
      continue;
    }

    out.push(ln);
  }

  return out.join("\n");
}









