import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

// ================= 假 DOM =================
// quick-capture 依赖 capture/bubble 的真实传播顺序（联想浮层在 capture 阶段吃掉
// Enter / Esc，弹窗自己的发送键判定必须排在那之前），所以这里实现一个够用的
// 事件传播模型，而不是简单地"按注册顺序全跑一遍"。

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.target = null;
    this.currentTarget = null;
    this.defaultPrevented = false;
    this._stopProp = false;
    this._stopImmediate = false;
    Object.assign(this, init);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this._stopProp = true;
  }
  stopImmediatePropagation() {
    this._stopProp = true;
    this._stopImmediate = true;
  }
}

class FakeElement {
  constructor(doc, tag = "div") {
    this.ownerDocument = doc;
    this.tag = tag;
    this.tagName = tag.toUpperCase();
    this.parentNode = null;
    this.children = [];
    this.classList = new Set();
    this.attrs = new Map();
    this.listeners = [];
    this.textContent = "";
    this.isConnected = true;
    this.disabled = false;
    this.multiple = false;
    this.tabIndex = 0;
    this.files = [];
    this.value = "";
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.scrollHeight = 40;
    this.clientWidth = 480;
    this.scrollLeft = 0;
    this.scrollTop = 0;
    this.offsetWidth = 220;
    this.offsetHeight = 120;
    this.style = {
      setProperty(key, value) {
        this[key] = value;
      },
    };
  }

  get className() {
    return [...this.classList].join(" ");
  }
  set className(value) {
    this.classList = new Set(String(value).split(/\s+/).filter(Boolean));
  }
  get _value() {
    return this.value;
  }

  // ---- Obsidian DOM helper ----
  addClass(cls) {
    for (const name of String(cls).split(/\s+/).filter(Boolean)) {
      this.classList.add(name);
    }
    return this;
  }
  removeClass(cls) {
    for (const name of String(cls).split(/\s+/).filter(Boolean)) {
      this.classList.delete(name);
    }
    return this;
  }
  hasClass(cls) {
    return this.classList.has(cls);
  }
  toggleClass(cls, on) {
    if (on === undefined) {
      if (this.classList.has(cls)) this.classList.delete(cls);
      else this.classList.add(cls);
      return;
    }
    if (on) this.classList.add(cls);
    else this.classList.delete(cls);
  }
  setAttr(key, value) {
    this.attrs.set(key, String(value));
  }
  setAttribute(key, value) {
    this.setAttr(key, value);
  }
  getAttribute(key) {
    return this.attrs.has(key) ? this.attrs.get(key) : null;
  }
  setCssStyles(styles) {
    Object.assign(this.style, styles);
  }
  setCssProps(props) {
    for (const [key, value] of Object.entries(props)) {
      this.style.setProperty(key, value);
    }
  }
  setText(text) {
    this.textContent = String(text);
  }
  empty() {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
  }

