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
const mod = { exports: {} };
vm.runInNewContext(bundle.outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  require: () => obsidianStub(),
  console,
  setTimeout,
  clearTimeout,
  window: { setTimeout, clearTimeout },
});

const { buildThreadChain, formatFollowUpBody } = mod.exports;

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

// The bundle runs in a vm realm, so copy its arrays into this realm before deepEqual.
const plain = (values) => [...values];
const files = (chain) => plain(chain.nodes.map((node) => node.memo.file));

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

// ================= buildThreadChain =================

test("buildThreadChain traces a linear A -> B -> C chain", () => {
  const a = memo("Mote/a.md", "2026-01-01", "10:00");
  const b = memo("Mote/b.md", "2026-01-02", "10:00");
  const c = memo("Mote/c.md", "2026-01-03", "10:00");
  const chain = buildThreadChain(b, [c, a, b], {
    "Mote/a.md": { "Mote/b.md": 1 },
    "Mote/b.md": { "Mote/c.md": 1 },
  });

  assert.deepEqual(files(chain), ["Mote/a.md", "Mote/b.md", "Mote/c.md"]);
  assert.equal(chain.seedIndex, 1);
  assert.deepEqual(plain(chain.nodes[0].outgoing), ["Mote/b.md"]);
  assert.deepEqual(plain(chain.nodes[0].incoming), []);
  assert.deepEqual(plain(chain.nodes[1].outgoing), ["Mote/c.md"]);
  assert.deepEqual(plain(chain.nodes[1].incoming), ["Mote/a.md"]);
  assert.deepEqual(plain(chain.nodes[2].outgoing), []);
  assert.deepEqual(plain(chain.nodes[2].incoming), ["Mote/b.md"]);
});

test("buildThreadChain walks a branching tree in both directions", () => {
  const a = memo("Mote/a.md", "2026-01-01", "09:00");
  const b = memo("Mote/b.md", "2026-01-02", "09:00");
  const c = memo("Mote/c.md", "2026-01-03", "09:00");
  const d = memo("Mote/d.md", "2026-01-04", "09:00");
  const chain = buildThreadChain(c, [a, b, c, d], {
    "Mote/a.md": { "Mote/b.md": 1, "Mote/c.md": 1 },
    "Mote/c.md": { "Mote/d.md": 1 },
  });

  assert.deepEqual(files(chain), ["Mote/a.md", "Mote/b.md", "Mote/c.md", "Mote/d.md"]);
  assert.equal(chain.seedIndex, 2);
});

test("buildThreadChain terminates on cycles", () => {
  const a = memo("Mote/a.md", "2026-01-01", "09:00");
  const b = memo("Mote/b.md", "2026-01-02", "09:00");
  const c = memo("Mote/c.md", "2026-01-03", "09:00");
  const chain = buildThreadChain(a, [a, b, c], {
    "Mote/a.md": { "Mote/b.md": 1 },
    "Mote/b.md": { "Mote/c.md": 1 },
    "Mote/c.md": { "Mote/a.md": 1 },
  });

  assert.deepEqual(files(chain), ["Mote/a.md", "Mote/b.md", "Mote/c.md"]);
  assert.equal(chain.seedIndex, 0);
  assert.deepEqual(plain(chain.nodes[0].incoming), ["Mote/c.md"]);
});

test("buildThreadChain ignores links that touch non-memo vault files", () => {
  const a = memo("Mote/a.md", "2026-01-01", "09:00");
  const b = memo("Mote/b.md", "2026-01-02", "09:00");
  const chain = buildThreadChain(a, [a, b], {
    "Mote/a.md": { "Notes/other.md": 1, "Mote/b.md": 1 },
    "Notes/other.md": { "Mote/b.md": 1, "Mote/a.md": 1 },
  });

  assert.deepEqual(files(chain), ["Mote/a.md", "Mote/b.md"]);
  assert.deepEqual(plain(chain.nodes[1].incoming), ["Mote/a.md"]);
});

test("buildThreadChain drops self-loops", () => {
  const a = memo("Mote/a.md", "2026-01-01", "09:00");
  const chain = buildThreadChain(a, [a], { "Mote/a.md": { "Mote/a.md": 3 } });

  assert.deepEqual(files(chain), ["Mote/a.md"]);
  assert.deepEqual(plain(chain.nodes[0].outgoing), []);
  assert.deepEqual(plain(chain.nodes[0].incoming), []);
});

