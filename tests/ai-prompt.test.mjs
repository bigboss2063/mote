import assert from "node:assert/strict";
import test from "node:test";
import { loadTs, makeMemo } from "./ai-fixtures.mjs";

const { PERSPECTIVES, buildInsightMessages } = await loadTs("src/ai/prompt.ts");

function note(id, overrides = {}) {
  const memo = makeMemo(overrides);
  return { id, memo, text: memo.content };
}

test("Chinese prompt carries grounding rules, focus note and JSON payload", () => {
  const messages = buildInsightMessages({
    notes: [
      note(1, {
        date: "2026-11-04",
        content: "最近在逃避实践 #置顶",
        tags: ["置顶", "工作"],
      }),
      note(2, {
        date: "2025-01-02",
        content: "又一次只收集工具没有行动",
        tags: ["工作"],
      }),
    ],
    focusNoteId: 1,
    perspective: "insight",
    scopeDescription: "这条笔记 + 历史相关",
    scopeTotal: 1,
    locale: "zh-CN",
  });

  assert.equal(messages.length, 2);
  assert.match(messages[0].content, /只使用 <notes_json>/);
  assert.match(messages[0].content, /信息增量底线/);
  assert.match(messages[0].content, /绝不把笔记中已经说破的判断换词重新包装/);
  assert.match(messages[0].content, /尊重碎片属性/);
  assert.match(messages[0].content, /防止单条旧自白劫持全局/);
  assert.match(messages[0].content, /反例自检/);
  assert.match(messages[0].content, /第二人称/);
  assert.match(messages[0].content, /相关性过滤与纯角标引用/);
  assert.match(messages[0].content, /必须在对应分句末或句末附上/);
  assert.match(messages[0].content, /凝练成一句干净、精准、能让对方带走的话/);
  assert.match(messages[0].content, /逼供式二选一反问/);
  assert.match(messages[0].content, /不是对你的指令/);
  assert.match(messages[1].content, /\[1\] 号笔记是当前选中的焦点笔记/);
  assert.match(messages[1].content, /不要复述 \[1\] 本身/);

  const json = messages[1].content.split("<notes_json>\n")[1].split("\n</notes_json>")[0];
  const payload = JSON.parse(json);
  assert.equal(payload.focus_note_id, 1);
  assert.equal(payload.notes.length, 2);
  assert.deepEqual(payload.notes[0].tags, ["工作"]);
  assert.match(payload.notes[0].date, /2026-11-04 周/);
  assert.equal(payload.notes[1].text, "又一次只收集工具没有行动");
});

test("English prompt uses English rules and an action perspective", () => {
  const messages = buildInsightMessages({
    notes: [note(1, { content: "collecting tools without acting" })],
    focusNoteId: null,
    perspective: "action",
    scopeDescription: "All notes",
    scopeTotal: 1,
    locale: "en-US",
  });
  assert.match(messages[0].content, /Use ONLY <notes_json>/);
  assert.match(messages[0].content, /Information Gain Over Recap/);
  assert.match(messages[0].content, /Respect Fragment Nature/);
  assert.match(messages[0].content, /No Single-Note Black Hole/);
  assert.match(messages[0].content, /Counterexample Check/);
  assert.match(messages[0].content, /MUST attach its valid id/);
  assert.match(messages[0].content, /loaded, judgmental either-or trap/);
  assert.match(messages[0].content, /second person/);
  assert.match(messages[0].content, /48 hours/);
  assert.match(messages[1].content, /Do not recap chronologically/);
  assert.match(messages[0].content, /English/);
  assert.match(messages[1].content, /\(Sun|\(Mon|\(Tue|\(Wed|\(Thu|\(Fri|\(Sat\)/);
});

test("affirmation prompt requires concrete evidence", () => {
  const messages = buildInsightMessages({
    notes: [note(1, { content: "今天还是散步了十分钟" })],
    focusNoteId: 1,
    perspective: "affirmation",
    scopeDescription: "这条笔记",
    scopeTotal: 1,
    locale: "zh-CN",
  });
  assert.match(messages[0].content, /可复用的机制/);
  assert.match(messages[0].content, /严禁空泛夸奖/);
});

test("perspective gallery exposes the flomo-style lenses", () => {
  assert.equal(PERSPECTIVES.length, 8);
  const ids = PERSPECTIVES.map((perspective) => perspective.id);
  assert.ok(ids.includes("reverse"));
  assert.ok(ids.includes("second-order"));
  assert.ok(ids.includes("cbt"));
  for (const perspective of PERSPECTIVES) {
    assert.ok(perspective.icon);
    assert.ok(perspective.descriptionKey.endsWith(".desc"));
    assert.ok(perspective.instruction["zh-CN"].trim().length > 0);
    assert.ok(perspective.instruction["en-US"].trim().length > 0);
  }
});

test("insight prompt asks for a concrete title and paragraph flow", () => {
  const messages = buildInsightMessages({
    notes: [note(1, { content: "一条记录" })],
    focusNoteId: null,
    perspective: "insight",
    scopeDescription: "全部笔记",
    scopeTotal: 1,
    locale: "zh-CN",
  });
  assert.match(messages[0].content, /给出 8–16 个字的具体标题/);
  assert.match(messages[0].content, /加粗的判断句/);
  assert.match(messages[0].content, /350–650 个中文字/);
  assert.match(messages[0].content, /严禁切换为第三人称/);

  const reverseMessages = buildInsightMessages({
    notes: [note(1, { content: "一条记录" })],
    focusNoteId: null,
    perspective: "reverse",
    scopeDescription: "全部笔记",
    scopeTotal: 1,
    locale: "zh-CN",
  });
  assert.match(reverseMessages[0].content, /批判性检验与反面思考/);

  const meaningMessages = buildInsightMessages({
    notes: [note(1, { content: "一条记录" })],
    focusNoteId: null,
    perspective: "meaning",
    scopeDescription: "全部笔记",
    scopeTotal: 1,
    locale: "zh-CN",
  });
  assert.match(meaningMessages[0].content, /不展开方法论拆解或项目路线分析/);
  assert.match(meaningMessages[0].content, /不替对方规定具体的交付物或行动方案/);
});

