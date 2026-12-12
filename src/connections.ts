// ================= 连接索引（唯一数据源） =================
// 之前 card A 的「谁引用了我」有两个互相打架的数据源：Obsidian 异步的
// metadataCache.resolvedLinks 和 MemoStore 的正文。新建/删除的瞬间两者不同步，
// 于是已删除的 memo 会被误判成外部笔记的幽灵反向链接。
//
// 这里把 memo↔memo 的链接改成从 MemoStore 正文同步解析（零延迟、零 I/O），
// 外部链接（洞察 / 普通笔记）才走 resolvedLinks，并且必须过三道闸：
//   1) 源文件真实存在；2) 源文件不是 memo；3) 源文件不是库内 `_` 内部目录。
// 脉络（lineage）只沿方向走：祖先走出链，后代走入链，绝不横向穿过共享枢纽。

import { TFile } from "obsidian";
import type { App } from "obsidian";
import type { Memo, MemoriaSettings } from "./types";
import type { MemoStore } from "./store";
import { memoFileInfo } from "./parser";

// ================= 路径与摘录工具 =================

const INSIGHT_STAMP_RE = /^\d{4}-\d{2}-\d{2}\s+\d{2}\.\d{2}(?:\.\d{2})?\s+/;
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
const BLOCK_PREFIX_RE = /^(?:>+\s*|#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/;
const WIKILINK_RE = /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]]*)?\]\]/g;
const MDLINK_RE = /\]\(([^)#\n]+)(?:#[^)\n]*)?\)/g;

/** 目录根：统一分隔符、去掉 `./` 与首尾 `/`、合并重复 `/`。 */
export function normalizeFolderRoot(folder: string): string {
  return (folder ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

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

/** 外部笔记里引用了目标 memo 的那一行（去掉 frontmatter，找不到就退回首段）。 */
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

// ================= 双链解析 =================

export interface ParsedWikilink {
  target: string;
  alias: string | null;
  raw: string;
}

const FRONTMATTER_MASK_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
const FENCE_OPEN_RE = /^([ \t]{0,3})(`{3,}|~{3,})[^\n]*$/gm;
const INLINE_CODE_RE = /(`+)([^\n]*?)\1/g;
const WIKILINK_SCAN_RE = /!?\[\[([^\]\n]+)\]\]/g;

/** 用等长空格屏蔽 frontmatter / 代码围栏 / 行内代码，保证偏移量与原文一致。 */
function maskNonLinkRegions(text: string): string {
  const chars = text.split("");
  const blank = (from: number, to: number): void => {
    const end = Math.min(to, chars.length);
    for (let i = Math.max(0, from); i < end; i++) {
      if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
    }
  };

  const frontmatter = text.match(FRONTMATTER_MASK_RE);
  if (frontmatter) blank(0, frontmatter[0].length);

  let current = chars.join("");
  FENCE_OPEN_RE.lastIndex = 0;
  let fence: RegExpExecArray | null;
  while ((fence = FENCE_OPEN_RE.exec(current)) !== null) {
    const mark = fence[2][0];
    const length = fence[2].length;
    const afterOpen = fence.index + fence[0].length;
    const fenceClose = new RegExp(`^[ \\t]{0,3}${mark}{${length},}[ \\t]*$`, "gm");
    fenceClose.lastIndex = afterOpen;
    const closed = fenceClose.exec(current);
    const blockEnd = closed ? closed.index + closed[0].length : current.length;
    blank(fence.index, blockEnd);
    FENCE_OPEN_RE.lastIndex = blockEnd;
  }

  current = chars.join("");
  INLINE_CODE_RE.lastIndex = 0;
  let code: RegExpExecArray | null;
  while ((code = INLINE_CODE_RE.exec(current)) !== null) {
    blank(code.index, code.index + code[0].length);
  }

  return chars.join("");
}

/** 抽出正文里的 [[双链]]：跳过嵌入语法、别名与 #小节。 */
export function extractWikilinks(markdown: string): ParsedWikilink[] {
  const masked = maskNonLinkRegions(markdown ?? "");
  const links: ParsedWikilink[] = [];
  WIKILINK_SCAN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WIKILINK_SCAN_RE.exec(masked)) !== null) {
    const raw = match[0];
    if (raw.startsWith("!")) continue;
    const inner = match[1];
    const pipe = inner.indexOf("|");
    const targetPart = pipe >= 0 ? inner.slice(0, pipe) : inner;
    const aliasPart = pipe >= 0 ? inner.slice(pipe + 1).trim() : "";
    const hash = targetPart.indexOf("#");
    const target = (hash >= 0 ? targetPart.slice(0, hash) : targetPart).trim();
    if (!target) continue;
    links.push({ target, alias: aliasPart ? aliasPart : null, raw });
  }
  return links;
}

export interface LeadingQuote {
  target: string;
  bodyWithoutLead: string;
}

const LEADING_QUOTE_RE = /^\[\[([^\]|\n]+)\|↗\]\]$/;

