import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

class TFile {
  constructor(path) {
    this.path = path;
    this.name = path.slice(path.lastIndexOf("/") + 1);
    this.extension = "md";
  }
}

const bundle = await build({
  entryPoints: ["src/connections.ts"],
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
  require: () => obsidianStub({ TFile }),
  console,
});

const {
  ConnectionIndex,
  buildDirectedLineage,
  buildMemoLinkGraph,
  extractBacklinkContext,
  extractLeadingQuote,
  extractWikilinks,
  formatExcerptLinks,
} = mod.exports;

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

/** The bundle runs in a vm realm, so copy its arrays into this realm before deepEqual. */
const plain = (values) => [...values];
const filesOf = (lineage) => plain(lineage.nodes.map((node) => node.memo.file));
const roleOf = (lineage, file) =>
  lineage.nodes.find((node) => node.memo.file === file)?.role;

/** A MemoStore stand-in: adding / removing a memo bumps the version the index caches on. */
function fakeStore(initial = []) {
  let memos = [...initial];
  let version = 1;
  return {
    getAll: () => memos,
    getVersion: () => version,
    add(memo) {
      memos = [...memos, memo];
      version++;
    },
    removeFile(path) {
      const before = memos.length;
      memos = memos.filter((m) => m.file !== path);
      if (memos.length !== before) version++;
    },
  };
}

/**
 * @param {{memories?: object, resolvedLinks?: object, existingFiles?: string[], unindexedFiles?: string[]}} options
 * `unindexedFiles` live in the vault but metadataCache cannot resolve them yet.
 */
function indexFixture({
  memos = [],
  resolvedLinks = {},
  existingFiles = [],
  unindexedFiles = [],
} = {}) {
  const live = new Set([...existingFiles, ...unindexedFiles]);
  const indexed = new Set(existingFiles);
  const store = fakeStore(memos);
  const resolve = (linkpath) => {
    const path = indexed.has(linkpath)
      ? linkpath
      : indexed.has(`${linkpath}.md`)
        ? `${linkpath}.md`
        : null;
    return path ? new TFile(path) : null;
  };
  const app = {
    metadataCache: {
      resolvedLinks,
      getFirstLinkpathDest: resolve,
    },
    vault: {
      getAbstractFileByPath: (path) => (live.has(path) ? new TFile(path) : null),
    },
  };
  const connections = new ConnectionIndex(app, store, { folder: "Mote" });
  return { connections, store, app, live };
}

// ================= Bug regression: stale resolvedLinks =================

test("a memo added while metadataCache is still empty links immediately", () => {
  const A = memo("Mote/2026/A.md", "2026-12-11", "09:42", "Ledger redesign");
  const B = memo(
    "Mote/2026/B.md",
    "2026-12-11",
    "10:05",
    "[[Mote/2026/A|↗]]\n\nFollow up"
  );
  const f = indexFixture({ memos: [A], resolvedLinks: {} });

  // Nothing has been indexed yet: resolvedLinks stays empty on purpose.
  f.store.add(B);
  const conn = f.connections.getConnections(A);

  assert.equal(conn.totalCount, 1);
  assert.equal(conn.lineage.nodes.length, 2);
  assert.equal(conn.directMemoFiles.has(B.file), true);
  assert.equal(conn.external.length, 0);
});

test("a deleted memo leaves no ghost note even while resolvedLinks still holds it", () => {
  const A = memo("Mote/2026/A.md", "2026-12-11", "09:42", "Ledger redesign");
  const B = memo(
    "Mote/2026/B.md",
    "2026-12-11",
    "10:05",
    "[[Mote/2026/A|↗]]\n\nFollow up"
  );
  // metadataCache never drops the stale edge, and the TFile may or may not
  // already be gone when the card re-renders.
  const stale = { [B.file]: { [A.file]: 1 } };

  for (const lingeringStub of [false, true]) {
    const f = indexFixture({
      memos: [A, B],
      resolvedLinks: stale,
      existingFiles: lingeringStub ? [A.file, B.file] : [A.file],
    });
    f.store.removeFile(B.file);

    const conn = f.connections.getConnections(A);
    const label = lingeringStub ? "file stub still present" : "file already gone";
    assert.equal(conn.totalCount, 0, label);
    assert.equal(conn.external.length, 0, label);
    assert.equal(conn.lineage.nodes.length, 1, label);
    assert.equal(
      conn.external.some((entry) => entry.kind === "note"),
      false,
      label
    );
  }
});

