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
