import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

const icons = [];
const notices = [];
const logged = [];
let requestUrlImpl = async () => undefined;

const bundle = await build({
  entryPoints: ["src/inline-edit.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["obsidian"],
});

const mod = { exports: {} };
vm.runInNewContext(bundle.outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  require: () =>
    obsidianStub({
      setIcon: (el, name) => {
        icons.push(name);
        el.icon = name;
      },
      Notice: class {
        constructor(message) {
          notices.push(message);
        }
      },
      requestUrl: (...args) => requestUrlImpl(...args),
    }),
  console: { ...console, error: (...args) => logged.push(args) },
  setTimeout,
  clearTimeout,
  window: { setTimeout, clearTimeout },
  activeDocument: {
    // 让 replaceTextareaRange 走 setRangeText / value 兜底分支（mock 没有 setRangeText）
    execCommand: () => false,
  },
  Event,
});

const {
  openInlineEditor,
  closeInlineEditor,
  closeAllInlineEditors,
  isCardInlineEditing,
  formatDateTimeLocal,
  parseDateTimeLocal,
} = mod.exports;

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
  setAttribute(key, value) {
    this.attrs[key] = value;
  }
  getAttribute(key) {
    return this.attrs[key];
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
  dispatchEvent(event) {
    this.dispatch(event.type, event);
  }
  append(child) {
    if (child.parent) {
      child.parent.children = child.parent.children.filter((c) => c !== child);
    }
    child.parent = this;
    this.children.push(child);
    return child;
  }
  /** 把 node 挪到自己前面（镜像 ChildNode.before）。 */
  before(node) {
    const parent = this.parent;
    if (!parent) return;
    if (node.parent) {
      node.parent.children = node.parent.children.filter((c) => c !== node);
    }
    node.parent = parent;
    const index = parent.children.indexOf(this);
    parent.children.splice(index >= 0 ? index : parent.children.length, 0, node);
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

const find = (el, cls) => el.querySelector(`.${cls}`);

const event = (extra = {}) => ({
  prevented: false,
  stopped: false,
  preventDefault() {
    this.prevented = true;
  },
  stopPropagation() {
    this.stopped = true;
  },
  ...extra,
});

const flush = async (times = 6) => {
  for (let i = 0; i < times; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const app = {
  metadataCache: {
    on: () => ({ unref() {} }),
    offref() {},
    getFileCache: () => null,
    fileToLinktext: (file) => String(file),
  },
  vault: {
    on: () => ({ unref() {} }),
    offref() {},
    getMarkdownFiles: () => [],
    getAbstractFileByPath: () => null,
  },
};

const memo = (overrides = {}) => ({
  file: "Mote/2026/2026-04-25 12.43.md",
  date: "2026-04-25",
  time: "12:43",
  datetime: new Date(2026, 3, 25, 12, 43),
  content: "原始内容",
  tags: [],
  hasImage: false,
  hasLink: false,
  isPinned: false,
  isStarred: false,
  hasOpenTask: false,
  hasClosedTask: false,
  ...overrides,
});

const baseDeps = (overrides = {}) => ({
  app,
  memoFolder: "Mote",
  sendHotkey: "enter",
  onSave: async () => {},
  ...overrides,
});

function cardFixture() {
  const card = new Element("div");
  card.classes.add("memoria-card");
  return card;
}

function fixture(deps = {}, memoOverrides = {}) {
  icons.length = 0;
  notices.length = 0;
  logged.length = 0;
  const card = cardFixture();
  const saved = [];
  const states = [];
  const handle = openInlineEditor(card, memo(memoOverrides), {
    ...baseDeps(deps),
    onSave: async (content, dateTime) => {
      saved.push({ content, dateTime });
      await deps.onSave?.(content, dateTime);
    },
    onStateChange: (editing) => states.push(editing),
  });
  const box = card.querySelector(".memoria-inline-edit");
  return {
    card,
    box,
    handle,
    saved,
    states,
    textarea: find(box, "memoria-inline-edit-input"),
    saveBtn: find(box, "memoria-inline-edit-save"),
    cancelBtn: find(box, "memoria-inline-edit-cancel"),
    timeBtn: find(box, "memoria-inline-edit-time"),
    dateTimeInput: find(box, "memoria-inline-edit-datetime"),
    escalateBtn: find(box, "memoria-inline-edit-escalate"),
  };
}

// ================= 纯函数 =================

test("formatDateTimeLocal and parseDateTimeLocal round-trip a local time", () => {
  const date = new Date(2026, 3, 25, 12, 43);
  assert.equal(formatDateTimeLocal(date), "2026-04-25T12:43");
  assert.equal(parseDateTimeLocal("2026-04-25T12:43").getTime(), date.getTime());
  assert.equal(parseDateTimeLocal("2026-04-25 12:43").getTime(), date.getTime());
  assert.equal(parseDateTimeLocal("  2026-04-25T12:43  ").getTime(), date.getTime());
});

test("parseDateTimeLocal rejects malformed and overflowing values", () => {
  assert.equal(parseDateTimeLocal(""), null);
  assert.equal(parseDateTimeLocal("nope"), null);
  assert.equal(parseDateTimeLocal("2026-02-31T10:00"), null);
  assert.equal(parseDateTimeLocal("2026-13-01T00:00"), null);
  assert.equal(parseDateTimeLocal("2026-04-25T25:00"), null);
  assert.equal(parseDateTimeLocal("2026-04-25T10:99"), null);
});

// ================= 挂载 =================

test("opening mounts one editor on the card, prefilled and focused at the end", () => {
  const f = fixture();
  assert.ok(f.box);
  assert.equal(f.card.querySelectorAll(".memoria-inline-edit").length, 1);
  assert.equal(isCardInlineEditing(f.card), true);
  assert.equal(f.card.classes.has("is-inline-editing"), true);
  assert.equal(f.textarea.value, "原始内容");
  assert.equal(f.textarea.selectionStart, "原始内容".length);
  assert.equal(f.textarea.selectionEnd, "原始内容".length);
  assert.equal(f.textarea.focused, true);
  assert.deepEqual([...f.states], [true]);
  assert.ok(icons.includes("clock"));
});

test("a second open focuses the existing editor instead of mounting a second one", () => {
  const f = fixture();
  f.textarea.focused = false;
  const again = openInlineEditor(f.card, memo(), baseDeps());
  assert.equal(f.card.querySelectorAll(".memoria-inline-edit").length, 1);
  assert.equal(f.textarea.focused, true);
  assert.deepEqual([...f.states], [true], "no second state change");

  again.close();
  assert.equal(isCardInlineEditing(f.card), false);
});

test("the handle can refocus the editor", () => {
  const f = fixture();
  f.textarea.focused = false;
  f.handle.focus();
  assert.equal(f.textarea.focused, true);
});

test("the editor mounts above an existing follow-up box or drawer", () => {
  const card = cardFixture();
  const drawer = card.createDiv({ cls: "memoria-connections-drawer" });
  openInlineEditor(card, memo(), baseDeps());
  const box = card.querySelector(".memoria-inline-edit");
  assert.ok(box);
  assert.ok(
    card.children.indexOf(box) < card.children.indexOf(drawer),
    "editor must sit above the drawer"
  );
});

test("closing detaches every suggester from the textarea", () => {
  const f = fixture({ collectQuoteCandidates: async () => [] });
  const before = f.textarea.listeners.filter((l) => l.name === "keydown").length;
  assert.equal(before, 4, "three suggesters plus the editor's own keydown");
  closeInlineEditor(f.card);
  const after = f.textarea.listeners.filter((l) => l.name === "keydown").length;
  assert.equal(after, 1, "only the editor's own keydown survives");
});

test("clicks and double-clicks inside the editor never reach the card", () => {
  const f = fixture();
  const click = event();
  f.box.dispatch("click", click);
  assert.equal(click.stopped, true);
  const dblclick = event();
  f.box.dispatch("dblclick", dblclick);
  assert.equal(dblclick.stopped, true);
});

// ================= 保存 / 取消 =================

test("saving modified text calls onSave with the new content and closes", async () => {
  const f = fixture();
  f.textarea.value = "改过的内容";
  f.saveBtn.dispatch("click", event());
  await flush();

  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].content, "改过的内容");
  assert.equal(f.saved[0].dateTime, undefined);
  assert.equal(f.box.isConnected, false);
  assert.equal(isCardInlineEditing(f.card), false);
  assert.deepEqual([...f.states], [true, false]);
  assert.ok(notices.includes("已保存修改"));
});

test("saving unchanged text closes without touching the disk", async () => {
  const f = fixture();
  f.saveBtn.dispatch("click", event());
  await flush();

  assert.equal(f.saved.length, 0);
  assert.equal(f.box.isConnected, false);
  assert.equal(isCardInlineEditing(f.card), false);
  assert.deepEqual([...f.states], [true, false]);
});

test("blank content never saves and says why", async () => {
  const f = fixture();
  f.textarea.value = "   \n\t  ";
  f.saveBtn.dispatch("click", event());
  await flush();

  assert.equal(f.saved.length, 0);
  assert.equal(f.box.isConnected, true);
  assert.equal(f.textarea.focused, true);
  assert.ok(notices.includes("内容不能为空"));
});

test("a failed save keeps the editor open, the draft, and re-enables the button", async () => {
  const f = fixture({
    onSave: async () => {
      throw new Error("disk full");
    },
  });
  f.textarea.value = "改过的内容";
  f.saveBtn.dispatch("click", event());
  await flush();

  assert.equal(f.box.isConnected, true);
  assert.equal(f.textarea.value, "改过的内容");
  assert.equal(f.saveBtn.disabled, false);
  assert.ok(notices.some((message) => message.includes("disk full")));
  assert.equal(logged.length, 1);
});

test("the save button is disabled while the write is in flight", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const f = fixture({ onSave: async () => gate });
  f.textarea.value = "改过的内容";
  f.saveBtn.dispatch("click", event());
  await flush(1);
  assert.equal(f.saveBtn.disabled, true);
  release();
  await flush();
  assert.equal(f.box.isConnected, false);
});

test("Escape cancels without saving and the cancel button does the same", () => {
  const f = fixture();
  f.textarea.value = "改了一半";
  f.textarea.dispatch("keydown", event({ key: "Escape" }));
  assert.equal(f.saved.length, 0);
  assert.equal(f.box.isConnected, false);
  assert.equal(isCardInlineEditing(f.card), false);
  assert.deepEqual([...f.states], [true, false]);

  const cancelled = fixture();
  cancelled.cancelBtn.dispatch("click", event());
  assert.equal(cancelled.saved.length, 0);
  assert.equal(cancelled.box.isConnected, false);
});

// ================= 快捷键 =================

test("enter mode saves on plain Enter only", async () => {
  const f = fixture({ sendHotkey: "enter" });
  f.textarea.value = "改过的内容";

  f.textarea.dispatch("keydown", event({ key: "Enter", shiftKey: true }));
  await flush();
  assert.equal(f.saved.length, 0, "Shift+Enter stays a newline");

  f.textarea.dispatch("keydown", event({ key: "Enter", ctrlKey: true }));
  await flush();
  assert.equal(f.saved.length, 0, "Ctrl+Enter is not the send hotkey here");

  const submit = event({ key: "Enter" });
  f.textarea.dispatch("keydown", submit);
  await flush();
  assert.equal(f.saved.length, 1);
  assert.equal(submit.prevented, true);
  assert.equal(submit.stopped, true);
});

test("ctrl-enter mode saves on Ctrl/Cmd+Enter only", async () => {
  const f = fixture({ sendHotkey: "ctrl-enter" });
  f.textarea.value = "改过的内容";

  f.textarea.dispatch("keydown", event({ key: "Enter" }));
  await flush();
  assert.equal(f.saved.length, 0, "plain Enter stays a newline");

  f.textarea.dispatch("keydown", event({ key: "Enter", ctrlKey: true, shiftKey: true }));
  await flush();
  assert.equal(f.saved.length, 0, "Shift must not join the send chord");

  f.textarea.dispatch("keydown", event({ key: "Enter", metaKey: true }));
  await flush();
  assert.equal(f.saved.length, 1);
});

test("IME composition never submits or closes the editor", async () => {
  const f = fixture({ sendHotkey: "enter" });
  f.textarea.value = "改过的内容";

  f.textarea.dispatch("keydown", event({ key: "Enter", isComposing: true }));
  f.textarea.dispatch("keydown", event({ key: "Enter", keyCode: 229 }));
  f.textarea.dispatch("keydown", event({ key: "Escape", isComposing: true }));
  await flush();

  assert.equal(f.saved.length, 0);
  assert.equal(f.box.isConnected, true);
});

// ================= 时间 =================

test("the time toggle reveals a datetime-local input prefilled with the memo time", () => {
  const f = fixture();
  assert.equal(f.dateTimeInput.classes.has("memoria-hidden"), true);
  assert.equal(f.dateTimeInput.value, "2026-04-25T12:43");
  assert.equal(f.dateTimeInput.attrs.step, "60");

  f.timeBtn.dispatch("click", event());
  assert.equal(f.dateTimeInput.classes.has("memoria-hidden"), false);
  f.timeBtn.dispatch("click", event());
  assert.equal(f.dateTimeInput.classes.has("memoria-hidden"), true);
});

test("an edited time reaches onSave as a Date", async () => {
  const f = fixture();
  f.textarea.value = "改过的内容";
  f.dateTimeInput.value = "2026-04-25T09:30";
  f.saveBtn.dispatch("click", event());
  await flush();

  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].content, "改过的内容");
  // 模块跑在 vm 里，Date 原型与测试文件不同源，用 getTime 判定而不是 instanceof
  assert.equal(typeof f.saved[0].dateTime?.getTime, "function");
  assert.equal(f.saved[0].dateTime.getTime(), new Date(2026, 3, 25, 9, 30).getTime());
});