// ================= Three gates on external connections =================

test("only existing, non-memo, non-internal sources become external connections", () => {
  const A = memo("Mote/2026/A.md", "2026-12-11", "09:42", "Ledger redesign");
  const resolvedLinks = {
    // Gate 1: the source no longer exists on disk.
    "Ghost/Missing.md": { [A.file]: 1 },
    // Gate 2: the source is a live memo — memo↔memo links come from the store.
    "Mote/2026/B.md": { [A.file]: 1 },
    // Gate 3: internal `_` directories are off limits, insights excepted.
    "Mote/_trash/deleted.md": { [A.file]: 1 },
    "Mote/_drafts/scratch.md": { [A.file]: 1 },
    // A stale path under Mote/ that is no longer a memo in the store.
    "Mote/2026/2026-01-01 10.00.md": { [A.file]: 1 },
    // Allowed: an insight and an ordinary vault note.
    "Mote/_insights/2026-12-10 21.00 Weekly Synthesis.md": { [A.file]: 1 },
    "Projects/Beta.md": { [A.file]: 1 },
  };
  const f = indexFixture({
    memos: [A],
    resolvedLinks,
    existingFiles: [
      "Mote/_trash/deleted.md",
      "Mote/_drafts/scratch.md",
      "Mote/2026/2026-01-01 10.00.md",
      "Mote/_insights/2026-12-10 21.00 Weekly Synthesis.md",
      "Projects/Beta.md",
    ],
  });

  const conn = f.connections.getConnections(A);
  assert.deepEqual(
    plain(conn.external.map((entry) => [entry.kind, entry.direction, entry.file])),
    [
      ["insight", "in", "Mote/_insights/2026-12-10 21.00 Weekly Synthesis.md"],
      ["note", "in", "Projects/Beta.md"],
    ]
  );
  assert.equal(conn.external[0].title, "Weekly Synthesis");
  assert.equal(conn.external[1].title, "Beta");
  assert.equal(conn.external[1].folder, "Projects");
  assert.equal(conn.totalCount, conn.lineage.nodes.length - 1 + conn.external.length);
});

test("outgoing and mutual external links resolve through the same gates", () => {
  const A = memo(
    "Mote/2026/A.md",
    "2026-12-11",
    "09:42",
    "Read [[Projects/Beta]] and [[Mote/_trash/deleted]]"
  );
  const f = indexFixture({
    memos: [A],
    resolvedLinks: {
      "Projects/Beta.md": { [A.file]: 1 },
      "Mote/_insights/2026-12-11 08.15 Design Thread.md": { [A.file]: 1 },
    },
    existingFiles: [
      "Projects/Beta.md",
      "Mote/_trash/deleted.md",
      "Mote/_insights/2026-12-11 08.15 Design Thread.md",
    ],
  });

  const conn = f.connections.getConnections(A);
  assert.deepEqual(
    plain(conn.external.map((entry) => [entry.kind, entry.direction])),
    [
      ["insight", "in"],
      ["note", "both"],
    ]
  );
  assert.equal(conn.totalCount, conn.lineage.nodes.length - 1 + conn.external.length);
});

