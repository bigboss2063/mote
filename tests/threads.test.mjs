import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

const bundle = await build({
  entryPoints: ["src/threads.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["obsidian"],
});

const icons = [];
const notices = [];
const logged = [];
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
    }),
  console: { ...console, error: (...args) => logged.push(args) },
  setTimeout,
  clearTimeout,
  window: { setTimeout, clearTimeout },
});

const { formatFollowUpBody, openInlineFollowUp, renderLineageTimeline } = mod.exports;

const memo = (file, date, time, content = "") => ({
  file,
  date,
  time,
  datetime: new Date(`${date}T${time}:00`),
  content,
  tags: [],
  hasImage: false,
  hasLink: false,
  isPinned: false,
  isStarred: false,
  hasOpenTask: false,
  hasClosedTask: false,
});

// ================= Minimal Obsidian-flavoured DOM =================

class Element {
  constructor(tag = "div") {
    this.tag = tag;
    this.className = "";
    this.attrs = {};
    this.children = [];
    this.parent = null;
    this.listeners = {};
    this.textContent = "";
    this.value = "";
    this.disabled = false;
    this.scrollHeight = 24;
    this.isConnected = true;
  }
  get classList() {
    return this.className.split(/\s+/).filter(Boolean);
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
    (this.listeners[name] ??= []).push(callback);
  }
  removeEventListener(name, callback) {
    this.listeners[name] = (this.listeners[name] ?? []).filter((cb) => cb !== callback);
  }
  dispatch(name, event = {}) {
    const handlers = this.listeners[name] ?? [];
    for (const handler of handlers) handler(event);
  }
  append(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  createChild(tag, options = {}) {
    const child = new Element(tag);
    if (options.cls) child.className = options.cls;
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
  setCssStyles() {}
  setText(text) {
    this.textContent = text;
  }
  focus() {
    this.focused = true;
  }
  remove() {
    this.isConnected = false;
    if (this.parent) {
      this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    }
  }
  before() {}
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
  if (selector.startsWith(".")) return el.classList.includes(selector.slice(1));
  return el.tag === selector;
}

/** Finds a descendant by class name (optionally by tag), or null. */
function find(el, cls) {
  return el.querySelector(`.${cls}`);
}

const app = {
  metadataCache: {
    on: () => ({ unref() {} }),
    offref() {},
  },
};

const event = (extra = {}) => ({
  preventDefault() {},
  stopPropagation() {},
  ...extra,
});

// ================= formatFollowUpBody =================

test("formatFollowUpBody writes a compact parent link above the reply", () => {
  assert.equal(
    formatFollowUpBody("Mote/2026/2026-01-01 10.00.md", "  接着写  "),
    "[[Mote/2026/2026-01-01 10.00|↗]]\n\n接着写"
  );
});

test("formatFollowUpBody leaves an extension-less path alone", () => {
  assert.equal(
    formatFollowUpBody("Mote/2026/2026-01-01 10.00", "回复"),
    "[[Mote/2026/2026-01-01 10.00|↗]]\n\n回复"
  );
});

test("formatFollowUpBody returns an empty string for blank replies", () => {
  assert.equal(formatFollowUpBody("Mote/a.md", ""), "");
  assert.equal(formatFollowUpBody("Mote/a.md", "   \n\t  "), "");
});

// ================= openInlineFollowUp =================

function followUpFixture(deps = {}) {
  icons.length = 0;
  notices.length = 0;
  const card = new Element("div");
  const submitted = [];
  const states = [];
  const drafts = [];
  const handle = openInlineFollowUp(card, memo("Mote/2026/2026-01-01 10.00.md", "2026-01-01", "10:00"), {
    app,
    sendHotkey: "enter",
    onSubmit: async (body) => submitted.push(body),
    onDraftChange: (draft) => drafts.push(draft),
    onStateChange: (open) => states.push(open),
    ...deps,
  });
  const box = card.querySelector(".memoria-inline-followup");
  return { card, box, handle, submitted, states, drafts };
}

test("openInlineFollowUp mounts the composer and submits the parent link on Enter", async () => {
  const f = followUpFixture();
  assert.ok(f.box);
  assert.deepEqual([...f.states], [true]);

  const textarea = find(f.box, "memoria-inline-followup-input");
  textarea.value = "  接着写  ";
  textarea.dispatch("input", event());
  assert.deepEqual([...f.drafts], ["  接着写  "]);

  const keydown = event({ key: "Enter", shiftKey: false, ctrlKey: false, metaKey: false });
  textarea.dispatch("keydown", keydown);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual([...f.submitted], ["[[Mote/2026/2026-01-01 10.00|↗]]\n\n接着写"]);
  assert.equal(f.box.isConnected, false);
  assert.deepEqual([...f.drafts.slice(-1)], [""]);
  assert.ok(notices.length > 0);
});

test("openInlineFollowUp keeps Shift+Enter for a newline and Escape closes the box", () => {
  const f = followUpFixture();
  const textarea = find(f.box, "memoria-inline-followup-input");

  textarea.value = "第一行";
  textarea.dispatch("keydown", event({ key: "Enter", shiftKey: true }));
  assert.equal(f.submitted.length, 0);
  assert.equal(f.box.isConnected, true);

  textarea.dispatch("keydown", event({ key: "Escape" }));
  assert.equal(f.box.isConnected, false);
  assert.deepEqual([...f.states], [true, false]);
});

test("openInlineFollowUp sends on Ctrl+Enter only when the hotkey says so", async () => {
  const f = followUpFixture({ sendHotkey: "ctrl-enter" });
  const textarea = find(f.box, "memoria-inline-followup-input");
  textarea.value = "回复";

  textarea.dispatch("keydown", event({ key: "Enter", ctrlKey: false }));
  assert.equal(f.submitted.length, 0);

  textarea.dispatch("keydown", event({ key: "Enter", ctrlKey: true }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.submitted.length, 1);
});

test("openInlineFollowUp never submits a blank reply", async () => {
  const f = followUpFixture();
  const textarea = find(f.box, "memoria-inline-followup-input");
  textarea.value = "   ";
  textarea.dispatch("keydown", event({ key: "Enter" }));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(f.submitted.length, 0);
  assert.equal(f.box.isConnected, true);
  assert.equal(textarea.focused, true);
});

test("openInlineFollowUp toggles a second click closed, or just refocuses when toggle is off", () => {
  const f = followUpFixture();
  openInlineFollowUp(f.card, memo("Mote/a.md", "2026-01-01", "10:00"), {
    app,
    sendHotkey: "enter",
    onSubmit: async () => {},
  });
  assert.equal(f.card.querySelector(".memoria-inline-followup"), null);
  assert.deepEqual([...f.states], [true, false]);

  const again = followUpFixture();
  openInlineFollowUp(again.card, memo("Mote/a.md", "2026-01-01", "10:00"), {
    app,
    sendHotkey: "enter",
    onSubmit: async () => {},
    toggle: false,
  });
  const box = again.card.querySelector(".memoria-inline-followup");
  assert.ok(box, "toggle: false must keep the existing composer open");
  assert.equal(find(box, "memoria-inline-followup-input").focused, true);
});

test("openInlineFollowUp omits the escalate button unless onEscalateToMain is given", () => {
  const without = followUpFixture();
  assert.equal(find(without.box, "memoria-inline-followup-escalate"), null);

  const withEscalate = followUpFixture({ onEscalateToMain: () => {} });
  assert.ok(find(withEscalate.box, "memoria-inline-followup-escalate"));
});

test("the escalate button hands the draft to the main composer and closes the box", () => {
  const escalated = [];
  const f = followUpFixture({ onEscalateToMain: (draft) => escalated.push(draft) });
  const textarea = find(f.box, "memoria-inline-followup-input");
  textarea.value = "写得太长了，转到顶部";

  find(f.box, "memoria-inline-followup-escalate").dispatch("click", event());

  assert.deepEqual(escalated, ["写得太长了，转到顶部"]);
  assert.equal(f.box.isConnected, false);
  assert.deepEqual([...f.drafts.slice(-1)], [""]);
  assert.deepEqual([...f.states], [true, false]);
  assert.equal(f.submitted.length, 0, "escalating must not save the follow-up");
});

test("the cancel button closes the box without submitting", () => {
  const f = followUpFixture();
  find(f.box, "memoria-inline-followup-cancel").dispatch("click", event());
  assert.equal(f.box.isConnected, false);
  assert.equal(f.submitted.length, 0);
});

test("a failed submit re-enables the button and keeps the draft in the box", async () => {
  icons.length = 0;
  notices.length = 0;
  const card = new Element("div");
  openInlineFollowUp(card, memo("Mote/a.md", "2026-01-01", "10:00"), {
    app,
    sendHotkey: "enter",
    onSubmit: async () => {
      throw new Error("disk full");
    },
  });
  const box = card.querySelector(".memoria-inline-followup");
  const textarea = find(box, "memoria-inline-followup-input");
  const submitBtn = find(box, "memoria-inline-followup-submit");
  textarea.value = "回复";
  submitBtn.dispatch("click", event());
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(box.isConnected, true);
  assert.equal(submitBtn.disabled, false);
  assert.ok(notices.some((message) => message.includes("disk full")));
  assert.equal(logged.length, 1, "the failure must be reported once");
});

// ================= renderLineageTimeline =================

function lineage(nodes, { truncated = false, totalReachable = nodes.length } = {}) {
  return {
    nodes,
    seedIndex: nodes.findIndex((node) => node.role === "self"),
    totalReachable,
    truncated,
  };
}

const node = (memo, role, direct = role === "parent" || role === "child" || role === "both") => ({
  memo,
  role,
  direct,
  outgoing: [],
  incoming: [],
});

function timelineFixture(lin, current, deps = {}) {
  const bodyEl = new Element("div");
  const revealed = [];
  const followedUp = [];
  renderLineageTimeline(bodyEl, lin, current, {
    onReveal: (file) => revealed.push(file),
    onFollowUp: () => followedUp.push(true),
    ...deps,
  });
  return { bodyEl, revealed, followedUp };
}

test("renderLineageTimeline marks the current memo and labels direct roles only", () => {
  const current = memo("Mote/b.md", "2026-01-02", "10:00", "middle");
  const parent = memo("Mote/a.md", "2026-01-01", "10:00", "root");
  const child = memo("Mote/c.md", "2026-01-03", "10:00", "leaf");
  const grandchild = memo("Mote/d.md", "2026-01-04", "10:00", "youngest");
  const mutual = memo("Mote/e.md", "2026-01-05", "10:00", "mutual");
  const lin = lineage([
    node(parent, "parent"),
    node(current, "self", false),
    node(child, "child"),
    node(grandchild, "descendant", false),
    node(mutual, "both"),
  ]);

  const f = timelineFixture(lin, current);
  const rows = f.bodyEl.querySelectorAll(".memoria-thread-node");
  assert.equal(rows.length, 5);

  const currentRow = rows.find((row) => row.classList.includes("is-current"));
  assert.equal(currentRow.getAttribute("aria-current"), "true");
  assert.equal(rows.filter((row) => row.classList.includes("is-current")).length, 1);

  const roleOf = (file) => {
    const row = rows[lin.nodes.findIndex((n) => n.memo.file === file)];
    return find(row, "memoria-thread-role");
  };
  assert.equal(roleOf(parent.file).textContent, "引用自");
  assert.equal(roleOf(child.file).textContent, "追记");
  assert.equal(roleOf(mutual.file).textContent, "互相引用");
  assert.equal(roleOf(grandchild.file), null, "远亲不带方向徽标");
  assert.equal(roleOf(current.file), null);

  // Times and excerpts are rendered for every node.
  const heads = f.bodyEl.querySelectorAll(".memoria-thread-time");
  assert.equal(heads.length, 5);
  assert.equal(heads[0].textContent, "2026-01-01 10:00");
  assert.equal(
    find(rows[0], "memoria-thread-excerpt").textContent,
    "root"
  );
});

test("clicking a non-current node reveals it, and the current row stays inert", () => {
  const current = memo("Mote/b.md", "2026-01-02", "10:00", "middle");
  const parent = memo("Mote/a.md", "2026-01-01", "10:00", "root");
  const lin = lineage([node(parent, "parent"), node(current, "self", false)]);
  const f = timelineFixture(lin, current);

  const rows = f.bodyEl.querySelectorAll(".memoria-thread-node");
  const currentRow = rows.find((row) => row.classList.includes("is-current"));
  assert.equal(currentRow.getAttribute("role"), undefined);

  rows[0].dispatch("click", event());
  assert.deepEqual(f.revealed, [parent.file]);

  // Keyboard activation works too, and space/enter are the only triggers.
  rows[0].dispatch("keydown", event({ key: "a" }));
  assert.equal(f.revealed.length, 1);
  rows[0].dispatch("keydown", event({ key: "Enter" }));
  rows[0].dispatch("keydown", event({ key: " " }));
  assert.deepEqual(f.revealed, [parent.file, parent.file, parent.file]);

  currentRow.dispatch("click", event());
  assert.equal(f.revealed.length, 3, "the current memo must not navigate to itself");
});

test("the continue button asks the host to open a follow-up", () => {
  const current = memo("Mote/b.md", "2026-01-02", "10:00", "middle");
  const parent = memo("Mote/a.md", "2026-01-01", "10:00", "root");
  const lin = lineage([node(parent, "parent"), node(current, "self", false)]);
  const f = timelineFixture(lin, current);

  const btn = find(f.bodyEl, "memoria-thread-continue");
  assert.ok(btn);
  assert.equal(btn.getAttribute("type"), "button");
  btn.dispatch("click", event());
  assert.deepEqual(f.followedUp, [true]);
});

test("a truncated lineage explains how many notes are hidden", () => {
  const current = memo("Mote/b.md", "2026-01-02", "10:00", "middle");
  const parent = memo("Mote/a.md", "2026-01-01", "10:00", "root");
  const lin = lineage([node(parent, "parent"), node(current, "self", false)], {
    truncated: true,
    totalReachable: 7,
  });
  const f = timelineFixture(lin, current);

  const note = find(f.bodyEl, "memoria-thread-truncated");
  assert.ok(note);
  assert.ok(note.textContent.includes("2"));
  assert.ok(note.textContent.includes("7"));
});

test("an untruncated lineage shows no truncation note", () => {
  const current = memo("Mote/b.md", "2026-01-02", "10:00", "middle");
  const lin = lineage([node(current, "self", false)]);
  const f = timelineFixture(lin, current);
  assert.equal(find(f.bodyEl, "memoria-thread-truncated"), null);
});

test("excerpts are cleaned of quote arrows and link noise", () => {
  const current = memo(
    "Mote/b.md",
    "2026-01-02",
    "10:00",
    "[[Mote/a|↗]]\n\n**接着** [[Guides/Swiss Typography#Grid]] 的排版"
  );
  const parent = memo("Mote/a.md", "2026-01-01", "10:00", "root");
  const lin = lineage([node(parent, "parent"), node(current, "self", false)]);
  const f = timelineFixture(lin, current);
  const rows = f.bodyEl.querySelectorAll(".memoria-thread-node");
  const currentRow = rows.find((row) => row.classList.includes("is-current"));
  assert.equal(
    find(currentRow, "memoria-thread-excerpt").textContent,
    "接着 Swiss Typography 的排版"
  );
});