/** 首行整行就是 `[[父笔记|↗]]` 时才算引用；行内出现不算。 */
export function extractLeadingQuote(content: string): LeadingQuote | null {
  const lines = (content ?? "").replace(/\r\n?/g, "\n").split("\n");
  const firstIndex = lines.findIndex((line) => line.trim() !== "");
  if (firstIndex < 0) return null;

  const match = lines[firstIndex].trim().match(LEADING_QUOTE_RE);
  if (!match) return null;

  let target = match[1];
  const hash = target.indexOf("#");
  if (hash >= 0) target = target.slice(0, hash);
  target = target.replace(/\.md$/i, "").trim();
  if (!target) return null;

  const rest = lines.slice(firstIndex + 1);
  while (rest.length > 0 && rest[0].trim() === "") rest.shift();
  while (rest.length > 0 && rest[rest.length - 1].trim() === "") rest.pop();
  return { target, bodyWithoutLead: rest.join("\n") };
}

// ================= 类型 =================

export type ConnectionDirection = "in" | "out" | "both";

export interface ExternalConnection {
  file: string;
  kind: "insight" | "note";
  direction: ConnectionDirection;
  title: string;
  folder?: string;
  excerpt?: string;
}

export type LineageRole =
  | "self"
  | "parent"
  | "child"
  | "both"
  | "ancestor"
  | "descendant";

export interface LineageNode {
  memo: Memo;
  role: LineageRole;
  direct: boolean;
  outgoing: string[];
  incoming: string[];
}

export interface MemoLineage {
  nodes: LineageNode[];
  seedIndex: number;
  totalReachable: number;
  truncated: boolean;
}

export interface MemoConnections {
  memoFile: string;
  lineage: MemoLineage;
  directMemoFiles: Set<string>;
  allLinkedMemoFiles: Set<string>;
  external: ExternalConnection[];
  totalCount: number;
}

export type ResolvedQuoteTarget =
  | { kind: "memo"; memo: Memo }
  | { kind: "insight"; file: string; title: string }
  | { kind: "missing"; rawTarget: string };

/** 数可达规模时的安全上限，防止超大脉络把遍历拖成长任务。 */
const REACHABLE_SAFETY_LIMIT = 500;
const DEFAULT_MAX_LINEAGE_NODES = 40;

// ================= 同步 memo 链接图 =================

interface MemoLookup {
  byFull: Map<string, Memo>;
  byNoExt: Map<string, Memo>;
  byStem: Map<string, Memo>;
}

function basenameNoExt(file: string): string {
  return file.slice(file.lastIndexOf("/") + 1).replace(/\.md$/i, "");
}

/** 链接目标：反转义、Windows 反斜杠归一、去掉 `./` 与 `.md`。 */
function cleanLinkTarget(raw: string): string {
  return raw
    .replace(/\\(.)/g, "$1")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\.md$/i, "")
    .trim();
}

function buildMemoLookup(memos: Memo[]): MemoLookup {
  const byFull = new Map<string, Memo>();
  const byNoExt = new Map<string, Memo>();
  const byStem = new Map<string, Memo>();
  for (const memo of memos) {
    byFull.set(memo.file.toLowerCase(), memo);
    byNoExt.set(memo.file.replace(/\.md$/i, "").toLowerCase(), memo);
  }
  // 同名 stem 冲突时保留最新的一条，保证解析结果稳定。
  for (const memo of memos) {
    const stem = basenameNoExt(memo.file).toLowerCase();
    const existing = byStem.get(stem);
    if (!existing || memo.datetime.getTime() > existing.datetime.getTime()) {
      byStem.set(stem, memo);
    }
  }
  return { byFull, byNoExt, byStem };
}