test("external connections sort insights newest first, then notes alphabetically", () => {
  const A = memo("Mote/2026/A.md", "2026-12-11", "09:42", "Ledger redesign");
  const f = indexFixture({
    memos: [A],
    resolvedLinks: {
      "Mote/_insights/2026-12-09 21.00 Older Synthesis.md": { [A.file]: 1 },
      "Mote/_insights/2026-12-11 08.15 Newer Thread.md": { [A.file]: 1 },
      "Projects/Beta.md": { [A.file]: 1 },
      "Alpha.md": { [A.file]: 1 },
    },
    existingFiles: [
      "Mote/_insights/2026-12-09 21.00 Older Synthesis.md",
      "Mote/_insights/2026-12-11 08.15 Newer Thread.md",
      "Projects/Beta.md",
      "Alpha.md",
    ],
  });

  const conn = f.connections.getConnections(A);
  assert.deepEqual(
    plain(conn.external.map((entry) => [entry.kind, entry.title])),
    [
      ["insight", "Newer Thread"],
      ["insight", "Older Synthesis"],
      ["note", "Alpha"],
      ["note", "Beta"],
    ]
  );
});

// ================= notifyMetadataChanged dedup =================

test("notifyMetadataChanged only fires listeners when the external set really changes", () => {
  const A = memo("Mote/2026/A.md", "2026-12-11", "09:42", "Ledger redesign");
  const resolvedLinks = { "Projects/Beta.md": { [A.file]: 1 } };
  const f = indexFixture({
    memos: [A],
    resolvedLinks,
    existingFiles: ["Projects/Beta.md", "Alpha.md"],
  });
  let notified = 0;
  f.connections.onExternalChange(() => notified++);

  // Prime the signature by reading once; nothing changed since, so no notification.
  f.connections.getConnections(A);
  assert.equal(f.connections.notifyMetadataChanged(), false);
  assert.equal(notified, 0);

  // A new incoming external link is a real change.
  resolvedLinks["Alpha.md"] = { [A.file]: 1 };
  assert.equal(f.connections.notifyMetadataChanged(), true);
  assert.equal(notified, 1);

  // Recomputing without touching the graph stays quiet.
  assert.equal(f.connections.notifyMetadataChanged(), false);
  assert.equal(notified, 1);

  // Dropping it is a change again.
  delete resolvedLinks["Alpha.md"];
  assert.equal(f.connections.notifyMetadataChanged(), true);
  assert.equal(notified, 2);
});

test("onExternalChange hands back an unsubscribe", () => {
  const A = memo("Mote/2026/A.md", "2026-12-11", "09:42", "Ledger redesign");
  const resolvedLinks = {};
  const f = indexFixture({
    memos: [A],
    resolvedLinks,
    existingFiles: ["Projects/Beta.md"],
  });
  let notified = 0;
  const off = f.connections.onExternalChange(() => notified++);

  f.connections.getConnections(A);
  resolvedLinks["Projects/Beta.md"] = { [A.file]: 1 };
  assert.equal(f.connections.notifyMetadataChanged(), true);
  assert.equal(notified, 1);

  off();
  delete resolvedLinks["Projects/Beta.md"];
  assert.equal(f.connections.notifyMetadataChanged(), true);
  assert.equal(notified, 1, "an unsubscribed listener must not fire");
});

// ================= getCountsMap =================

test("getCountsMap matches per-memo totals and follows store mutations", () => {
  const A = memo("Mote/2026/A.md", "2026-12-11", "09:42", "Ledger redesign");
  const B = memo(
    "Mote/2026/B.md",
    "2026-12-11",
    "10:05",
    "[[Mote/2026/A|↗]]\n\nFollow up"
  );
  const f = indexFixture({
    memos: [A, B],
    resolvedLinks: { "Projects/Beta.md": { [A.file]: 1 } },
    existingFiles: ["Projects/Beta.md"],
  });

  const counts = f.connections.getCountsMap();
  assert.equal(counts.get(A.file), f.connections.getConnections(A).totalCount);
  assert.equal(counts.get(B.file), 1);

  f.store.removeFile(B.file);
  assert.equal(f.connections.getCountsMap().get(A.file), 1);
});

