import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

// ================= view.ts bundle =================

const viewBundle = await build({
  entryPoints: ["src/view.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["obsidian"],
});

/**
 * 同一个 view.ts，但把 daily-review 换成只记录依赖的桩：
 * openDailyReview 的 onClose 契约不必真的把整个回顾弹窗渲染出来。
 */
const reviewModalDeps = [];
const viewBundleWithReviewStub = await build({
  entryPoints: ["src/view.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["obsidian"],
  plugins: [
    {
      name: "stub-daily-review",
      setup(build) {
        build.onResolve({ filter: /^\.\/daily-review$/ }, (args) => {
          const importer = args.importer.replaceAll("\\", "/");
          if (!importer.endsWith("/src/view.ts")) return null;
          return { path: args.path, namespace: "review-stub" };
        });
        build.onLoad({ filter: /.*/, namespace: "review-stub" }, () => ({
          contents: `export function openDailyReviewModal(deps) { globalThis.__moteReviewDeps.push(deps); return { close() {} }; }
            export function readDailyDeck() { return null; }
            export function getTotalRemainingReviewCount() { return 0; }`,
        }));
      },
    },
  ],
});

/** 沙箱里的 setTimeout 全部排队，由测试手动冲刷 —— 语义 debounce 不必真的等 500ms。 */
function makeTimers() {
  let nextId = 1;
  const pending = new Map();
  const cleared = [];
  return {
    window: {
      setTimeout(callback) {
        const id = nextId++;
        pending.set(id, callback);
        return id;
      },
      clearTimeout(id) {
        if (pending.delete(id)) cleared.push(id);
      },
    },
    get pending() {
      return [...pending.values()];
    },
    get cleared() {
      return cleared;
    },
    flush() {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback();
    },
  };
}

function loadView(bundle = viewBundle) {
  const module = { exports: {} };
  const timers = makeTimers();
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require: () =>
      obsidianStub({
        ItemView: class {},
        Notice: class {},
        Platform: { isMobile: false },
        setIcon: () => {},
      }),
    console: { error: () => {}, warn: () => {}, log: () => {} },
    window: timers.window,
    activeDocument: { createElement: () => null, body: null },
    globalThis: { __moteReviewDeps: reviewModalDeps },
    Event,
  });
  return { proto: module.exports.MemoriaView.prototype, timers };
}

// ================= Minimal Obsidian-flavoured DOM =================

class Element {
  constructor(tag = "div") {
    this.tag = tag;
    this.classes = new Set();
    this.attrs = {};
    this.children = [];
    this.parent = null;
    this.listeners = [];
    this.textContent = "";
    this.value = "";
    this.disabled = false;
    this.scrollHeight = 24;
    this.isConnected = true;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.styles = {};
    this.dataset = {};
  }
  get classList() {
    const set = this.classes;
    return {
      add: (cls) => set.add(cls),
      remove: (cls) => set.delete(cls),
      contains: (cls) => set.has(cls),
      toggle: (cls, force) => {
        const on = force === undefined ? !set.has(cls) : force;
        if (on) set.add(cls);
        else set.delete(cls);
        return on;
      },
    };
  }
  addClass(...names) {
    names.forEach((name) => this.classes.add(name));
  }
  removeClass(...names) {
    names.forEach((name) => this.classes.delete(name));
  }
  hasClass(name) {
    return this.classes.has(name);
  }
  setAttribute(key, value) {
    this.attrs[key] = value;
  }
  getAttribute(key) {
    return this.attrs[key];
  }
  setAttr(key, value) {
    this.attrs[key] = value;
  }
  addEventListener(name, callback) {
    this.listeners.push({ name, callback });
  }
  removeEventListener(name, callback) {
    this.listeners = this.listeners.filter(
      (entry) => entry.name !== name || entry.callback !== callback
    );
  }
  dispatch(name, event = {}) {
    for (const entry of [...this.listeners]) {
      if (entry.name === name) entry.callback(event);
    }
  }
  append(child) {
    if (child.parent) {
      child.parent.children = child.parent.children.filter((c) => c !== child);
    }
    child.parent = this;
    this.children.push(child);
    return child;
  }
  before(node) {
    const parent = this.parent;
    if (!parent) return;
    node.parent = parent;
    parent.children.splice(parent.children.indexOf(this), 0, node);
  }
  createChild(tag, options = {}) {
    const child = new Element(tag);
    if (options.cls) {
      options.cls
        .split(/\s+/)
        .filter(Boolean)
        .forEach((cls) => child.classes.add(cls));
    }
    if (options.text !== undefined) child.textContent = options.text;
    if (options.attr) Object.assign(child.attrs, options.attr);
    return this.append(child);
  }
  createDiv(options) {
    return this.createChild("div", options);
  }
  createSpan(options) {
    return this.createChild("span", options);
  }
  createEl(tag, options) {
    return this.createChild(tag, options);
  }
  setCssStyles(styles) {
    Object.assign(this.styles, styles);
  }
  focus() {
    this.focused = true;
  }
  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  remove() {
    this.isConnected = false;
    if (this.parent) {
      this.parent.children = this.parent.children.filter((c) => c !== this);
      this.parent = null;
    }
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector) {
    const wanted = selector.split(",").map((part) => part.trim());
    const hits = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (wanted.some((sel) => matches(child, sel))) hits.push(child);
        walk(child);
      }
    };
    walk(this);
    return hits;
  }
}