/**
 * 带路径的目标只认精确匹配：只有裸文件名才允许退到 byStem，
 * 否则 `[[Mote/_trash/2026-12-11 09.42]]` 会错连到同名的活着的 memo。
 */
function lookupMemo(lookup: MemoLookup, rawTarget: string): Memo | null {
  const cleaned = cleanLinkTarget(rawTarget);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  const exact =
    lookup.byNoExt.get(lower) ??
    lookup.byFull.get(`${lower}.md`);
  if (exact) return exact;
  return lower.includes("/") ? null : (lookup.byStem.get(lower) ?? null);
}

function addEdge(map: Map<string, Set<string>>, from: string, to: string): void {
  let set = map.get(from);
  if (!set) {
    set = new Set<string>();
    map.set(from, set);
  }
  set.add(to);
}

/**
 * 直接从 MemoStore 正文解析 memo↔memo 的双链，完全不依赖 metadataCache，
 * 所以新建/删除的同一帧里图就是最新的。
 */
export function buildMemoLinkGraph(memos: Memo[]): {
  outgoing: Map<string, Set<string>>;
  incoming: Map<string, Set<string>>;
} {
  const lookup = buildMemoLookup(memos);
  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();
  for (const memo of memos) {
    for (const link of extractWikilinks(memo.content)) {
      const target = lookupMemo(lookup, link.target);
      if (!target || target.file === memo.file) continue;
      addEdge(outgoing, memo.file, target.file);
      addEdge(incoming, target.file, memo.file);
    }
  }
  return { outgoing, incoming };
}

// ================= 有向脉络 =================

interface DirectedReach {
  direct: Set<string>;
  visited: Set<string>;
}

