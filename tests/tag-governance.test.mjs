import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

async function load(entryPoints) {
  const bundle = await build({
    entryPoints,
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["obsidian"],
  });
  const module = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require: () => obsidianStub(),
  });
  return module.exports;
}

const governance = await load(["src/tag-governance.ts"]);
const filters = await load(["src/saved-filters.ts"]);

async function loadStore() {
  const bundle = await build({
    entryPoints: ["src/store.ts"],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["obsidian"],
  });
  const module = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require: () => ({ TFile, normalizePath: (p) => p }),
  });
  return module.exports;
}

class TFile {
  constructor(path, content = "") {
    this.path = path;
    this.name = path.split("/").at(-1);
    this.extension = "md";
    this.content = content;
  }
}

const {
  renameTagInContent,
  removeTagInContent,
  addTagToContent,
  mergeMemosContent,
  validateTagName,
  migrateTagInList,
  migrateTagInQuery,
  bulkDeleteMemos,
  mergeSelectedMemos,
} = governance;
const { matchesSavedFilter, countSavedFilter } = filters;

// ---------- renameTagInContent ----------

test("renameTagInContent rewrites a plain tag", () => {
  assert.equal(
    renameTagInContent("今天写了点东西 #work", "work", "job"),
    "今天写了点东西 #job"
  );
});

test("renameTagInContent cascades into hierarchical children", () => {
  assert.equal(
    renameTagInContent("#work #work/sub #work/sub/deep #workshop", "work", "job"),
    "#job #job/sub #job/sub/deep #workshop"
  );
});

test("renameTagInContent can leave children alone", () => {
  assert.equal(
    renameTagInContent("#work #work/sub", "work", "job", false),
    "#job #work/sub"
  );
});

test("renameTagInContent drops the occurrence when the target tag already exists", () => {
  assert.equal(
    renameTagInContent("甲 #job 乙 #work", "work", "job"),
    "甲 #job 乙"
  );
  assert.equal(
    renameTagInContent("#work #work", "work", "job"),
    "#job"
  );
  assert.equal(
    renameTagInContent("#job/sub #work/sub", "work", "job"),
    "#job/sub"
  );
});

test("renameTagInContent never touches URL fragments or wiki headings", () => {
  const link = "[link](https://example.com#rd)";
  const wiki = "[[Note#rd]]";
  assert.equal(
    renameTagInContent(`${link} ${wiki} #rd`, "rd", "reading"),
    `${link} ${wiki} #reading`
  );
  assert.equal(
    renameTagInContent(`${link} ${wiki}`, "rd", "reading"),
    `${link} ${wiki}`
  );
});

test("renameTagInContent is a no-op for empty or identical names", () => {
  assert.equal(renameTagInContent("x #work", "work", "#work"), "x #work");
  assert.equal(renameTagInContent("x #work", "work", ""), "x #work");
  assert.equal(renameTagInContent("x #work", "", "job"), "x #work");
  assert.equal(renameTagInContent("x #work", "missing", "job"), "x #work");
});

// ---------- removeTagInContent ----------

test("removeTagInContent removes the target and its children", () => {
  assert.equal(
    removeTagInContent("正文 #work 更多 #work/sub", "work"),
    "正文 更多"
  );
  assert.equal(
    removeTagInContent("正文 #work 更多 #work/sub", "work", false),
    "正文 更多 #work/sub"
  );
});

test("removeTagInContent preserves non-tag URLs and wikilinks", () => {
  const link = "[fish](https://example.com/a#rd)";
  const wiki = "[[Note#rd]]";
  assert.equal(
    removeTagInContent(`${link} ${wiki} #rd`, "rd"),
    `${link} ${wiki}`
  );
  assert.equal(removeTagInContent(link, "rd"), link);
});

test("removeTagInContent refuses to empty a tag-only memo", () => {
  assert.equal(removeTagInContent("#work", "work"), "#work");
  assert.equal(removeTagInContent("  #work  \n", "work"), "  #work  \n");
  assert.equal(removeTagInContent("#work/sub", "work"), "#work/sub");
});

test("removeTagInContent refuses to leave a reserved-tag-only blank card", () => {
  assert.equal(removeTagInContent("#work #置顶", "work"), "#work #置顶");
  assert.equal(removeTagInContent("#work #收藏", "work"), "#work #收藏");
  assert.equal(removeTagInContent("#work #置顶 #收藏", "work"), "#work #置顶 #收藏");
});