function matches(el, selector) {
  if (selector.startsWith(".")) return el.classes.has(selector.slice(1));
  return el.tag === selector;
}

// ================= Fixtures =================

// 模块跑在 vm 上下文里，数组 / 对象原型与测试文件不同源；先拍平成普通值再断言。
const plain = (value) => JSON.parse(JSON.stringify(value));

const memo = (file, content, date = "2026-10-20", time = "09:00") => ({
  file,
  content,
  tags: [],
  date,
  time,
  datetime: new Date(`${date}T${time}:00`),
  isPinned: false,
  isStarred: false,
  hasImage: false,
  hasLink: false,
  hasOpenTask: false,
});

function searchView(memos, { semantic = false, vectors = new Map() } = {}) {
  const { proto, timers } = loadView();
  const view = Object.create(proto);
  const embedded = [];
  Object.assign(view, {
    settings: {
      enableSmartSearch: true,
      enableSmartReview: false,
      folder: "Mote",
      aiEnabled: semantic,
      aiConsent: semantic,
      aiEmbeddingModel: semantic ? "text-embedding-3-small" : "",
    },
    store: { getAll: () => memos, isLoaded: () => true },
    filter: { tag: null, year: null, date: null, keyword: "", preset: "all" },
    pageLimit: 50,
    searchSmartHits: [],
    searchExact: [],
    semanticScheduledFor: "",
    hybridSearch: null,
    renders: 0,
    renderList() {
      this.renders++;
    },
    getRelatedService: () => ({
      // 不给现成索引：runHybridSearch 会按候选集自己建一份。
      getLexicalIndex: () => undefined,
      getSemanticIndex: () => ({ vectors: () => vectors }),
      ensureSemanticLoaded: async () => {},
      embedDraft: async (text) => {
        embedded.push(text);
        return new Float32Array([1, 0]);
      },
    }),
  });
  return { view, timers, embedded };
}

// ================= Hybrid search wiring =================

test("the search box returns exact hits first and appends fuzzy hits after them", () => {
  const exact = memo("Mote/2026/a.md", "quantum studio notes");
  const fuzzy = memo("Mote/2026/b.md", "quantum mechanics recap");
  const unrelated = memo("Mote/2026/c.md", "grocery list");
  const { view } = searchView([exact, fuzzy, unrelated]);
  view.filter.keyword = "quantum studio";

  const memos = view.getFilteredMemos();

  assert.deepEqual(
    plain(memos.map((m) => m.file)),
    ["Mote/2026/a.md", "Mote/2026/b.md"]
  );
  assert.equal(view.searchExact.length, 1);
  assert.deepEqual(
    plain(view.searchSmartHits.map((hit) => [hit.memo.file, hit.kind])),
    [["Mote/2026/b.md", "lexical"]]
  );
});

test("an empty keyword leaves the list alone and schedules no semantic request", () => {
  const memos = [memo("Mote/2026/a.md", "quantum studio notes")];
  const { view, timers } = searchView(memos);

  assert.equal(view.getFilteredMemos().length, 1);
  assert.deepEqual(plain(view.searchSmartHits), []);
  assert.equal(timers.pending.length, 0);
});