// ================= Directed lineage =================

test("a linear chain reads chronologically from any seed, with accurate roles", () => {
  // C cites B, B cites A — so A is the root, C the newest leaf.
  const a = memo("Mote/a.md", "2026-01-01", "10:00", "root");
  const b = memo("Mote/b.md", "2026-01-02", "10:00", "[[Mote/a]]\n\nmiddle");
  const c = memo("Mote/c.md", "2026-01-03", "10:00", "[[Mote/b]]\n\nleaf");
  const all = [c, b, a];
  const { outgoing, incoming } = buildMemoLinkGraph(all);

  const fromA = buildDirectedLineage(a, all, outgoing, incoming);
  assert.deepEqual(filesOf(fromA), ["Mote/a.md", "Mote/b.md", "Mote/c.md"]);
  assert.equal(fromA.seedIndex, 0);
  assert.equal(roleOf(fromA, "Mote/a.md"), "self");
  assert.equal(roleOf(fromA, "Mote/b.md"), "child");
  assert.equal(roleOf(fromA, "Mote/c.md"), "descendant");

  const fromB = buildDirectedLineage(b, all, outgoing, incoming);
  assert.deepEqual(filesOf(fromB), ["Mote/a.md", "Mote/b.md", "Mote/c.md"]);
  assert.equal(fromB.seedIndex, 1);
  assert.equal(roleOf(fromB, "Mote/a.md"), "parent");
  assert.equal(roleOf(fromB, "Mote/c.md"), "child");

  const fromC = buildDirectedLineage(c, all, outgoing, incoming);
  assert.deepEqual(filesOf(fromC), ["Mote/a.md", "Mote/b.md", "Mote/c.md"]);
  assert.equal(fromC.seedIndex, 2);
  assert.equal(roleOf(fromC, "Mote/b.md"), "parent");
  assert.equal(roleOf(fromC, "Mote/a.md"), "ancestor");

  assert.equal(fromC.truncated, false);
  assert.equal(fromC.totalReachable, 3);
});

test("a shared hub never pulls in sideways neighbours", () => {
  // A -> Hub <- B: both cite the hub, but A and B know nothing about each other.
  const hub = memo("Mote/hub.md", "2026-01-01", "10:00", "hub");
  const a = memo("Mote/a.md", "2026-01-02", "10:00", "[[Mote/hub]]\n\nfrom A");
  const b = memo("Mote/b.md", "2026-01-03", "10:00", "[[Mote/hub]]\n\nfrom B");
  const all = [hub, a, b];
  const { outgoing, incoming } = buildMemoLinkGraph(all);

  const fromA = buildDirectedLineage(a, all, outgoing, incoming);
  assert.deepEqual(filesOf(fromA), ["Mote/hub.md", "Mote/a.md"]);
  assert.equal(fromA.seedIndex, 1);
  assert.equal(roleOf(fromA, "Mote/hub.md"), "parent");

  const fromHub = buildDirectedLineage(hub, all, outgoing, incoming);
  assert.deepEqual(filesOf(fromHub), ["Mote/hub.md", "Mote/a.md", "Mote/b.md"]);
  assert.equal(fromHub.seedIndex, 0);
  assert.equal(roleOf(fromHub, "Mote/a.md"), "child");
  assert.equal(roleOf(fromHub, "Mote/b.md"), "child");
});

test("mutual links yield a direct `both` role", () => {
  const a = memo("Mote/a.md", "2026-01-01", "10:00", "[[Mote/b]]\n\nfrom A");
  const b = memo("Mote/b.md", "2026-01-02", "10:00", "[[Mote/a]]\n\nfrom B");
  const all = [a, b];
  const { outgoing, incoming } = buildMemoLinkGraph(all);

  const lineage = buildDirectedLineage(a, all, outgoing, incoming);
  const other = lineage.nodes.find((node) => node.memo.file === "Mote/b.md");
  assert.equal(other.role, "both");
  assert.equal(other.direct, true);
  assert.deepEqual(plain(other.outgoing), ["Mote/a.md"]);
  assert.deepEqual(plain(other.incoming), ["Mote/a.md"]);
});