test("consecutive leading tags never truncate the prose behind them", () => {
  assert.equal(removeTagInContent("#a  #a/sub text", "a"), "text");
  assert.equal(removeTagInContent("line1\n#a  #a/sub\nline2", "a"), "line1\n\nline2");
  assert.equal(removeTagInContent("#a #a/sub，你好", "a"), "，你好");
  assert.equal(
    removeTagInContent("#a #b #a text", "a"),
    "#b text"
  );
});

test("renameTagInContent keeps prose after two leading tags", () => {
  assert.equal(
    renameTagInContent("  #a #a/sub text", "a", "b"),
    "  #b #b/sub text"
  );
  assert.equal(renameTagInContent("#a #b #a", "a", "b"), "#b");
});

// ---------- validateTagName ----------

/** vm 里造出来的对象原型不同，deepEqual 会因为原型不等而失败，先搬回本 realm。 */
const plain = (value) => JSON.parse(JSON.stringify(value));

test("validateTagName normalizes and accepts legal names", () => {
  assert.deepEqual(plain(validateTagName("#work")), { ok: true, tag: "work" });
  assert.deepEqual(plain(validateTagName("  工作/日报 ")), { ok: true, tag: "工作/日报" });
  assert.deepEqual(plain(validateTagName("my-tag")), { ok: true, tag: "my-tag" });
});

test("validateTagName rejects empty, malformed, numeric and reserved names", () => {
  assert.equal(validateTagName("").errorKey, "tags.rename.empty");
  assert.equal(validateTagName("   # ").errorKey, "tags.rename.empty");
  assert.equal(validateTagName("a b").errorKey, "tags.invalidName");
  assert.equal(validateTagName("work/").errorKey, "tags.invalidName");
  assert.equal(validateTagName("a//b").errorKey, "tags.invalidName");
  assert.equal(validateTagName("/lead").errorKey, "tags.invalidName");
  assert.equal(validateTagName("123").errorKey, "tags.invalidName");
  assert.equal(validateTagName("置顶").errorKey, "tags.reservedForbidden");
  assert.equal(validateTagName("收藏").errorKey, "tags.reservedForbidden");
  assert.deepEqual(plain(validateTagName("置顶").params), { tag: "置顶" });
});

test("validateTagName blocks self and self-child renames", () => {
  assert.equal(
    validateTagName("work", { from: "work", includeChildren: true }).errorKey,
    "tags.rename.same"
  );
  const child = validateTagName("#work/sub", { from: "work", includeChildren: true });
  assert.equal(child.errorKey, "tags.selfChildForbidden");
  assert.deepEqual(plain(child.params), { from: "work" });
  assert.equal(validateTagName("work/sub", { from: "work", includeChildren: false }).ok, true);
  assert.equal(validateTagName("job", { from: "work", includeChildren: true }).ok, true);
});

test("rename and add refuse illegal target names", () => {
  assert.equal(renameTagInContent("x #work", "work", "a b"), "x #work");
  assert.equal(renameTagInContent("x #work", "work", "置顶"), "x #work");
  assert.equal(renameTagInContent("x #work", "work", "work/sub"), "x #work");
  assert.equal(addTagToContent("正文", "a b"), "正文");
  assert.equal(addTagToContent("正文", "123"), "正文");
  assert.equal(addTagToContent("正文", "置顶"), "正文");
});

// ---------- tag migration helpers ----------

test("migrateTagInList rewrites, removes and dedupes", () => {
  assert.deepEqual(
    [...migrateTagInList(["work", "work/sub", "workshop"], "work", "job")],
    ["job", "job/sub", "workshop"]
  );
  assert.deepEqual(
    [...migrateTagInList(["work", "work/sub", "workshop"], "work", "job", false)],
    ["job", "work/sub", "workshop"]
  );
  assert.deepEqual(
    [...migrateTagInList(["work", "work/sub", "job"], "work", "job")],
    ["job", "job/sub"]
  );
  assert.deepEqual([...migrateTagInList(["work", "work/sub"], "work", null)], []);
  assert.deepEqual([...migrateTagInList(["Work", "work"], "work", "job")], ["Work", "job"]);
});