test("semantic recall re-renders once and then shows up synchronously", async () => {
  const exact = memo("Mote/2026/a.md", "quantum studio notes");
  const lexical = memo("Mote/2026/b.md", "quantum mechanics recap");
  const semanticOnly = memo("Mote/2026/c.md", "totally different words");
  const vectors = new Map([
    ["Mote/2026/b.md", new Float32Array([1, 0])],
    ["Mote/2026/c.md", new Float32Array([0.9, 0.1])],
  ]);
  const { view, timers, embedded } = searchView([exact, lexical, semanticOnly], {
    semantic: true,
    vectors,
  });
  view.filter.keyword = "quantum studio";

  // 同步这一趟只有词法命中。
  view.getFilteredMemos();
  assert.deepEqual(
    plain(view.searchSmartHits.map((hit) => hit.kind)),
    ["lexical"]
  );
  assert.equal(view.renders, 0);
  assert.equal(timers.pending.length, 1, "语义召回已经排上 debounce");

  timers.flush();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(embedded, ["quantum studio"]);
  assert.equal(view.renders, 1, "语义结果回来后重绘一次");

  // 控制器缓存了查询向量：再算一次就能同步带上语义路。
  view.getFilteredMemos();
  const kinds = view.searchSmartHits.map((hit) => hit.kind).sort();
  assert.deepEqual(plain(kinds), ["hybrid", "semantic"]);
  assert.equal(view.renders, 1, "同一个关键词不会重复排语义请求");
});

test("a semantic result that arrives after the keyword changed is dropped", async () => {
  const memos = [memo("Mote/2026/a.md", "quantum studio notes")];
  const { view, timers } = searchView(memos, { semantic: true });
  view.filter.keyword = "quantum studio";
  view.getFilteredMemos();
  assert.equal(timers.pending.length, 1);

  view.filter.keyword = "something else";
  timers.flush();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(view.renders, 0);
});

test("clearing the keyword cancels the pending semantic request", () => {
  const memos = [memo("Mote/2026/a.md", "quantum studio notes")];
  const { view, timers } = searchView(memos, { semantic: true });
  view.filter.keyword = "quantum studio";
  view.getFilteredMemos();
  assert.equal(timers.pending.length, 1);

  view.filter.keyword = "";
  view.getFilteredMemos();

  assert.equal(timers.pending.length, 0, "挂起的向量请求已经作废");
  assert.equal(timers.cleared.length, 1);
});

test("turning smart search off keeps only exact hits", () => {
  const exact = memo("Mote/2026/a.md", "quantum studio notes");
  const fuzzy = memo("Mote/2026/b.md", "quantum mechanics recap");
  const { view } = searchView([exact, fuzzy]);
  view.settings.enableSmartSearch = false;
  view.filter.keyword = "quantum studio";

  assert.deepEqual(
    plain(view.getFilteredMemos().map((m) => m.file)),
    ["Mote/2026/a.md"]
  );
  assert.deepEqual(plain(view.searchSmartHits), []);
});

// ================= Inline card editing =================

function editView({ mounted }) {
  const { proto } = loadView();
  const view = Object.create(proto);
  const memo = {
    file: "Mote/2026/2026-10-20 09.00.md",
    content: "original body",
    date: "2026-10-20",
    time: "09:00",
    datetime: new Date("2026-10-20T09:00:00"),
    tags: [],
  };
  const card = mounted ? new Element("div") : null;
  if (card) {
    card.classes.add("memoria-card");
    card.dataset.memoKey = memo.file;
    card.dataset.file = memo.file;
  }
  const listEl = new Element("div");
  if (card) listEl.append(card);

  const saved = { draft: null };
  const app = {
    metadataCache: { on: () => ({}), offref: () => {} },
    vault: { on: () => ({}), offref: () => {} },
  };
  Object.assign(view, {
    app,
    settings: {
      folder: "Mote",
      sendHotkey: "ctrl-enter",
      autoFetchUrlTitle: true,
    },
    listEl,
    contentEl: new Element("div"),
    inputEl: Object.assign(new Element("textarea"), { value: "unsent draft" }),
    editDateTimeEl: new Element("input"),
    editBannerEl: null,
    inputSessionId: 0,
    pendingUrlTitleUpdate: null,
    editingMemo: null,
    inlineEditingFile: null,
    writingEcho: null,
    savedDraft: null,
    saveDraft(text) {
      this.savedDraft = text;
    },
    loadDraft() {
      return "unsent draft";
    },
    autoResizeInput() {},
    updateEditBanner() {},
    isFabMode: () => false,
    collectQuoteCandidates: async () => [],
    store: {
      saveImageAttachment: async () => "Mote/attachments/x.png",
      editMemo: async () => {},
      editMemoDateTime: async () => {},
    },
  });
  return { view, card, memo, saved };
}