test("cycles terminate without revisiting the seed", () => {
  const a = memo("Mote/a.md", "2026-01-01", "10:00", "[[Mote/b]]");
  const b = memo("Mote/b.md", "2026-01-02", "10:00", "[[Mote/c]]");
  const c = memo("Mote/c.md", "2026-01-03", "10:00", "[[Mote/a]]");
  const all = [a, b, c];
  const { outgoing, incoming } = buildMemoLinkGraph(all);

  const lineage = buildDirectedLineage(a, all, outgoing, incoming);
  assert.deepEqual(filesOf(lineage), ["Mote/a.md", "Mote/b.md", "Mote/c.md"]);
  assert.equal(lineage.seedIndex, 0);
  assert.equal(roleOf(lineage, "Mote/b.md"), "parent");
  assert.equal(roleOf(lineage, "Mote/c.md"), "child");
});

test("self links are ignored", () => {
  const a = memo("Mote/a.md", "2026-01-01", "10:00", "loop [[Mote/a]]");
  const { outgoing, incoming } = buildMemoLinkGraph([a]);
  const lineage = buildDirectedLineage(a, [a], outgoing, incoming);
  assert.deepEqual(filesOf(lineage), ["Mote/a.md"]);
  assert.deepEqual(plain(lineage.nodes[0].outgoing), []);
  assert.deepEqual(plain(lineage.nodes[0].incoming), []);
});

test("same-minute memos keep the earlier file first", () => {
  const first = memo("Mote/2026/2026-01-01 10.00.md", "2026-01-01", "10:00", "first");
  const second = memo(
    "Mote/2026/2026-01-01 10.00.01.md",
    "2026-01-01",
    "10:00",
    "[[Mote/2026/2026-01-01 10.00]]\n\nsecond"
  );
  const all = [second, first];
  const { outgoing, incoming } = buildMemoLinkGraph(all);

  const lineage = buildDirectedLineage(first, all, outgoing, incoming);
  assert.deepEqual(filesOf(lineage), [first.file, second.file]);
  assert.equal(lineage.seedIndex, 0);
});

test("maxNodes keeps direct neighbours and reports the reachable total", () => {
  const seed = memo("Mote/seed.md", "2026-01-01", "09:00", "[[Mote/parent]]");
  const parent = memo("Mote/parent.md", "2026-01-02", "09:00", "[[Mote/grand]]");
  const grand = memo("Mote/grand.md", "2026-01-03", "09:00", "root");
  const child = memo("Mote/child.md", "2026-01-04", "09:00", "[[Mote/seed]]");
  const grandchild = memo("Mote/grandchild.md", "2026-01-05", "09:00", "[[Mote/child]]");
  const all = [seed, parent, grand, child, grandchild];
  const { outgoing, incoming } = buildMemoLinkGraph(all);

  const full = buildDirectedLineage(seed, all, outgoing, incoming);
  assert.equal(full.nodes.length, 5);
  assert.equal(full.truncated, false);
  assert.equal(full.totalReachable, 5);

  // limit 3 keeps the seed plus both direct neighbours, dropping the older
  // grand-parent and the grand-child even though they are newer than the parent.
  const cut = buildDirectedLineage(seed, all, outgoing, incoming, 3);
  assert.equal(cut.nodes.length, 3);
  assert.deepEqual(filesOf(cut), ["Mote/seed.md", "Mote/parent.md", "Mote/child.md"]);
  assert.equal(cut.truncated, true);
  assert.equal(cut.totalReachable, 5);
  assert.equal(cut.seedIndex, 0);
});