/** 只沿给定方向的边走一层层扩散；自环与库外文件忽略。 */
function traverseDirected(
  start: string,
  edges: Map<string, Set<string>>,
  memoByFile: Map<string, Memo>
): DirectedReach {
  const direct = new Set<string>();
  const visited = new Set<string>();
  const queue: string[] = [];

  for (const next of edges.get(start) ?? []) {
    if (next === start || !memoByFile.has(next)) continue;
    direct.add(next);
    if (visited.has(next)) continue;
    visited.add(next);
    queue.push(next);
  }

  while (queue.length > 0 && visited.size < REACHABLE_SAFETY_LIMIT) {
    const file = queue.shift()!;
    for (const next of edges.get(file) ?? []) {
      if (next === start || visited.has(next) || !memoByFile.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }

  return { direct, visited };
}

function buildLineage(
  seed: Memo,
  memoByFile: Map<string, Memo>,
  outgoing: Map<string, Set<string>>,
  incoming: Map<string, Set<string>>,
  maxNodes: number
): MemoLineage {
  const limit = Math.max(1, Math.floor(maxNodes));
  // 祖先 = 沿着 seed 的出链往上；后代 = 沿着 seed 的入链往下。绝不横向。
  const up = traverseDirected(seed.file, outgoing, memoByFile);
  const down = traverseDirected(seed.file, incoming, memoByFile);

  const newestFirst = (files: Iterable<string>): string[] =>
    [...files].sort((a, b) => {
      const delta =
        (memoByFile.get(b)?.datetime.getTime() ?? 0) -
        (memoByFile.get(a)?.datetime.getTime() ?? 0);
      return delta !== 0 ? delta : a.localeCompare(b);
    });

  const directFiles = new Set<string>([...up.direct, ...down.direct]);
  const restFiles = new Set<string>();
  for (const file of up.visited) if (!directFiles.has(file)) restFiles.add(file);
  for (const file of down.visited) if (!directFiles.has(file)) restFiles.add(file);

  const ordered = [
    ...newestFirst(directFiles),
    ...newestFirst(restFiles),
  ].filter((file) => file !== seed.file);
  const selected = [seed.file, ...ordered].slice(0, limit);

  const reachable = new Set<string>([...up.visited, ...down.visited]);
  const totalReachable = Math.min(REACHABLE_SAFETY_LIMIT, reachable.size + 1);

  const nodes: LineageNode[] = selected.map((file) => {
    const role: LineageRole =
      file === seed.file
        ? "self"
        : up.direct.has(file) && down.direct.has(file)
          ? "both"
          : up.direct.has(file)
            ? "parent"
            : down.direct.has(file)
              ? "child"
              : up.visited.has(file)
                ? "ancestor"
                : "descendant";
    return {
      memo: memoByFile.get(file)!,
      role,
      direct: role === "parent" || role === "child" || role === "both",
      outgoing: [...(outgoing.get(file) ?? [])].sort((a, b) => a.localeCompare(b)),
      incoming: [...(incoming.get(file) ?? [])].sort((a, b) => a.localeCompare(b)),
    };
  });

  nodes.sort((a, b) => {
    const delta = a.memo.datetime.getTime() - b.memo.datetime.getTime();
    if (delta !== 0) return delta;
    return a.memo.file
      .replace(/\.md$/i, "")
      .localeCompare(b.memo.file.replace(/\.md$/i, ""));
  });

  return {
    nodes,
    seedIndex: nodes.findIndex((node) => node.memo.file === seed.file),
    totalReachable,
    truncated: totalReachable > nodes.length,
  };
}

export function buildDirectedLineage(
  seed: Memo,
  allMemos: Memo[],
  outgoing: Map<string, Set<string>>,
  incoming: Map<string, Set<string>>,
  maxNodes = DEFAULT_MAX_LINEAGE_NODES
): MemoLineage {
  const memoByFile = new Map<string, Memo>();
  for (const memo of allMemos) memoByFile.set(memo.file, memo);
  if (!memoByFile.has(seed.file)) memoByFile.set(seed.file, seed);
  return buildLineage(seed, memoByFile, outgoing, incoming, maxNodes);
}

// ================= 外部连接（三道闸） =================

export interface ExternalConnectionsLookup {
  resolvedLinks: Record<string, Record<string, number>> | null | undefined;
  memos: Memo[];
  folder: string;
  fileExists: (path: string) => boolean;
  resolveLink: (linkpath: string, sourcePath: string) => string | null;
}

interface EdgeFlags {
  in: boolean;
  out: boolean;
}

/**
 * 库内路径的禁区判定：`<folder>/` 之下除了 `_insights/` 一律禁止。
 * 这样 `_trash/`、其他 `_` 目录、以及 resolvedLinks 里残留的已删除 memo 路径
 * 都不可能再被当成外部笔记。
 */
function makeForbiddenPathCheck(folderPrefix: string, insightPrefix: string) {
  return (path: string): boolean => {
    if (folderPrefix) {
      if (!path.startsWith(folderPrefix)) return false;
      if (path.startsWith(insightPrefix)) return false;
      return true;
    }
    if (path.startsWith("_insights/")) return false;
    if (path.split("/").some((segment) => segment.startsWith("_"))) return true;
    if (memoFileInfo(path) !== null) return true;
    return false;
  };
}

function insightTitle(file: string): string {
  const baseName = basenameNoExt(file);
  const stripped = baseName.replace(INSIGHT_STAMP_RE, "").trim();
  return stripped || baseName;
}

export function buildExternalConnectionsMap(
  lookup: ExternalConnectionsLookup
): Map<string, ExternalConnection[]> {
  const map = new Map<string, ExternalConnection[]>();
  const root = normalizeFolderRoot(lookup.folder);
  const folderPrefix = root ? `${root}/` : "";
  const insightPrefix = `${folderPrefix}_insights/`;
  const isForbiddenInternalPath = makeForbiddenPathCheck(folderPrefix, insightPrefix);

  const memoByFile = new Map<string, Memo>();
  for (const memo of lookup.memos) memoByFile.set(memo.file, memo);

  const edges = new Map<string, Map<string, EdgeFlags>>();
  const record = (memoFile: string, extFile: string, direction: "in" | "out"): void => {
    let perMemo = edges.get(memoFile);
    if (!perMemo) {
      perMemo = new Map<string, EdgeFlags>();
      edges.set(memoFile, perMemo);
    }
    const flags = perMemo.get(extFile) ?? { in: false, out: false };
    flags[direction] = true;
    perMemo.set(extFile, flags);
  };

  // 入向：谁（外部文件）引用了这条 memo。
  for (const [source, targets] of Object.entries(lookup.resolvedLinks ?? {})) {
    if (!targets) continue;
    if (!lookup.fileExists(source)) continue;
    if (memoByFile.has(source)) continue;
    if (isForbiddenInternalPath(source)) continue;
    for (const target of Object.keys(targets)) {
      if (source === target || !memoByFile.has(target)) continue;
      record(target, source, "in");
    }
  }

  // 出向：这条 memo 引用了哪个外部文件。
  for (const memo of lookup.memos) {
    for (const link of extractWikilinks(memo.content)) {
      const dest = lookup.resolveLink(link.target, memo.file);
      if (!dest || dest === memo.file || !dest.toLowerCase().endsWith(".md")) continue;
      if (!lookup.fileExists(dest)) continue;
      if (memoByFile.has(dest)) continue;
      if (isForbiddenInternalPath(dest)) continue;
      record(memo.file, dest, "out");
    }
  }

  for (const [memoFile, perMemo] of edges) {
    const list: ExternalConnection[] = [];
    for (const [extFile, flags] of perMemo) {
      const direction: ConnectionDirection =
        flags.in && flags.out ? "both" : flags.in ? "in" : "out";
      if (extFile.startsWith(insightPrefix)) {
        list.push({
          file: extFile,
          kind: "insight",
          direction,
          title: insightTitle(extFile),
        });
        continue;
      }
      const lastSlash = extFile.lastIndexOf("/");
      const dir = lastSlash > 0 ? extFile.slice(0, lastSlash) : undefined;
      list.push({
        file: extFile,
        kind: "note",
        direction,
        title: basenameNoExt(extFile),
        ...(dir ? { folder: dir } : {}),
      });
    }
    list.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "insight" ? -1 : 1;
      if (a.kind === "insight") return b.file.localeCompare(a.file);
      return a.title.localeCompare(b.title);
    });
    map.set(memoFile, list);
  }

  return map;
}

