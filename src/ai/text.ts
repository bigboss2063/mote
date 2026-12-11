import type { Memo } from "../types";
import { RESERVED_TAGS } from "../types";
import { stripMemoTags } from "../parser";

export const DEFAULT_MAX_CHARS_PER_NOTE = 3000;

export function memoKey(memo: Memo): string {
  // 一 memo 一文件：文件路径就是稳定 id。
  return memo.file;
}

/** Keep the payload close to what the user wrote: drop images, URLs and tag
 *  suffixes (tags are passed separately), then cap each note. */
export function cleanMemoText(content: string, maxChars = DEFAULT_MAX_CHARS_PER_NOTE): string {
  let text = stripMemoTags(content).text;
  text = text
    .replace(/!\[\[[^\]\n]+\]\]/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/https?:\/\/[^\s)>\]]+/g, " ")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (maxChars > 0 && text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
  }
  return text;
}

/** Chinese is tokenized as overlapping bigrams, Latin as words. This is
 *  deliberately dependency-free; IDF below removes the noise from common
 *  bigrams such as 今天/觉得. */
export function tokenize(text: string): string[] {
  const normalized = text.toLowerCase();
  const tokens: string[] = [];
  const latin = normalized.match(/[a-z0-9][a-z0-9_'-]*/g) ?? [];
  for (const word of latin) {
    if (word.length >= 2) tokens.push(word);
  }
  const cjkRuns = normalized.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i++) {
      tokens.push(run.slice(i, i + 2));
    }
  }
  return tokens;
}

export function tagsOf(memo: Memo): string[] {
  return memo.tags.filter((tag) => !RESERVED_TAGS.has(tag)).map((tag) => tag.toLowerCase());
}

export function expandedTags(tags: string[]): Set<string> {
  const result = new Set<string>();
  for (const tag of tags) {
    const parts = tag.split("/");
    for (let i = 1; i <= parts.length; i++) result.add(parts.slice(0, i).join("/"));
  }
  return result;
}
