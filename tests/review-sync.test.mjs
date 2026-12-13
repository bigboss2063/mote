import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

async function load() {
  const bundle = await build({
    entryPoints: ["src/review-sync.ts"],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["obsidian"],
  });
  const module = { exports: {} };
  const memory = new Map();
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    require: () =>
      obsidianStub({
        normalizePath: (p) =>
          String(p)
            .replace(/\\/g, "/")
            .replace(/\/{2,}/g, "/")
            .replace(/^\.\//, "")
            .replace(/\/$/, ""),
      }),
    console: { error() {}, warn() {}, log() {} },
    window: {
      setTimeout,
      clearTimeout,
      localStorage: {
        getItem: (key) => (memory.has(key) ? memory.get(key) : null),
        setItem: (key, value) => memory.set(key, value),
      },
    },
  });
  return module.exports;
}

const sync = await load();

const TODAY = "2026-12-12";

const plain = (value) => JSON.parse(JSON.stringify(value));

/** updatedAt 只是「什么时候写的」，比较内容时不该让它碍事。 */
const withoutTs = (value) => ({ ...plain(value), updatedAt: 0 });

const memoryStorage = (seed = {}) => {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, value),
  };
};

/** 一个假的 `_review-state.json`：readFile / writeFile 都在内存里。 */
const vaultFile = (initial = null) => {
  let content = initial;
  return {
    readFile: async () => content,
    writeFile: async (data) => {
      content = data;
    },
    get content() {
      return content;
    },
    get state() {
      return content === null ? null : JSON.parse(content);
    },
  };
};

const deck = (date, files, reviewedFiles = [], updatedAt = 0) => ({
  date,
  files,
  reviewedFiles,
  updatedAt,
});

const state = (overrides = {}) => ({
  version: 1,
  decks: {},
  archivedFiles: [],
  recentShown: [],
  lastRemindedDate: null,
  updatedAt: 0,
  ...overrides,
});

const newStore = (file, fallbackStorage, flushDelayMs = 5) =>
  new sync.ReviewSyncStore({
    readFile: file.readFile,
    writeFile: file.writeFile,
    fallbackStorage,
    flushDelayMs,
  });

// ================= mergeReviewStates =================

test("archivedFiles merge as a union so neither device loses a dismissal", () => {
  const merged = sync.mergeReviewStates(
    state({ archivedFiles: ["Mote/2026/a.md"] }),
    state({ archivedFiles: ["Mote/2026/b.md", "Mote/2026/a.md"] })
  );
  assert.deepEqual(plain(merged.archivedFiles).sort(), [
    "Mote/2026/a.md",
    "Mote/2026/b.md",
  ]);
});

test("reviewing card A on one device and card B on another keeps both", () => {
  const phone = state({
    decks: {
      default: deck(TODAY, ["a.md", "b.md"], ["a.md"], 100),
    },
  });
  const desktop = state({
    decks: {
      default: deck(TODAY, ["a.md", "b.md"], ["b.md"], 200),
    },
  });
  const merged = sync.mergeReviewStates(phone, desktop);
  assert.equal(merged.decks.default.date, TODAY);
  assert.deepEqual(plain(merged.decks.default.files), ["a.md", "b.md"]);
  assert.deepEqual(plain(merged.decks.default.reviewedFiles).sort(), [
    "a.md",
    "b.md",
  ]);
  assert.equal(merged.decks.default.updatedAt, 200);
});

test("a rerolled deck replaces the old files and drops reviews of cards that are gone", () => {
  const merged = sync.mergeReviewStates(
    state({
      decks: { default: deck(TODAY, ["f.md", "g.md"], [], 200) },
    }),
    state({
      decks: { default: deck(TODAY, ["a.md", "b.md"], ["a.md", "ghost.md"], 100) },
    })
  );
  // 换一批之后只剩新牌，旧牌和它们的已回顾状态都不该复活。
  assert.deepEqual(plain(merged.decks.default.files), ["f.md", "g.md"]);
  assert.deepEqual(plain(merged.decks.default.reviewedFiles), []);
  assert.equal(merged.decks.default.updatedAt, 200);
});