test("double-clicking a mounted card edits it in place and leaves the composer alone", () => {
  const { view, card, memo } = editView({ mounted: true });

  view.enterEditMode(memo);

  assert.ok(card.hasClass("is-inline-editing"));
  const box = card.querySelector(".memoria-inline-edit");
  assert.ok(box, "编辑框直接挂在卡片上");
  assert.equal(
    box.querySelector(".memoria-inline-edit-input").value,
    "original body"
  );
  assert.equal(view.editingMemo, null, "顶部输入框没有进入编辑模式");
  assert.equal(view.inputEl.value, "unsent draft", "未发送草稿原样保留");
  assert.equal(view.savedDraft, null, "原地编辑不动草稿存储");
  assert.equal(view.inlineEditingFile, memo.file);
});

test("escalating to the top editor hands over the draft and the edited time", () => {
  const { view, card, memo } = editView({ mounted: true });
  view.enterEditMode(memo);

  const box = card.querySelector(".memoria-inline-edit");
  const input = box.querySelector(".memoria-inline-edit-input");
  input.value = "edited in place";
  const dateTime = box.querySelector(".memoria-inline-edit-datetime");
  dateTime.value = "2026-11-02T08:30";
  dateTime.dispatch("change");
  box.querySelector(".memoria-inline-edit-escalate").dispatch("click", {
    stopPropagation() {},
  });

  assert.equal(view.editingMemo, memo);
  assert.equal(view.inputEl.value, "edited in place");
  assert.equal(view.editDateTimeEl.value, "2026-11-02T08:30");
  assert.equal(card.hasClass("is-inline-editing"), false);
  assert.equal(view.inlineEditingFile, null);
});

test("a card that is not mounted falls back to the top composer with its draft preserved", () => {
  const { view, memo } = editView({ mounted: false });

  view.enterEditMode(memo);

  assert.equal(view.editingMemo, memo);
  assert.equal(view.inputEl.value, "original body");
  assert.equal(view.editDateTimeEl.value, "2026-10-20T09:00");
  assert.equal(view.savedDraft, "unsent draft", "进入编辑前先存下未发送草稿");
});

test("opening a second inline editor closes the first one", () => {
  const { view, card, memo } = editView({ mounted: true });
  const other = new Element("div");
  other.classes.add("memoria-card");
  other.dataset.memoKey = "Mote/2026/other.md";
  other.dataset.file = "Mote/2026/other.md";
  view.listEl.append(other);

  view.enterEditMode(memo);
  view.enterEditMode({
    ...memo,
    file: "Mote/2026/other.md",
    content: "second memo",
  });

  assert.equal(card.hasClass("is-inline-editing"), false);
  assert.equal(card.querySelector(".memoria-inline-edit"), null);
  assert.ok(other.hasClass("is-inline-editing"));
});

// ================= main.ts: quick capture + review sync =================

const quickCaptureCalls = [];
const quickCaptureClosed = { count: 0 };
const mainBundle = await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["obsidian"],
  plugins: [
    {
      name: "headless-ui",
      setup(build) {
        build.onResolve(
          {
            filter:
              /^\.\/(view|settings|stats|year-panorama|ai\/insight-view|quick-capture)$/,
          },
          (args) => {
            const importer = args.importer.replaceAll("\\", "/");
            if (!importer.endsWith("/src/main.ts")) return null;
            return { path: args.path, namespace: "ui-stub" };
          }
        );
        build.onLoad({ filter: /.*/, namespace: "ui-stub" }, (args) => ({
          contents:
            args.path === "./quick-capture"
              ? `export function openQuickCaptureModal(deps) { globalThis.__moteQuickCapture.push(deps); return { close() {}, focus() {} }; }
                 export function closeActiveQuickCaptureModal() { globalThis.__moteQuickCaptureClosed.count++; }`
              : "export class MemoriaView {} export class MemoriaSettingTab {} export class StatsView {} export class YearPanoramaView {} export class InsightView {}",
        }));
      },
    },
  ],
});

