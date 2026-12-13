import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

async function load() {
  const bundle = await build({
    entryPoints: ["src/daily-review.ts"],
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
    console,
    setTimeout,
    clearTimeout,
  });
  return module.exports;
}

const review = await load();

/** 再打包一份任意入口，并返回它跑起来的沙箱（弹窗测试要往里塞 DOM）。 */
async function loadEntry(entry, extra = {}) {
  const bundle = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["obsidian"],
  });
  const module = { exports: {} };
  const sandbox = {
    module,
    exports: module.exports,
    require: () => obsidianStub(),
    console,
    setTimeout,
    clearTimeout,
    ...extra,
  };
  vm.runInNewContext(bundle.outputFiles[0].text, sandbox);
  return { exports: module.exports, sandbox };
}

const types = (await loadEntry("src/types.ts")).exports;

const syncModule = (
  await loadEntry("src/review-sync.ts", {
    require: () => obsidianStub({ normalizePath: (p) => String(p).replace(/\/$/, "") }),
    window: {
      setTimeout,
      clearTimeout,
      localStorage: { getItem: () => null, setItem: () => {} },
    },
  })
).exports;

const TODAY = "2026-12-12";

const memo = (file, date, tags = []) => ({
  file,
  date,
  time: "09:00",
  datetime: new Date(`${date}T09:00:00`),
  content: `body of ${file}`,
  tags,
  hasImage: false,
  hasLink: false,
  isPinned: tags.includes("置顶"),
  isStarred: tags.includes("收藏"),
  hasOpenTask: false,
  hasClosedTask: false,
});

const config = (overrides = {}) => ({
  enabled: true,
  count: 5,
  minAgeDays: 14,
  includeTags: [],
  excludeTags: [],
  archivedFiles: [],
  ...overrides,
});

const memoryStorage = () => {
  const data = new Map();
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, value),
  };
};

// 模块跑在 vm 上下文里，数组原型与测试文件不同源；先拍平成普通值再断言。
const plain = (value) => JSON.parse(JSON.stringify(value));

