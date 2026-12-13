// ================= Memoria 插件入口 =================

import {
  ObsidianProtocolData,
  Platform,
  Plugin,
  TFile,
  WorkspaceLeaf,
  Notice,
  setIcon,
} from "obsidian";
import type { Editor, MarkdownFileInfo, MarkdownView } from "obsidian";
import {
  cloneDailyReviewConfig,
  defaultTemplatesForLocale,
  DEFAULT_DAILY_REVIEW,
  DEFAULT_SETTINGS,
  MemoriaSettings,
  VIEW_TYPE_MEMORIA,
  VIEW_TYPE_MEMORIA_STATS,
  VIEW_TYPE_MEMORIA_YEAR,
  VIEW_TYPE_MEMORIA_INSIGHT,
} from "./types";
import { MemoStore } from "./store";
import { ConnectionIndex } from "./connections";
import { MemoriaView } from "./view";
import { MemoriaSettingTab } from "./settings";
import { StatsView } from "./stats";
import { YearPanoramaView } from "./year-panorama";
import { InsightView } from "./ai/insight-view";
import { RelatedService } from "./ai/related-service";
import { openInsightPage } from "./ai/insight-open";
import { DEFAULT_SCOPE_FILTER, describeScopeFilter } from "./ai/scope";
import { initLocale, getCurrentLocale, t } from "./i18n";
import { createMainLeaf, openMemoriaView } from "./workspace";
import { buildVaultExcerpt, findNearestHeading } from "./capture-enhance";
import {
  closeActiveQuickCaptureModal,
  openQuickCaptureModal,
} from "./quick-capture";
import {
  ReviewSyncStore,
  markDailyReviewReminded,
  reviewStatePath,
  shouldShowDailyReviewReminder,
} from "./review-sync";
import { getTotalRemainingReviewCount } from "./daily-review";
import { fmtDate } from "./parser";
import type { QuoteCandidate } from "./quote-suggest";

/** 速记弹窗草稿的 localStorage key。 */
const QUICK_CAPTURE_DRAFT_KEY = "mote:quick-capture-draft";

function readQuickCaptureDraft(): string {
  try {
    return window.localStorage.getItem(QUICK_CAPTURE_DRAFT_KEY) ?? "";
  } catch {
    return "";
  }
}

function writeQuickCaptureDraft(draft: string): void {
  try {
    window.localStorage.setItem(QUICK_CAPTURE_DRAFT_KEY, draft);
  } catch {
    // 隐私模式 / 配额已满：草稿丢了不影响记笔记本身。
  }
}

export default class MemoriaPlugin extends Plugin {
  settings!: MemoriaSettings;
  store!: MemoStore;
  related!: RelatedService;
  connections!: ConnectionIndex;
  /** 回顾状态的跨设备同步仓库（构造零 I/O，layoutReady 之后才读盘）。 */
  reviewSync!: ReviewSyncStore;
  /** 桌面端状态栏上的「回顾 N」入口；没有剩余卡片时隐藏。 */
  private reviewStatusBarEl: HTMLElement | null = null;
  private unloaded = false;
  private metadataDebounce: number | null = null;
  /** data.json 里没有 templates 字段：locale 初始化之后要补一份本地化默认模板。 */
  private templatesMissing = false;