test("a seed with no links yields a single node", () => {
  const a = memo("Mote/a.md", "2026-01-01", "10:00", "alone");
  const { outgoing, incoming } = buildMemoLinkGraph([a]);
  const lineage = buildDirectedLineage(a, [a], outgoing, incoming);
  assert.deepEqual(filesOf(lineage), ["Mote/a.md"]);
  assert.equal(lineage.seedIndex, 0);
  assert.equal(lineage.truncated, false);
  assert.equal(lineage.totalReachable, 1);
});

test("links to files outside the memo store are ignored", () => {
  const a = memo("Mote/a.md", "2026-01-01", "10:00", "[[Notes/other]] and [[Mote/b]]");
  const b = memo("Mote/b.md", "2026-01-02", "10:00", "b");
  const { outgoing, incoming } = buildMemoLinkGraph([a, b]);
  assert.deepEqual(plain(outgoing.get("Mote/a.md")), ["Mote/b.md"]);
  const lineage = buildDirectedLineage(a, [a, b], outgoing, incoming);
  assert.deepEqual(filesOf(lineage), ["Mote/a.md", "Mote/b.md"]);
});

// ================= extractWikilinks =================

test("extractWikilinks skips frontmatter, fences, inline code and embeds", () => {
  const markdown = [
    "---",
    "ref: '[[Frontmatter/Target]]'",
    "---",
    "",
    "Body link [[Live/Target]] and embed ![[image.png]].",
    "Heading link [[Live/Target#Section]] and block [[Live/Target#^abc123]].",
    "Aliased [[Live/Target|Readable Alias]].",
    "",
    "```md",
    "[[Fenced/Target]]",
    "```",
    "",
    "Inline `[[Coded/Target]]` stays hidden.",
  ].join("\n");

  assert.deepEqual(
    plain(extractWikilinks(markdown).map((link) => [link.target, link.alias])),
    [
      ["Live/Target", null],
      ["Live/Target", null],
      ["Live/Target", null],
      ["Live/Target", "Readable Alias"],
    ]
  );
});

test("extractWikilinks keeps the raw source text and tolerates empty input", () => {
  assert.deepEqual(plain(extractWikilinks("see [[Mote/a|↗]]").map((l) => l.raw)), [
    "[[Mote/a|↗]]",
  ]);
  assert.deepEqual(plain(extractWikilinks("")), []);
  assert.deepEqual(plain(extractWikilinks(undefined)), []);
});

// ================= extractLeadingQuote =================

test("extractLeadingQuote only accepts a standalone first-line citation", () => {
  const lead = extractLeadingQuote("[[Mote/2026/A|↗]]\n\nFollow up\n\nMore");
  assert.equal(lead.target, "Mote/2026/A");
  assert.equal(lead.bodyWithoutLead, "Follow up\n\nMore");

  // Leading blank lines and a .md suffix are normalised away.
  const padded = extractLeadingQuote("\n\n[[Mote/2026/A.md#heading|↗]]\n\nbody\n\n");
  assert.equal(padded.target, "Mote/2026/A");
  assert.equal(padded.bodyWithoutLead, "body");
});

test("extractLeadingQuote returns null for inline citations, plain links and empty bodies", () => {
  assert.equal(extractLeadingQuote("see [[Mote/2026/A|↗]] here"), null);
  assert.equal(extractLeadingQuote("[[Mote/2026/A]]\n\nbody"), null);
  assert.equal(extractLeadingQuote("[[Mote/2026/A|↗]] extra\n\nbody"), null);
  assert.equal(extractLeadingQuote(""), null);
  assert.equal(extractLeadingQuote("   \n\n"), null);
});

test("extractLeadingQuote handles a link-only body", () => {
  const lead = extractLeadingQuote("[[Mote/2026/A|↗]]");
  assert.equal(lead.target, "Mote/2026/A");
  assert.equal(lead.bodyWithoutLead, "");
});

// ================= formatExcerptLinks / extractBacklinkContext =================