  _createChild(tag, options = {}) {
    const child = new FakeElement(this.ownerDocument, tag);
    if (options.cls) child.addClass(options.cls);
    if (typeof options.text === "string") child.textContent = options.text;
    if (options.attr) {
      for (const [key, value] of Object.entries(options.attr)) {
        child.setAttr(key, value);
      }
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  createDiv(options) {
    return this._createChild("div", options);
  }
  createSpan(options) {
    return this._createChild("span", options);
  }
  createEl(tag, options) {
    return this._createChild(tag, options);
  }
  appendChild(child) {
    child.parentNode = this;
    child.isConnected = true;
    this.children.push(child);
    return child;
  }
  remove() {
    if (this.parentNode) {
      const at = this.parentNode.children.indexOf(this);
      if (at >= 0) this.parentNode.children.splice(at, 1);
      this.parentNode = null;
    }
    this.isConnected = false;
  }
  contains(node) {
    for (let cur = node; cur; cur = cur.parentNode) {
      if (cur === this) return true;
    }
    return false;
  }

  // ---- 事件 ----
  addEventListener(type, handler, options) {
    const capture =
      typeof options === "boolean" ? options : Boolean(options?.capture);
    this.listeners.push({ type, handler, capture });
  }
  removeEventListener(type, handler, options) {
    const capture =
      typeof options === "boolean" ? options : Boolean(options?.capture);
    const at = this.listeners.findIndex(
      (entry) =>
        entry.type === type && entry.handler === handler && entry.capture === capture
    );
    if (at >= 0) this.listeners.splice(at, 1);
  }
  _listenersFor(type, capture) {
    return this.listeners.filter(
      (entry) => entry.type === type && entry.capture === capture
    );
  }
  listenerCount(type) {
    return this.listeners.filter((entry) => entry.type === type).length;
  }
  dispatchEvent(event) {
    this.ownerDocument._dispatch(this, event);
    return !event.defaultPrevented;
  }
  /** 测试用：直接往这个节点派发一个事件。 */
  fire(type, init = {}) {
    const event = new FakeEvent(type, init);
    this.dispatchEvent(event);
    return event;
  }

  // ---- 选择器 ----
  matches(selector) {
    let rest = selector.trim();
    const tagMatch = /^[a-zA-Z][\w-]*/.exec(rest);
    if (tagMatch) {
      if (this.tag.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    const tokenRe = /\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
    let token;
    while ((token = tokenRe.exec(rest))) {
      if (token[1]) {
        if (!this.classList.has(token[1])) return false;
      } else {
        const value = this.attrs.get(token[2]);
        if (value === undefined) return false;
        if (token[3] !== undefined && value !== token[3]) return false;
      }
    }
    return true;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  // ---- 布局 / 表单 ----
  getBoundingClientRect() {
    return { left: 40, top: 120, right: 520, bottom: 160, width: 480, height: 40 };
  }
  scrollIntoView() {}
  focus() {
    this.ownerDocument.activeElement = this;
    this.focusCount = (this.focusCount ?? 0) + 1;
  }
  click() {
    this.fire("click");
  }
  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  setRangeText(text, start, end) {
    this._replaceRange(start, end, text);
    this.fire("input");
  }
  _replaceRange(start, end, text) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    this.selectionStart = this.selectionEnd = start + text.length;
  }
}

class FakeDocument {
  constructor() {
    this.listeners = [];
    this.activeElement = null;
    this.documentElement = new FakeElement(this, "html");
    this.body = new FakeElement(this, "body");
    this.body.parentNode = this;
    this.execCommand = (command, _ui, text) => {
      const el = this.activeElement;
      if (!el || command !== "insertText" || typeof el._replaceRange !== "function") {
        return false;
      }
      el._replaceRange(el.selectionStart, el.selectionEnd, text);
      el.fire("input");
      return true;
    };
  }
  createElement(tag) {
    return new FakeElement(this, tag);
  }
  addEventListener(type, handler, options) {
    const capture =
      typeof options === "boolean" ? options : Boolean(options?.capture);
    this.listeners.push({ type, handler, capture });
  }
  removeEventListener(type, handler, options) {
    const capture =
      typeof options === "boolean" ? options : Boolean(options?.capture);
    const at = this.listeners.findIndex(
      (entry) =>
        entry.type === type && entry.handler === handler && entry.capture === capture
    );
    if (at >= 0) this.listeners.splice(at, 1);
  }
  _listenersFor(type, capture) {
    return this.listeners.filter(
      (entry) => entry.type === type && entry.capture === capture
    );
  }
  listenerCount(type) {
    return this.listeners.filter((entry) => entry.type === type).length;
  }
  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector);
  }
  querySelector(selector) {
    return this.body.querySelector(selector);
  }
  _dispatch(target, event) {
    if (!event.target) event.target = target;
    const path = [];
    for (let node = target; node; node = node.parentNode) path.push(node);
    const ancestors = path.slice(1).reverse(); // root → parent

    const invoke = (node, capture) => {
      for (const entry of node._listenersFor(event.type, capture)) {
        event.currentTarget = node;
        entry.handler.call(node, event);
        if (event._stopImmediate) return;
      }
    };

    for (const node of ancestors) {
      invoke(node, true);
      if (event._stopProp || event._stopImmediate) return;
    }
    invoke(target, true);
    if (event._stopImmediate) return;
    invoke(target, false);
    if (event._stopProp || event._stopImmediate) return;
    for (const node of path.slice(1)) {
      invoke(node, false);
      if (event._stopProp || event._stopImmediate) return;
    }
  }
}

function createTimers() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    setTimeout(callback, delay = 0) {
      const id = ++nextId;
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) return;
        timers.delete(due[0]);
        due[1].callback();
      }
    },
  };
}

