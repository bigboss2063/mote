import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

const SRC_DIR = "src";
const I18N_FILE = path.join(SRC_DIR, "i18n.ts");

const readText = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

/** 逐行解析一个 `const xxx: Dict = {` 字面量，返回 key -> 原始值文本。 */
function parseDict(text, marker) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(marker));
  assert.ok(start >= 0, `字典声明不存在：${marker}`);
  const entries = new Map();
  const duplicates = [];
  const malformed = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("};")) break;
    const match = line.match(/^\s*"((?:[^"\\]|\\.)*)"\s*:\s*(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (!/^"(?:[^"\\]|\\.)*",?$/.test(rawValue.trim())) {
      malformed.push(`${key} -> ${rawValue.trim()}`);
    }
    if (entries.has(key)) duplicates.push(key);
    entries.set(key, rawValue);
  }
  assert.deepEqual(malformed, [], "字典条目必须是单行的字符串字面量");
  return { entries, duplicates };
}

/** 只取单花括号占位符；`{{date}}` 这类模板提示先整体剥掉。 */
function placeholders(rawValue) {
  const stripped = rawValue.replace(/\{\{[^}]*\}\}/g, "");
  const found = stripped.match(/\{[A-Za-z0-9_]+\}/g) ?? [];
  return [...new Set(found)].sort();
}

function walkTsFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, acc);
    else if (entry.name.endsWith(".ts")) acc.push(full);
  }
  return acc;
}

/** 收集 src/（不含 i18n.ts）里所有静态 `t("...")` key 及其来源文件。 */
function collectUsedKeys() {
  const used = new Map();
  const i18nPath = path.resolve(I18N_FILE);
  const pattern = /\bt\(\s*"((?:[^"\\]|\\.)*)"/g;
  for (const file of walkTsFiles(SRC_DIR)) {
    if (path.resolve(file) === i18nPath) continue;
    const text = readText(file);
    for (const match of text.matchAll(pattern)) {
      const key = match[1];
      if (!used.has(key)) used.set(key, new Set());
      used.get(key).add(file);
    }
  }
  return used;
}

async function loadTypes() {
  const bundle = await build({
    entryPoints: [path.join(SRC_DIR, "types.ts")],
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
  });
  return module.exports;
}

// 模块跑在 vm 上下文里，数组/对象原型与测试文件不同源；先拍平成普通值再断言。
const plain = (value) => JSON.parse(JSON.stringify(value));

const i18nSource = readText(I18N_FILE);
const zh = parseDict(i18nSource, "const zhCN: Dict = {");
const en = parseDict(i18nSource, "const enUS: Dict = {");

test("zhCN 与 enUS 都没有重复 key", () => {
  assert.deepEqual(zh.duplicates, [], "zhCN 出现重复 key");
  assert.deepEqual(en.duplicates, [], "enUS 出现重复 key");
});

test("zhCN 与 enUS 的 key 集合完全一致", () => {
  const zhKeys = [...zh.entries.keys()].sort();
  const enKeys = [...en.entries.keys()].sort();
  const onlyZh = zhKeys.filter((key) => !en.entries.has(key));
  const onlyEn = enKeys.filter((key) => !zh.entries.has(key));
  assert.deepEqual(onlyZh, [], "只有 zhCN 有的 key");
  assert.deepEqual(onlyEn, [], "只有 enUS 有的 key");
  assert.equal(zhKeys.length, enKeys.length);
});

test("每个 key 的单花括号占位符在两种语言里一致", () => {
  const mismatched = [];
  for (const [key, zhValue] of zh.entries) {
    if (!en.entries.has(key)) continue;
    const zhParams = placeholders(zhValue);
    const enParams = placeholders(en.entries.get(key));
    if (zhParams.join(",") !== enParams.join(",")) {
      mismatched.push(`${key}: zh=${zhParams.join(",")} en=${enParams.join(",")}`);
    }
  }
  assert.deepEqual(mismatched, [], "占位符不一致的 key");
});

test("字典里没有残留的 {{...}} 之外的裸花括号片段", () => {
  const suspicious = [];
  for (const [dict, name] of [
    [zh, "zhCN"],
    [en, "enUS"],
  ]) {
    for (const [key, value] of dict.entries) {
      const stripped = value.replace(/\{\{[^}]*\}\}/g, "");
      const leftovers = stripped.match(/\{[^}]*\}/g) ?? [];
      const bad = leftovers.filter((token) => !/^\{[A-Za-z0-9_]+\}$/.test(token));
      if (bad.length) suspicious.push(`${name} ${key}: ${bad.join(" ")}`);
    }
  }
  assert.deepEqual(suspicious, []);
});