function computeSignature(map: Map<string, ExternalConnection[]>): string {
  const parts: string[] = [];
  for (const memoFile of [...map.keys()].sort()) {
    const list = map.get(memoFile) ?? [];
    parts.push(
      `${memoFile}=>${list
        .map((entry) => `${entry.kind}:${entry.direction}:${entry.file}`)
        .join("|")}`
    );
  }
  return parts.join(";");
}

// ================= ConnectionIndex =================

/**
 * 插件级的连接索引。构造器零 I/O：图与外部连接都在第一次读取时按
 * MemoStore 版本号惰性重建，`metadataCache` 的 "resolved" 事件只负责
 * 让外部连接失效重算。
 */
export class ConnectionIndex {
  private graphCache: {
    version: number;
    outgoing: Map<string, Set<string>>;
    incoming: Map<string, Set<string>>;
    lookup: MemoLookup;
  } | null = null;

  private externalMap: Map<string, ExternalConnection[]> | null = null;
  private lastStoreVersion = -1;
  private lastFolder: string | null = null;
  private lastExternalSignature: string | null = null;

  private countsCache: {
    version: number;
    signature: string;
    map: Map<string, number>;
  } | null = null;

  private listeners: Array<() => void> = [];

  constructor(
    private app: App,
    private store: MemoStore,
    private settings: MemoriaSettings
  ) {}

  private folder(): string {
    return normalizeFolderRoot(this.settings?.folder ?? "");
  }

  private graph(): {
    outgoing: Map<string, Set<string>>;
    incoming: Map<string, Set<string>>;
    lookup: MemoLookup;
  } {
    const version = this.store.getVersion();
    if (this.graphCache?.version !== version) {
      const memos = this.store.getAll();
      const { outgoing, incoming } = buildMemoLinkGraph(memos);
      this.graphCache = {
        version,
        outgoing,
        incoming,
        lookup: buildMemoLookup(memos),
      };
    }
    return this.graphCache;
  }

  private computeExternal(): Map<string, ExternalConnection[]> {
    return buildExternalConnectionsMap({
      resolvedLinks: this.app.metadataCache?.resolvedLinks,
      memos: this.store.getAll(),
      folder: this.folder(),
      fileExists: (path) => this.app.vault.getAbstractFileByPath(path) instanceof TFile,
      resolveLink: (linkpath, sourcePath) =>
        this.app.metadataCache?.getFirstLinkpathDest?.(linkpath, sourcePath)?.path ?? null,
    });
  }

  private external(): Map<string, ExternalConnection[]> {
    const version = this.store.getVersion();
    const folder = this.folder();
    if (
      !this.externalMap ||
      this.lastStoreVersion !== version ||
      this.lastFolder !== folder
    ) {
      this.externalMap = this.computeExternal();
      this.lastStoreVersion = version;
      this.lastFolder = folder;
      this.lastExternalSignature = computeSignature(this.externalMap);
    }
    return this.externalMap;
  }