test("an untouched time is omitted even when the text changed", async () => {
  const f = fixture();
  f.textarea.value = "改过的内容";
  f.saveBtn.dispatch("click", event());
  await flush();

  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].dateTime, undefined);
});

test("changing only the time still saves", async () => {
  const f = fixture();
  f.dateTimeInput.value = "2026-04-26T08:00";
  f.saveBtn.dispatch("click", event());
  await flush();

  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].content, "原始内容");
  assert.equal(f.saved[0].dateTime.getTime(), new Date(2026, 3, 26, 8, 0).getTime());
});

test("an unparsable time is ignored rather than written", async () => {
  const f = fixture();
  f.textarea.value = "改过的内容";
  f.dateTimeInput.value = "";
  f.saveBtn.dispatch("click", event());
  await flush();

  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].dateTime, undefined);
});

// ================= 顶部编辑 =================

test("the escalate button hands the draft and the edited time to the top composer", () => {
  const escalated = [];
  const f = fixture({
    onEscalateToMain: (content, dateTime) => escalated.push({ content, dateTime }),
  });
  assert.ok(f.escalateBtn);
  assert.ok(icons.includes("arrow-up-right"));

  f.textarea.value = "转到顶部";
  f.dateTimeInput.value = "2026-04-25T09:30";
  f.escalateBtn.dispatch("click", event());

  assert.equal(escalated.length, 1);
  assert.equal(escalated[0].content, "转到顶部");
  assert.equal(escalated[0].dateTime.getTime(), new Date(2026, 3, 25, 9, 30).getTime());
  assert.equal(f.box.isConnected, false);
  assert.equal(isCardInlineEditing(f.card), false);
  assert.equal(f.saved.length, 0, "escalating must not save");
  assert.deepEqual([...f.states], [true, false]);
});

