import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { obsidianStub } from "./obsidian-stub.mjs";

let requestUrlImpl = async () => undefined;

const bundle = await build({
  entryPoints: ["src/capture-enhance.ts"], bundle: true, write: false,
  platform: "node", format: "cjs", external: ["obsidian"],
});
const module = {exports: {}};
vm.runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports,
  require: () => obsidianStub({requestUrl: (...args) => requestUrlImpl(...args)}),
});
const {
  expandTemplate,
  parseReadingHighlight,
  isSingleBareUrl,
  extractHtmlTitle,
  fetchUrlTitle,
  formatMarkdownLink,
  findNearestHeading,
  buildVaultExcerpt,
} = module.exports;

const now = new Date(2026, 3, 25, 12, 43); // 2026-04-25 12:43, Saturday

test("template placeholders expand and the cursor lands where {{cursor}} stood", () => {
  const body =
    "**{{date}} {{weekday}} 复盘**\n- 今天最重要的一件事：{{cursor}}\n- 收获与卡点：\n- 明天第一步： #复盘";
  const {text, cursorOffset} = expandTemplate(body, now, "zh-CN");
  const head = "**2026-04-25 周六 复盘**\n- 今天最重要的一件事：";
  assert.equal(text, `${head}\n- 收获与卡点：\n- 明天第一步： #复盘`);
  assert.equal(cursorOffset, head.length);
  assert.equal(text.slice(0, cursorOffset), head);
});

test("every placeholder is replaced, in any locale, and extra cursors are dropped", () => {
  assert.equal(
    expandTemplate("{{date}} {{time}} {{weekday}}", now, "en-US").text,
    "2026-04-25 12:43 Sat"
  );
  const {text, cursorOffset} = expandTemplate("a{{cursor}}b{{cursor}}c", now);
  assert.equal(text, "abc");
  assert.equal(cursorOffset, 1);
});

test("without {{cursor}} the caret goes to the end of the expanded text", () => {
  const {text, cursorOffset} = expandTemplate("{{date}} 记录", now);
  assert.equal(text, "2026-04-25 记录");
  assert.equal(cursorOffset, text.length);
});

test("WeRead highlights become a blockquote plus a reading tag", () => {
  const copied = [
    "《置身事内》",
    "◆ 原文",
    "地方政府的事权与支出责任不匹配。",
    "来自微信读书",
  ].join("\n");
  assert.equal(
    parseReadingHighlight(copied),
    "> 地方政府的事权与支出责任不匹配。\n\n——《置身事内》 #阅读/置身事内"
  );
});

test("a trailing ——《书名》 attribution is enough to recognise a highlight", () => {
  assert.equal(
    parseReadingHighlight("专注是这个时代稀缺的能力。\n——《深度工作》"),
    "> 专注是这个时代稀缺的能力。\n\n——《深度工作》 #阅读/深度工作"
  );
});

test("Kindle clippings use the 书名 (作者) header for the tag", () => {
  const copied = [
    "Your Highlight on Location 123-124 | Added on Monday, May 4, 2026 10:12:33 AM",
    "",
    "The ability to focus is the new superpower.",
    "",
    "Deep Work (Cal Newport)",
  ].join("\n");
  // 全英文的划线落到 #reading，不硬塞进 #阅读。
  assert.equal(
    parseReadingHighlight(copied),
    "> The ability to focus is the new superpower.\n\n——《Deep Work》 #reading/DeepWork"
  );
});

test("the attribution book wins over a 《书名》 that only shows up in the prose", () => {
  const copied = ["《资本论》早就说过这件事。", "——《置身事内》"].join("\n");
  assert.equal(
    parseReadingHighlight(copied),
    "> 《资本论》早就说过这件事。\n\n——《置身事内》 #阅读/置身事内"
  );
});

test("a Kindle 书名 (作者) line never leaks into the quote, even with 《…》 in the prose", () => {
  const copied = [
    "Your Highlight on Location 12-13 | Added on Monday, May 4, 2026 10:12:33 AM",
    "",
    "《资本论》早就说过这件事。",
    "",
    "Deep Work (Cal Newport)",
  ].join("\n");
  assert.equal(
    parseReadingHighlight(copied),
    "> 《资本论》早就说过这件事。\n\n——《Deep Work》 #阅读/DeepWork"
  );
});

test("Chinese Kindle clippings are recognised too", () => {
  const copied = ["您在位置 #123-124 的标注", "", "专注力是这个时代的新超能力。", "", "《深度工作》"].join("\n");
  assert.equal(
    parseReadingHighlight(copied),
    "> 专注力是这个时代的新超能力。\n\n——《深度工作》 #阅读/深度工作"
  );
});

test("a quote line that merely ends in parentheses stays in the quote", () => {
  const copied = ["《置身事内》", "◆ 原文", "财政事权划分（重要）"].join("\n");
  assert.equal(
    parseReadingHighlight(copied),
    "> 财政事权划分（重要）\n\n——《置身事内》 #阅读/置身事内"
  );
});