  async onload(): Promise<void> {
    this.unloaded = false;
    await this.loadSettings();

    // v2.0.0: 初始化多语言（根据 settings.language）
    initLocale(this.settings.language);
    // 老用户没有 templates 字段：等 locale 解析完再补默认模板，
    // 这样英文 Obsidian 拿到的也是英文模板。
    if (this.templatesMissing) {
      this.settings.templates = defaultTemplatesForLocale(getCurrentLocale());
      this.templatesMissing = false;
    }

    this.store = new MemoStore(this.app, this.settings);
    this.connections = new ConnectionIndex(this.app, this.store, this.settings);
    this.related = new RelatedService(
      this.app,
      this.store,
      this.settings,
      () => this.manifest?.dir ?? `${this.app.vault.configDir}/plugins/mote`,
      this.connections
    );

    // 构造函数零 I/O：startup 的 headless fixture 里 vault 可能根本没有 adapter，
    // 读盘统一推迟到 onLayoutReady。
    this.reviewSync = new ReviewSyncStore({
      readFile: async () => {
        const adapter = this.app.vault.adapter;
        if (!adapter) return null;
        const path = reviewStatePath(this.settings.folder);
        if (!(await adapter.exists?.(path))) return null;
        return (await adapter.read?.(path)) ?? null;
      },
      writeFile: async (data) => {
        const adapter = this.app.vault.adapter;
        if (!adapter?.write) return;
        const path = reviewStatePath(this.settings.folder);
        const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
        if (folder && !(await adapter.exists?.(folder))) {
          await adapter.mkdir?.(folder);
        }
        await adapter.write(path, data);
      },
    });

    // 桌面端状态栏入口：只在还有未回顾卡片时出现，不占常驻位置。
    if (!Platform.isMobile && typeof this.addStatusBarItem === "function") {
      const el = this.addStatusBarItem();
      el.addClass("memoria-review-statusbar");
      el.setAttr("aria-label", t("dailyReview.entry"));
      el.addClass("memoria-hidden");
      el.addEventListener("click", () => {
        void this.openDailyReview().catch((err: unknown) => {
          console.error("[Mote] Failed to open daily review:", err);
        });
      });
      this.reviewStatusBarEl = el;
    }

    // 注册视图
    this.registerView(
      VIEW_TYPE_MEMORIA,
      (leaf: WorkspaceLeaf) => new MemoriaView(leaf, this.store, this.settings, this)
    );
    this.registerView(
      VIEW_TYPE_MEMORIA_STATS,
      (leaf: WorkspaceLeaf) => new StatsView(leaf, this.store, this.settings)
    );
    this.registerView(
      VIEW_TYPE_MEMORIA_YEAR,
      (leaf: WorkspaceLeaf) => new YearPanoramaView(leaf, this.store, this.settings)
    );
    this.registerView(
      VIEW_TYPE_MEMORIA_INSIGHT,
      (leaf: WorkspaceLeaf) =>
        new InsightView(leaf, this.store, this.settings, this.related)
    );

    // Ribbon 按钮
    this.addRibbonIcon("feather", t("ribbon.openMote"), () => {
      void this.activateView();
    });

    // 命令
    this.addCommand({
      id: "open-memoria",
      name: t("command.openMote"),
      callback: () => {
        void this.activateView();
      },
    });

    this.addCommand({
      id: "open-memoria-stats",
      name: t("command.openStats"),
      callback: () => {
        void this.activateStatsView();
      },
    });

    this.addCommand({
      id: "open-memoria-year",
      name: t("command.openYear"),
      callback: () => {
        void this.activateYearView();
      },
    });

    this.addCommand({
      id: "open-memoria-insight",
      name: t("command.openInsight"),
      callback: () => {
        void this.activateInsightView();
      },
    });

    this.addCommand({
      id: "memoria-quick-capture",
      name: t("command.quickCapture"),
      callback: () => {
        void this.quickCapture();
      },
    });

    this.addCommand({
      id: "open-memoria-daily-review",
      name: t("command.openDailyReview"),
      callback: () => {
        void this.openDailyReview();
      },
    });

    this.addCommand({
      id: "open-memoria-tag-manage",
      name: t("command.openTagManage"),
      callback: () => {
        void (async () => {
          const leaf = await this.activateView();
          if (leaf.view instanceof MemoriaView) {
            leaf.view.openTagManage();
          }
        })().catch((err: unknown) => {
          console.error("[Mote] Failed to open tag manager:", err);
        });
      },
    });

    this.addCommand({
      id: "memoria-excerpt-selection",
      name: t("command.excerptToMote"),
      editorCallback: (editor, ctx) => {
        this.excerptSelection(editor, ctx);
      },
    });

    // tests/startup.test.mjs 的 workspace mock 没有 .on，这里必须先探测再注册。
    if (typeof this.app.workspace.on === "function") {
      this.registerEvent(
        this.app.workspace.on("editor-menu", (menu, editor, ctx) => {
          // 没选中任何文本时，右键菜单里放一个点了没反应的"摘录"项只会误导用户。
          if (!editor.getSelection().trim()) return;
          menu.addItem((item) => {
            item
              .setTitle(t("command.excerptToMote"))
              .setIcon("quote")
              .onClick(() => {
                this.excerptSelection(editor, ctx);
              });
          });
        })
      );
    }
    // iOS Shortcuts / external apps:
    //   obsidian://memoria-capture?vault=<vault>&content=<encoded text>
    // Obsidian decodes query values before invoking the handler.
    this.registerObsidianProtocolHandler(
      "memoria-capture",
      (params: ObsidianProtocolData) => {
        void this.handleProtocolCapture(params);
      }
    );

    // 文件变化监听
    this.registerEvent(
      this.app.vault.on("modify", (f) => {
        this.onReviewStateFileEvent(f);
        if (f instanceof TFile && this.store.isInFolder(f)) {
          void this.store.reloadFile(f).catch((err: unknown) => {
            console.error("[Mote] Failed to reload modified note:", err);
          });
        }
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (f) => {
        if (f instanceof TFile) this.store.removeFile(f.path);
      })
    );
    this.registerEvent(
      this.app.vault.on("create", (f) => {
        // Vault initialization emits create for existing files, including attachments.
        if (!this.app.workspace.layoutReady) return;
        this.onReviewStateFileEvent(f);
        if (f instanceof TFile && this.store.isInFolder(f)) {
          void this.store.reloadFile(f).catch((err: unknown) => {
            console.error("[Mote] Failed to load created note:", err);
          });
        }
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (f, old) => {
        this.store.removeFile(old);
        if (f instanceof TFile && this.store.isInFolder(f)) {
          void this.store.reloadFile(f).catch((err: unknown) => {
            console.error("[Mote] Failed to reload renamed note:", err);
          });
        }
      })
    );

    this.addSettingTab(new MemoriaSettingTab(this.app, this));

    // 外部连接（洞察 / 普通笔记）仍然读 metadataCache：解析完成后防抖重算一次。
    if (typeof this.app.metadataCache?.on === "function") {
      this.registerEvent(
        this.app.metadataCache.on("resolved", () => {
          if (this.unloaded) return;
          if (this.metadataDebounce !== null) {
            window.clearTimeout(this.metadataDebounce);
          }
          this.metadataDebounce = window.setTimeout(() => {
            this.metadataDebounce = null;
            if (this.unloaded) return;
            this.connections.notifyMetadataChanged();
          }, 150);
        })
      );
    }

    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      // One Markdown-only scan also populates restored statistics/calendar views.
      void this.store
        .reloadAll()
        .then(async () => {
          if (this.unloaded) return;
          await this.initReviewSync();
        })
        .catch((err: unknown) => {
          console.error("[Mote] Failed to load notes after startup:", err);
        });
      if (!this.settings.openOnStartup) return;
      void this.activateView().catch((err: unknown) => {
        console.error("[Mote] Failed to open on startup:", err);
      });
    });
  }

