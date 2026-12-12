import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

/* ------------------------------------------------------------------ */
/* main.ts：设置归一化、命令守卫、右键菜单守卫                          */
/* ------------------------------------------------------------------ */

const mainBundle = await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["obsidian"],
  plugins: [
    {
      name: "headless-views",
      setup(build) {
        build.onResolve(
          { filter: /^\.\/(view|settings|stats|year-panorama|ai\/insight-view)$/ },
          (args) => {
            const importer = args.importer.replaceAll("\\", "/");
            if (!importer.endsWith("/src/main.ts")) return null;
            return { path: args.path, namespace: "ui-stub" };
          }
        );
        build.onLoad({ filter: /.*/, namespace: "ui-stub" }, () => ({
          contents: `export class MemoriaView {
  openDailyReview() { this.dailyReviewOpened = true; }
  openTagManage() { this.tagManageOpened = true; }
}
export class MemoriaSettingTab {}
export class StatsView {}
export class YearPanoramaView {}
export class InsightView {}`,
        }));
      },
    },
  ],
});

const typesBundle = await build({
  entryPoints: ["src/types.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["obsidian"],
});

const typesModule = { exports: {} };
vm.runInNewContext(typesBundle.outputFiles[0].text, {
  module: typesModule,
  exports: typesModule.exports,
  require: () => obsidianStub(),
  console,
});
const types = typesModule.exports;
const plain = (value) => JSON.parse(JSON.stringify(value));

class TFile {
  constructor(path) {
    this.path = path;
    this.name = path.split("/").at(-1);
    this.extension = this.name.split(".").at(-1);
  }
}

function pluginFixture(data = {}) {
  const events = new Map();
  const commands = new Map();
  const viewFactories = new Map();
  const layoutCallbacks = [];
  class Plugin {
    constructor(app) {
      this.app = app;
      this.manifest = { dir: ".obsidian/plugins/mote", version: "0.4.0" };
    }
    async loadData() {
      return data;
    }
    registerView(type, factory) {
      viewFactories.set(type, factory);
    }
    addRibbonIcon() {}
    addCommand(command) {
      commands.set(command.id, command);
    }
    registerObsidianProtocolHandler() {}
    registerEvent() {}
    addSettingTab() {}
  }
  const app = {
    vault: {
      configDir: ".obsidian",
      getName: () => "TestVault",
      on(name, callback) {
        events.set(name, callback);
      },
      getMarkdownFiles: () => [],
      getAbstractFileByPath: () => null,
      async read() {
        return "";
      },
    },
    workspace: {
      layoutReady: false,
      onLayoutReady(callback) {
        layoutCallbacks.push(callback);
      },
      on(name, callback) {
        events.set(name, callback);
      },
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(mainBundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    console: { error() {}, warn() {}, log() {} },
    require: () => ({
      Plugin,
      TFile,
      normalizePath: (p) => p.replace(/\/+$/, ""),
      Platform: { isMobile: false },
      Notice: class {},
    }),
  });
  const plugin = new module.exports.default(app);
  return { plugin, app, commands, events, viewFactories };
}

test("loadSettings normalizes a malformed dailyReview without touching DEFAULT_DAILY_REVIEW", async () => {
  const before = plain(types.DEFAULT_DAILY_REVIEW);
  const { plugin } = pluginFixture({
    dailyReview: {
      enabled: "yes",
      count: "abc",
      minAgeDays: Number.NaN,
      includeTags: "nope",
      excludeTags: [1, "工作", null],
      archivedFiles: { a: 1 },
    },
  });
  await plugin.loadSettings();

  assert.deepEqual(plain(plugin.settings.dailyReview), {
    enabled: before.enabled,
    count: before.count,
    minAgeDays: before.minAgeDays,
    includeTags: [],
    excludeTags: ["工作"],
    archivedFiles: [],
  });
  assert.deepEqual(plain(types.DEFAULT_DAILY_REVIEW), before);

  // 数组必须是新对象，改写设置不能污染共享常量。
  plugin.settings.dailyReview.archivedFiles.push("Mote/2026/dirty.md");
  assert.deepEqual(plain(types.DEFAULT_DAILY_REVIEW), before);
});

test("loadSettings keeps the writing-echo and URL-title defaults when data.json omits them", async () => {
  const { plugin } = pluginFixture({
    enableWritingEchoSemantic: undefined,
    enableWritingEcho: undefined,
    autoFetchUrlTitle: undefined,
  });
  await plugin.loadSettings();
  assert.equal(plugin.settings.enableWritingEchoSemantic, true);
  assert.equal(plugin.settings.enableWritingEcho, true);
  assert.equal(plugin.settings.autoFetchUrlTitle, true);

  const off = pluginFixture({ enableWritingEchoSemantic: false });
  await off.plugin.loadSettings();
  assert.equal(off.plugin.settings.enableWritingEchoSemantic, false);
});

test("missing templates fall back to the resolved locale after initLocale", async () => {
  const { plugin } = pluginFixture({ language: "en-US" });
  await plugin.onload();
  assert.deepEqual(
    plain(plugin.settings.templates).map((tpl) => tpl.name),
    plain(types.DEFAULT_TEMPLATES_EN).map((tpl) => tpl.name)
  );

  const zh = pluginFixture({ language: "zh-CN" });
  await zh.plugin.onload();
  assert.deepEqual(
    plain(zh.plugin.settings.templates).map((tpl) => tpl.name),
    plain(types.DEFAULT_TEMPLATES).map((tpl) => tpl.name)
  );
});

test("editor-menu adds nothing when the editor selection is empty or whitespace", async () => {
  const { plugin, events } = pluginFixture({});
  await plugin.onload();
  const handler = events.get("editor-menu");
  assert.equal(typeof handler, "function");

  const menu = {
    added: 0,
    addItem() {
      this.added++;
    },
  };
  for (const selection of ["", "   ", "\n\t"]) {
    handler(menu, { getSelection: () => selection }, {});
  }
  assert.equal(menu.added, 0);

  handler(menu, { getSelection: () => "一段选中的正文" }, {});
  assert.equal(menu.added, 1);
});

test("tag-manage and daily-review commands only act on a real MemoriaView", async () => {
  const { plugin, commands, viewFactories } = pluginFixture({});
  await plugin.onload();

  const view = viewFactories.get("memoria-view")({});
  plugin.activateView = async () => ({ view });

  assert.ok(commands.get("open-memoria-tag-manage"));
  commands.get("open-memoria-tag-manage").callback();
  commands.get("open-memoria-daily-review").callback();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(view.tagManageOpened, true);
  assert.equal(view.dailyReviewOpened, true);

  // 非 MemoriaView 的 leaf：命令必须安静地什么都不做。
  plugin.activateView = async () => ({ view: { openTagManage() { throw new Error("must not run"); } } });
  commands.get("open-memoria-tag-manage").callback();
  commands.get("open-memoria-daily-review").callback();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

/* ------------------------------------------------------------------ */
/* view.ts：发送快捷键劫持、批量模式、URL 标题回填、确认弹窗            */
/* ------------------------------------------------------------------ */

const viewBundle = await build({
  entryPoints: ["src/view.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["obsidian"],
});

function viewModule(extra = {}, globals = {}) {
  const module = { exports: {} };
  const sandbox = {
    module,
    exports: module.exports,
    console,
    Event,
    require: () =>
      obsidianStub({
        ItemView: class {},
        Notice: class {},
        Menu: class {},
        Platform: { isMobile: false },
        ...extra,
      }),
    ...globals,
  };
  vm.runInNewContext(viewBundle.outputFiles[0].text, sandbox);
  return { prototype: module.exports.MemoriaView.prototype, sandbox };
}

test("capture-phase keydown only intercepts while the main input has focus", async () => {
  const activeDocument = { activeElement: null };
  const { prototype } = viewModule({}, {
    activeDocument,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  });

  const registered = [];
  const inputEl = { value: "" };
  let submits = 0;
  const view = Object.create(prototype);
  Object.assign(view, {
    contentEl: {
      closest: () => null,
      addClass() {},
      removeClass() {},
      hasClass: () => false,
      ownerDocument: { defaultView: null },
    },
    inputEl,
    settings: { sendHotkey: "ctrl-enter" },
    store: {
      reloadAll: async () => {},
      onChange: () => () => {},
    },
    buildLayout() {},
    register() {},
    registerDomEvent(_target, type, callback, capture) {
      registered.push({ type, callback, capture });
    },
    syncSidebarLayout() {},
    loadDraft: () => "",
    autoResizeInput() {},
    syncInputCardContentState() {},
    renderAll() {},
    submitMemo() {
      submits++;
    },
    tagSuggest: null,
    quoteSuggest: null,
    wikiSuggest: null,
    writingEcho: null,
  });
  await prototype.onOpen.call(view);

  const capture = registered.find((entry) => entry.type === "keydown" && entry.capture === true);
  assert.ok(capture, "capture-phase keydown listener must be registered");

  const event = () => ({
    key: "Enter",
    ctrlKey: true,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() {},
  });

  // 追记框 / 搜索框 / 回顾输入框聚焦时：绝不拦截。
  for (const other of [
    { className: "memoria-inline-followup-input" },
    { className: "memoria-search" },
    { className: "memoria-review-reply" },
  ]) {
    activeDocument.activeElement = other;
    capture.callback(event());
  }
  assert.equal(submits, 0);

  activeDocument.activeElement = inputEl;
  capture.callback(event());
  assert.equal(submits, 1);
});

function fakeTextarea(value = "") {
  return {
    value,
    isConnected: true,
    selectionStart: value.length,
    selectionEnd: value.length,
    focus() {},
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
    setRangeText(text, start, end) {
      this.value = this.value.slice(0, start) + text + this.value.slice(end);
      this.selectionStart = this.selectionEnd = start + text.length;
    },
    dispatchEvent() {},
  };
}

function urlTitleView(prototype, inputEl, overrides = {}) {
  return Object.assign(Object.create(prototype), {
    inputEl,
    inputSessionId: 1,
    inputComposing: false,
    pendingUrlTitleUpdate: null,
    editingMemo: null,
    autoResizeInput() {},
    syncInputCardContentState() {},
    saveDraft() {},
    ...overrides,
  });
}

test("fetched URL titles only replace a bare URL and never truncate a longer one", () => {
  const { prototype } = viewModule({}, {
    activeDocument: { execCommand: () => false, activeElement: null },
  });
  const url = "https://example.com";
  const meta = { sessionId: 1, editingFile: undefined, insertedAt: 0 };

  const longer = fakeTextarea(`${url}/article/123`);
  prototype.applyFetchedUrlTitle.call(
    urlTitleView(prototype, longer),
    url,
    "Example",
    meta
  );
  assert.equal(
    longer.value,
    `${url}/article/123`,
    "a longer URL starting with the same prefix stays untouched"
  );

  const wrapped = fakeTextarea(`[x](${url})`);
  prototype.applyFetchedUrlTitle.call(urlTitleView(prototype, wrapped), url, "Example", meta);
  assert.equal(wrapped.value, `[x](${url})`);

  const angled = fakeTextarea(`<${url}>`);
  prototype.applyFetchedUrlTitle.call(urlTitleView(prototype, angled), url, "Example", meta);
  assert.equal(angled.value, `<${url}>`);

  const bare = fakeTextarea(url);
  prototype.applyFetchedUrlTitle.call(urlTitleView(prototype, bare), url, "Example", meta);
  assert.equal(bare.value, "[Example](https://example.com)");

  // 多个裸命中时取离插入点最近的那个。
  const twice = fakeTextarea(`${url} ${url}`);
  prototype.applyFetchedUrlTitle.call(
    urlTitleView(prototype, twice),
    url,
    "Example",
    { sessionId: 1, editingFile: undefined, insertedAt: twice.value.length }
  );
  assert.equal(twice.value, `${url} [Example](https://example.com)`);
});

test("a fetched URL title is dropped once the session or the edited memo changed", () => {
  const { prototype } = viewModule({}, {
    activeDocument: { execCommand: () => false, activeElement: null },
  });
  const url = "https://example.com";

  const stale = fakeTextarea(url);
  prototype.applyFetchedUrlTitle.call(
    urlTitleView(prototype, stale, { inputSessionId: 2 }),
    url,
    "Example",
    { sessionId: 1, editingFile: undefined, insertedAt: 0 }
  );
  assert.equal(stale.value, url, "a stale session must abort");

  const editing = fakeTextarea(url);
  prototype.applyFetchedUrlTitle.call(
    urlTitleView(prototype, editing, { editingMemo: { file: "Mote/2026/a.md" } }),
    url,
    "Example",
    { sessionId: 1, editingFile: undefined, insertedAt: 0 }
  );
  assert.equal(editing.value, url, "switching the edited memo must abort");

  const detached = fakeTextarea(url);
  detached.isConnected = false;
  prototype.applyFetchedUrlTitle.call(
    urlTitleView(prototype, detached),
    url,
    "Example",
    { sessionId: 1, editingFile: undefined, insertedAt: 0 }
  );
  assert.equal(detached.value, url, "a detached input must abort");

  const empty = fakeTextarea(url);
  prototype.applyFetchedUrlTitle.call(
    urlTitleView(prototype, empty),
    url,
    null,
    { sessionId: 1, editingFile: undefined, insertedAt: 0 }
  );
  assert.equal(empty.value, url, "a missing title must abort");
});

test("a URL title update queued while composing runs after compositionend", () => {
  const { prototype } = viewModule({}, {
    activeDocument: { execCommand: () => false, activeElement: null },
  });
  const el = fakeTextarea("https://example.com");
  const view = urlTitleView(prototype, el, { inputComposing: true });
  const meta = { sessionId: 1, editingFile: undefined, insertedAt: 0 };

  prototype.applyFetchedUrlTitle.call(view, "https://example.com", "Example", meta);
  assert.equal(el.value, "https://example.com", "nothing is rewritten mid-composition");
  assert.equal(typeof view.pendingUrlTitleUpdate, "function");

  // 排队期间会话变了：冲掉的时候必须重新校验并作废。
  view.inputComposing = false;
  view.inputSessionId = 5;
  view.pendingUrlTitleUpdate();
  assert.equal(el.value, "https://example.com");

  view.inputSessionId = 1;
  view.pendingUrlTitleUpdate = null;
  view.inputComposing = true;
  prototype.applyFetchedUrlTitle.call(view, "https://example.com", "Example", meta);
  view.inputComposing = false;
  view.pendingUrlTitleUpdate();
  assert.equal(el.value, "[Example](https://example.com)");
});

/* ---------------------------- confirmAsync ------------------------- */

function fakeElement(tag) {
  const el = {
    tag,
    cls: "",
    text: "",
    attrs: {},
    children: [],
    handlers: {},
    removed: false,
    focused: false,
    addEventListener(type, callback) {
      (el.handlers[type] ??= []).push(callback);
    },
    removeEventListener() {},
    remove() {
      el.removed = true;
    },
    focus() {
      el.focused = true;
    },
    createDiv(options = {}) {
      return el.createEl("div", options);
    },
    createSpan(options = {}) {
      return el.createEl("span", options);
    },
    createEl(tagName, options = {}) {
      const child = fakeElement(tagName);
      child.cls = options.cls ?? "";
      child.text = options.text ?? "";
      child.attrs = options.attr ?? {};
      el.children.push(child);
      return child;
    },
  };
  return el;
}

function confirmFixture(options) {
  const body = fakeElement("body");
  const docListeners = [];
  const activeDocument = {
    body,
    addEventListener(type, callback) {
      docListeners.push({ type, callback });
    },
    removeEventListener() {},
  };
  const { prototype } = viewModule({}, {
    activeDocument,
    window: {
      setTimeout: (callback) => {
        callback();
        return 0;
      },
    },
  });
  const view = Object.create(prototype);
  view.register = () => {};
  const pending = prototype.confirmAsync.call(view, "确定删除？", options);
  const backdrop = body.children.at(-1);
  const box = backdrop.children[0];
  const btns = box.children.find((child) => child.cls === "memoria-modal-btns");
  const [cancel, ok] = btns.children;
  const onKey = docListeners.find((entry) => entry.type === "keydown").callback;
  return { pending, backdrop, cancel, ok, onKey };
}

test("confirmAsync honours a custom confirm label and button style", async () => {
  const custom = confirmFixture({ confirmText: "确认合并", warning: false });
  assert.equal(custom.ok.text, "确认合并");
  assert.equal(custom.ok.cls, "mod-cta");
  custom.onKey({ key: "Escape", preventDefault() {} });
  assert.equal(await custom.pending, false);

  const destructive = confirmFixture();
  assert.equal(destructive.ok.cls, "mod-warning");
  assert.notEqual(destructive.ok.text, "");
  destructive.onKey({ key: "Escape", preventDefault() {} });
  assert.equal(await destructive.pending, false);
});

test("confirmAsync focuses cancel and never confirms on an unfocused Enter", async () => {
  const f = confirmFixture({ confirmText: "确认删除", warning: true });
  assert.equal(f.cancel.focused, true, "cancel must own the initial focus");
  assert.equal(f.ok.focused, false);

  f.onKey({ key: "Enter", preventDefault() {} });
  assert.equal(f.backdrop.removed, false, "Enter must not confirm a destructive modal");

  f.onKey({ key: "Escape", preventDefault() {} });
  assert.equal(f.backdrop.removed, true);
  assert.equal(await f.pending, false);
});