test("migrateTagInQuery rewrites tag tokens and keeps other operators", () => {
  assert.equal(
    migrateTagInQuery("#work -draft date:2026-01-01", "work", "job"),
    "#job -draft date:2026-01-01"
  );
  assert.equal(
    migrateTagInQuery("#work/sub #work", "work", "job"),
    "#job/sub #job"
  );
  assert.equal(
    migrateTagInQuery("-#work #work", "work", "job"),
    "-#job"
  );
  assert.equal(migrateTagInQuery("#work -#work", "work", null), "");
  assert.equal(migrateTagInQuery("-#work keep", "work", null), "keep");
  assert.equal(migrateTagInQuery("#workshop", "work", "job"), "#workshop");
  assert.equal(migrateTagInQuery("#job #work", "work", "job"), "#job");
});

// ---------- addTagToContent ----------

test("addTagToContent appends cleanly without duplicating an existing tag", () => {
  assert.equal(addTagToContent("正文", "review"), "正文 #review");
  assert.equal(addTagToContent("正文 #review", "review"), "正文 #review");
  // 只认完全相同的标签；带子标签不等于已经带了这个标签。
  assert.equal(addTagToContent("正文 #review/sub", "review"), "正文 #review/sub #review");
  assert.equal(addTagToContent("正文\n\n", "#review"), "正文 #review");
  assert.equal(addTagToContent("", "review"), "#review");
  assert.equal(addTagToContent("正文", "  "), "正文");
});

test("addTagToContent ignores a URL fragment that looks like the tag", () => {
  const link = "[fish](https://example.com/a#rd)";
  assert.equal(addTagToContent(link, "rd"), `${link} #rd`);
});

// ---------- mergeMemosContent ----------

function memo(file, date, time, content) {
  return {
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
  };
}

test("mergeMemosContent orders chronologically, divides, and dedupes tags", () => {
  const later = memo("Mote/2026/2026-03-02 09.00.md", "2026-03-02", "09:00", "第二条 #b #a");
  const earlier = memo("Mote/2026/2026-03-01 08.00.md", "2026-03-01", "08:00", "第一条 #a");
  assert.equal(
    mergeMemosContent([later, earlier]),
    [
      "**2026-03-01 08:00**\n第一条",
      "---",
      "**2026-03-02 09:00**\n第二条",
      "#a #b",
    ].join("\n\n")
  );
});

test("mergeMemosContent skips empty sections but keeps reserved tags", () => {
  const a = memo("Mote/2026/2026-03-01 08.00.md", "2026-03-01", "08:00", "正文 #置顶");
  const blank = memo("Mote/2026/2026-03-01 09.00.md", "2026-03-01", "09:00", "#only");
  // 空段不产出小标题，但它的标签仍然汇进末尾那一行；保留标签排在最后。
  assert.equal(mergeMemosContent([a, blank]), "**2026-03-01 08:00**\n正文\n\n#only #置顶");
});

test("mergeMemosContent keeps a reserved-tag-only memo as a footer pill", () => {
  const a = memo("Mote/2026/2026-03-01 08.00.md", "2026-03-01", "08:00", "正文 #收藏");
  const reservedOnly = memo("Mote/2026/2026-03-01 09.00.md", "2026-03-01", "09:00", "#置顶");
  assert.equal(mergeMemosContent([a, reservedOnly]), "**2026-03-01 08:00**\n正文\n\n#收藏 #置顶");
});

test("mergeMemosContent ties break on file path", () => {
  const first = memo("Mote/2026/2026-03-01 08.00.md", "2026-03-01", "08:00", "甲");
  const second = memo("Mote/2026/2026-03-01 08.00.01.md", "2026-03-01", "08:00", "乙");
  assert.equal(
    mergeMemosContent([second, first]),
    "**2026-03-01 08:00**\n甲\n\n---\n\n**2026-03-01 08:00**\n乙"
  );
});

// ---------- matchesSavedFilter ----------

const now = new Date(2026, 11, 12, 10, 0, 0); // 2026-12-12, a Saturday

function tagged(overrides) {
  return Object.assign(
    memo("Mote/2026/2026-12-12 10.00.md", "2026-12-12", "10:00", "body"),
    { tags: [] },
    overrides
  );
}