test("formatExcerptLinks strips quote arrows, resolves aliases/paths, and cleans inline markdown", () => {
  assert.equal(
    formatExcerptLinks(
      "## **软件工程** 的 *中间层定律* 与 `snake_case_id` [参考文档](https://example.com) [[Mote/2026/2026-12-11 09.42|↗]] [[Guides/Swiss Typography#Grid]] and [[Foo/Bar|Custom Alias]]"
    ),
    "软件工程 的 中间层定律 与 snake_case_id 参考文档 Swiss Typography and Custom Alias"
  );
  assert.equal(
    formatExcerptLinks(
      "核心主线\n* **过去怎么赢的**：政府主导\n> - [ ] 加一层中间层\n1. 有序列表"
    ),
    "核心主线\n过去怎么赢的：政府主导\n加一层中间层\n有序列表"
  );
});

test("extractBacklinkContext extracts the matching line, skips frontmatter, and falls back", () => {
  const noteWithFrontmatterAndMatch = [
    "---",
    "tags: [review]",
    "ref: '[[Mote/2026/2026-12-11 09.42]]'",
    "---",
    "",
    "# Retro",
    "> - [ ] Inspired by [[Mote/2026/2026-12-11 09.42|this memo]] and [[Docs/Spec#L1]].",
    "Other line.",
  ].join("\n");

  assert.equal(
    extractBacklinkContext(
      noteWithFrontmatterAndMatch,
      "Mote/2026/2026-12-11 09.42.md"
    ),
    "Inspired by this memo and Spec."
  );

  const noteWithBasenameLink = "See also [[2026-12-11 09.42|↗]] when refining layout.";
  assert.equal(
    extractBacklinkContext(noteWithBasenameLink, "Mote/2026/2026-12-11 09.42.md"),
    "See also when refining layout."
  );

  const insightFrontmatterOnly = [
    "---",
    "mote: insight",
    "sources:",
    '  - "[[2026-12-11 09.42]]"',
    "---",
    "",
    "# Weekly Pattern",
    "",
    "You repeatedly came back to reducing visual noise across lists.",
    "",
    "Second paragraph.",
  ].join("\n");

  assert.equal(
    extractBacklinkContext(insightFrontmatterOnly, "Mote/2026/2026-12-11 09.42.md"),
    "You repeatedly came back to reducing visual noise across lists."
  );
});

test("extractBacklinkContext truncates to maxChars and returns an empty string for a blank file", () => {
  const long = `[[Mote/2026/2026-12-11 09.42]] ${"x".repeat(400)}`;
  const excerpt = extractBacklinkContext(long, "Mote/2026/2026-12-11 09.42.md", 40);
  assert.ok(excerpt.length <= 40);
  assert.ok(excerpt.endsWith("…"));
  assert.equal(extractBacklinkContext("", "Mote/2026/2026-12-11 09.42.md"), "");
});

// ================= resolveQuoteTarget =================

test("resolveQuoteTarget resolves live memos and insights but not deleted or trashed targets", () => {
  const A = memo("Mote/2026/A.md", "2026-12-11", "09:42", "Ledger redesign");
  const f = indexFixture({
    memos: [A],
    existingFiles: [
      "Mote/_insights/2026-12-10 21.00 Weekly Synthesis.md",
      "Mote/_trash/2026-12-01 10.00.md",
    ],
  });

  const liveMemo = f.connections.resolveQuoteTarget("Mote/2026/A", "Mote/2026/B.md");
  assert.equal(liveMemo.kind, "memo");
  assert.equal(liveMemo.memo.file, A.file);

  const insight = f.connections.resolveQuoteTarget(
    "Mote/_insights/2026-12-10 21.00 Weekly Synthesis",
    "Mote/2026/B.md"
  );
  assert.equal(insight.kind, "insight");
  assert.equal(insight.title, "Weekly Synthesis");

  const trashed = f.connections.resolveQuoteTarget(
    "Mote/_trash/2026-12-01 10.00",
    "Mote/2026/B.md"
  );
  assert.deepEqual(plain([trashed.kind, trashed.rawTarget]), [
    "missing",
    "Mote/_trash/2026-12-01 10.00",
  ]);

  const deleted = f.connections.resolveQuoteTarget("Mote/2026/Gone", "Mote/2026/B.md");
  assert.equal(deleted.kind, "missing");
  assert.equal(deleted.rawTarget, "Mote/2026/Gone");
});