test("the escalate button stays hidden unless onEscalateToMain is given", () => {
  assert.equal(fixture().escalateBtn, null);
});

// ================= 智能粘贴 =================

const clipboard = (plain, items = []) => ({
  items,
  getData: (type) => (type === "text/plain" ? plain : ""),
});

test("pasting a reading highlight reformats it in place", () => {
  const f = fixture();
  f.textarea.value = "";
  f.textarea.setSelectionRange(0, 0);
  const copied = [
    "《置身事内》",
    "◆ 原文",
    "地方政府的事权与支出责任不匹配。",
    "来自微信读书",
  ].join("\n");

  const paste = event({ clipboardData: clipboard(copied) });
  f.textarea.dispatch("paste", paste);

  assert.equal(paste.prevented, true);
  assert.equal(
    f.textarea.value,
    "> 地方政府的事权与支出责任不匹配。\n\n——《置身事内》 #阅读/置身事内"
  );
});

test("pasting an image uploads it and embeds the returned path at the caret", async () => {
  const uploaded = [];
  const f = fixture({
    onUploadImage: async (file) => {
      uploaded.push(file.name);
      return "Mote/attachments/shot.png";
    },
  });
  const file = { name: "shot.png", type: "image/png" };
  f.textarea.value = "前";
  f.textarea.setSelectionRange(1, 1);

  const paste = event({
    clipboardData: clipboard("", [
      { kind: "file", type: "image/png", getAsFile: () => file },
    ]),
  });
  f.textarea.dispatch("paste", paste);
  await flush();

  assert.equal(paste.prevented, true);
  assert.deepEqual([...uploaded], ["shot.png"]);
  assert.equal(f.textarea.value, "前![[Mote/attachments/shot.png]]");
});