const daysBefore = (n) => {
  const [y, m, d] = TODAY.split("-").map(Number);
  const date = new Date(y, m - 1, d - n);
  const pad = (v) => String(v).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

test("today's notes and archived notes never enter the pool", () => {
  const memos = [
    memo("Mote/2026/today.md", TODAY),
    memo("Mote/2026/old.md", daysBefore(30)),
    memo("Mote/2026/dismissed.md", daysBefore(60)),
  ];
  const picked = review.filterReviewCandidates(
    memos,
    config({ archivedFiles: ["Mote/2026/dismissed.md"] }),
    TODAY
  );
  assert.deepEqual(
    picked.map((m) => m.file),
    ["Mote/2026/old.md"]
  );
});

test("minAgeDays keeps notes that are too recent out of the pool", () => {
  const memos = [
    memo("Mote/2026/13d.md", daysBefore(13)),
    memo("Mote/2026/14d.md", daysBefore(14)),
    memo("Mote/2026/90d.md", daysBefore(90)),
  ];
  assert.deepEqual(
    review
      .filterReviewCandidates(memos, config({ minAgeDays: 14 }), TODAY)
      .map((m) => m.file),
    ["Mote/2026/14d.md", "Mote/2026/90d.md"]
  );
  // minAgeDays 0 只排除今天与未来；负数按 0 处理。
  assert.equal(
    review.filterReviewCandidates(memos, config({ minAgeDays: -5 }), TODAY)
      .length,
    3
  );
});

test("includeTags matches exact tags and child tags, ignoring a leading #", () => {
  const memos = [
    memo("Mote/2026/exact.md", daysBefore(30), ["产品"]),
    memo("Mote/2026/child.md", daysBefore(30), ["产品/灵感"]),
    memo("Mote/2026/other.md", daysBefore(30), ["产品经理"]),
    memo("Mote/2026/none.md", daysBefore(30), ["阅读"]),
  ];
  const picked = review.filterReviewCandidates(
    memos,
    config({ includeTags: ["#产品"] }),
    TODAY
  );
  assert.deepEqual(
    picked.map((m) => m.file),
    ["Mote/2026/exact.md", "Mote/2026/child.md"]
  );
});

test("excludeTags drops exact tags and child tags", () => {
  const memos = [
    memo("Mote/2026/keep.md", daysBefore(30), ["阅读"]),
    memo("Mote/2026/drop.md", daysBefore(30), ["归档"]),
    memo("Mote/2026/drop-child.md", daysBefore(30), ["归档/2024"]),
  ];
  const picked = review.filterReviewCandidates(
    memos,
    config({ excludeTags: ["归档"] }),
    TODAY
  );
  assert.deepEqual(
    picked.map((m) => m.file),
    ["Mote/2026/keep.md"]
  );
});

test("the deck is stable within a day and prunes notes that left the pool", () => {
  const storage = memoryStorage();
  const memos = [
    memo("Mote/2026/a.md", daysBefore(30)),
    memo("Mote/2026/b.md", daysBefore(40)),
    memo("Mote/2026/c.md", daysBefore(50)),
  ];
  const first = review.getOrCreateDailyDeck(
    memos,
    config({ count: 3 }),
    TODAY,
    false,
    storage
  );
  assert.equal(first.date, TODAY);
  assert.equal(first.files.length, 3);
  assert.deepEqual(plain(first.reviewedFiles), []);

  // 同一天再次读取：同一副牌，不重新抽。
  const again = review.getOrCreateDailyDeck(
    memos,
    config({ count: 3 }),
    TODAY,
    false,
    storage
  );
  assert.deepEqual(plain(again), plain(first));

  // 删掉一条笔记 → 从牌组里剔除并写回存储。
  const pruned = review.getOrCreateDailyDeck(
    memos.slice(1),
    config({ count: 3 }),
    TODAY,
    false,
    storage
  );
  assert.deepEqual(plain(pruned.files).sort(), [
    "Mote/2026/b.md",
    "Mote/2026/c.md",
  ]);
  assert.deepEqual(
    plain(review.readDailyDeck(storage).files).sort(),
    plain(pruned.files).sort()
  );
});

test("a new day draws a fresh deck", () => {
  const storage = memoryStorage();
  const memos = [
    memo("Mote/2026/a.md", daysBefore(30)),
    memo("Mote/2026/b.md", daysBefore(40)),
  ];
  const today = review.getOrCreateDailyDeck(
    memos,
    config({ count: 2 }),
    TODAY,
    false,
    storage
  );
  const reviewed = review.markCardReviewed(today.files[0], TODAY, storage);
  assert.equal(reviewed.reviewedFiles.length, 1);

  const tomorrow = review.getOrCreateDailyDeck(
    memos,
    config({ count: 2 }),
    "2026-12-13",
    false,
    storage
  );
  assert.equal(tomorrow.date, "2026-12-13");
  assert.deepEqual(plain(tomorrow.reviewedFiles), []);
});

test("markCardReviewed counts each card once and ignores foreign cards", () => {
  const storage = memoryStorage();
  const memos = [
    memo("Mote/2026/a.md", daysBefore(30)),
    memo("Mote/2026/b.md", daysBefore(40)),
  ];
  const deck = review.getOrCreateDailyDeck(
    memos,
    config({ count: 2 }),
    TODAY,
    false,
    storage
  );
  const [first, second] = deck.files;

  const afterOne = review.markCardReviewed(first, TODAY, storage);
  assert.deepEqual(plain(afterOne.reviewedFiles), [first]);
  const again = review.markCardReviewed(first, TODAY, storage);
  assert.deepEqual(plain(again.reviewedFiles), [first]);

  assert.deepEqual(
    plain(review.markCardReviewed("Mote/2026/missing.md", TODAY, storage)
      .reviewedFiles),
    [first]
  );

  const afterTwo = review.markCardReviewed(second, TODAY, storage);
  assert.deepEqual(plain(afterTwo.reviewedFiles), [first, second]);

  // 换了一天以后没有「今天的牌组」可标记。
  assert.equal(review.markCardReviewed(first, "2026-12-13", storage), null);
});

test("remaining count tracks reviewed cards and resets on a new day", () => {
  const storage = memoryStorage();
  const memos = [
    memo("Mote/2026/a.md", daysBefore(30)),
    memo("Mote/2026/b.md", daysBefore(40)),
    memo("Mote/2026/c.md", daysBefore(50)),
  ];
  assert.equal(
    review.getRemainingReviewCount(memos, config({ count: 3 }), TODAY, false, storage),
    3
  );
  const deck = review.readDailyDeck(storage);
  review.markCardReviewed(deck.files[0], TODAY, storage);
  assert.equal(
    review.getRemainingReviewCount(memos, config({ count: 3 }), TODAY, false, storage),
    2
  );
  review.markCardReviewed(deck.files[1], TODAY, storage);
  review.markCardReviewed(deck.files[2], TODAY, storage);
  assert.equal(
    review.getRemainingReviewCount(memos, config({ count: 3 }), TODAY, false, storage),
    0
  );
  assert.equal(
    review.getRemainingReviewCount(
      memos,
      config({ count: 3 }),
      "2026-12-13",
      false,
      storage
    ),
    3
  );
});

test("reroll prefers notes that are not in the current deck", () => {
  const storage = memoryStorage();
  const memos = [
    memo("Mote/2026/a.md", daysBefore(30)),
    memo("Mote/2026/b.md", daysBefore(40)),
    memo("Mote/2026/c.md", daysBefore(50)),
    memo("Mote/2026/d.md", daysBefore(60)),
  ];
  const deck = review.getOrCreateDailyDeck(
    memos,
    config({ count: 2 }),
    TODAY,
    false,
    storage
  );
  const rerolled = review.rerollDailyDeck(
    memos,
    config({ count: 2 }),
    TODAY,
    false,
    storage
  );
  assert.equal(rerolled.files.length, 2);
  assert.deepEqual(plain(rerolled.reviewedFiles), []);
  assert.deepEqual(plain(review.readDailyDeck(storage)), plain(rerolled));
  for (const file of rerolled.files) {
    assert.ok(!deck.files.includes(file), `${file} should be new`);
  }

  // 候选不够时仍按 count 抽满，只是会复用旧卡。
  const small = [memo("Mote/2026/a.md", daysBefore(30))];
  const full = review.rerollDailyDeck(
    small,
    config({ count: 5 }),
    TODAY,
    false,
    storage
  );
  assert.deepEqual(plain(full.files), ["Mote/2026/a.md"]);
});

test("an empty pool yields an empty deck instead of throwing", () => {
  const storage = memoryStorage();
  const deck = review.getOrCreateDailyDeck(
    [memo("Mote/2026/today.md", TODAY)],
    config(),
    TODAY,
    true,
    storage
  );
  assert.deepEqual(plain(deck.files), []);
  assert.equal(
    review.getRemainingReviewCount(
      [memo("Mote/2026/today.md", TODAY)],
      config(),
      TODAY,
      true,
      storage
    ),
    0
  );
});

test("startup with no memos at all never locks in an empty deck", () => {
  const storage = memoryStorage();
  const deck = review.getOrCreateDailyDeck([], config(), TODAY, true, storage);
  assert.deepEqual(plain(deck), {
    date: TODAY,
    files: [],
    reviewedFiles: [],
  });
  assert.equal(storage.data.size, 0);
  assert.equal(
    review.getRemainingReviewCount([], config(), TODAY, true, storage),
    0
  );
  assert.equal(storage.data.size, 0);

  // 笔记加载完之后照常抽卡，不会被启动时那次空读锁死。
  const memos = [memo("Mote/2026/a.md", daysBefore(30))];
  const real = review.getOrCreateDailyDeck(
    memos,
    config({ count: 1 }),
    TODAY,
    false,
    storage
  );
  assert.deepEqual(plain(real.files), ["Mote/2026/a.md"]);
});

test("an empty deck left in storage is re-drawn once candidates show up", () => {
  const storage = memoryStorage();
  storage.setItem(
    "mote:daily-review:v1",
    JSON.stringify({ date: TODAY, files: [], reviewedFiles: [] })
  );
  const memos = [
    memo("Mote/2026/a.md", daysBefore(30)),
    memo("Mote/2026/b.md", daysBefore(40)),
  ];
  const deck = review.getOrCreateDailyDeck(
    memos,
    config({ count: 2 }),
    TODAY,
    false,
    storage
  );
  assert.equal(deck.files.length, 2);
  assert.equal(review.readDailyDeck(storage).files.length, 2);
});

test("a deck whose cards all became ineligible is re-drawn when new candidates exist", () => {
  const storage = memoryStorage();
  storage.setItem(
    "mote:daily-review:v1",
    JSON.stringify({
      date: TODAY,
      files: ["Mote/2026/gone.md"],
      reviewedFiles: [],
    })
  );
  const memos = [memo("Mote/2026/a.md", daysBefore(30))];
  const deck = review.getOrCreateDailyDeck(
    memos,
    config({ count: 1 }),
    TODAY,
    false,
    storage
  );
  assert.deepEqual(plain(deck.files), ["Mote/2026/a.md"]);
});

test("each vault keeps its own deck under its own storage key", () => {
  const storage = memoryStorage();
  const memos = [
    memo("Mote/2026/a.md", daysBefore(30)),
    memo("Mote/2026/b.md", daysBefore(40)),
  ];
  const a = review.getOrCreateDailyDeck(
    memos,
    config({ count: 1 }),
    TODAY,
    false,
    storage,
    "vault-a"
  );
  const b = review.getOrCreateDailyDeck(
    memos,
    config({ count: 2 }),
    TODAY,
    false,
    storage,
    "vault-b"
  );

  assert.equal(a.files.length, 1);
  assert.equal(b.files.length, 2);
  assert.ok(storage.data.has("mote:daily-review:v1:vault-a"));
  assert.ok(storage.data.has("mote:daily-review:v1:vault-b"));
  // 不传 vaultKey 时仍然读写老 key，两个库都不会被对方污染。
  assert.equal(review.readDailyDeck(storage), null);
  assert.equal(review.readDailyDeck(storage, "vault-a").files.length, 1);
  assert.equal(review.readDailyDeck(storage, "vault-b").files.length, 2);

  review.markCardReviewed(a.files[0], TODAY, storage, "vault-a");
  assert.equal(
    review.readDailyDeck(storage, "vault-a").reviewedFiles.length,
    1
  );
  assert.deepEqual(
    plain(review.readDailyDeck(storage, "vault-b").reviewedFiles),
    []
  );
  assert.equal(
    review.getRemainingReviewCount(
      memos,
      config({ count: 1 }),
      TODAY,
      false,
      storage,
      "vault-a"
    ),
    0
  );
});

test("archiving appends a new list instead of mutating the config in place", () => {
  const before = config();
  const after = review.withArchivedFile(before, "Mote/2026/a.md");

  assert.deepEqual(plain(before.archivedFiles), []);
  assert.deepEqual(plain(after.archivedFiles), ["Mote/2026/a.md"]);
  assert.notEqual(after.archivedFiles, before.archivedFiles);

  const twice = review.withArchivedFile(after, "Mote/2026/a.md");
  assert.deepEqual(plain(twice.archivedFiles), ["Mote/2026/a.md"]);
  assert.notEqual(twice.archivedFiles, after.archivedFiles);
});

// ================= 多规则 =================

const rule = (overrides = {}) => ({
  id: "default",
  name: "",
  count: 5,
  minAgeDays: 14,
  includeTags: [],
  excludeTags: [],
  ...overrides,
});

const multiRuleConfig = (rules, activeRuleId, overrides = {}) =>
  config({ rules, activeRuleId, ...overrides });

test("two rules keep independent decks and reviewed state on the same day", () => {
  const storage = memoryStorage();
  const memos = [
    memo("Mote/2026/work.md", daysBefore(30), ["工作"]),
    memo("Mote/2026/read.md", daysBefore(40), ["阅读"]),
  ];
  const work = rule({ id: "work", name: "工作", count: 1, includeTags: ["工作"] });
  const reading = rule({ id: "reading", name: "读书摘录", count: 1, includeTags: ["阅读"] });
  const cfg = multiRuleConfig([work, reading], "work");

  const workDeck = review.getOrCreateDailyDeck(
    memos,
    types.reviewConfigForRule(cfg, work),
    TODAY,
    false,
    storage,
    undefined,
    "work"
  );
  const readingDeck = review.getOrCreateDailyDeck(
    memos,
    types.reviewConfigForRule(cfg, reading),
    TODAY,
    false,
    storage,
    undefined,
    "reading"
  );

  assert.deepEqual(plain(workDeck.files), ["Mote/2026/work.md"]);
  assert.deepEqual(plain(readingDeck.files), ["Mote/2026/read.md"]);

  review.markCardReviewed("Mote/2026/work.md", TODAY, storage, undefined, "work");
  assert.deepEqual(
    plain(review.readDailyDeck(storage, undefined, "work").reviewedFiles),
    ["Mote/2026/work.md"]
  );
  assert.deepEqual(
    plain(review.readDailyDeck(storage, undefined, "reading").reviewedFiles),
    []
  );
});

test("the default rule keeps using the legacy deck key so today's deck survives", () => {
  const storage = memoryStorage();
  const memos = [memo("Mote/2026/a.md", daysBefore(30))];
  review.getOrCreateDailyDeck(
    memos,
    config({ count: 1 }),
    TODAY,
    false,
    storage,
    undefined,
    "default"
  );
  assert.ok(storage.data.has("mote:daily-review:v1"));
  assert.equal(
    review.readDailyDeck(storage, undefined, "default").files.length,
    1
  );

  review.getOrCreateDailyDeck(
    memos,
    config({ count: 1 }),
    TODAY,
    false,
    storage,
    undefined,
    "reading"
  );
  assert.ok(storage.data.has("mote:daily-review:v1:rule:reading"));
});

test("per-rule and total remaining counts", () => {
  const storage = memoryStorage();
  const memos = [
    memo("Mote/2026/work.md", daysBefore(30), ["工作"]),
    memo("Mote/2026/read.md", daysBefore(40), ["阅读"]),
  ];
  const work = rule({ id: "work", count: 1, includeTags: ["工作"] });
  const reading = rule({ id: "reading", count: 1, includeTags: ["阅读"] });
  const cfg = multiRuleConfig([work, reading], "work");

  assert.equal(
    review.getRuleRemainingCount(memos, cfg, work, TODAY, false, storage),
    1
  );
  assert.equal(
    review.getTotalRemainingReviewCount(memos, cfg, TODAY, false, storage),
    2
  );

  review.markCardReviewed("Mote/2026/work.md", TODAY, storage, undefined, "work");
  assert.equal(
    review.getRuleRemainingCount(memos, cfg, work, TODAY, false, storage),
    0
  );
  assert.equal(
    review.getTotalRemainingReviewCount(memos, cfg, TODAY, false, storage),
    1
  );
});

// ================= 配置迁移 =================

test("a legacy single-rule config still yields exactly one default rule", () => {
  const legacy = config({ count: 8, minAgeDays: 30, includeTags: ["工作"] });
  const cloned = types.cloneDailyReviewConfig(legacy);

  // 老调用方拿到的还是那六个字段，一个不多。
  assert.deepEqual(plain(cloned), plain(legacy));

  const rules = types.getReviewRules(cloned);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].id, types.DEFAULT_REVIEW_RULE_ID);
  assert.equal(rules[0].name, "");
  assert.equal(rules[0].count, 8);
  assert.equal(rules[0].minAgeDays, 30);
  assert.deepEqual(plain(rules[0].includeTags), ["工作"]);
  assert.equal(types.getActiveReviewRule(cloned).id, types.DEFAULT_REVIEW_RULE_ID);
});