test("a qualified path link never falls back to a same-basename memo in another folder", () => {
  const live = memo(
    "Mote/2026/2026-12-11 09.42.md",
    "2026-12-11",
    "09:42",
    "Ledger redesign"
  );
  const fromTrash = memo(
    "Mote/2026/child-trash.md",
    "2026-12-11",
    "10:05",
    "[[Mote/_trash/2026-12-11 09.42]]\n\nfrom trash"
  );
  const fromArchive = memo(
    "Mote/2026/child-archive.md",
    "2026-12-11",
    "10:06",
    "[[Archive/2026-12-11 09.42]]\n\nfrom archive"
  );
  const fromBare = memo(
    "Mote/2026/child-bare.md",
    "2026-12-11",
    "10:07",
    "[[2026-12-11 09.42]]\n\nfrom bare name"
  );
  const all = [live, fromTrash, fromArchive, fromBare];

  const { outgoing, incoming } = buildMemoLinkGraph(all);
  assert.deepEqual(plain(outgoing.get(fromTrash.file) ?? []), []);
  assert.deepEqual(plain(outgoing.get(fromArchive.file) ?? []), []);
  assert.deepEqual(plain(outgoing.get(fromBare.file)), [live.file]);
  assert.deepEqual(plain(incoming.get(live.file)), [fromBare.file]);

  const f = indexFixture({
    memos: [live],
    existingFiles: [
      "Mote/_trash/2026-12-11 09.42.md",
      "Archive/2026-12-11 09.42.md",
    ],
  });

  for (const rawTarget of [
    "Mote/_trash/2026-12-11 09.42",
    "Archive/2026-12-11 09.42",
  ]) {
    const resolved = f.connections.resolveQuoteTarget(rawTarget, fromBare.file);
    assert.equal(resolved.kind, "missing", rawTarget);
    assert.equal(resolved.rawTarget, rawTarget);
  }

  const bare = f.connections.resolveQuoteTarget(
    "2026-12-11 09.42",
    fromBare.file
  );
  assert.equal(bare.kind, "memo");
  assert.equal(bare.memo.file, live.file);
});

test("resolveQuoteTarget falls back to the vault for an insight metadataCache has not indexed", () => {
  const f = indexFixture({
    unindexedFiles: ["Mote/_insights/2026-12-11 08.15 Design Thread.md"],
  });

  const resolved = f.connections.resolveQuoteTarget(
    "Mote/_insights/2026-12-11 08.15 Design Thread",
    "Mote/2026/B.md"
  );
  assert.equal(resolved.kind, "insight");
  assert.equal(resolved.file, "Mote/_insights/2026-12-11 08.15 Design Thread.md");
  assert.equal(resolved.title, "Design Thread");
});

test("the vault fallback still refuses trashed and non-insight internal files", () => {
  const f = indexFixture({
    unindexedFiles: [
      "Mote/_trash/2026-12-11 09.42.md",
      "Mote/_drafts/scratch.md",
      "Projects/Beta.md",
    ],
  });

  for (const rawTarget of [
    "Mote/_trash/2026-12-11 09.42",
    "Mote/_drafts/scratch",
    "Projects/Beta",
  ]) {
    const resolved = f.connections.resolveQuoteTarget(rawTarget, "Mote/2026/B.md");
    assert.equal(resolved.kind, "missing", rawTarget);
  }
});