function createWindow(timers) {
  return {
    innerWidth: 1200,
    innerHeight: 800,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle() {
      return {
        paddingLeft: "8px",
        paddingRight: "8px",
        getPropertyValue: () => "",
      };
    },
  };
}

class TFile {
  constructor(path) {
    this.path = path;
    this.basename = path.split("/").at(-1).replace(/\.md$/, "");
    this.stat = { mtime: 0 };
  }
}

// ================= 打包 =================

const quickCaptureBundle = await build({
  entryPoints: ["src/quick-capture.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["obsidian"],
});
const relatedBundle = await build({
  entryPoints: ["src/ai/related.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["obsidian"],
});

function runBundle(text, sandbox) {
  const module = { exports: {} };
  vm.runInNewContext(text, {
    module,
    exports: module.exports,
    require: () => obsidianStub(sandbox.obsidian),
    console,
    ...sandbox.globals,
  });
  return module.exports;
}

const related = runBundle(relatedBundle.outputFiles[0].text, {
  obsidian: {},
  globals: {},
});

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve));
};

// ================= fixture =================

function fixture(options = {}) {
  const doc = new FakeDocument();
  const timers = createTimers();
  const win = createWindow(timers);
  doc.defaultView = win;

  const notices = [];
  const submitted = [];
  const uploaded = [];
  const savedDrafts = [];
  const revealed = [];
  let draft = options.draft ?? "";
  let lexicalCalls = 0;

  const files = (options.files ?? []).map((path) => new TFile(path));
  const app = {
    metadataCache: {
      on: () => ({ id: "changed" }),
      offref: () => {},
      getFileCache: () => options.fileCache ?? null,
      fileToLinktext: (file) => file.path,
    },
    vault: {
      getMarkdownFiles: () => files,
      on: () => ({ id: "vault" }),
      offref: () => {},
      getAbstractFileByPath: (path) => files.find((file) => file.path === path) ?? null,
    },
  };

  const mod = runBundle(quickCaptureBundle.outputFiles[0].text, {
    obsidian: {
      Notice: class {
        constructor(message) {
          notices.push(message);
        }
      },
      setIcon() {},
      getAllTags: (meta) => meta?.tags ?? [],
      TFile,
      requestUrl:
        options.requestUrl ??
        (async () => ({
          status: 200,
          headers: { "content-type": "text/html" },
          text: "<html><head><title>Example</title></head></html>",
        })),
    },
    globals: {
      activeDocument: doc,
      window: win,
      Event: FakeEvent,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    },
  });

  const deps = {
    app,
    memoFolder: "Mote",
    sendHotkey: options.sendHotkey ?? "ctrl-enter",
    locale: "zh-CN",
    templates: options.templates ?? [
      { id: "spark", name: "灵感速记", body: "💡 {{cursor}}\n\n背景：\n#灵感" },
    ],
    autoFetchUrlTitle: options.autoFetchUrlTitle ?? true,
    onSubmit: async (content) => {
      submitted.push(content);
      if (options.failSubmit) throw new Error("boom");
    },
    onUploadImage: options.noUploadImage
      ? undefined
      : async (file) => {
          uploaded.push(file);
          return options.imagePath ?? "Mote/img/a.png";
        },
    collectQuoteCandidates: options.quotes ? async () => options.quotes : undefined,
    echoDeps: options.echoDeps
      ? {
          isEnabled: () => true,
          getLexicalIndex: () => {
            lexicalCalls++;
            return related.buildLexicalIndex([]);
          },
          getVectors: () => undefined,
        }
      : undefined,
    onRevealMemo: (file) => revealed.push(file),
    loadDraft: () => draft,
    saveDraft: (value) => {
      savedDrafts.push(value);
      draft = value;
    },
    initialContent: options.initialContent,
  };

  const open = () => mod.openQuickCaptureModal(deps);
  const handle = open();
  const ta = doc.querySelector("textarea");
  const backdrop = doc.querySelector(".memoria-modal-backdrop");
  const box = doc.querySelector(".memoria-quick-capture-modal");
  const tool = (label) =>
    doc.querySelector(`[aria-label="${label}"]`);
  const sendBtn = box.querySelector("button.mod-cta");
  const cancelBtn = [...box.querySelectorAll("button")].find(
    (btn) => btn.textContent === "取消"
  );

  return {
    mod,
    doc,
    win,
    timers,
    deps,
    handle,
    open,
    ta,
    backdrop,
    box,
    tool,
    sendBtn,
    cancelBtn,
    notices,
    submitted,
    uploaded,
    savedDrafts,
    revealed,
    getDraft: () => draft,
    getLexicalCalls: () => lexicalCalls,
    backdrops: () => doc.querySelectorAll(".memoria-modal-backdrop"),
  };
}