  /** 别的设备同步过来的 _review-state.json：重新读盘合并，状态真的变了才通知界面。 */
  private onReviewStateFileEvent(f: unknown): void {
    const path = (f as { path?: unknown } | null)?.path;
    if (typeof path !== "string") return;
    if (path !== reviewStatePath(this.settings.folder)) return;
    void this.reviewSync
      .reloadFromDisk()
      .then((changed) => {
        if (!changed || this.unloaded) return;
        this.updateReviewStatusBar();
        this.store.notifyChange();
      })
      .catch((err: unknown) => {
        console.error("[Mote] Failed to reload review state:", err);
      });
  }

  /** 笔记扫完之后：读同步状态、挂状态栏、按需轻提示一次。 */
  private async initReviewSync(): Promise<void> {
    // headless fixture 的 vault 没有 adapter：没有跨设备同步可言，只用内存状态。
    if (this.app.vault.adapter) {
      await this.reviewSync.load(
        this.settings.dailyReview?.archivedFiles ?? [],
        this.app.vault.getName?.()
      );
      // reloadAll 的变更事件早在读盘之前就发出去了：启动时已经开着的 Mote
      // 视图拿到的还是同步前的计数，这里补发一次。
      if (!this.unloaded) this.store.notifyChange();
    }
    this.store.onChange(() => this.updateReviewStatusBar());
    this.updateReviewStatusBar();

    const config = this.settings.dailyReview ?? DEFAULT_DAILY_REVIEW;
    if (!config.enabled) return;
    const todayStr = fmtDate(new Date());
    const remaining = this.getReviewRemaining(todayStr);
    const remind = config.remindOnStartup !== false;
    if (!shouldShowDailyReviewReminder(this.reviewSync, todayStr, remaining, remind)) {
      return;
    }
    markDailyReviewReminded(this.reviewSync, todayStr);
    this.showDailyReviewReminder(remaining);
  }

  private getReviewRemaining(todayStr: string): number {
    const config = this.settings.dailyReview ?? DEFAULT_DAILY_REVIEW;
    if (!config.enabled) return 0;
    return getTotalRemainingReviewCount(
      this.store.getAll(),
      config,
      todayStr,
      this.settings.enableSmartReview,
      undefined,
      this.app.vault.getName?.(),
      this.reviewSync
    );
  }

