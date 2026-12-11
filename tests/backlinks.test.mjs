import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

const bundle = await build({
  entryPoints: ["src/backlinks.ts"],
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
});

const { buildBacklinksMap, extractBacklinkContext, formatExcerptLinks } = mod.exports;

const memo = (file, date, time, content) => ({
  file,
  date,
  time,
  datetime: new Date(`${date}T${time}:00`),
  content,
  tags: [],
  isPinned: false,
  isStarred: false,
});

test("buildBacklinksMap classifies memo, insight, and note and filters invalid sources/targets", () => {
  const targetA = memo(
    "Mote/2026/2026-12-11 09.42.md",
    "2026-12-11",
    "09:42",
    "Ledger redesign"
  );
  const srcMemoOld = memo(
    "Mote/2026/2026-12-09 08.10.md",
    "2026-12-09",
    "08:10",
    "Follow up [[Mote/2026/2026-12-11 09.42|↗]] #design"
  );
  const srcMemoNew = memo(
    "Mote/2026/2026-12-11 10.05.md",
    "2026-12-11",
    "10:05",
    "Compare with [[Mote/2026/2026-12-11 09.42|earlier idea]]"
  );

  const resolvedLinks = {
    // Self-link should be ignored
    "Mote/2026/2026-12-11 09.42.md": {
      "Mote/2026/2026-12-11 09.42.md": 1,
    },
    // Trash source should be ignored
    "Mote/_trash/deleted.md": {
      "Mote/2026/2026-12-11 09.42.md": 1,
    },
    // Memos
    [srcMemoOld.file]: { [targetA.file]: 1 },
    [srcMemoNew.file]: { [targetA.file]: 1, "OtherVaultNote.md": 1 },
    // Insights
    "Mote/_insights/2026-12-10 21.00 Weekly Synthesis.md": { [targetA.file]: 1 },
    "Mote/_insights/2026-12-11 08.15 Design Thread.md": { [targetA.file]: 1 },
    // Regular notes
    "Projects/Beta.md": { [targetA.file]: 1 },
    "Alpha.md": { [targetA.file]: 2 },
  };

  const map = buildBacklinksMap(resolvedLinks, [targetA, srcMemoOld, srcMemoNew], "/Mote/");

  assert.equal(map.has("OtherVaultNote.md"), false);
  const entries = map.get(targetA.file);
  assert.ok(entries);
  assert.equal(entries.length, 6);

  // Deterministic order: memo newest -> insight newest -> note alphabetical
  assert.deepEqual(
    Array.from(entries, (e) => [e.kind, e.title, e.folder]),
    [
      ["memo", "2026-12-11 10:05", undefined],
      ["memo", "2026-12-09 08:10", undefined],
      ["insight", "Design Thread", undefined],
      ["insight", "Weekly Synthesis", undefined],
      ["note", "Alpha", undefined],
      ["note", "Beta", "Projects"],
    ]
  );

  assert.equal(entries[0].excerpt, "Compare with earlier idea");
  assert.equal(entries[1].excerpt, "Follow up");
});

test("extractBacklinkContext extracts matching line, skips frontmatter, and falls back for insights", () => {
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
    extractBacklinkContext(noteWithFrontmatterAndMatch, "Mote/2026/2026-12-11 09.42.md"),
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