test("an image paste without an uploader falls through to the text handler", () => {
  const f = fixture();
  f.textarea.value = "";
  f.textarea.setSelectionRange(0, 0);
  const paste = event({
    clipboardData: clipboard("plain text", [
      { kind: "file", type: "image/png", getAsFile: () => ({ name: "a.png" }) },
    ]),
  });
  f.textarea.dispatch("paste", paste);
  assert.equal(paste.prevented, false);
});

test("pasting a bare URL lands immediately and swaps in the fetched title", async () => {
  requestUrlImpl = async () => ({
    status: 200,
    headers: { "content-type": "text/html" },
    text: "<html><head><title>Example</title></head></html>",
  });
  const f = fixture();
  f.textarea.value = "";
  f.textarea.setSelectionRange(0, 0);

  f.textarea.dispatch(
    "paste",
    event({ clipboardData: clipboard("https://example.com") })
  );
  assert.equal(f.textarea.value, "https://example.com", "URL lands right away");

  await flush(10);
  assert.equal(f.textarea.value, "[Example](https://example.com)");
});

test("a URL edited before the title arrives is left alone", async () => {
  requestUrlImpl = async () => ({
    status: 200,
    headers: { "content-type": "text/html" },
    text: "<html><head><title>Example</title></head></html>",
  });
  const f = fixture();
  f.textarea.value = "";
  f.textarea.setSelectionRange(0, 0);
  f.textarea.dispatch(
    "paste",
    event({ clipboardData: clipboard("https://example.com") })
  );
  f.textarea.dispatch("input", event());

  await flush(10);
  assert.equal(f.textarea.value, "https://example.com");
});