  /** metadataCache 解析完成后调用：外部连接真的变了才通知订阅者。 */
  notifyMetadataChanged(): boolean {
    const previous = this.lastExternalSignature;
    this.externalMap = this.computeExternal();
    this.lastStoreVersion = this.store.getVersion();
    this.lastFolder = this.folder();
    this.lastExternalSignature = computeSignature(this.externalMap);
    if (previous === this.lastExternalSignature) return false;
    for (const listener of [...this.listeners]) listener();
    return true;
  }

  onExternalChange(cb: () => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((item) => item !== cb);
    };
  }

  /** 同步的 memo→memo 出链表（相关笔记的链接信号用）。 */
  getMemoLinks(): Map<string, Set<string>> {
    return this.graph().outgoing;
  }

  getConnections(memo: Memo): MemoConnections {
    const { outgoing, incoming } = this.graph();
    const lineage = buildDirectedLineage(
      memo,
      this.store.getAll(),
      outgoing,
      incoming
    );
    const directMemoFiles = new Set<string>();
    const allLinkedMemoFiles = new Set<string>();
    for (const node of lineage.nodes) {
      if (node.memo.file === memo.file) continue;
      allLinkedMemoFiles.add(node.memo.file);
      if (node.direct) directMemoFiles.add(node.memo.file);
    }
    const external = this.external().get(memo.file) ?? [];
    return {
      memoFile: memo.file,
      lineage,
      directMemoFiles,
      allLinkedMemoFiles,
      external,
      totalCount: Math.max(0, lineage.nodes.length - 1) + external.length,
    };
  }

  /** file → 连接总数；整份结果按 store 版本与外部签名缓存。 */
  getCountsMap(): Map<string, number> {
    const version = this.store.getVersion();
    const external = this.external();
    const signature = this.lastExternalSignature ?? "";
    if (
      this.countsCache &&
      this.countsCache.version === version &&
      this.countsCache.signature === signature
    ) {
      return this.countsCache.map;
    }

    const memos = this.store.getAll();
    const memoByFile = new Map<string, Memo>();
    for (const memo of memos) memoByFile.set(memo.file, memo);
    const { outgoing, incoming } = this.graph();

    const counts = new Map<string, number>();
    for (const memo of memos) {
      const lineage = buildLineage(
        memo,
        memoByFile,
        outgoing,
        incoming,
        DEFAULT_MAX_LINEAGE_NODES
      );
      counts.set(
        memo.file,
        Math.max(0, lineage.nodes.length - 1) + (external.get(memo.file)?.length ?? 0)
      );
    }

    this.countsCache = { version, signature, map: counts };
    return counts;
  }

  /** `[[目标|↗]]` 的目标：优先同步 memo 索引，其次洞察文件，其余一律 missing。 */
  resolveQuoteTarget(rawTarget: string, sourcePath: string): ResolvedQuoteTarget {
    const memo = lookupMemo(this.graph().lookup, rawTarget);
    if (memo) return { kind: "memo", memo };

    const cleaned = cleanLinkTarget(rawTarget);
    if (!cleaned) return { kind: "missing", rawTarget };

    const dest = this.app.metadataCache?.getFirstLinkpathDest?.(cleaned, sourcePath);
    let path = dest instanceof TFile ? dest.path : null;
    if (!path) {
      // 刚写出的 _insights 文件还没被 metadataCache 异步索引，直接问库。
      const candidate = cleaned.toLowerCase().endsWith(".md")
        ? cleaned
        : `${cleaned}.md`;
      const direct = this.app.vault.getAbstractFileByPath(candidate);
      if (direct instanceof TFile) path = direct.path;
    }
    if (!path) return { kind: "missing", rawTarget };

    const root = this.folder();
    const folderPrefix = root ? `${root}/` : "";
    const insightPrefix = `${folderPrefix}_insights/`;
    if (makeForbiddenPathCheck(folderPrefix, insightPrefix)(path)) {
      return { kind: "missing", rawTarget };
    }

    const known = this.graph().lookup.byFull.get(path.toLowerCase());
    if (known) return { kind: "memo", memo: known };

    if (
      path.startsWith(insightPrefix) &&
      this.app.vault.getAbstractFileByPath(path) instanceof TFile
    ) {
      return { kind: "insight", file: path, title: insightTitle(path) };
    }

    return { kind: "missing", rawTarget };
  }
}