test("the deck with the newer date wins outright", () => {
  const merged = sync.mergeReviewStates(
    state({ decks: { default: deck("2026-12-11", ["old.md"], [], 999) } }),
    state({ decks: { default: deck("2026-12-12", ["new.md"], [], 1) } })
  );
  assert.equal(merged.decks.default.date, "2026-12-12");
  assert.deepEqual(plain(merged.decks.default.files), ["new.md"]);
});

test("decks for different rules never clobber each other", () => {
  const merged = sync.mergeReviewStates(
    state({ decks: { default: deck(TODAY, ["a.md"]) } }),
    state({ decks: { reading: deck(TODAY, ["b.md"]) } })
  );
  assert.deepEqual(Object.keys(merged.decks).sort(), ["default", "reading"]);
  assert.deepEqual(plain(merged.decks.reading.files), ["b.md"]);
});

test("recentShown merges newest-first, deduplicated and capped", () => {
  const local = Array.from({ length: 40 }, (_, i) => `local-${i}.md`);
  const remote = Array.from({ length: 40 }, (_, i) => `remote-${i}.md`);
  const merged = sync.mergeReviewStates(
    state({ recentShown: local }),
    state({ recentShown: remote })
  );
  assert.equal(merged.recentShown.length, sync.RECENT_SHOWN_LIMIT);
  assert.equal(merged.recentShown[0], "local-0.md");
  assert.equal(new Set(merged.recentShown).size, merged.recentShown.length);

  const duplicated = sync.mergeReviewStates(
    state({ recentShown: ["a.md", "b.md"] }),
    state({ recentShown: ["b.md", "c.md"] })
  );
  assert.deepEqual(plain(duplicated.recentShown), ["a.md", "b.md", "c.md"]);
});

test("lastRemindedDate keeps the later date and tolerates nulls", () => {
  assert.equal(
    sync.mergeReviewStates(
      state({ lastRemindedDate: "2026-12-11" }),
      state({ lastRemindedDate: "2026-12-12" })
    ).lastRemindedDate,
    "2026-12-12"
  );
  assert.equal(
    sync.mergeReviewStates(
      state({ lastRemindedDate: null }),
      state({ lastRemindedDate: "2026-12-12" })
    ).lastRemindedDate,
    "2026-12-12"
  );
  assert.equal(
    sync.mergeReviewStates(state(), state()).lastRemindedDate,
    null
  );
});

test("normalizeReviewState survives malformed payloads", () => {
  for (const junk of [null, 42, "nope", [], { decks: 3 }]) {
    assert.deepEqual(plain(sync.normalizeReviewState(junk)), plain(sync.emptyReviewState()));
  }
  const normalized = sync.normalizeReviewState({
    version: 1,
    decks: {
      good: { date: TODAY, files: ["a.md", 7], reviewedFiles: ["a.md", "b.md"] },
      bad: { files: [] },
    },
    archivedFiles: ["x.md", 3],
    recentShown: ["y.md", null],
    lastRemindedDate: "",
    updatedAt: "soon",
  });
  assert.deepEqual(plain(normalized.decks.good), {
    date: TODAY,
    files: ["a.md"],
    reviewedFiles: ["a.md"],
    updatedAt: 0,
  });
  assert.equal(normalized.decks.bad, undefined);
  assert.deepEqual(plain(normalized.archivedFiles), ["x.md"]);
  assert.deepEqual(plain(normalized.recentShown), ["y.md"]);
  assert.equal(normalized.lastRemindedDate, null);
  assert.equal(normalized.updatedAt, 0);
});

test("reviewStatePath lands inside the memo folder", () => {
  assert.equal(sync.reviewStatePath("Mote"), "Mote/_review-state.json");
  assert.equal(sync.reviewStatePath("Mote/"), "Mote/_review-state.json");
  assert.equal(sync.reviewStatePath(""), sync.REVIEW_STATE_FILE);
});

// ================= ReviewSyncStore =================