test("matchesSavedFilter applies the preset", () => {
  const todo = tagged({ hasOpenTask: true, content: "- [ ] 买牛奶" });
  const plain = tagged({ content: "普通笔记" });
  assert.equal(matchesSavedFilter(todo, { id: "1", name: "todo", query: "", preset: "todo" }, now), true);
  assert.equal(matchesSavedFilter(plain, { id: "1", name: "todo", query: "", preset: "todo" }, now), false);
  assert.equal(matchesSavedFilter(plain, { id: "1", name: "all", query: "", preset: "all" }, now), true);
  assert.equal(matchesSavedFilter(plain, { id: "1", name: "all", query: "" }, now), true);
});

test("matchesSavedFilter applies the preset with no query", () => {
  const starred = tagged({ isStarred: true, tags: ["work"] });
  const pinned = tagged({ isPinned: true, tags: ["work"] });
  const untagged = tagged({ tags: ["置顶"] });
  const withImage = tagged({ hasImage: true, tags: ["work"] });
  const withLink = tagged({ hasLink: true, tags: ["work"] });
  const today = tagged({ date: "2026-12-12", datetime: new Date(2026, 11, 12, 9, 0) });
  const thisWeek = tagged({ date: "2026-12-09", datetime: new Date(2026, 11, 9, 9, 0) });
  const lastWeek = tagged({ date: "2026-11-30", datetime: new Date(2026, 10, 30, 9, 0) });

  const hit = (preset, memo) =>
    matchesSavedFilter(memo, { id: "1", name: preset, query: "", preset }, now);

  assert.equal(hit("starred", starred), true);
  assert.equal(hit("starred", pinned), false);
  assert.equal(hit("pinned", pinned), true);
  assert.equal(hit("no-tag", untagged), true);
  assert.equal(hit("no-tag", starred), false);
  assert.equal(hit("with-image", withImage), true);
  assert.equal(hit("with-image", starred), false);
  assert.equal(hit("with-link", withLink), true);
  assert.equal(hit("with-link", starred), false);
  assert.equal(hit("today", today), true);
  assert.equal(hit("today", thisWeek), false);
  assert.equal(hit("week", thisWeek), true);
  assert.equal(hit("week", lastWeek), false);
});

test("matchesSavedFilter combines preset and search query", () => {
  const work = tagged({
    hasOpenTask: true,
    content: "- [ ] 写周报",
    tags: ["work"],
  });
  const draft = tagged({
    hasOpenTask: true,
    content: "- [ ] 写周报 draft",
    tags: ["work", "draft"],
  });

  const filter = { id: "1", name: "work todo", query: "#work -draft", preset: "todo" };
  assert.equal(matchesSavedFilter(work, filter, now), true);
  assert.equal(matchesSavedFilter(draft, filter, now), false);

  const noPreset = { id: "2", name: "work", query: "#work -draft" };
  assert.equal(matchesSavedFilter(draft, noPreset, now), false);
  assert.equal(matchesSavedFilter(work, noPreset, now), true);
});

test("countSavedFilter counts the matching memos", () => {
  const memos = [
    tagged({ hasOpenTask: true, tags: ["work"] }),
    tagged({ hasOpenTask: true, tags: ["work", "draft"] }),
    tagged({ tags: ["work"] }),
  ];
  assert.equal(
    countSavedFilter(memos, { id: "1", name: "x", query: "#work", preset: "todo" }, now),
    2
  );
});

test("countSavedFilter parses the query once and keeps every clause", () => {
  const memos = [
    tagged({ content: "写周报", tags: ["work"], date: "2026-12-12" }),
    tagged({ content: "写周报 draft", tags: ["work", "draft"], date: "2026-12-12" }),
    tagged({ content: "写周报", tags: ["work"], date: "2026-11-01" }),
    tagged({ content: "读书", tags: ["reading"], date: "2026-12-12" }),
  ];
  assert.equal(
    countSavedFilter(
      memos,
      { id: "1", name: "x", query: "#work 周报 -draft after:2026-12-01" },
      now
    ),
    1
  );
  assert.equal(
    countSavedFilter(memos, { id: "2", name: "x", query: "  " }, now),
    memos.length
  );
});

// ---------- batch failures ----------