  /** 桌面端状态栏的「回顾 N」：没有剩余卡片或入口关掉时整条隐藏。 */
  private updateReviewStatusBar(): void {
    const el = this.reviewStatusBarEl;
    if (!el) return;
    const config = this.settings.dailyReview ?? DEFAULT_DAILY_REVIEW;
    const remaining = config.enabled
      ? this.getReviewRemaining(fmtDate(new Date()))
      : 0;
    if (remaining <= 0) {
      el.addClass("memoria-hidden");
      return;
    }
    el.removeClass("memoria-hidden");
    el.empty();
    setIcon(el.createSpan({ cls: "memoria-statusbar-icon" }), "book-open-check");
    el.createSpan({ text: t("dailyReview.statusBar", { n: remaining }) });
  }

  /**
   * 回顾弹窗里翻卡只写牌组、不发 store 变化事件，状态栏因此会停在旧计数上；
   * 视图关弹窗时调一次这里。
   */
  public refreshReviewStatusBar(): void {
    this.updateReviewStatusBar();
  }

  /** 启动时的一次性轻提示：点提示本身就能打开回顾。 */
  private showDailyReviewReminder(remaining: number): void {
    if (typeof Notice !== "function") return;
    const notice = new Notice(t("dailyReview.reminderNotice", { n: remaining }));
    const { containerEl, noticeEl } = notice as unknown as {
      containerEl?: HTMLElement;
      noticeEl?: HTMLElement;
    };
    const el = containerEl ?? noticeEl;
    if (!el) return;
    el.addClass("memoria-review-reminder");
    el.addEventListener("click", () => {
      notice.hide();
      void this.openDailyReview().catch((err: unknown) => {
        console.error("[Mote] Failed to open daily review:", err);
      });
    });
  }

  onunload(): void {
    this.unloaded = true;
    if (this.metadataDebounce !== null) {
      window.clearTimeout(this.metadataDebounce);
      this.metadataDebounce = null;
    }
    closeActiveQuickCaptureModal();
    void this.reviewSync?.flush();
    // 由 Obsidian 自动清理视图
  }

  async loadSettings(): Promise<void> {
    const loaded: unknown = await this.loadData();
    const persisted =
      typeof loaded === "object" && loaded !== null
        ? (loaded as Partial<MemoriaSettings>)
        : {};
    this.settings = { ...DEFAULT_SETTINGS, ...persisted };
    // 逐字段校正：畸形 data.json 也不能把 DEFAULT_DAILY_REVIEW 的常量数组就地改坏。
    this.settings.dailyReview = cloneDailyReviewConfig(persisted.dailyReview);
    if (!["main", "left", "right"].includes(this.settings.openLocation)) {
      this.settings.openLocation = "main";
    }
    this.settings.sidebarCollapsed = this.settings.sidebarCollapsed === true;
    // 复制一份，别让保存的设置和默认模板共享同一个数组/对象引用。
    this.templatesMissing = !Array.isArray(persisted.templates);
    if (this.templatesMissing) {
      this.settings.templates = defaultTemplatesForLocale("zh-CN");
    }
    if (!Array.isArray(persisted.savedFilters)) {
      this.settings.savedFilters = [];
    }
    if (!Array.isArray(persisted.pinnedTags)) {
      this.settings.pinnedTags = [];
    }
    this.settings.enableWritingEcho = this.settings.enableWritingEcho ?? true;
    this.settings.enableWritingEchoSemantic =
      this.settings.enableWritingEchoSemantic ?? true;
    this.settings.enableSmartSearch = this.settings.enableSmartSearch ?? true;
    this.settings.autoFetchUrlTitle = this.settings.autoFetchUrlTitle ?? true;
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    // v2.0.0: language 可能被改，重新同步 i18n 状态
    initLocale(this.settings.language);
  }

  getCaptureUriTemplate(): string {
    const vault = encodeURIComponent(this.app.vault.getName());
    return `obsidian://memoria-capture?vault=${vault}&content=`;
  }

  async activateView(): Promise<WorkspaceLeaf> {
    return openMemoriaView(this.app, this.settings);
  }

  private async activateCaptureView(): Promise<void> {
    const leaf = await openMemoriaView(this.app, this.settings);
    if (leaf.view instanceof MemoriaView) {
      leaf.view.openCaptureInput();
    }
  }

  private async openDailyReview(): Promise<void> {
    const leaf = await this.activateView();
    if (leaf.view instanceof MemoriaView) {
      leaf.view.openDailyReview();
    }
  }