test("first run migrates the legacy localStorage deck, recentShown and archivedFiles", async () => {
  const legacy = memoryStorage({
    "mote:daily-review:v1": JSON.stringify({
      date: TODAY,
      files: ["Mote/2026/a.md"],
      reviewedFiles: ["Mote/2026/a.md"],
    }),
    "memoria:smart-review:recent": JSON.stringify(["Mote/2026/b.md"]),
  });
  const file = vaultFile(null);
  const store = newStore(file, legacy);

  const loaded = await store.load(["Mote/2026/archived.md"], undefined);

  assert.deepEqual(plain(loaded.decks.default.files), ["Mote/2026/a.md"]);
  assert.deepEqual(plain(loaded.decks.default.reviewedFiles), [
    "Mote/2026/a.md",
  ]);
  assert.deepEqual(plain(loaded.recentShown), ["Mote/2026/b.md"]);
  assert.deepEqual(plain(loaded.archivedFiles), ["Mote/2026/archived.md"]);
  // 迁移结果已经落盘，别的设备下次能直接读到。
  assert.equal(file.state.version, 1);
  assert.deepEqual(plain(file.state.decks.default.files), ["Mote/2026/a.md"]);
});

test("a vault with nothing to migrate does not get an empty state file", async () => {
  const file = vaultFile(null);
  const store = newStore(file, memoryStorage());
  const loaded = await store.load([], undefined);
  assert.deepEqual(withoutTs(loaded), plain(sync.emptyReviewState()));
  assert.equal(file.content, null);
});

test("loading an existing file unions the settings archived list without rewriting it", async () => {
  const remote = state({
    decks: { default: deck(TODAY, ["a.md"], [], 5) },
    archivedFiles: ["Mote/2026/x.md"],
  });
  const file = vaultFile(JSON.stringify(remote));
  const store = newStore(file, memoryStorage());

  const same = await store.load(["Mote/2026/x.md"], undefined);
  assert.deepEqual(plain(same.archivedFiles), ["Mote/2026/x.md"]);
  assert.equal(file.content, JSON.stringify(remote));

  const grown = await store.load(["Mote/2026/x.md", "Mote/2026/y.md"], undefined);
  assert.deepEqual(plain(grown.archivedFiles).sort(), [
    "Mote/2026/x.md",
    "Mote/2026/y.md",
  ]);
  assert.deepEqual(plain(file.state.archivedFiles).sort(), [
    "Mote/2026/x.md",
    "Mote/2026/y.md",
  ]);
});

test("asReviewStorage round-trips a deck and flushes it to the vault", async () => {
  const file = vaultFile(null);
  const store = newStore(file, memoryStorage());
  await store.load([], undefined);

  const storage = store.asReviewStorage("default");
  assert.equal(storage.getItem("anything"), null);
  storage.setItem(
    "anything",
    JSON.stringify({ date: TODAY, files: ["a.md"], reviewedFiles: ["a.md"] })
  );

  assert.deepEqual(
    JSON.parse(storage.getItem("anything")),
    { date: TODAY, files: ["a.md"], reviewedFiles: ["a.md"] }
  );
  await store.flush();
  assert.deepEqual(plain(file.state.decks.default.files), ["a.md"]);

  // 每条规则各存一副，互不干扰。
  const reading = store.asReviewStorage("reading");
  assert.equal(reading.getItem("anything"), null);
  reading.setItem(
    "anything",
    JSON.stringify({ date: TODAY, files: ["r.md"], reviewedFiles: [] })
  );
  await store.flush();
  assert.deepEqual(plain(file.state.decks.default.files), ["a.md"]);
  assert.deepEqual(plain(file.state.decks.reading.files), ["r.md"]);
});

test("flush re-reads the vault first so a concurrent device update is not clobbered", async () => {
  const file = vaultFile(
    JSON.stringify(
      state({
        decks: { default: deck(TODAY, ["a.md", "b.md"], ["b.md"], 10) },
        archivedFiles: ["Mote/2026/other-device.md"],
      })
    )
  );
  const store = newStore(file, memoryStorage());
  await store.load([], undefined);

  store
    .asReviewStorage("default")
    .setItem(
      "key",
      JSON.stringify({ date: TODAY, files: ["a.md", "b.md"], reviewedFiles: ["a.md"] })
    );
  await store.flush();

  assert.deepEqual(plain(file.state.decks.default.reviewedFiles).sort(), [
    "a.md",
    "b.md",
  ]);
  assert.deepEqual(plain(file.state.archivedFiles), [
    "Mote/2026/other-device.md",
  ]);
});