// ================= 测试 =================

test("opening twice focuses the existing textarea instead of stacking backdrops", () => {
  const f = fixture();
  assert.equal(f.backdrops().length, 1);
  const first = f.ta;
  first.focusCount = 0;

  const second = f.open();
  assert.equal(f.backdrops().length, 1, "不能再叠第二层蒙版");
  assert.equal(f.ta, first, "返回的还是同一个输入框");
  assert.ok(first.focusCount >= 1, "重复打开要把焦点交回输入框");

  second.focus();
  assert.equal(f.doc.activeElement, first);
});

test("a foreign backdrop is left alone and never gets a second layer", () => {
  const f = fixture();
  f.mod.closeActiveQuickCaptureModal();
  const foreign = f.doc.createElement("div");
  foreign.addClass("memoria-modal-backdrop");
  const foreignInput = foreign.createEl("textarea");
  f.doc.body.appendChild(foreign);

  const handle = f.open();
  assert.equal(f.backdrops().length, 1, "别人的弹窗还在，且只有一层");
  assert.equal(f.doc.activeElement, foreignInput);
  handle.close();
  assert.equal(f.backdrops().length, 1, "不能替别人关窗");
});

test("draft or initial content is restored and the caret lands at the end", () => {
  const withDraft = fixture({ draft: "上次没写完" });
  assert.equal(withDraft.ta.value, "上次没写完");
  assert.equal(withDraft.ta.selectionStart, withDraft.ta.value.length);

  const withInitial = fixture({ draft: "旧草稿", initialContent: "URI 带来的内容" });
  assert.equal(withInitial.ta.value, "URI 带来的内容");
});

test("ctrl-enter mode: only Ctrl/Cmd+Enter sends, bare Enter and Shift+Enter do not", async () => {
  const f = fixture({ sendHotkey: "ctrl-enter" });
  f.ta.value = "想法";
  f.ta.setSelectionRange(2, 2);

  const bare = f.ta.fire("keydown", { key: "Enter" });
  const shift = f.ta.fire("keydown", { key: "Enter", shiftKey: true });
  await flush();
  assert.equal(f.submitted.length, 0);
  assert.equal(bare.defaultPrevented, false, "纯 Enter 留给换行");
  assert.equal(shift.defaultPrevented, false);

  const mod = f.ta.fire("keydown", { key: "Enter", ctrlKey: true });
  await flush();
  assert.equal(mod.defaultPrevented, true);
  assert.deepEqual([...f.submitted], ["想法"]);
});

