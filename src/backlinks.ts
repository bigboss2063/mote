import type { Memo } from "./types";
import { cleanMemoText } from "./ai/retrieve";

export type BacklinkKind = "memo" | "insight" | "note";

export interface BacklinkEntry {
  file: string;
  kind: BacklinkKind;
  memo?: Memo;
  title: string;
  folder?: string;
  excerpt?: string;
}

const KIND_ORDER: Record<BacklinkKind, number> = {
  memo: 0,
  insight: 1,
  note: 2,
};

const INSIGHT_STAMP_RE = /^\d{4}-\d{2}-\d{2}\s+\d{2}\.\d{2}(?:\.\d{2})?\s+/;
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
const BLOCK_PREFIX_RE = /^(?:>+\s*|#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/;
const WIKILINK_RE = /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]]*)?\]\]/g;
const MDLINK_RE = /\]\(([^)#\n]+)(?:#[^)\n]*)?\)/g;

export function formatExcerptLinks(text: string): string {
  return text
    .replace(/\[\[[^\]|\n]+\|([^\]]+)\]\]/g, (_, alias: string) =>
      alias.trim() === "↗" ? "" : alias
    )
    .replace(/\[\[([^\]#\n]+)(?:#[^\]]*)?\]\]/g, (_, target: string) => {
      const trimmed = target.trim();
      const idx = trimmed.lastIndexOf("/");
      return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
    })
    .replace(/\[([^\]\n]+)\]\((?:[^)\n]+)\)/g, "$1")
    .replace(/\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g, "$1")
    .replace(
      /(^|[^a-zA-Z0-9])__([^\s_](?:[^_\n]*?[^\s_])?)__(?![a-zA-Z0-9])/g,
      "$1$2"
    )
    .replace(/\*([^\s*](?:[^*\n]*?[^\s*])?)\*/g, "$1")
    .replace(
      /(^|[^a-zA-Z0-9])_([^\s_](?:[^_\n]*?[^\s_])?)_(?![a-zA-Z0-9])/g,
      "$1$2"
    )
    .replace(/~~([^\s~](?:[^~\n]*?[^\s~])?)~~/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^[ \t]*(?:>+\s*|#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/gm, "")
    .replace(/^[ \t]*(?:>+\s*|#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/gm, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function truncateExcerpt(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (maxChars > 0 && clean.length > maxChars) {
    return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
  }
  return clean;
}

function stripBlockPrefixes(line: string): string {
  let out = line.trim();
  for (let i = 0; i < 4; i++) {
    const next = out.replace(BLOCK_PREFIX_RE, "").trimStart();
    if (next === out) break;
    out = next;
  }
  return out;
}

function normalizeLinkRef(raw: string): string {
  let decoded = raw.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep raw target if percent-encoding is malformed.
  }
  return decoded.replace(/^\.?\//, "").replace(/\.md$/i, "").toLowerCase();
}

function lineMatchesTarget(
  line: string,
  targetNoExt: string,
  targetBase: string
): boolean {
  const matches = (raw: string): boolean => {
    const norm = normalizeLinkRef(raw);
    if (!norm) return false;
    return (
      norm === targetNoExt ||
      norm === targetBase ||
      targetNoExt.endsWith(`/${norm}`)
    );
  };

  WIKILINK_RE.lastIndex = 0;
  for (const m of line.matchAll(WIKILINK_RE)) {
    if (matches(m[1] ?? "")) return true;
  }
  MDLINK_RE.lastIndex = 0;
  for (const m of line.matchAll(MDLINK_RE)) {
    if (matches(m[1] ?? "")) return true;
  }
  return false;
}

export function buildBacklinksMap(
  resolvedLinks: Record<string, Record<string, number>> | null | undefined,
  memos: Memo[],
  folder: string
): Map<string, BacklinkEntry[]> {
  const map = new Map<string, BacklinkEntry[]>();
  if (!resolvedLinks) return map;

  const root = folder.replace(/^\/+|\/+$/g, "");
  const trashPrefix = root ? `${root}/_trash/` : "_trash/";
  const insightPrefix = root ? `${root}/_insights/` : "_insights/";
  const memoByFile = new Map<string, Memo>();
  for (const memo of memos) {
    memoByFile.set(memo.file, memo);
  }

  for (const [source, targets] of Object.entries(resolvedLinks)) {
    if (!targets || source.startsWith(trashPrefix)) continue;

    for (const target of Object.keys(targets)) {
      if (source === target || !memoByFile.has(target)) continue;

      let entry: BacklinkEntry;
      const srcMemo = memoByFile.get(source);
      if (srcMemo) {
        entry = {
          file: source,
          kind: "memo",
          memo: srcMemo,
          title: `${srcMemo.date} ${srcMemo.time}`,
          excerpt: formatExcerptLinks(cleanMemoText(srcMemo.content, 160)),
        };
      } else if (source.startsWith(insightPrefix)) {
        const baseName = (source.split("/").pop() ?? source).replace(/\.md$/i, "");
        const stripped = baseName.replace(INSIGHT_STAMP_RE, "").trim();
        entry = {
          file: source,
          kind: "insight",
          title: stripped || baseName,
        };
      } else {
        const lastSlash = source.lastIndexOf("/");
        const baseName = (lastSlash >= 0 ? source.slice(lastSlash + 1) : source).replace(
          /\.md$/i,
          ""
        );
        const dir = lastSlash > 0 ? source.slice(0, lastSlash) : undefined;
        entry = {
          file: source,
          kind: "note",
          title: baseName,
          ...(dir ? { folder: dir } : {}),
        };
      }

      const list = map.get(target);
      if (list) {
        list.push(entry);
      } else {
        map.set(target, [entry]);
      }
    }
  }

  for (const entries of map.values()) {
    entries.sort((a, b) => {
      if (a.kind !== b.kind) {
        return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
      }
      if (a.kind === "memo") {
        const diff =
          (b.memo?.datetime.getTime() ?? 0) - (a.memo?.datetime.getTime() ?? 0);
        return diff !== 0 ? diff : b.file.localeCompare(a.file);
      }
      if (a.kind === "insight") {
        return b.file.localeCompare(a.file);
      }
      return a.title.localeCompare(b.title);
    });
  }

  return map;
}

export function extractBacklinkContext(
  rawContent: string,
  targetFile: string,
  maxChars = 150
): string {
  const body = rawContent.replace(FRONTMATTER_RE, "");
  const targetNoExt = targetFile.replace(/\.md$/i, "").toLowerCase();
  const targetBase = targetNoExt.split("/").pop() ?? targetNoExt;

  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    if (lineMatchesTarget(line, targetNoExt, targetBase)) {
      const cleaned = formatExcerptLinks(stripBlockPrefixes(line));
      if (cleaned) return truncateExcerpt(cleaned, maxChars);
    }
  }

  for (const line of lines) {
    if (/^#{1,6}(?:\s|$)/.test(line)) continue;
    const cleaned = formatExcerptLinks(stripBlockPrefixes(line));
    if (cleaned) return truncateExcerpt(cleaned, maxChars);
  }

  return "";
}