test("cloneDailyReviewConfig keeps configured rules and repairs a stale activeRuleId", () => {
  const cloned = types.cloneDailyReviewConfig({
    ...config(),
    rules: [
      { id: "reading", name: "读书摘录", count: 3, minAgeDays: 7, includeTags: ["阅读"], excludeTags: [] },
      { id: "", name: 42, count: "x", minAgeDays: null, includeTags: "no", excludeTags: [1] },
    ],
    activeRuleId: "gone",
    remindOnStartup: false,
  });

  assert.equal(cloned.rules.length, 2);
  assert.equal(cloned.rules[0].id, "reading");
  assert.equal(cloned.rules[1].id, "rule-2");
  assert.equal(cloned.rules[1].name, "");
  assert.equal(cloned.rules[1].count, types.DEFAULT_DAILY_REVIEW.count);
  assert.deepEqual(plain(cloned.rules[1].excludeTags), []);
  assert.equal(cloned.activeRuleId, "reading");
  assert.equal(cloned.remindOnStartup, false);
});

test("withReviewRules syncs the top-level fields to the active rule", () => {
  const base = config({ count: 5, minAgeDays: 14 });
  const next = types.withReviewRules(
    base,
    [
      rule({ id: "reading", name: "读书摘录", count: 3, minAgeDays: 7, includeTags: ["阅读"] }),
      rule({ id: "work", count: 8, minAgeDays: 30, includeTags: ["工作"] }),
    ],
    "work"
  );

  assert.equal(next.activeRuleId, "work");
  assert.equal(next.count, 8);
  assert.equal(next.minAgeDays, 30);
  assert.deepEqual(plain(next.includeTags), ["工作"]);
  // 至少保留一条规则：传空数组也不会把回顾功能清空。
  const guarded = types.withReviewRules(base, [], "work");
  assert.equal(guarded.rules.length, 1);
  assert.equal(guarded.activeRuleId, types.DEFAULT_REVIEW_RULE_ID);
});