test("ordinary prose, book mentions and links are left to the normal paste", () => {
  assert.equal(parseReadingHighlight("今天天气不错，我们去公园吧。"), null);
  assert.equal(parseReadingHighlight("我在读《深度工作》，很有启发。"), null);
  assert.equal(parseReadingHighlight("https://example.com/deep-work"), null);
  assert.equal(parseReadingHighlight("[深度工作](https://example.com)"), null);
  assert.equal(parseReadingHighlight(""), null);
});

test("only a lone bare URL is treated as a link", () => {
  assert.equal(isSingleBareUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(isSingleBareUrl("  https://example.com  "), "https://example.com");
  assert.equal(isSingleBareUrl("http://example.com"), "http://example.com");
  assert.equal(isSingleBareUrl("看看 https://example.com 这个"), null);
  assert.equal(isSingleBareUrl("https://a.com\nhttps://b.com"), null);
  assert.equal(isSingleBareUrl("[Example](https://example.com)"), null);
  assert.equal(isSingleBareUrl("https://example.com](https://example.com)"), null);
  assert.equal(isSingleBareUrl("example.com"), null);
  assert.equal(isSingleBareUrl(""), null);
});

test("HTML titles are decoded, collapsed and made safe for [title](url)", () => {
  assert.equal(
    extractHtmlTitle("<html><head><title>Hello &amp; Welcome &#8212; [Site]</title></head></html>"),
    "Hello & Welcome — Site"
  );
  assert.equal(extractHtmlTitle("<title>\n  深度\n  工作\n</title>"), "深度 工作");
  assert.equal(extractHtmlTitle("<title>&lt;b&gt;&#x41;&#66;</title>"), "<b>AB");
  assert.equal(extractHtmlTitle("<html><body>no title here</body></html>"), null);
  assert.equal(extractHtmlTitle("<title>   </title>"), null);
  assert.equal(extractHtmlTitle(""), null);
});

test("fetching a title never throws and only trusts 2xx responses", async () => {
  assert.equal(await fetchUrlTitle("https://example.com"), null);
});

test("HTML titles ignore comments, <svg> titles and everything past </head>", () => {
  assert.equal(
    extractHtmlTitle(
      "<html><head><!-- <title>Fake</title> --><title>Real</title></head><body><title>Body</title></body></html>"
    ),
    "Real"
  );
  assert.equal(extractHtmlTitle("<svg><title>Icon</title></svg><title>Page</title>"), "Page");
});

test("named entities decode and overlong titles are capped", () => {
  assert.equal(
    extractHtmlTitle("<title>Tom &mdash; Jerry &middot; &ldquo;hi&rdquo; &copy; &hellip;</title>"),
    "Tom — Jerry · “hi” © …"
  );
  const capped = extractHtmlTitle(`<title>${"x".repeat(200)}</title>`);
  assert.equal(capped.length, 121);
  assert.ok(capped.endsWith("…"));
});

test("fetchUrlTitle skips non-HTML responses and garbled pages", async () => {
  requestUrlImpl = async () => ({
    status: 200,
    headers: {"content-type": "application/json"},
    text: '{"title":"nope"}',
  });
  assert.equal(await fetchUrlTitle("https://example.com"), null);

  requestUrlImpl = async () => ({
    status: 200,
    headers: {"Content-Type": "text/html; charset=utf-8"},
    text: "<html><head><title>OK</title></head></html>",
  });
  assert.equal(await fetchUrlTitle("https://example.com"), "OK");

  requestUrlImpl = async () => ({
    status: 200,
    headers: {"content-type": "text/html"},
    text: "<title>\uFFFD\uFFFD\uFFFD</title>",
  });
  assert.equal(await fetchUrlTitle("https://example.com"), null);

  requestUrlImpl = async () => undefined;
});

test("formatMarkdownLink wraps targets that contain parentheses or spaces", () => {
  assert.equal(
    formatMarkdownLink("Wiki", "https://example.com/a"),
    "[Wiki](https://example.com/a)"
  );
  assert.equal(
    formatMarkdownLink("Wiki", "https://en.wikipedia.org/wiki/Foo_(bar)"),
    "[Wiki](<https://en.wikipedia.org/wiki/Foo_(bar)>)"
  );
  assert.equal(
    formatMarkdownLink("Wiki", "https://example.com/a b"),
    "[Wiki](<https://example.com/a b>)"
  );
});

test("the nearest heading above a line wins, fenced hashes do not count", () => {
  const lines = ["# Top", "text", "## Section One", "line", "### Deep ###"];
  assert.equal(findNearestHeading(lines, 4), "Deep");
  assert.equal(findNearestHeading(lines, 3), "Section One");
  assert.equal(findNearestHeading(lines, 1), "Top");
  assert.equal(findNearestHeading(lines, 99), "Deep");
  assert.equal(findNearestHeading(["```", "# inside fence", "```", "text"], 3), null);
  assert.equal(findNearestHeading([], 0), null);
});

test("a vault excerpt quotes every line and links back to the source", () => {
  assert.equal(
    buildVaultExcerpt("line one\n\nline two", "Notes/Book.md", "Chapter 1"),
    "> line one\n>\n> line two\n\n[[Notes/Book#Chapter 1]]"
  );
  assert.equal(buildVaultExcerpt("quote", "Book.md", null), "> quote\n\n[[Book]]");
  assert.equal(buildVaultExcerpt("  quote  ", "", null), "> quote");
});