test("enter mode: bare Enter sends, Shift+Enter and Ctrl+Enter do not", async () => {
  const f = fixture({ sendHotkey: "enter" });
  f.ta.value = "想法";

  f.ta.fire("keydown", { key: "Enter", shiftKey: true });
  f.ta.fire("keydown", { key: "Enter", ctrlKey: true });
  await flush();
  assert.equal(f.submitted.length, 0);

  const bare = f.ta.fire("keydown", { key: "Enter" });
  await flush();
  assert.equal(bare.defaultPrevented, true);
  assert.deepEqual([...f.submitted], ["想法"]);
});

test("IME composition never submits or closes", async () => {
  const f = fixture({ sendHotkey: "enter" });
  f.ta.value = "拼音";

  f.ta.fire("keydown", { key: "Enter", isComposing: true });
  f.ta.fire("keydown", { key: "Enter", keyCode: 229 });
  f.ta.fire("keydown", { key: "Escape", isComposing: true });
  await flush();

  assert.equal(f.submitted.length, 0);
  assert.equal(f.backdrops().length, 1, "组字期间 Esc 也不能关窗");
});

test("Escape closes the modal and keeps the draft", () => {
  const f = fixture();
  f.ta.value = "还没写完";
  const event = f.ta.fire("keydown", { key: "Escape" });

  assert.equal(event.defaultPrevented, true);
  assert.equal(f.backdrops().length, 0);
  assert.deepEqual([...f.savedDrafts], ["还没写完"]);
});

test("backdrop closes only when both mousedown and mouseup land on the backdrop", () => {
  const f = fixture();

  // 从输入框里按下、拖到蒙版上松手：不算点击。
  f.ta.fire("mousedown");
  f.backdrop.fire("mouseup");
  assert.equal(f.backdrops().length, 1, "从输入框拖出来不能关窗");

  // 在蒙版上按下、拖回输入框松手：也不算。
  f.backdrop.fire("mousedown");
  f.ta.fire("mouseup");
  assert.equal(f.backdrops().length, 1, "拖进输入框松手不能关窗");
  assert.equal(f.doc.listenerCount("mouseup"), 0, "mouseup listener 不能残留");

  // 两端都在蒙版上：关。
  f.backdrop.fire("mousedown");
  f.backdrop.fire("mouseup");
  assert.equal(f.backdrops().length, 0);
});

test("a mousedown that never gets a mouseup leaves no listener behind", () => {
  const f = fixture();
  f.backdrop.fire("mousedown");
  f.backdrop.fire("mousedown"); // 第二个 mousedown 顶掉前一个 slot
  assert.equal(f.doc.listenerCount("mouseup"), 1, "单槽：只留一个 mouseup");

  f.mod.closeActiveQuickCaptureModal();
  assert.equal(f.doc.listenerCount("mouseup"), 0);
  assert.equal(f.backdrops().length, 0);
});

test("toolbar #, [[ and @ insert their trigger syntax at the caret", () => {
  const f = fixture({ quotes: [] });
  f.ta.value = "想法";
  f.ta.setSelectionRange(2, 2);

  f.tool("插入标签 (#)").click();
  assert.equal(f.ta.value, "想法#");

  f.ta.setSelectionRange(f.ta.value.length, f.ta.value.length);
  f.tool("插入双链 ([[)").click();
  assert.equal(f.ta.value, "想法#[[");

  f.ta.setSelectionRange(f.ta.value.length, f.ta.value.length);
  f.tool("引用笔记 (@)").click();
  assert.equal(f.ta.value, "想法#[[@");
});

test("a selected range is kept when a toolbar trigger is inserted in front of it", () => {
  const f = fixture();
  f.ta.value = "想法";
  f.ta.setSelectionRange(0, 2);
  f.tool("插入标签 (#)").click();
  assert.equal(f.ta.value, "#想法");
});