test("src/ 里所有静态 t(\"...\") key 都能在两种语言里找到", () => {
  const used = collectUsedKeys();
  assert.ok(used.size > 0, "没有扫描到任何 t(\"...\") 调用");
  const missing = [];
  for (const [key, files] of [...used].sort()) {
    const inZh = zh.entries.has(key);
    const inEn = en.entries.has(key);
    if (inZh && inEn) continue;
    const where = inZh ? "仅 zhCN" : inEn ? "仅 enUS" : "两种语言都缺";
    missing.push(`${key} (${where}) <- ${[...files].join(", ")}`);
  }
  assert.deepEqual(missing, [], "i18n 漏翻的 key");
});

test("每日回顾与写作回响的 key 都已恢复", () => {
  const required = [
    "command.openDailyReview",
    "settings.dailyReview.name",
    "settings.dailyReview.desc",
    "settings.dailyReview.archived.name",
    "settings.dailyReview.archived.desc",
    "settings.dailyReview.archived.reset",
    "settings.dailyReview.archived.done",
    "dailyReview.title",
    "dailyReview.entry",
    "dailyReview.settings",
    "dailyReview.close",
    "dailyReview.prev",
    "dailyReview.next",
    "dailyReview.reroll",
    "dailyReview.reply",
    "dailyReview.replyPlaceholder",
    "dailyReview.replySend",
    "dailyReview.replySaved",
    "dailyReview.editTags",
    "dailyReview.addTag",
    "dailyReview.removeTag",
    "dailyReview.star",
    "dailyReview.unstar",
    "dailyReview.archive",
    "dailyReview.archived",
    "dailyReview.done",
    "dailyReview.empty",
    "dailyReview.again",
    "dailyReview.count",
    "dailyReview.minAge",
    "dailyReview.daySuffix",
    "dailyReview.includeTags",
    "dailyReview.excludeTags",
    "dailyReview.tagsPlaceholder",
    "dailyReview.apply",
    "dailyReview.age.today",
    "dailyReview.age.days",
    "dailyReview.age.weeks",
    "dailyReview.age.months",
    "dailyReview.age.years",
    "settings.writingEcho.name",
    "settings.writingEcho.desc",
    "echo.title",
    "echo.quote",
    "echo.dismiss",
  ];
  const missing = required.filter(
    (key) => !zh.entries.has(key) || !en.entries.has(key),
  );
  assert.deepEqual(missing, []);
});

const types = await loadTypes();

test("cloneDailyReviewConfig 缺省时返回 DEFAULT_DAILY_REVIEW 的副本", () => {
  for (const input of [undefined, null, {}]) {
    const config = types.cloneDailyReviewConfig(input);
    assert.deepEqual(plain(config), plain(types.DEFAULT_DAILY_REVIEW));
  }
});

test("cloneDailyReviewConfig 会修正非法字段", () => {
  const config = types.cloneDailyReviewConfig({
    enabled: "yes",
    count: "abc",
    minAgeDays: Number.NaN,
    includeTags: "nope",
    excludeTags: [1, "工作", null, "学习"],
    archivedFiles: { a: 1 },
  });
  assert.deepEqual(plain(config), {
    enabled: types.DEFAULT_DAILY_REVIEW.enabled,
    count: types.DEFAULT_DAILY_REVIEW.count,
    minAgeDays: types.DEFAULT_DAILY_REVIEW.minAgeDays,
    includeTags: [],
    excludeTags: ["工作", "学习"],
    archivedFiles: [],
  });
});

test("cloneDailyReviewConfig 会把数值夹到合法范围", () => {
  const low = types.cloneDailyReviewConfig({ count: 0, minAgeDays: -5 });
  assert.equal(low.count, 1);
  assert.equal(low.minAgeDays, 0);

  const infinite = types.cloneDailyReviewConfig({
    count: Number.POSITIVE_INFINITY,
    minAgeDays: Number.NEGATIVE_INFINITY,
  });
  assert.equal(infinite.count, types.DEFAULT_DAILY_REVIEW.count);
  assert.equal(infinite.minAgeDays, types.DEFAULT_DAILY_REVIEW.minAgeDays);

  const kept = types.cloneDailyReviewConfig({ count: 9, minAgeDays: 30 });
  assert.equal(kept.count, 9);
  assert.equal(kept.minAgeDays, 30);
});

