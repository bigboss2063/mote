import type { Memo } from "../types";
import type { PromptNote } from "./types";
import { buildLexicalIndex, findRelated, type LexicalIndex } from "./related";
import {
  DEFAULT_MAX_CHARS_PER_NOTE,
  cleanMemoText,
  memoKey,
} from "./text";

export { memoKey, cleanMemoText, tokenize, tagsOf, expandedTags } from "./text";

const DEFAULT_MAX_RELATED = 20;
const DEFAULT_MAX_SCOPE_NOTES = 40;
const DEFAULT_MAX_SEED_CHARS = 6000;
const DEFAULT_MAX_TOTAL_CHARS = 80000;

export interface RetrieveOptions {
  maxRelated?: number;
  maxScopeNotes?: number;
  maxCharsPerNote?: number;
  maxTotalChars?: number;
  index?: LexicalIndex;
  vectors?: Map<string, Float32Array>;
  links?: Map<string, Set<string>>;
}

interface MemoText {
  memo: Memo;
  text: string;
}

function sortChronological(a: MemoText, b: MemoText): number {
  const delta = a.memo.datetime.getTime() - b.memo.datetime.getTime();
  return delta !== 0 ? delta : memoKey(a.memo).localeCompare(memoKey(b.memo));
}

function assemble(
  records: MemoText[],
  maxCount: number,
  maxTotalChars: number
): PromptNote[] {
  const notes: PromptNote[] = [];
  let usedChars = 0;
  for (const record of records) {
    if (notes.length >= maxCount) break;
    if (!record.text) continue;
    if (notes.length > 0 && usedChars + record.text.length > maxTotalChars) continue;
    notes.push({ id: notes.length + 1, memo: record.memo, text: record.text });
    usedChars += record.text.length;
  }
  return notes;
}

/**
 * Single-memo insight: delegate to the unified retrieval engine (`findRelated`)
 * in `insight` mode, then assemble chronological context around the focus note.
 */
export function selectRelatedNotes(
  seed: Memo,
  allMemos: Memo[],
  options: RetrieveOptions = {}
): PromptNote[] {
  const maxRelated = options.maxRelated ?? DEFAULT_MAX_RELATED;
  const maxCharsPerNote = options.maxCharsPerNote ?? DEFAULT_MAX_CHARS_PER_NOTE;
  const maxSeedChars =
    options.maxCharsPerNote !== undefined
      ? maxCharsPerNote
      : Math.max(maxCharsPerNote, DEFAULT_MAX_SEED_CHARS);
  const maxTotalChars = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  const seedText = cleanMemoText(seed.content, maxSeedChars);
  if (!seedText) return [];

  if (maxRelated <= 0) {
    return assemble([{ memo: seed, text: seedText }], 1, maxTotalChars);
  }

  const index = options.index ?? buildLexicalIndex(allMemos);
  const relatedItems = findRelated(seed, index, {
    mode: "insight",
    limit: maxRelated,
    vectors: options.vectors,
    links: options.links,
  });
  const relatedRecords: MemoText[] = [];
  for (const item of relatedItems) {
    const text = cleanMemoText(item.memo.content, maxCharsPerNote);
    if (text) relatedRecords.push({ memo: item.memo, text });
  }
  if (relatedRecords.length === 0) {
    return assemble([{ memo: seed, text: seedText }], 1, maxTotalChars);
  }
  relatedRecords.sort(sortChronological);
  return assemble(
    [{ memo: seed, text: seedText }, ...relatedRecords],
    maxRelated + 1,
    maxTotalChars
  );
}

function sampleAcrossMonths(records: MemoText[], limit: number): MemoText[] {
  const byMonth = new Map<string, MemoText[]>();
  for (const record of records) {
    const key = record.memo.date.slice(0, 7);
    const list = byMonth.get(key) ?? [];
    list.push(record);
    byMonth.set(key, list);
  }
  for (const list of byMonth.values()) {
    list.sort((a, b) => {
      const starred = Number(b.memo.isStarred) - Number(a.memo.isStarred);
      if (starred !== 0) return starred;
      const tags = b.memo.tags.length - a.memo.tags.length;
      if (tags !== 0) return tags;
      const length = b.text.length - a.text.length;
      if (length !== 0) return length;
      return sortChronological(b, a);
    });
  }

  const monthKeys = [...byMonth.keys()].sort();
  const picked: MemoText[] = [];
  const usedKeys = new Set<string>();
  const addMonth = (key: string): void => {
    if (picked.length >= limit || usedKeys.has(key)) return;
    const first = byMonth.get(key)?.[0];
    if (!first) return;
    usedKeys.add(key);
    picked.push(first);
  };

  if (monthKeys.length >= limit) {
    for (let i = 0; i < limit; i++) {
      const index = limit === 1 ? 0 : Math.round((i * (monthKeys.length - 1)) / (limit - 1));
      addMonth(monthKeys[index]);
    }
    for (const key of monthKeys) {
      if (picked.length >= limit) break;
      addMonth(key);
    }
  } else {
    let round = 0;
    while (picked.length < limit) {
      let added = false;
      for (const key of monthKeys) {
        const item = byMonth.get(key)?.[round];
        if (!item) continue;
        picked.push(item);
        added = true;
        if (picked.length >= limit) break;
      }
      if (!added) break;
      round++;
    }
  }

  if (picked.length < limit) {
    const used = new Set(picked.map((item) => memoKey(item.memo)));
    for (const record of records) {
      if (picked.length >= limit) break;
      if (!used.has(memoKey(record.memo))) {
        picked.push(record);
        used.add(memoKey(record.memo));
      }
    }
  }
  return picked.sort(sortChronological);
}

/** Group insight: respect the user's current filter, but cap the context and
 *  keep coverage across months instead of sending the latest N notes. */
export function selectScopeNotes(
  scopeMemos: Memo[],
  options: RetrieveOptions = {}
): PromptNote[] {
  const maxScopeNotes = options.maxScopeNotes ?? DEFAULT_MAX_SCOPE_NOTES;
  const maxCharsPerNote = options.maxCharsPerNote ?? DEFAULT_MAX_CHARS_PER_NOTE;
  const maxTotalChars = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  const records: MemoText[] = [];
  for (const memo of scopeMemos) {
    const text = cleanMemoText(memo.content, maxCharsPerNote);
    if (text) records.push({ memo, text });
  }
  if (records.length === 0) return [];
  records.sort(sortChronological);
  const selected =
    records.length <= maxScopeNotes ? records : sampleAcrossMonths(records, maxScopeNotes);
  return assemble(selected, maxScopeNotes, maxTotalChars);
}