// ================= 跨设备同步的牌组 =================

const vaultFile = (initial = null) => {
  let content = initial;
  return {
    readFile: async () => content,
    writeFile: async (data) => {
      content = data;
    },
    get state() {
      return content === null ? null : JSON.parse(content);
    },
  };
};

const newSyncStore = (file) =>
  new syncModule.ReviewSyncStore({
    readFile: file.readFile,
    writeFile: file.writeFile,
    fallbackStorage: memoryStorage(),
    flushDelayMs: 5,
  });

test("a synced deck survives a reload and merges progress from a second device", async () => {
  const file = vaultFile(null);
  const phone = newSyncStore(file);
  await phone.load([], undefined);

  const memos = [
    memo("Mote/2026/a.md", daysBefore(30)),
    memo("Mote/2026/b.md", daysBefore(40)),
  ];
  const deck = review.getOrCreateDailyDeck(
    memos,
    config({ count: 2 }),
    TODAY,
    false,
    phone.asReviewStorage("default"),
    undefined,
    "default",
    phone
  );
  assert.equal(deck.files.length, 2);
  review.markCardReviewed(
    deck.files[0],
    TODAY,
    phone.asReviewStorage("default"),
    undefined,
    "default"
  );
  await phone.flush();

  const desktop = newSyncStore(file);
  await desktop.load([], undefined);
  const desktopDeck = review.readDailyDeck(
    desktop.asReviewStorage("default"),
    undefined,
    "default"
  );
  assert.deepEqual(plain(desktopDeck.files).sort(), plain(deck.files).sort());
  assert.deepEqual(plain(desktopDeck.reviewedFiles), [deck.files[0]]);

  // 桌面端看了另一张卡：合并之后两台设备的进度都在。
  review.markCardReviewed(
    deck.files[1],
    TODAY,
    desktop.asReviewStorage("default"),
    undefined,
    "default"
  );
  await desktop.flush();
  await phone.reloadFromDisk();

  assert.deepEqual(
    plain(
      review.readDailyDeck(phone.asReviewStorage("default"), undefined, "default")
        .reviewedFiles
    ).sort(),
    plain(deck.files).sort()
  );
});