test("picking a template expands {{cursor}} and puts the caret where it stood", () => {
  const f = fixture({
    templates: [{ id: "t", name: "模板", body: "**{{date}}**\n- {{cursor}}\n#复盘" }],
  });
  f.ta.value = "前缀";
  f.ta.setSelectionRange(2, 2);

  f.tool("插入模板").click();
  const menu = f.doc.querySelector(".memoria-template-menu");
  assert.ok(menu, "模板浮层应该打开");
  menu.querySelector(".memoria-tag-suggest-item").click();

  assert.ok(f.ta.value.startsWith("前缀**"), f.ta.value);
  assert.ok(f.ta.value.endsWith("- \n#复盘"), f.ta.value);
  assert.ok(!f.ta.value.includes("{{cursor}}"));
  assert.match(
    f.ta.value.slice(0, f.ta.selectionStart),
    /^前缀\*\*\d{4}-\d{2}-\d{2}\*\*\n- $/,
    "光标落在 {{cursor}} 原位"
  );
  assert.equal(f.ta.value.slice(f.ta.selectionStart), "\n#复盘");
  assert.equal(f.doc.querySelector(".memoria-template-menu"), null, "选完就收起");
});

test("a WeRead / Kindle highlight pastes as a blockquote plus a reading tag", async () => {
  const f = fixture();
  const copied = [
    "《置身事内》",
    "◆ 原文",
    "政府投资的关键在于把有限的资源投到最需要的地方。",
    "2026-11-06 10:00",
  ].join("\n");

  const event = f.ta.fire("paste", {
    clipboardData: {
      items: [],
      getData: (type) => (type === "text/plain" ? copied : ""),
    },
  });
  await flush();

  assert.equal(event.defaultPrevented, true);
  assert.ok(f.ta.value.startsWith("> 政府投资的关键在于"), f.ta.value);
  assert.ok(f.ta.value.includes("#阅读/置身事内"), f.ta.value);
  assert.deepEqual([...f.notices], ["已整理成读书摘录"]);
});

test("pasting an image uploads it and inserts an embed", async () => {
  const f = fixture({ imagePath: "Mote/img/pasted.png" });
  const file = { name: "pasted.png", type: "image/png" };

  const event = f.ta.fire("paste", {
    clipboardData: {
      items: [{ kind: "file", type: "image/png", getAsFile: () => file }],
      getData: () => "",
    },
  });
  await flush();

  assert.equal(event.defaultPrevented, true);
  assert.equal(f.uploaded.length, 1);
  assert.equal(f.uploaded[0], file);
  assert.equal(f.ta.value, "![[Mote/img/pasted.png]]");
});

test("pasting several images uploads every one of them", async () => {
  const paths = ["Mote/img/a.png", "Mote/img/b.png"];
  let call = 0;
  const f = fixture();
  f.deps.onUploadImage = async (file) => {
    f.uploaded.push(file);
    return paths[call++];
  };
  const first = { name: "a.png", type: "image/png" };
  const second = { name: "b.png", type: "image/jpeg" };

  f.ta.fire("paste", {
    clipboardData: {
      items: [
        { kind: "file", type: "image/png", getAsFile: () => first },
        { kind: "string", type: "text/plain", getAsFile: () => null },
        { kind: "file", type: "image/jpeg", getAsFile: () => second },
      ],
      getData: () => "",
    },
  });
  await flush();

  assert.deepEqual([...f.uploaded], [first, second]);
  assert.equal(f.ta.value, "![[Mote/img/a.png]]![[Mote/img/b.png]]");
});

test("without an image uploader the button is gone and pasted images are not swallowed", async () => {
  const f = fixture({ noUploadImage: true });
  assert.equal(f.tool("插入图片"), null, "没接上传就不该摆图片按钮");
  assert.equal(f.doc.querySelector(".memoria-image-picker"), null);

  const event = f.ta.fire("paste", {
    clipboardData: {
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () => ({ name: "a.png", type: "image/png" }),
        },
      ],
      getData: () => "",
    },
  });
  await flush();

  assert.equal(event.defaultPrevented, false, "默认粘贴必须照常进行");
  assert.equal(f.ta.value, "");
  assert.equal(f.uploaded.length, 0);
});