test("autoFetchUrlTitle: false leaves the bare URL alone", async () => {
  requestUrlImpl = async () => {
    throw new Error("must not be called");
  };
  const f = fixture({ autoFetchUrlTitle: false });
  f.textarea.value = "";
  f.textarea.setSelectionRange(0, 0);
  const paste = event({ clipboardData: clipboard("https://example.com") });
  f.textarea.dispatch("paste", paste);
  await flush(10);

  assert.equal(paste.prevented, false);
  assert.equal(f.textarea.value, "");
});

// ================= 拖拽 =================

test("dropping an image uploads it and clears the drag highlight", async () => {
  const uploaded = [];
  const f = fixture({
    onUploadImage: async (file) => {
      uploaded.push(file.name);
      return "Mote/attachments/drop.png";
    },
  });
  const file = { name: "drop.png", type: "image/png" };
  const transfer = (files) => ({
    items: [{ kind: "file", type: "image/png" }],
    types: ["Files"],
    files,
  });

  f.box.dispatch("dragover", event({ dataTransfer: transfer([]) }));
  assert.equal(f.box.classes.has("is-drag-over"), true);

  const drop = event({ dataTransfer: transfer([file]) });
  f.box.dispatch("drop", drop);
  await flush();

  assert.equal(drop.prevented, true);
  assert.deepEqual([...uploaded], ["drop.png"]);
  assert.equal(f.box.classes.has("is-drag-over"), false);
  assert.ok(f.textarea.value.endsWith("![[Mote/attachments/drop.png]]"));
});

test("dragleave clears the highlight and non-image drags are ignored", () => {
  const f = fixture({
    onUploadImage: async () => "Mote/attachments/x.png",
  });
  f.box.dispatch("dragover", event({ dataTransfer: { items: [], types: ["Files"] } }));
  assert.equal(f.box.classes.has("is-drag-over"), true);
  f.box.dispatch("dragleave", event());
  assert.equal(f.box.classes.has("is-drag-over"), false);

  const textDrag = event({
    dataTransfer: { items: [{ kind: "string", type: "text/plain" }], types: ["text/plain"], files: [] },
  });
  f.box.dispatch("dragover", textDrag);
  assert.equal(textDrag.prevented, false);
  assert.equal(f.box.classes.has("is-drag-over"), false);
});

// ================= 批量清理 =================

test("closeAllInlineEditors tears down every open editor", () => {
  const a = fixture();
  const b = fixture();
  const root = new Element("div");
  root.append(a.card);
  root.append(b.card);

  closeAllInlineEditors(root);

  assert.equal(isCardInlineEditing(a.card), false);
  assert.equal(isCardInlineEditing(b.card), false);
  assert.equal(a.box.isConnected, false);
  assert.equal(b.box.isConnected, false);
  assert.deepEqual([...a.states], [true, false]);
  assert.deepEqual([...b.states], [true, false]);
});

test("closeInlineEditor on a card without an editor is a no-op", () => {
  const card = cardFixture();
  closeInlineEditor(card);
  assert.equal(isCardInlineEditing(card), false);
});