class TFile {
  constructor(path, content = "") {
    this.path = path;
    this.name = path.split("/").at(-1);
    this.extension = this.name.split(".").at(-1);
    this.content = content;
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const leafStub = { setViewState: async () => {}, view: null };

async function mainFixture({ mobile = false, files = [] } = {}) {
  const events = new Map();
  const layoutCallbacks = [];
  const byPath = new Map(files.map((f) => [f.path, f]));
  const reads = [];
  const errors = [];
  const added = [];
  let scans = 0;
  class Plugin {
    constructor(app) {
      this.app = app;
    }
    async loadData() {
      return { language: "en-US" };
    }
    registerView() {}
    addRibbonIcon() {}
    addCommand() {}
    registerObsidianProtocolHandler() {}
    registerEvent() {}
    addSettingTab() {}
  }
  const app = {
    vault: {
      on(name, callback) {
        events.set(name, callback);
      },
      getMarkdownFiles() {
        scans++;
        return [...byPath.values()].filter(
          (f) => f.extension.toLowerCase() === "md"
        );
      },
      getAbstractFileByPath(path) {
        return byPath.get(path);
      },
      async read(file) {
        reads.push(file.path);
        return file.content;
      },
      async modify() {},
      async create() {},
    },
    workspace: {
      layoutReady: false,
      onLayoutReady(callback) {
        layoutCallbacks.push(callback);
      },
      getLeavesOfType: () => [],
      revealLeaf: async () => {},
      iterateRootLeaves: () => {},
      getLeaf: () => leafStub,
      createLeafInParent: () => leafStub,
      getLeftLeaf: () => leafStub,
      getRightLeaf: () => leafStub,
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(mainBundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    console: { error: (...args) => errors.push(args) },
    require: () => ({
      Plugin,
      TFile,
      normalizePath: (p) => p.replace(/\/+$/, ""),
      Platform: { isMobile: mobile },
    }),
    globalThis: {
      __moteQuickCapture: quickCaptureCalls,
      __moteQuickCaptureClosed: quickCaptureClosed,
    },
  });
  const plugin = new module.exports.default(app);
  await plugin.onload();
  // 速记弹窗只需要证明 onSubmit 落到了存储上；真写盘要一整套 vault，这里换成记录器。
  plugin.store.addMemo = async (text) => {
    added.push(text);
  };
  let notifications = 0;
  plugin.store.onChange(() => notifications++);
  return {
    plugin,
    app,
    reads,
    errors,
    added,
    get scans() {
      return scans;
    },
    get notifications() {
      return notifications;
    },
    async finishStartup() {
      app.workspace.layoutReady = true;
      layoutCallbacks.splice(0).forEach((callback) => callback());
      await flush();
      await flush();
    },
  };
}

test("desktop quick capture opens the full composer modal with the plugin's wiring", async () => {
  quickCaptureCalls.length = 0;
  const f = await mainFixture();

  await f.plugin.quickCapture();

  assert.equal(quickCaptureCalls.length, 1);
  const deps = quickCaptureCalls[0];
  assert.equal(deps.memoFolder, "Mote");
  assert.equal(deps.sendHotkey, "ctrl-enter");
  assert.equal(deps.locale, "en-US");
  assert.ok(Array.isArray(deps.templates));
  assert.equal(typeof deps.onUploadImage, "function");
  assert.equal(typeof deps.collectQuoteCandidates, "function");
  assert.equal(typeof deps.loadDraft, "function");
  assert.equal(typeof deps.saveDraft, "function");
  assert.ok(deps.echoDeps, "写作回响默认开启");
  assert.equal(typeof deps.echoDeps.getLexicalIndex, "function");

  await deps.onSubmit("captured from the modal");
  assert.deepEqual(f.added, ["captured from the modal"]);
});

test("mobile quick capture still delegates to the FAB input instead of the modal", async () => {
  quickCaptureCalls.length = 0;
  const f = await mainFixture({ mobile: true });

  await f.plugin.quickCapture();

  assert.equal(quickCaptureCalls.length, 0);
});

test("unloading closes any open quick capture modal and flushes review state", async () => {
  quickCaptureClosed.count = 0;
  const f = await mainFixture();
  f.plugin.onunload();
  assert.equal(quickCaptureClosed.count, 1);
});

test("headless startup stays quiet: one scan, no extra reads, one notification", async () => {
  const file = new TFile("Mote/2026/2026-10-20 09.30.md", "hello\n");
  const f = await mainFixture({ files: [file] });

  await f.finishStartup();

  assert.equal(f.scans, 1);
  assert.deepEqual(f.reads, ["Mote/2026/2026-10-20 09.30.md"]);
  assert.equal(f.notifications, 1);
  assert.deepEqual(f.errors, []);
  assert.ok(f.plugin.reviewSync, "reviewSync 在 onload 里就建好了");
});

// ================= Daily review entry & status bar regressions =================

test("the done checkmark comes from the synced deck when localStorage has none", () => {
  const { proto } = loadView();
  const view = Object.create(proto);
  const todayStr = new Date().toLocaleDateString("en-CA");
  const old = {
    file: "Mote/2020/2020-01-01 10.00.md",
    content: "an old note",
    tags: [],
    date: "2020-01-01",
    time: "10:00",
    datetime: new Date("2020-01-01T10:00:00"),
    isPinned: false,
    isStarred: false,
    hasImage: false,
    hasLink: false,
    hasOpenTask: false,
  };
  // 别的设备今天已经把这副牌翻完了：进度只在 _review-state.json 里。
  const syncedDeck = {
    date: todayStr,
    files: [old.file],
    reviewedFiles: [old.file],
  };
  const reviewSync = {
    asReviewStorage: () => ({
      getItem: () => JSON.stringify(syncedDeck),
      setItem: () => {},
    }),
  };
  Object.assign(view, {
    app: { vault: { getName: () => "TestVault" } },
    settings: {
      enableSmartReview: false,
      dailyReview: {
        enabled: true,
        count: 1,
        minAgeDays: 14,
        includeTags: [],
        excludeTags: [],
        archivedFiles: [],
      },
    },
    store: { isLoaded: () => true, getAll: () => [old] },
    plugin: { reviewSync },
  });

  const parent = new Element("div");
  view.renderDailyReviewEntry(parent, [old]);

  const btn = parent.querySelector(".memoria-daily-review-entry");
  assert.ok(btn, "入口渲染出来了");
  assert.equal(
    btn.querySelector(".memoria-daily-review-entry-count"),
    null,
    "今天没有剩余卡片"
  );
  assert.ok(
    btn.querySelector(".memoria-daily-review-entry-done"),
    "同步过来的完成态要显示对勾"
  );
});

test("closing the review modal refreshes the desktop status bar count", () => {
  reviewModalDeps.length = 0;
  const { proto } = loadView(viewBundleWithReviewStub);
  const view = Object.create(proto);
  const calls = { sidebar: 0, statusBar: 0 };
  const reviewSync = { marker: "sync-store" };
  Object.assign(view, {
    app: { vault: { getName: () => "TestVault" } },
    store: { onChange: () => () => {} },
    settings: { sendHotkey: "ctrl-enter" },
    plugin: {
      saveSettings: async () => {},
      reviewSync,
      refreshReviewStatusBar() {
        calls.statusBar++;
      },
    },
    renderSidebar() {
      calls.sidebar++;
    },
    trackModalCloser() {},
  });

  view.openDailyReview();

  assert.equal(reviewModalDeps.length, 1);
  const deps = reviewModalDeps[0];
  assert.equal(deps.syncStore, reviewSync, "同步仓库传给了弹窗");

  // 弹窗里翻卡只写牌组、不发 store 变化事件。
  deps.onClose();

  assert.equal(calls.sidebar, 1);
  assert.equal(calls.statusBar, 1, "状态栏计数跟着弹窗关闭刷新");
});