test("reloadFromDisk picks up another device's progress and reports the change", async () => {
  const file = vaultFile(
    JSON.stringify(state({ decks: { default: deck(TODAY, ["a.md"], [], 1) } }))
  );
  const store = newStore(file, memoryStorage());
  await store.load([], undefined);

  assert.equal(await store.reloadFromDisk(), false);

  await file.writeFile(
    JSON.stringify(
      state({ decks: { default: deck(TODAY, ["a.md"], ["a.md"], 2) } })
    )
  );
  assert.equal(await store.reloadFromDisk(), true);
  assert.deepEqual(plain(store.getState().decks.default.reviewedFiles), [
    "a.md",
  ]);
  assert.equal(await store.reloadFromDisk(), false);
});

test("a broken vault file falls back to in-memory state instead of throwing", async () => {
  const file = vaultFile("{ not json");
  const store = newStore(file, memoryStorage());
  const loaded = await store.load([], undefined);
  assert.deepEqual(withoutTs(loaded), plain(sync.emptyReviewState()));

  store.asReviewStorage("default").setItem(
    "key",
    JSON.stringify({ date: TODAY, files: ["a.md"], reviewedFiles: [] })
  );
  await store.flush();
  assert.deepEqual(plain(store.getState().decks.default.files), ["a.md"]);
});

test("read and write failures never break the session", async () => {
  const store = new sync.ReviewSyncStore({
    readFile: async () => {
      throw new Error("disk gone");
    },
    writeFile: async () => {
      throw new Error("read only vault");
    },
    fallbackStorage: memoryStorage(),
    flushDelayMs: 5,
  });
  const loaded = await store.load(["Mote/2026/a.md"], undefined);
  assert.deepEqual(plain(loaded.archivedFiles), ["Mote/2026/a.md"]);

  store.asReviewStorage("default").setItem(
    "key",
    JSON.stringify({ date: TODAY, files: ["a.md"], reviewedFiles: [] })
  );
  await store.flush();
  assert.deepEqual(plain(store.getState().decks.default.files), ["a.md"]);
});

test("archived files and recentShown are tracked through the store", async () => {
  const file = vaultFile(null);
  const store = newStore(file, memoryStorage());
  await store.load([], undefined);

  store.addArchivedFile("Mote/2026/a.md");
  store.addArchivedFile("Mote/2026/a.md");
  store.addArchivedFile("");
  assert.deepEqual(plain(store.getArchivedFiles()), ["Mote/2026/a.md"]);

  store.recordRecentShown(["x.md", "y.md"]);
  store.recordRecentShown(["y.md", "z.md"]);
  assert.deepEqual(plain(store.getRecentShown()), ["y.md", "z.md", "x.md"]);

  await store.flush();
  assert.deepEqual(plain(file.state.archivedFiles), ["Mote/2026/a.md"]);

  store.clearArchivedFiles();
  assert.deepEqual(plain(store.getArchivedFiles()), []);
  await store.flush();
  assert.deepEqual(plain(file.state.archivedFiles), []);
});

test("getState hands out a copy the caller cannot use to mutate the store", async () => {
  const file = vaultFile(null);
  const store = newStore(file, memoryStorage());
  await store.load([], undefined);
  store.addArchivedFile("Mote/2026/a.md");
  const snapshot = store.getState();
  snapshot.archivedFiles.push("Mote/2026/hacked.md");
  assert.deepEqual(plain(store.getArchivedFiles()), ["Mote/2026/a.md"]);
});

// ================= 启动提醒 =================

test("the startup reminder fires once per day while cards remain", async () => {
  const file = vaultFile(null);
  const store = newStore(file, memoryStorage());
  await store.load([], undefined);

  assert.equal(store.shouldRemindToday(TODAY, 3, true), true);
  assert.equal(store.shouldRemindToday(TODAY, 0, true), false);
  assert.equal(store.shouldRemindToday(TODAY, 3, false), false);

  store.markRemindedToday(TODAY);
  assert.equal(store.shouldRemindToday(TODAY, 3, true), false);
  // 换一天、且跨设备同步过来的日期更早时仍然会提醒。
  assert.equal(store.shouldRemindToday("2026-12-13", 3, true), true);

  await store.flush();
  assert.equal(file.state.lastRemindedDate, TODAY);

  const other = newStore(file, memoryStorage());
  await other.load([], undefined);
  assert.equal(other.shouldRemindToday(TODAY, 3, true), false);
});