test("without an image uploader dragging files is left to the default behaviour", () => {
  const f = fixture({ noUploadImage: true });
  const over = f.box.fire("dragover", {
    dataTransfer: { types: ["Files"], files: [] },
  });
  assert.equal(over.defaultPrevented, false);
  assert.equal(f.box.hasClass("is-drag-over"), false);

  const drop = f.box.fire("drop", {
    dataTransfer: {
      types: ["Files"],
      files: [{ name: "a.png", type: "image/png" }],
    },
  });
  assert.equal(drop.defaultPrevented, false);
  assert.equal(f.uploaded.length, 0);
});

test("dropping image files uploads them and marks the box while dragging", async () => {
  const f = fixture({ imagePath: "Mote/img/dropped.png" });
  const file = { name: "dropped.png", type: "image/png" };

  f.box.fire("dragover", { dataTransfer: { types: ["Files"], files: [] } });
  assert.equal(f.box.hasClass("is-drag-over"), true);
  f.box.fire("dragleave");
  assert.equal(f.box.hasClass("is-drag-over"), false);

  f.box.fire("dragover", { dataTransfer: { types: ["Files"], files: [] } });
  const drop = f.box.fire("drop", {
    dataTransfer: { types: ["Files"], files: [file, { name: "a.txt", type: "text/plain" }] },
  });
  await flush();

  assert.equal(drop.defaultPrevented, true);
  assert.equal(f.box.hasClass("is-drag-over"), false);
  assert.equal(f.uploaded.length, 1, "只上传图片");
  assert.equal(f.ta.value, "![[Mote/img/dropped.png]]");
});

test("a plain text drag is left to the textarea default behaviour", () => {
  const f = fixture();
  const over = f.box.fire("dragover", { dataTransfer: { types: ["text/plain"], files: [] } });
  assert.equal(over.defaultPrevented, false);
  assert.equal(f.box.hasClass("is-drag-over"), false);
});

test("a single bare URL pastes first, then becomes [title](url)", async () => {
  const f = fixture();
  const url = "https://example.com/post";

  f.ta.fire("paste", {
    clipboardData: { items: [], getData: () => url },
  });
  assert.equal(f.ta.value, url, "先原样粘上");

  await flush();
  assert.equal(f.ta.value, "[Example](https://example.com/post)");
});

test("a fetched URL title is dropped once the modal is closed", async () => {
  const f = fixture();
  f.ta.fire("paste", {
    clipboardData: { items: [], getData: () => "https://example.com/post" },
  });
  f.mod.closeActiveQuickCaptureModal();
  await flush();
  assert.equal(f.ta.value, "https://example.com/post");
});

test("a successful submit clears the draft, notices and closes", async () => {
  const f = fixture({ draft: "旧草稿" });
  f.ta.value = "  新的想法  ";

  f.sendBtn.click();
  await flush();

  assert.deepEqual([...f.submitted], ["新的想法"]);
  assert.deepEqual([...f.savedDrafts], [""]);
  assert.equal(f.getDraft(), "");
  assert.deepEqual([...f.notices], ["已记下"]);
  assert.equal(f.backdrops().length, 0);
});

test("a failed submit keeps the modal open, the text and the send button usable", async () => {
  const f = fixture({ failSubmit: true });
  f.ta.value = "别丢";

  f.sendBtn.click();
  await flush();

  assert.equal(f.backdrops().length, 1);
  assert.equal(f.ta.value, "别丢");
  assert.equal(f.sendBtn.disabled, false);
  assert.deepEqual([...f.notices], ["保存失败：boom"]);
});

test("an empty draft just closes without submitting", async () => {
  const f = fixture({ draft: "旧草稿" });
  f.ta.value = "   ";
  f.sendBtn.click();
  await flush();

  assert.equal(f.submitted.length, 0);
  assert.equal(f.backdrops().length, 0);
  assert.deepEqual([...f.savedDrafts], ["   "]);
});