test("bulkDeleteMemos reports write failures in failed, not skipped", async () => {
  const first = memo("Mote/2026/2026-03-01 08.00.md", "2026-03-01", "08:00", "甲");
  const second = memo("Mote/2026/2026-03-01 09.00.md", "2026-03-01", "09:00", "乙");
  const store = {
    deleteMemo: async (m) => {
      if (m.file === first.file) throw new Error("locked");
    },
  };
  const result = await bulkDeleteMemos(store, [first, second]);
  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 0);
  assert.deepEqual(plain(result.failed), [{ file: first.file, error: "locked" }]);
});

test("mergeSelectedMemos reports an addMemo failure and leaves nothing half-done", async () => {
  const first = memo("Mote/2026/2026-03-01 08.00.md", "2026-03-01", "08:00", "甲");
  const second = memo("Mote/2026/2026-03-01 09.00.md", "2026-03-01", "09:00", "乙");
  let deletes = 0;
  const store = {
    addMemo: async () => {
      throw new Error("disk full");
    },
    deleteMemo: async () => {
      deletes++;
    },
  };
  const result = await mergeSelectedMemos(store, [first, second]);
  assert.equal(result.updated, 0);
  assert.equal(result.skipped, 0);
  assert.equal(deletes, 0);
  assert.deepEqual(plain(result.failed), [{ file: "(merged)", error: "disk full" }]);
});

test("mergeSelectedMemos reports the created file and carries over delete failures", async () => {
  const first = memo("Mote/2026/2026-03-01 08.00.md", "2026-03-01", "08:00", "甲");
  const second = memo("Mote/2026/2026-03-01 09.00.md", "2026-03-01", "09:00", "乙");
  const store = {
    addMemo: async () => "Mote/2026/2026-03-02 10.00.md",
    deleteMemo: async (m) => {
      if (m.file === second.file) throw new Error("locked");
    },
  };
  const result = await mergeSelectedMemos(store, [first, second]);
  assert.equal(result.createdFile, "Mote/2026/2026-03-02 10.00.md");
  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 0);
  assert.deepEqual(plain(result.failed), [{ file: second.file, error: "locked" }]);
});

// ---------- MemoStore reload ----------

test("reloadAll shares the in-flight scan and flips isLoaded", async () => {
  const { MemoStore } = await loadStore();
  const file = new TFile("Mote/2026/2026-10-21 10.00.md", "hello #work\n");
  const files = new Map([[file.path, file]]);
  let reads = 0;
  const vault = {
    getMarkdownFiles: () => [...files.values()],
    getAbstractFileByPath: (path) => files.get(path),
    read: async (f) => {
      reads++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return f.content;
    },
    createFolder: async () => {},
    create: async (path, content) => {
      const created = new TFile(path, content);
      files.set(path, created);
      return created;
    },
    modify: async (f, content) => {
      f.content = content;
    },
  };
  const store = new MemoStore({ vault, fileManager: {} }, { folder: "Mote", useTrash: false });

  assert.equal(store.isLoaded(), false);
  const first = store.reloadAll();
  const second = store.reloadAll();
  await second;
  // 第二次调用必须等第一次扫描完成，而不是立刻返回一个空列表。
  assert.equal(store.getAll().length, 1);
  assert.equal(reads, 1);
  await first;
  assert.equal(store.isLoaded(), true);

  await store.reloadAll();
  assert.equal(reads, 2);
});

test("addMemo returns the created file path", async () => {
  const { MemoStore } = await loadStore();
  const files = new Map();
  const vault = {
    getMarkdownFiles: () => [...files.values()],
    getAbstractFileByPath: (path) => files.get(path),
    read: async (f) => f.content,
    createFolder: async () => {},
    create: async (path, content) => {
      const created = new TFile(path, content);
      files.set(path, created);
      return created;
    },
    modify: async (f, content) => {
      f.content = content;
    },
  };
  const store = new MemoStore({ vault, fileManager: {} }, { folder: "Mote", useTrash: false });
  const path = await store.addMemo("hello", new Date(2026, 9, 21, 10, 0));
  assert.equal(path, "Mote/2026/2026-10-21 10.00.md");
  assert.equal(await store.addMemo("   ", new Date(2026, 9, 21, 10, 0)), undefined);
});