  /** 把编辑器里选中的文本变成引用块 + 来源双链，塞进 Mote 输入框。 */
  private excerptSelection(
    editor: Editor,
    ctx: MarkdownView | MarkdownFileInfo
  ): void {
    const selection = editor.getSelection();
    if (!selection.trim()) {
      new Notice(t("capture.emptySelection"));
      return;
    }
    const lines = editor.getValue().split("\n");
    const heading = findNearestHeading(lines, editor.getCursor("from").line);
    const excerpt = buildVaultExcerpt(selection, ctx.file?.path ?? "", heading);
    void openMemoriaView(this.app, this.settings)
      .then((leaf) => {
        if (leaf.view instanceof MemoriaView) {
          leaf.view.prefillInput(excerpt);
        }
      })
      .catch((err: unknown) => {
        console.error("[Mote] Failed to open Mote for excerpt:", err);
      });
  }

  async activateStatsView(): Promise<void> {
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
  }

  async activateYearView(): Promise<void> {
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
  }

  async activateInsightView(): Promise<void> {
    if (!this.settings.aiEnabled) {
      new Notice(t("insight.setup.disabled"));
      return;
    }
    const existing = this.app.workspace.getLeavesOfType(
      VIEW_TYPE_MEMORIA_INSIGHT
    );
    if (existing.length) {
      await this.app.workspace.revealLeaf(existing[0]);
      return;
    }
    await openInsightPage(this.app, {
      scopeMemos: this.store.getAll(),
      scopeFilter: { ...DEFAULT_SCOPE_FILTER },
      scopeDescription: describeScopeFilter(DEFAULT_SCOPE_FILTER),
    });
  }

  private async quickCapture(): Promise<void> {
    // Mobile already has a keyboard-safe FAB input card. Reuse it instead of
    // opening the desktop modal, which iOS WebView can place behind the IME.
    if (Platform.isMobile) {
      await this.activateCaptureView();
      return;
    }

    openQuickCaptureModal({
      app: this.app,
      memoFolder: this.settings.folder,
      sendHotkey: this.settings.sendHotkey,
      locale: getCurrentLocale(),
      templates: this.settings.templates,
      autoFetchUrlTitle: this.settings.autoFetchUrlTitle ?? true,
      onSubmit: async (text) => {
        await this.store.addMemo(text);
      },
      onUploadImage: async (file) => {
        const ext = (file.name.split(".").pop() || "png").toLowerCase();
        return this.store.saveImageAttachment(await file.arrayBuffer(), ext);
      },
      collectQuoteCandidates: () => this.collectQuickCaptureQuotes(),
      echoDeps:
        this.settings.enableWritingEcho !== false
          ? {
              isEnabled: () => this.settings.enableWritingEcho !== false,
              // 弹窗自己接管 onReveal：先存草稿、关窗，再把目标笔记定位出来。
              onReveal: () => {},
              getLexicalIndex: () => this.related.getLexicalIndex(),
              getVectors: () => this.related.getSemanticIndex().vectors(),
              isSemanticEnabled: () =>
                this.settings.enableWritingEchoSemantic !== false &&
                Boolean(
                  this.settings.aiEnabled &&
                    this.settings.aiConsent &&
                    this.settings.aiEmbeddingModel?.trim()
                ),
              ensureSemanticLoaded: () => this.related.ensureSemanticLoaded(),
              embedDraft: (text) => this.related.embedDraft(text),
              resolveDraftLinks: (draftText, draftFile, excludeFile) =>
                this.related.resolveDraftLinks(draftText, draftFile, excludeFile),
            }
          : undefined,
      onRevealMemo: (file) => {
        void this.activateView()
          .then((leaf) => {
            if (leaf.view instanceof MemoriaView) leaf.view.revealMemo({ file });
          })
          .catch((err: unknown) => {
            console.error("[Mote] Failed to reveal memo:", err);
          });
      },
      loadDraft: readQuickCaptureDraft,
      saveDraft: writeQuickCaptureDraft,
    });
  }

  /** 速记弹窗的 `@` 引用候选：全部 memo，按时间倒序。 */
  private async collectQuickCaptureQuotes(): Promise<QuoteCandidate[]> {
    return this.store
      .getAll()
      .map((memo) => ({
        file: memo.file,
        title: `${memo.date} ${memo.time}`,
        snippet: memo.content,
        kind: "memo" as const,
        time: memo.datetime.getTime(),
      }))
      .sort((a, b) => b.time - a.time);
  }

  private async handleProtocolCapture(
    params: ObsidianProtocolData
  ): Promise<void> {
    const content =
      typeof params.content === "string"
        ? params.content
        : typeof params.text === "string"
          ? params.text
          : "";

    if (!content.trim()) {
      await this.quickCapture();
      return;
    }

    try {
      await this.store.addMemo(content);
      new Notice(t("notice.protocolCaptureSaved"));
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : t("error.unknown");
      console.error("[Mote] URI capture failed:", error);
      new Notice(t("notice.protocolCaptureFailed", { msg: message }));
    }
  }
}
