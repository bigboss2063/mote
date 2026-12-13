// ================= 设置页 =================

import { App, Notice, PluginSettingTab, Setting, setIcon } from "obsidian";
import type MemoriaPlugin from "./main";
import { cloneDailyReviewConfig, defaultTemplatesForLocale } from "./types";
import { getCurrentLocale, t } from "./i18n";

export class MemoriaSettingTab extends PluginSettingTab {
  /** 模板输入的 debounce 落盘定时器。 */
  private tplSaveTimer: number | null = null;

  constructor(app: App, private plugin: MemoriaPlugin) {
    super(app, plugin);
  }

  private scheduleTemplateSave(): void {
    if (this.tplSaveTimer !== null) window.clearTimeout(this.tplSaveTimer);
    this.tplSaveTimer = window.setTimeout(() => {
      this.tplSaveTimer = null;
      void this.plugin.saveSettings();
    }, 300);
  }

  /** 立刻冲掉挂起的模板保存（失焦 / 删除 / 新增之前都要先落盘）。 */
  private async flushTemplateSave(): Promise<void> {
    if (this.tplSaveTimer === null) return;
    window.clearTimeout(this.tplSaveTimer);
    this.tplSaveTimer = null;
    await this.plugin.saveSettings();
  }

  private confirmTemplateDelete(name: string): Promise<boolean> {
    return new Promise((resolve) => {
      const backdrop = activeDocument.body.createDiv({
        cls: "memoria-modal-backdrop",
      });
      const box = backdrop.createDiv({ cls: "memoria-modal memoria-confirm" });
      box.createDiv({
        cls: "memoria-modal-title",
        text: t("settings.templates.deleteConfirm", { name }),
      });
      const btns = box.createDiv({ cls: "memoria-modal-btns" });
      const cancel = btns.createEl("button", {
        text: t("input.cancel"),
        attr: { type: "button" },
      });
      const ok = btns.createEl("button", {
        text: t("settings.templates.delete"),
        cls: "mod-warning",
        attr: { type: "button" },
      });
      let settled = false;
      const close = (result: boolean): void => {
        if (settled) return;
        settled = true;
        activeDocument.removeEventListener("keydown", onKey, true);
        backdrop.remove();
        window.setTimeout(() => resolve(result), 0);
      };
      const onKey = (e: KeyboardEvent): void => {
        // 只认 Esc：确认按钮不默认聚焦，回车不能替用户按下"删除"。
        if (e.key === "Escape") {
          e.preventDefault();
          close(false);
        }
      };
      cancel.addEventListener("click", () => close(false));
      ok.addEventListener("click", () => close(true));
      activeDocument.addEventListener("keydown", onKey, true);
      window.setTimeout(() => cancel.focus(), 20);
    });
  }