test("buildThreadChain isolates disconnected components", () => {
  const a = memo("Mote/a.md", "2026-01-01", "09:00");
  const b = memo("Mote/b.md", "2026-01-02", "09:00");
  const x = memo("Mote/x.md", "2026-01-03", "09:00");
  const y = memo("Mote/y.md", "2026-01-04", "09:00");
  const chain = buildThreadChain(a, [a, b, x, y], {
    "Mote/a.md": { "Mote/b.md": 1 },
    "Mote/x.md": { "Mote/y.md": 1 },
  });

  assert.deepEqual(files(chain), ["Mote/a.md", "Mote/b.md"]);
  assert.equal(chain.seedIndex, 0);
});

test("buildThreadChain respects maxNodes", () => {
  const memos = [1, 2, 3, 4, 5].map((n) =>
    memo(`Mote/${n}.md`, `2026-01-0${n}`, "09:00")
  );
  const resolved = {};
  for (let i = 0; i < memos.length - 1; i++) {
    resolved[memos[i].file] = { [memos[i + 1].file]: 1 };
  }

  const chain = buildThreadChain(memos[0], memos, resolved, 2);
  assert.equal(chain.nodes.length, 2);
  assert.deepEqual(files(chain), ["Mote/1.md", "Mote/2.md"]);
  assert.equal(chain.seedIndex, 0);
});

test("buildThreadChain returns nodes in chronological order with an accurate seedIndex", () => {
  const late = memo("Mote/late.md", "2026-03-01", "08:00");
  const early = memo("Mote/early.md", "2026-01-01", "08:00");
  const middle = memo("Mote/middle.md", "2026-02-01", "08:00");
  const chain = buildThreadChain(late, [late, early, middle], {
    "Mote/late.md": { "Mote/early.md": 1 },
    "Mote/early.md": { "Mote/middle.md": 1 },
  });

  assert.deepEqual(files(chain), ["Mote/early.md", "Mote/middle.md", "Mote/late.md"]);
  assert.equal(chain.seedIndex, 2);
});

test("buildThreadChain breaks timestamp ties by file path", () => {
  const b = memo("Mote/b.md", "2026-01-01", "09:00");
  const a = memo("Mote/a.md", "2026-01-01", "09:00");
  const chain = buildThreadChain(b, [b, a], {
    "Mote/a.md": { "Mote/b.md": 1 },
  });

  assert.deepEqual(files(chain), ["Mote/a.md", "Mote/b.md"]);
  assert.equal(chain.seedIndex, 1);
});

test("buildThreadChain keeps the earlier note first inside the same minute", () => {
  const first = memo("Mote/2026/2026-01-01 10.00.md", "2026-01-01", "10:00");
  const second = memo("Mote/2026/2026-01-01 10.00.01.md", "2026-01-01", "10:00");
  const chain = buildThreadChain(first, [second, first], {
    [first.file]: { [second.file]: 1 },
  });

  assert.deepEqual(files(chain), [first.file, second.file]);
  assert.equal(chain.seedIndex, 0);
});

test("buildThreadChain reports the size of the whole component", () => {
  const memos = [1, 2, 3, 4, 5].map((n) =>
    memo(`Mote/${n}.md`, `2026-01-0${n}`, "09:00")
  );
  const resolved = {};
  for (let i = 0; i < memos.length - 1; i++) {
    resolved[memos[i].file] = { [memos[i + 1].file]: 1 };
  }

  const full = buildThreadChain(memos[0], memos, resolved);
  assert.equal(full.truncated, false);
  assert.equal(full.totalReachable, 5);

  const cut = buildThreadChain(memos[0], memos, resolved, 2);
  assert.equal(cut.nodes.length, 2);
  assert.equal(cut.truncated, true);
  assert.equal(cut.totalReachable, 5);
});

test("buildThreadChain truncates deterministically, newest neighbours first", () => {
  const seed = memo("Mote/seed.md", "2026-01-01", "09:00");
  const old = memo("Mote/old.md", "2026-01-02", "09:00");
  const mid = memo("Mote/mid.md", "2026-01-03", "09:00");
  const fresh = memo("Mote/fresh.md", "2026-01-04", "09:00");
  const resolved = {
    "Mote/seed.md": {
      "Mote/old.md": 1,
      "Mote/mid.md": 1,
      "Mote/fresh.md": 1,
    },
  };

  const chain = buildThreadChain(seed, [seed, old, mid, fresh], resolved, 2);
  assert.deepEqual(files(chain), ["Mote/seed.md", "Mote/fresh.md"]);
  assert.equal(chain.truncated, true);
  assert.equal(chain.totalReachable, 4);
});

test("buildThreadChain yields a single-node chain without resolved links", () => {
  const a = memo("Mote/a.md", "2026-01-01", "09:00");
  for (const links of [null, undefined, {}]) {
    const chain = buildThreadChain(a, [a], links);
    assert.deepEqual(files(chain), ["Mote/a.md"]);
    assert.equal(chain.seedIndex, 0);
  }
});