test("reminder helpers work without a sync store", () => {
  assert.equal(sync.shouldShowDailyReviewReminder(null, TODAY, 2, true), true);
  assert.equal(sync.shouldShowDailyReviewReminder(null, TODAY, 0, true), false);
  assert.equal(sync.shouldShowDailyReviewReminder(null, TODAY, 2, false), false);
  assert.doesNotThrow(() => sync.markDailyReviewReminded(null, TODAY));
});

// ================= 回归：合并不能把旧牌复活 =================

/** 和 vaultFile 一样，但能数出写了几次盘。 */
const countingFile = (initial = null) => {
  let content = initial;
  let writes = 0;
  return {
    readFile: async () => content,
    writeFile: async (data) => {
      writes++;
      content = data;
    },
    /** 模拟另一台设备直接改了这个文件。 */
    external(value) {
      content = value;
    },
    get writes() {
      return writes;
    },
    get state() {
      return content === null ? null : JSON.parse(content);
    },
  };
};

test("rerolling a deck does not double the cards when flush re-reads the old deck", async () => {
  const file = vaultFile(
    JSON.stringify(
      state({
        decks: {
          default: deck(TODAY, ["a.md", "b.md", "c.md"], ["a.md"], 100),
        },
      })
    )
  );
  const store = newStore(file, memoryStorage());
  await store.load([], undefined);

  store.asReviewStorage("default").setItem(
    "key",
    JSON.stringify({
      date: TODAY,
      files: ["f.md", "g.md", "h.md"],
      reviewedFiles: [],
    })
  );
  await store.flush();

  assert.deepEqual(plain(file.state.decks.default.files), [
    "f.md",
    "g.md",
    "h.md",
  ]);
  assert.deepEqual(plain(file.state.decks.default.reviewedFiles), []);
});

test("archiving a card out of today's deck is not undone by the older remote deck", async () => {
  const file = vaultFile(
    JSON.stringify(
      state({
        decks: { default: deck(TODAY, ["a.md", "b.md"], ["b.md"], 100) },
      })
    )
  );
  const store = newStore(file, memoryStorage());
  await store.load([], undefined);

  // removeFromDeck 之后本地只剩 b.md，写回时远端还是旧的两张。
  store.asReviewStorage("default").setItem(
    "key",
    JSON.stringify({
      date: TODAY,
      files: ["b.md"],
      reviewedFiles: ["b.md"],
    })
  );
  await store.flush();

  assert.deepEqual(plain(file.state.decks.default.files), ["b.md"]);
  assert.deepEqual(plain(file.state.decks.default.reviewedFiles), ["b.md"]);
});

test("reloading a strictly newer remote state does not write the file back", async () => {
  const file = countingFile(
    JSON.stringify(state({ decks: { default: deck(TODAY, ["a.md"], [], 1) } }))
  );
  const store = newStore(file, memoryStorage());
  await store.load([], undefined);
  assert.equal(file.writes, 0);

  file.external(
    JSON.stringify(
      state({ decks: { default: deck(TODAY, ["a.md"], ["a.md"], 2) } })
    )
  );
  assert.equal(await store.reloadFromDisk(), true);
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(file.writes, 0);
  assert.deepEqual(plain(store.getState().decks.default.reviewedFiles), [
    "a.md",
  ]);
});

test("reloading still writes back when this device holds progress the vault lacks", async () => {
  const file = countingFile(
    JSON.stringify(state({ decks: { default: deck(TODAY, ["a.md"], [], 1) } }))
  );
  const store = newStore(file, memoryStorage());
  // 本地独有的忽略名单：这次 load 会写一次盘。
  await store.load(["Mote/2026/x.md"], undefined);
  assert.equal(file.writes, 1);

  file.external(
    JSON.stringify(
      state({ decks: { default: deck(TODAY, ["a.md"], ["a.md"], 2) } })
    )
  );
  assert.equal(await store.reloadFromDisk(), true);
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(file.writes, 2);
  assert.deepEqual(plain(file.state.archivedFiles), ["Mote/2026/x.md"]);
  assert.deepEqual(plain(file.state.decks.default.reviewedFiles), ["a.md"]);
});