  hide(): void {
    if (this.tplSaveTimer !== null) {
      window.clearTimeout(this.tplSaveTimer);
      this.tplSaveTimer = null;
      void this.plugin.saveSettings();
    }
    super.hide();
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    // v2.0.19: 按 Obsidian 插件商店规范移除设置页顶部的 <h2>
    //   —— 插件名本身已经是标题，重复加 heading 是商店审核明确不鼓励的做法。
    //   （v1.4.15 合规清理时漏了这一处）

    // ================= 记录 =================
    new Setting(containerEl).setName(t("settings.heading.records")).setHeading();

    new Setting(containerEl)
      .setName(t("settings.folder.name"))
      .setDesc(t("settings.folder.desc"))
      .addText((tx) =>
        tx
          .setPlaceholder("Mote")
          .setValue(this.plugin.settings.folder)
          .onChange(async (v) => {
            const cleaned = v.trim() || "Mote";
            // `#` `|` `[` `]` 会把 Obsidian 的 [[双链]] 语法打断，直接拒绝保存。
            if (/[#|[\]]/.test(cleaned)) {
              new Notice(t("settings.folder.invalidChars"));
              return;
            }
            this.plugin.settings.folder = cleaned;
            await this.plugin.saveSettings();
            await this.plugin.store.reloadAll();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.attachFolder.name"))
      .setDesc(t("settings.attachFolder.desc"))
      .addText((tx) =>
        tx
          .setPlaceholder("Mote/attachments")
          .setValue(this.plugin.settings.attachmentFolder)
          .onChange(async (v) => {
            this.plugin.settings.attachmentFolder =
              v.trim() || "Mote/attachments";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.clearAfterSave.name"))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.clearAfterSave).onChange(async (v) => {
          this.plugin.settings.clearAfterSave = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t("settings.writingEcho.name"))
      .setDesc(t("settings.writingEcho.desc"))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.enableWritingEcho).onChange(async (v) => {
          this.plugin.settings.enableWritingEcho = v;
          await this.plugin.saveSettings();
          this.plugin.store.notifyChange();
        })
      );

    new Setting(containerEl)
      .setName(t("settings.writingEcho.semantic.name"))
      .setDesc(t("settings.writingEcho.semantic.desc"))
      .addToggle((tg) =>
        tg
          .setValue(this.plugin.settings.enableWritingEchoSemantic ?? true)
          .onChange(async (v) => {
            this.plugin.settings.enableWritingEchoSemantic = v;
            await this.plugin.saveSettings();
            this.plugin.store.notifyChange();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.smartSearch.name"))
      .setDesc(t("settings.smartSearch.desc"))
      .addToggle((tg) =>
        tg
          .setValue(this.plugin.settings.enableSmartSearch !== false)
          .onChange(async (v) => {
            this.plugin.settings.enableSmartSearch = v;
            await this.plugin.saveSettings();
            this.plugin.store.notifyChange();
          })
      );

    // v1.4.0: 每日目标笔记数
    new Setting(containerEl)
      .setName(t("settings.dailyGoal.name"))
      .setDesc(t("settings.dailyGoal.desc"))
      .addSlider((s) =>
        s
          .setLimits(1, 30, 1)
          .setValue(this.plugin.settings.dailyGoal)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.dailyGoal = v;
            await this.plugin.saveSettings();
            // v1.4.11: 仅 UI 设置，无需 reloadAll
            this.plugin.store.notifyChange();
          })
      );

    // v2.0.16: 发送快捷键切换
    new Setting(containerEl)
      .setName(t("settings.sendHotkey.name"))
      .setDesc(t("settings.sendHotkey.desc"))
      .addDropdown((d) =>
        d
          .addOption("enter", t("settings.sendHotkey.enter"))
          .addOption("ctrl-enter", t("settings.sendHotkey.ctrlEnter"))
          .setValue(this.plugin.settings.sendHotkey)
          .onChange(async (v) => {
            this.plugin.settings.sendHotkey = v as "enter" | "ctrl-enter";
            await this.plugin.saveSettings();
          })
      );

    // v2.2.0: 移动端输入框入口模式（FAB / 常驻）
    new Setting(containerEl)
      .setName(t("settings.mobileInputStyle.name"))
      .setDesc(t("settings.mobileInputStyle.desc"))
      .addDropdown((d) =>
        d
          .addOption("fab", t("settings.mobileInputStyle.fab"))
          .addOption("always-visible", t("settings.mobileInputStyle.alwaysVisible"))
          .setValue(this.plugin.settings.mobileInputStyle)
          .onChange(async (v) => {
            this.plugin.settings.mobileInputStyle =
              v as "fab" | "always-visible";
            await this.plugin.saveSettings();
            // 立即重渲染所有 Memoria 视图，让 root class 跟着切换（不需要重启 OB）
            this.plugin.store.notifyChange();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.shortcut.name"))
      .setDesc(t("settings.shortcut.desc"))
      .addButton((button) =>
        button
          .setButtonText(t("settings.shortcut.copy"))
          .onClick(() => {
            void navigator.clipboard
              .writeText(this.plugin.getCaptureUriTemplate())
              .then(() => {
                new Notice(t("settings.shortcut.copied"));
              })
              .catch((error: unknown) => {
                console.error("[Mote] Failed to copy capture URI:", error);
                new Notice(t("settings.shortcut.copyFailed"));
              });
          })
      );

    new Setting(containerEl)
      .setName(t("settings.autoFetchTitle.name"))
      .setDesc(t("settings.autoFetchTitle.desc"))
      .addToggle((tg) =>
        tg
          .setValue(this.plugin.settings.autoFetchUrlTitle ?? true)
          .onChange(async (v) => {
            this.plugin.settings.autoFetchUrlTitle = v;
            await this.plugin.saveSettings();
          })
      );

    // 模板管理：竖排卡片，改完 debounce 落盘，和其余设置的行为一致
    new Setting(containerEl)
      .setName(t("settings.templates.name"))
      .setDesc(t("settings.templates.desc"));

    if (!Array.isArray(this.plugin.settings.templates)) {
      this.plugin.settings.templates = defaultTemplatesForLocale(
        getCurrentLocale()
      );
    }
    const tplListEl = containerEl.createDiv({ cls: "memoria-tpl-list" });
    const templates = this.plugin.settings.templates;

    const renderTemplateList = (focusId?: string): void => {
      tplListEl.empty();
      for (const tpl of templates) {
        const card = tplListEl.createDiv({ cls: "memoria-tpl-card" });
        const head = card.createDiv({ cls: "memoria-tpl-head" });
        const nameInput = head.createEl("input", {
          cls: "memoria-tpl-name",
          attr: {
            type: "text",
            placeholder: t("settings.templates.namePlaceholder"),
            "aria-label": t("settings.templates.namePlaceholder"),
          },
        });
        nameInput.value = tpl.name;
        const delBtn = head.createEl("button", {
          cls: "memoria-tpl-del",
          attr: {
            type: "button",
            "aria-label": t("settings.templates.delete"),
            title: t("settings.templates.delete"),
          },
        });
        setIcon(delBtn, "trash-2");
        const bodyInput = card.createEl("textarea", {
          cls: "memoria-tpl-body",
          attr: {
            rows: "3",
            placeholder: t("settings.templates.bodyPlaceholder"),
            "aria-label": t("settings.templates.bodyPlaceholder"),
          },
        });
        bodyInput.value = tpl.body;

        nameInput.addEventListener("input", () => {
          tpl.name = nameInput.value;
          this.scheduleTemplateSave();
        });
        nameInput.addEventListener("blur", () => {
          void this.flushTemplateSave();
        });
        bodyInput.addEventListener("input", () => {
          tpl.body = bodyInput.value;
          this.scheduleTemplateSave();
        });
        bodyInput.addEventListener("blur", () => {
          void this.flushTemplateSave();
        });

        // 按 id 找模板（而不是数组下标）：列表重绘后下标会漂移，
        // 连点两下删除就可能误删隔壁那张。
        delBtn.addEventListener("click", () => {
          void (async () => {
            if (delBtn.disabled) return;
            delBtn.disabled = true;
            try {
              await this.flushTemplateSave();
              const name = tpl.name || t("settings.templates.item");
              const ok = await this.confirmTemplateDelete(name);
              if (!ok) return;
              const idx = templates.findIndex((x) => x.id === tpl.id);
              if (idx >= 0) templates.splice(idx, 1);
              await this.plugin.saveSettings();
              renderTemplateList();
            } finally {
              delBtn.disabled = false;
            }
          })().catch((error: unknown) => {
            console.error("[Mote] Failed to delete template:", error);
          });
        });

        if (focusId && tpl.id === focusId) {
          window.setTimeout(() => {
            nameInput.focus();
            nameInput.select();
          }, 0);
        }
      }
    };

    renderTemplateList();

    new Setting(containerEl).addButton((btn) =>
      btn
        .setButtonText(t("settings.templates.add"))
        .setCta()
        .onClick(async () => {
          await this.flushTemplateSave();
          const created = {
            id: `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: t("settings.templates.newName"),
            body: "{{cursor}}",
          };
          templates.push(created);
          await this.plugin.saveSettings();
          // 只重绘本列表，不整页 display()：避免滚动位置和输入焦点被重置。
          renderTemplateList(created.id);
        })
    );

    // ================= 显示 =================
    new Setting(containerEl).setName(t("settings.heading.display")).setHeading();

    new Setting(containerEl)
      .setName(t("settings.density.name"))
      .setDesc(t("settings.density.desc"))
      .addDropdown((d) =>
        d
          .addOption("cozy", t("settings.density.cozy"))
          .addOption("compact", t("settings.density.compact"))
          .setValue(this.plugin.settings.density)
          .onChange(async (v) => {
            this.plugin.settings.density = v as "cozy" | "compact";
            await this.plugin.saveSettings();
            this.plugin.store.notifyChange();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.contentWidth.name"))
      .setDesc(t("settings.contentWidth.desc"))
      .addDropdown((d) =>
        d
          .addOption("focused", t("settings.contentWidth.focused"))
          .addOption("balanced", t("settings.contentWidth.balanced"))
          .addOption("wide", t("settings.contentWidth.wide"))
          .setValue(this.plugin.settings.contentWidth)
          .onChange(async (v) => {
            this.plugin.settings.contentWidth = v as
              | "focused"
              | "balanced"
              | "wide";
            await this.plugin.saveSettings();
            this.plugin.store.notifyChange();
          })
      );

    // v1.3.0: 长笔记自动折叠
    new Setting(containerEl)
      .setName(t("settings.collapse.name"))
      .setDesc(t("settings.collapse.desc"))
      .addDropdown((d) =>
        d
          .addOptions({
            "0": t("settings.collapse.0"),
            "4": t("settings.collapse.4"),
            "6": t("settings.collapse.6"),
            "8": t("settings.collapse.8"),
            "12": t("settings.collapse.12"),
            "20": t("settings.collapse.20"),
          })
          .setValue(String(this.plugin.settings.collapseLineLimit))
          .onChange(async (v) => {
            this.plugin.settings.collapseLineLimit = parseInt(v, 10) || 0;
            await this.plugin.saveSettings();
            // v1.4.11: 仅 UI 设置，无需 reloadAll
            this.plugin.store.notifyChange();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.sidebarTags.name"))
      .setDesc(t("settings.sidebarTags.desc"))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.showSidebarTags).onChange(async (v) => {
          this.plugin.settings.showSidebarTags = v;
          await this.plugin.saveSettings();
          // v1.4.11: 这个设置只影响侧栏 UI，不改底层 memos 数据；
          //   原来调 reloadAll() 会串行重读所有 YYYY.md 文件，完全浪费。
          //   现在只 emit() 触发一次视图重渲染。
          this.plugin.store.notifyChange();
        })
      );

    // v2.3.0: 侧栏年份列表显示开关（跟标签树同一套机制，只重渲染不重读文件）
    new Setting(containerEl)
      .setName(t("settings.sidebarYears.name"))
      .setDesc(t("settings.sidebarYears.desc"))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.showSidebarYears).onChange(async (v) => {
          this.plugin.settings.showSidebarYears = v;
          await this.plugin.saveSettings();
          this.plugin.store.notifyChange();
        })
      );

    // v2.0.20: 侧栏默认视图（热力图 / 月历 / 宠物）
    new Setting(containerEl)
      .setName(t("settings.defaultOverview.name"))
      .setDesc(t("settings.defaultOverview.desc"))
      .addDropdown((d) =>
        d
          .addOption("heatmap", t("settings.defaultOverview.heatmap"))
          .addOption("calendar", t("settings.defaultOverview.calendar"))
          .addOption("buddy", t("settings.defaultOverview.buddy"))
          .setValue(this.plugin.settings.defaultOverviewMode)
          .onChange(async (v) => {
            this.plugin.settings.defaultOverviewMode = v as
              | "heatmap"
              | "calendar"
              | "buddy";
            await this.plugin.saveSettings();
            // 仅 UI 设置，重渲染即可；已打开的 Memoria 视图也会立刻应用
            this.plugin.store.notifyChange();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.vim.name"))
      .setDesc(t("settings.vim.desc"))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.enableVimKeys).onChange(async (v) => {
          this.plugin.settings.enableVimKeys = v;
          await this.plugin.saveSettings();
        })
      );

    // 沉浸式每日回顾：入口开关 + 智能挑选 + 忽略名单重置（整组放在一起）
    const dailyReview = cloneDailyReviewConfig(this.plugin.settings.dailyReview);
    new Setting(containerEl)
      .setName(t("settings.dailyReview.name"))
      .setDesc(t("settings.dailyReview.desc"))
      .addToggle((tg) =>
        tg.setValue(dailyReview.enabled).onChange(async (v) => {
          this.plugin.settings.dailyReview = {
            ...cloneDailyReviewConfig(this.plugin.settings.dailyReview),
            enabled: v,
          };
          await this.plugin.saveSettings();
          this.plugin.store.notifyChange();
        })
      );

    new Setting(containerEl)
      .setName(t("settings.smartReview.name"))
      .setDesc(t("settings.smartReview.desc"))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.enableSmartReview).onChange(async (v) => {
          this.plugin.settings.enableSmartReview = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t("settings.dailyReview.remind.name"))
      .setDesc(t("settings.dailyReview.remind.desc"))
      .addToggle((tg) =>
        tg
          .setValue(dailyReview.remindOnStartup !== false)
          .onChange(async (v) => {
            this.plugin.settings.dailyReview = {
              ...cloneDailyReviewConfig(this.plugin.settings.dailyReview),
              remindOnStartup: v,
            };
            await this.plugin.saveSettings();
          })
      );

    // 忽略名单可能同时存在于 data.json 和库里的 _review-state.json：
    // 跨设备同步过来的那部分只在同步状态里，这里取并集才数得全。
    const archivedCount = new Set([
      ...dailyReview.archivedFiles,
      ...(this.plugin.reviewSync?.getArchivedFiles() ?? []),
    ]).size;
    new Setting(containerEl)
      .setName(t("settings.dailyReview.archived.name"))
      .setDesc(t("settings.dailyReview.archived.desc"))
      .addButton((button) =>
        button
          .setButtonText(
            t("settings.dailyReview.archived.reset", { n: archivedCount })
          )
          .setDisabled(archivedCount === 0)
          .onClick(async () => {
            // 永远换新数组：data.json 里残留的畸形配置也不会把共享数组就地改坏。
            this.plugin.settings.dailyReview = {
              ...cloneDailyReviewConfig(this.plugin.settings.dailyReview),
              archivedFiles: [],
            };
            this.plugin.reviewSync?.clearArchivedFiles();
            await this.plugin.reviewSync?.flush();
            await this.plugin.saveSettings();
            this.plugin.store.notifyChange();
            new Notice(t("settings.dailyReview.archived.done"));
            this.display();
          })
      );

    // ================= AI 洞察 =================
    const aiHeading = new Setting(containerEl)
      .setName(t("settings.heading.ai"))
      .setHeading();
    // 标记分区，供 AI 洞察弹窗"打开设置"时直接滚动定位
    aiHeading.settingEl.setAttr("data-mote-section", "ai");

    new Setting(containerEl)
      .setName(t("settings.ai.enable.name"))
      .setDesc(t("settings.ai.enable.desc"))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.aiEnabled).onChange(async (v) => {
          this.plugin.settings.aiEnabled = v;
          await this.plugin.saveSettings();
          this.plugin.store.notifyChange();
        })
      );

    new Setting(containerEl)
      .setName(t("settings.ai.baseUrl.name"))
      .setDesc(t("settings.ai.baseUrl.desc"))
      .addText((tx) =>
        tx
          .setPlaceholder("https://api.openai.com/v1")
          .setValue(this.plugin.settings.aiBaseUrl)
          .onChange(async (v) => {
            this.plugin.settings.aiBaseUrl = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.ai.apiKey.name"))
      .setDesc(t("settings.ai.apiKey.desc"))
      .addText((tx) => {
        tx.inputEl.type = "password";
        tx.setPlaceholder("sk-...")
          .setValue(this.plugin.settings.aiApiKey)
          .onChange(async (v) => {
            this.plugin.settings.aiApiKey = v.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName(t("settings.ai.model.name"))
      .setDesc(t("settings.ai.model.desc"))
      .addText((tx) =>
        tx
          .setPlaceholder("gpt-4o-mini / deepseek-chat")
          .setValue(this.plugin.settings.aiModel)
          .onChange(async (v) => {
            this.plugin.settings.aiModel = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.ai.embeddingBaseUrl.name"))
      .setDesc(t("settings.ai.embeddingBaseUrl.desc"))
      .addText((tx) =>
        tx
          .setPlaceholder("https://api.openai.com/v1")
          .setValue(this.plugin.settings.aiEmbeddingBaseUrl)
          .onChange(async (v) => {
            this.plugin.settings.aiEmbeddingBaseUrl = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.ai.embeddingApiKey.name"))
      .setDesc(t("settings.ai.embeddingApiKey.desc"))
      .addText((tx) => {
        tx.inputEl.type = "password";
        tx.setPlaceholder("sk-...")
          .setValue(this.plugin.settings.aiEmbeddingApiKey)
          .onChange(async (v) => {
            this.plugin.settings.aiEmbeddingApiKey = v.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName(t("settings.ai.embedding.name"))
      .setDesc(t("settings.ai.embedding.desc"))
      .addText((tx) =>
        tx
          .setPlaceholder("text-embedding-3-small / nomic-embed-text")
          .setValue(this.plugin.settings.aiEmbeddingModel)
          .onChange(async (v) => {
            this.plugin.settings.aiEmbeddingModel = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.ai.consent.name"))
      .setDesc(t("settings.ai.consent.desc"))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.aiConsent).onChange(async (v) => {
          this.plugin.settings.aiConsent = v;
          await this.plugin.saveSettings();
        })
      );

    // ================= 数据 =================
    new Setting(containerEl).setName(t("settings.heading.data")).setHeading();

    new Setting(containerEl)
      .setName(t("settings.pageSize.name"))
      .setDesc(t("settings.pageSize.desc"))
      .addSlider((s) =>
        s
          .setLimits(10, 200, 10)
          .setValue(this.plugin.settings.pageSize)
          .setDynamicTooltip()
          .onChange(async (v) => {
            this.plugin.settings.pageSize = v;
            await this.plugin.saveSettings();
          })
      );

    // v1.2.3: 导出图片的背景主题
    new Setting(containerEl)
      .setName(t("settings.exportTheme.name"))
      .setDesc(t("settings.exportTheme.desc"))
      .addDropdown((d) =>
        d
          .addOptions({
            auto: t("settings.exportTheme.auto"),
            random: t("settings.exportTheme.random"),
            paper: t("settings.exportTheme.paper"),
            kraft: t("settings.exportTheme.kraft"),
            mint: t("settings.exportTheme.mint"),
            peach: t("settings.exportTheme.peach"),
            sky: t("settings.exportTheme.sky"),
            lavender: t("settings.exportTheme.lavender"),
            midnight: t("settings.exportTheme.midnight"),
            charcoal: t("settings.exportTheme.charcoal"),
          })
          .setValue(this.plugin.settings.exportTheme)
          .onChange(async (v) => {
            this.plugin.settings.exportTheme = v;
            await this.plugin.saveSettings();
          })
      );

    // ================= 其他 =================
    new Setting(containerEl).setName(t("settings.heading.other")).setHeading();

    new Setting(containerEl)
      .setName(t("settings.language.name"))
      .setDesc(t("settings.language.desc"))
      .addDropdown((d) =>
        d
          .addOption("auto", t("settings.language.auto"))
          .addOption("zh-CN", t("settings.language.zh"))
          .addOption("en-US", t("settings.language.en"))
          .setValue(this.plugin.settings.language)
          .onChange(async (v) => {
            this.plugin.settings.language = v as "auto" | "zh-CN" | "en-US";
            await this.plugin.saveSettings();
            // v2.0.2: 立即重绘设置页，让 label/desc 即刻变成新语言
            this.display();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.openOnStartup.name"))
      .setDesc(t("settings.openOnStartup.desc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.openOnStartup)
          .onChange(async (value) => {
            this.plugin.settings.openOnStartup = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t("settings.openLocation.name"))
      .setDesc(t("settings.openLocation.desc"))
      .addDropdown((dropdown) =>
        dropdown
          .addOption("main", t("settings.openLocation.main"))
          .addOption("left", t("settings.openLocation.left"))
          .addOption("right", t("settings.openLocation.right"))
          .setValue(this.plugin.settings.openLocation)
          .onChange(async (value) => {
            if (value !== "main" && value !== "left" && value !== "right") return;
            this.plugin.settings.openLocation = value;
            await this.plugin.saveSettings();
          })
      );

    const p = containerEl.createEl("p", {
      cls: "setting-item-description",
    });
    p.appendText(t("settings.about.p1"));
    p.createEl("code", { text: "## yyyy-MM-dd" });
    p.appendText(" + ");
    p.createEl("code", { text: "- HH:MM" });
    p.appendText(t("settings.about.p2"));

    // GitHub 仓库链接
    new Setting(containerEl)
      .setName(t("settings.repo.name"))
      .setDesc(t("settings.repo.desc"))
      .addButton((btn) =>
        btn
          .setButtonText(t("settings.repo.btn"))
          .setCta()
          .onClick(() => {
            window.open(
              "https://github.com/bigboss2063/mote",
              "_blank"
            );
          })
      );

    // 版本号显示
    const verP = containerEl.createEl("p", {
      cls: "setting-item-description",
    });
    verP.appendText(t("settings.version", { ver: this.plugin.manifest.version }));
  }
}
