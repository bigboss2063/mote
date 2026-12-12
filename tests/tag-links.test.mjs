import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["src/parser.ts"], bundle: true, write: false,
  platform: "node", format: "cjs",
});
const module = {exports: {}};
vm.runInNewContext(bundle.outputFiles[0].text, {module, exports: module.exports});
const {extractTags, findTags, parseMemoFile, stripMemoTags} = module.exports;
const url = "https://mp.weixin.qq.com/s/example999#rd";
const cases = [
  ["WeChat plain link", url, []],
  ["reported full-width label", `\u3010\u7f57\u975e\u9c7c\u3011(${url})`, []],
  ["Markdown link", `[fish](${url})`, []],
  ["autolink", `<${url}>`, []],
  ["image destination", `![fish](${url})`, []],
  ["relative fragment link", "[section](#section)", []],
  ["relative file link", "[section](notes.md#section)", []],
  ["link title and parentheses", '[fish](https://example.com/a(b)#rd "#title") #real', ["real"]],
  ["Wiki heading", "[[Note#heading|label]] ![[Note#heading]] #real", ["real"]],
  ["reference destination", "[fish][link]\n[link]: https://example.com/#rd \"#title\"\n#real", ["real"]],
  ["query fragment", "https://example.com/?next=#rd #real", ["real"]],
  ["uppercase and schemeless URLs", "HTTPS://example.com/#rd www.example.com/#rd #real", ["real"]],
  ["link label preserved", "[#label](#section) #real", ["label", "real"]],
  ["same name outside the URL", `${url} #rd #rd`, ["rd"]],
  ["Chinese and nested tags", `${url} #\u597d\u7269/\u5206\u4eab #work/sub #foo_bar`, ["\u597d\u7269/\u5206\u4eab", "work/sub", "foo_bar"]],
  ["ordinary memo unchanged", "#first\nText #second #first", ["first", "second"]],
];

for (const [name, content, tags] of cases) {
  test(`tag extraction: ${name}`, () => {
    assert.deepEqual([...extractTags(content)], tags);
    const memo = parseMemoFile("Mote/2026/2026-10-21 10.00.md", content + "\n");
    assert.deepEqual([...memo.tags], tags);
    assert.equal(memo.content, content);
  });
}

test("card tag stripping preserves URL fragments even beside an identical real tag", () => {
  const link = `[fish](${url})`;
  const result = stripMemoTags(`${link} #rd #work/sub`);
  assert.equal(result.text, link);
  assert.deepEqual([...result.tags], ["rd", "work/sub"]);
  assert.equal(stripMemoTags(url).text, url);
});

test("reserved-tag removal never modifies a link destination", () => {
  const tag = "\u7f6e\u9876";
  const link = `[fish](https://example.com/#${tag})`;
  const result = stripMemoTags(`${link} #${tag} #ordinary`, new Set([tag]));
  assert.equal(result.text, link + " #ordinary");
});

test("frontmatter, fenced code and inline code are never scanned for tags", () => {
  const frontmatter = "---\ntags: [#work]\n---\n#real";
  assert.deepEqual([...extractTags(frontmatter)], ["real"]);

  const backtickFence = "```js\n#work\n```\n#real";
  assert.deepEqual([...extractTags(backtickFence)], ["real"]);

  const tildeFence = "~~~\n#work\n~~~\n#real";
  assert.deepEqual([...extractTags(tildeFence)], ["real"]);

  const unclosed = "```\n#work\n#real";
  assert.deepEqual([...extractTags(unclosed)], []);

  const inline = "`#work` #real";
  assert.deepEqual([...extractTags(inline)], ["real"]);

  const inlineTwoBackticks = "``#work`` #real";
  assert.deepEqual([...extractTags(inlineTwoBackticks)], ["real"]);
});

test("masking keeps offsets exact, so stripping still hits the real tags", () => {
  const text = "```\n#work\n```\n#work #real";
  const matches = findTags(text);
  assert.deepEqual([...matches.map(m => m.tag)], ["work", "real"]);
  assert.equal(text.slice(matches[0].start, matches[0].end), "#work");
  assert.equal(text.slice(matches[1].start, matches[1].end), "#real");
  assert.equal(stripMemoTags(text).text, "```\n#work\n```\n");
});

test("tag boundaries reject mid-word hashes, headings, pure digits and broken paths", () => {
  assert.deepEqual([...extractTags("foo#work bar-baz#qux")], []);
  assert.deepEqual([...extractTags("##heading #real")], ["real"]);
  assert.deepEqual([...extractTags("#123 #2024-01 #real")], ["2024-01", "real"]);
  assert.deepEqual([...extractTags("#work/ #a//b #real")], ["real"]);
  assert.deepEqual([...extractTags("-#work #real")], ["real"]);
});

test("hyphenated and multi-segment tags are supported", () => {
  assert.deepEqual([...extractTags("#my-tag #a/b-c #x/y/z")], ["my-tag", "a/b-c", "x/y/z"]);
  assert.deepEqual([...extractTags("[#label](#section) #real")], ["label", "real"]);
});