test("Enter picks a suggest candidate instead of sending, Esc only closes the dropdown", async () => {
  const f = fixture({ sendHotkey: "enter", files: ["Notes/a.md"], fileCache: { tags: ["#随想"] } });
  f.ta.value = "#";
  f.ta.setSelectionRange(1, 1);
  f.ta.fire("input");
  assert.equal(f.doc.querySelectorAll(".memoria-tag-suggest").length, 1, "标签下拉应该弹出");

  f.ta.fire("keydown", { key: "Enter" });
  await flush();
  assert.equal(f.submitted.length, 0, "下拉开着时 Enter 不能发送");
  assert.equal(f.ta.value, "#随想 ");
  assert.equal(f.doc.querySelectorAll(".memoria-tag-suggest").length, 0);

  f.ta.value = "#";
  f.ta.setSelectionRange(1, 1);
  f.ta.fire("input");
  assert.equal(f.doc.querySelectorAll(".memoria-tag-suggest").length, 1);

  f.ta.fire("keydown", { key: "Escape" });
  await flush();
  assert.equal(f.doc.querySelectorAll(".memoria-tag-suggest").length, 0, "Esc 先收下拉");
  assert.equal(f.backdrops().length, 1, "弹窗不能跟着一起关");
});

test("Ctrl+Enter still sends while a suggest dropdown is open", async () => {
  const f = fixture({
    sendHotkey: "ctrl-enter",
    files: ["Notes/a.md"],
    fileCache: { tags: ["#随想"] },
  });
  f.ta.value = "#随";
  f.ta.setSelectionRange(2, 2);
  f.ta.fire("input");
  assert.equal(f.doc.querySelectorAll(".memoria-tag-suggest").length, 1);

  f.ta.fire("keydown", { key: "Enter", ctrlKey: true });
  await flush();
  assert.deepEqual([...f.submitted], ["#随"]);
});

test("closeActiveQuickCaptureModal destroys suggesters, the echo strip and the backdrop", () => {
  const f = fixture({
    files: ["Notes/a.md"],
    fileCache: { tags: ["#随想"] },
    echoDeps: {},
  });
  f.ta.value = "#";
  f.ta.setSelectionRange(1, 1);
  f.ta.fire("input");
  assert.equal(f.doc.querySelectorAll(".memoria-tag-suggest").length, 1);
  assert.ok(f.box.querySelector(".memoria-echo-strip"), "回响条应该挂在弹窗里");

  f.mod.closeActiveQuickCaptureModal();

  assert.equal(f.backdrops().length, 0);
  assert.equal(
    f.doc.querySelectorAll(".memoria-tag-suggest").length,
    0,
    "联想浮层必须一起收掉"
  );
  assert.equal(f.doc.listenerCount("mouseup"), 0);
});

test("a destroyed echo controller stops evaluating the draft", () => {
  const f = fixture({ echoDeps: {} });
  f.ta.value = "这周在读量子计算的书，叠加态和纠缠很有意思";
  f.ta.fire("input");
  f.timers.advance(700);
  assert.equal(f.getLexicalCalls(), 1, "停笔后应该评估一次");

  f.mod.closeActiveQuickCaptureModal();
  f.ta.fire("input");
  f.ta.fire("compositionend");
  f.timers.advance(700);
  assert.equal(f.getLexicalCalls(), 1, "销毁之后不能再评估");
});

test("a restored draft evaluates writing echoes without waiting for a keystroke", () => {
  const f = fixture({
    echoDeps: {},
    draft: "这周在读量子计算的书，叠加态和纠缠很有意思",
  });
  assert.equal(f.getLexicalCalls(), 0, "打开的瞬间还没评估");
  f.timers.advance(700);
  assert.equal(f.getLexicalCalls(), 1, "恢复的草稿要自己触发一次评估");
});

test("prefilled initial content evaluates writing echoes too", () => {
  const f = fixture({
    echoDeps: {},
    initialContent: "这周在读量子计算的书，叠加态和纠缠很有意思",
  });
  f.timers.advance(700);
  assert.equal(f.getLexicalCalls(), 1);
});

test("an empty draft does not schedule an echo evaluation", () => {
  const f = fixture({ echoDeps: {} });
  f.timers.advance(700);
  assert.equal(f.getLexicalCalls(), 0);
});