test("cloneDailyReviewConfig 永不共享数组引用", () => {
  const raw = {
    includeTags: ["工作"],
    excludeTags: ["闲聊"],
    archivedFiles: ["Mote/2026/a.md"],
  };
  const config = types.cloneDailyReviewConfig(raw);

  config.includeTags.push("新增");
  config.excludeTags.length = 0;
  config.archivedFiles[0] = "Mote/2026/b.md";
  assert.deepEqual(plain(raw), {
    includeTags: ["工作"],
    excludeTags: ["闲聊"],
    archivedFiles: ["Mote/2026/a.md"],
  });

  const fallback = types.cloneDailyReviewConfig();
  assert.notEqual(fallback.includeTags, types.DEFAULT_DAILY_REVIEW.includeTags);
  assert.notEqual(fallback.excludeTags, types.DEFAULT_DAILY_REVIEW.excludeTags);
  assert.notEqual(
    fallback.archivedFiles,
    types.DEFAULT_DAILY_REVIEW.archivedFiles,
  );
  fallback.includeTags.push("污染");
  fallback.excludeTags.push("污染");
  fallback.archivedFiles.push("污染");
  assert.deepEqual(plain(types.DEFAULT_DAILY_REVIEW.includeTags), []);
  assert.deepEqual(plain(types.DEFAULT_DAILY_REVIEW.excludeTags), []);
  assert.deepEqual(plain(types.DEFAULT_DAILY_REVIEW.archivedFiles), []);
});

test("DEFAULT_SETTINGS.dailyReview 不再共享 DEFAULT_DAILY_REVIEW 的数组", () => {
  const { dailyReview } = types.DEFAULT_SETTINGS;
  assert.deepEqual(plain(dailyReview), plain(types.DEFAULT_DAILY_REVIEW));
  assert.notEqual(dailyReview.includeTags, types.DEFAULT_DAILY_REVIEW.includeTags);
  dailyReview.archivedFiles.push("Mote/2026/dirty.md");
  dailyReview.includeTags.push("脏");
  assert.deepEqual(plain(types.DEFAULT_DAILY_REVIEW.archivedFiles), []);
  assert.deepEqual(plain(types.DEFAULT_DAILY_REVIEW.includeTags), []);
});

test("defaultTemplatesForLocale 返回按语言本地化的全新副本", () => {
  const zhTemplates = types.defaultTemplatesForLocale("zh-CN");
  const enTemplates = types.defaultTemplatesForLocale("en-US");

  assert.deepEqual(plain(zhTemplates), plain(types.DEFAULT_TEMPLATES));
  assert.deepEqual(
    plain(enTemplates).map((tpl) => tpl.id),
    plain(types.DEFAULT_TEMPLATES).map((tpl) => tpl.id),
  );
  assert.deepEqual(
    plain(enTemplates).map((tpl) => tpl.name),
    ["Reading note", "Daily reflection", "Quick thought"],
  );

  const zhNames = plain(zhTemplates).map((tpl) => tpl.name);
  const enNames = plain(enTemplates).map((tpl) => tpl.name);
  assert.notDeepEqual(zhNames, enNames);

  const bodies = plain(enTemplates).map((tpl) => tpl.body).join("\n");
  for (const token of ["{{date}}", "{{weekday}}", "{{cursor}}"]) {
    assert.ok(bodies.includes(token), `英文模板缺少占位符 ${token}`);
  }
  for (const tag of ["#reading", "#reflection", "#spark"]) {
    assert.ok(bodies.includes(tag), `英文模板缺少标签 ${tag}`);
  }

  const again = types.defaultTemplatesForLocale("en-US");
  assert.notEqual(again, enTemplates);
  again[0].name = "改坏了";
  again[0].body = "改坏了";
  assert.equal(types.DEFAULT_TEMPLATES_EN[0].name, "Reading note");
  assert.notEqual(types.DEFAULT_TEMPLATES_EN[0].body, "改坏了");
  assert.notEqual(
    types.defaultTemplatesForLocale("zh-CN")[0],
    types.DEFAULT_TEMPLATES[0],
  );
});