test("archived files kept in the sync store never come back into the pool", async () => {
  const file = vaultFile(null);
  const store = newSyncStore(file);
  await store.load([], undefined);
  store.addArchivedFile("Mote/2026/a.md");

  const memos = [
    memo("Mote/2026/a.md", daysBefore(30)),
    memo("Mote/2026/b.md", daysBefore(40)),
  ];
  const scoped = {
    ...config({ count: 2 }),
    archivedFiles: store.getArchivedFiles(),
  };
  const deck = review.getOrCreateDailyDeck(
    memos,
    scoped,
    TODAY,
    false,
    store.asReviewStorage("default"),
    undefined,
    "default",
    store
  );
  assert.deepEqual(plain(deck.files), ["Mote/2026/b.md"]);

  await store.flush();
  assert.deepEqual(plain(file.state.archivedFiles), ["Mote/2026/a.md"]);
});

// ================= 弹窗：规则切换与管理 =================

class El {
  constructor(tag = "div") {
    this.tag = tag;
    this.children = [];
    this.classes = new Set();
    this.attrs = {};
    this.listeners = new Map();
    this.style = {};
    this.text = "";
    this.value = "";
    this.disabled = false;
  }
  addClass(...names) {
    for (const name of names) this.classes.add(name);
  }
  toggleClass(name, on) {
    if (on) this.classes.add(name);
    else this.classes.delete(name);
  }
  createDiv(opts) {
    return this.createEl("div", opts);
  }
  createSpan(opts) {
    return this.createEl("span", opts);
  }
  createEl(tag, opts = {}) {
    const child = new El(tag);
    if (opts.cls) {
      for (const name of String(opts.cls).split(/\s+/)) {
        if (name) child.classes.add(name);
      }
    }
    if (opts.text !== undefined) child.text = String(opts.text);
    if (opts.attr) Object.assign(child.attrs, opts.attr);
    this.children.push(child);
    return child;
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  empty() {
    this.children = [];
  }
  setText(text) {
    this.text = String(text);
  }
  setAttr(name, value) {
    this.attrs[name] = value;
  }
  addEventListener(name, callback) {
    this.listeners.set(name, callback);
  }
  removeEventListener(name) {
    this.listeners.delete(name);
  }
  click() {
    const handler = this.listeners.get("click");
    if (handler) handler({});
  }
  remove() {}
  focus() {}
  closest() {
    return null;
  }
}

function findAll(el, predicate, acc = []) {
  for (const child of el.children) {
    if (predicate(child)) acc.push(child);
    findAll(child, predicate, acc);
  }
  return acc;
}

const byClass = (el, cls) => findAll(el, (node) => node.classes.has(cls));

const textOf = (el) =>
  [el.text, ...el.children.map(textOf)].filter(Boolean).join(" ");

const fmtLocal = (date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate()
  ).padStart(2, "0")}`;

const realDaysBefore = (n) => {
  const date = new Date();
  date.setDate(date.getDate() - n);
  return fmtLocal(date);
};

async function modalFixture(overrides = {}, syncStore = undefined) {
  const dom = {
    body: new El("body"),
    listeners: new Map(),
    createElement: (tag) => new El(tag),
    addEventListener(name, callback) {
      dom.listeners.set(name, callback);
    },
    removeEventListener(name) {
      dom.listeners.delete(name);
    },
  };
  const { exports: mod } = await loadEntry("src/daily-review.ts", {
    require: () =>
      obsidianStub({
        Component: class {
          load() {}
          unload() {}
        },
        MarkdownRenderer: { render: () => Promise.resolve() },
        Notice: class {},
        setIcon: () => {},
        normalizePath: (p) => String(p).replace(/\/$/, ""),
      }),
    window: { setTimeout, clearTimeout, localStorage: memoryStorage() },
    activeDocument: dom,
  });

  const memos = [
    memo("Mote/2026/work.md", realDaysBefore(30), ["工作"]),
    memo("Mote/2026/read.md", realDaysBefore(40), ["阅读"]),
  ];
  const settings = {
    enableSmartReview: false,
    dailyReview: {
      ...config({ count: 1, minAgeDays: 1 }),
      rules: [
        rule({ id: "default", count: 1, minAgeDays: 1, includeTags: ["工作"] }),
        rule({
          id: "reading",
          name: "读书摘录",
          count: 1,
          minAgeDays: 1,
          includeTags: ["阅读"],
        }),
      ],
      activeRuleId: "default",
    },
    ...overrides,
  };
  let saves = 0;
  const handle = mod.openDailyReviewModal({
    app: {},
    store: {
      getAll: () => memos,
      addMemo: async () => {},
      editMemo: async () => {},
      toggleStarred: async () => {},
      notifyChange() {},
    },
    settings,
    saveSettings: async () => {
      saves++;
    },
    syncStore,
  });

  const backdrop = dom.body.children[0];
  return {
    mod,
    settings,
    memos,
    handle,
    backdrop,
    get saves() {
      return saves;
    },
    rulesBar: byClass(backdrop, "memoria-review-rules")[0],
    stage: byClass(backdrop, "memoria-review-stage")[0],
    settingsPanel: byClass(backdrop, "memoria-review-settings")[0],
    actions: byClass(backdrop, "memoria-dr-actions")[0],
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("the modal shows a rule switcher only when more than one rule exists", async () => {
  const single = await modalFixture({
    dailyReview: {
      ...config({ count: 1, minAgeDays: 1 }),
      rules: [rule({ count: 1, minAgeDays: 1, includeTags: ["工作"] })],
      activeRuleId: "default",
    },
  });
  assert.equal(single.rulesBar.style.display, "none");
  single.handle.close();

  const multi = await modalFixture();
  assert.equal(multi.rulesBar.style.display, "");
  const buttons = multi.rulesBar.children;
  assert.equal(buttons.length, 2);
  assert.ok(textOf(buttons[0]).includes("默认回顾"));
  assert.ok(textOf(buttons[1]).includes("读书摘录"));
  assert.ok(buttons[0].classes.has("is-active"));
  multi.handle.close();
});

test("switching rules in the modal re-renders the cards of that rule", async () => {
  const fixture = await modalFixture();
  assert.ok(textOf(fixture.stage).includes(realDaysBefore(30)));

  fixture.rulesBar.children[1].click();

  assert.equal(fixture.settings.dailyReview.activeRuleId, "reading");
  assert.ok(textOf(fixture.stage).includes(realDaysBefore(40)));
  assert.ok(fixture.rulesBar.children[1].classes.has("is-active"));
  fixture.handle.close();
});

test("adding and deleting rules in the modal always leaves at least one rule", async () => {
  const fixture = await modalFixture();
  const settingsBtn = byClass(fixture.backdrop, "memoria-review-icon-btn")[1];
  const inputs = findAll(fixture.settingsPanel, (node) => node.tag === "input");
  const buttons = findAll(fixture.settingsPanel, (node) => node.tag === "button");
  const [nameInput] = inputs;
  const addBtn = buttons.find((btn) => textOf(btn) === "新建规则");
  const deleteBtn = buttons.find((btn) => textOf(btn) === "删除规则");
  const applyBtn = byClass(fixture.settingsPanel, "memoria-review-apply")[0];

  settingsBtn.click();
  assert.equal(deleteBtn.disabled, false);

  // 改名 + 应用：写回的是激活规则，顶层字段跟着同步。
  nameInput.value = "核心原则";
  applyBtn.click();
  await tick();
  assert.equal(fixture.settings.dailyReview.rules[0].name, "核心原则");
  assert.equal(fixture.settings.dailyReview.count, 1);

  addBtn.click();
  await tick();
  assert.equal(fixture.settings.dailyReview.rules.length, 3);
  assert.equal(fixture.settings.dailyReview.activeRuleId, fixture.settings.dailyReview.rules[2].id);
  assert.equal(fixture.rulesBar.children.length, 3);

  deleteBtn.click();
  await tick();
  assert.equal(fixture.settings.dailyReview.rules.length, 2);

  settingsBtn.click();
  deleteBtn.click();
  await tick();
  assert.equal(fixture.settings.dailyReview.rules.length, 1);

  settingsBtn.click();
  assert.equal(deleteBtn.disabled, true);
  deleteBtn.click();
  await tick();
  assert.equal(fixture.settings.dailyReview.rules.length, 1);
  assert.ok(fixture.saves > 0);
  fixture.handle.close();
});

test("the startup reminder helper gates on remaining cards, the switch and the day", async () => {
  const file = vaultFile(null);
  const syncStore = newSyncStore(file);
  await syncStore.load([], undefined);

  const memos = [
    memo("Mote/2026/a.md", daysBefore(30)),
    memo("Mote/2026/b.md", daysBefore(40)),
  ];
  const remaining = review.getRemainingReviewCount(
    memos,
    config({ count: 2 }),
    TODAY,
    false,
    syncStore.asReviewStorage("default"),
    undefined,
    "default",
    syncStore
  );
  assert.equal(remaining, 2);

  assert.equal(
    review.shouldShowDailyReviewReminder(syncStore, TODAY, remaining, true),
    true
  );
  assert.equal(
    review.shouldShowDailyReviewReminder(syncStore, TODAY, remaining, false),
    false
  );
  assert.equal(
    review.shouldShowDailyReviewReminder(syncStore, TODAY, 0, true),
    false
  );

  review.markDailyReviewReminded(syncStore, TODAY);
  assert.equal(
    review.shouldShowDailyReviewReminder(syncStore, TODAY, remaining, true),
    false
  );
  assert.equal(
    review.shouldShowDailyReviewReminder(syncStore, "2026-12-13", remaining, true),
    true
  );
});

test("archiving a card in the modal records it in the sync store too", async () => {
  const file = vaultFile(null);
  const syncStore = newSyncStore(file);
  await syncStore.load([], undefined);

  const fixture = await modalFixture({}, syncStore);
  const archiveBtn = findAll(
    fixture.actions,
    (node) => node.tag === "button" && node.classes.has("is-danger")
  )[0];
  assert.ok(archiveBtn, "底部操作栏里应该有「不再回顾」按钮");

  archiveBtn.click();
  await tick();

  assert.deepEqual(plain(syncStore.getArchivedFiles()), ["Mote/2026/work.md"]);
  assert.deepEqual(plain(fixture.settings.dailyReview.archivedFiles), [
    "Mote/2026/work.md",
  ]);
  await syncStore.flush();
  assert.deepEqual(plain(file.state.archivedFiles), ["Mote/2026/work.md"]);
  fixture.handle.close();
});
