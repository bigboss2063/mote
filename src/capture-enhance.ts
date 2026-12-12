// ================= 快速模板 / 智能粘贴 / 库内摘录 =================
//
// 设计原则：
//   - 纯 Markdown 主权：模板、读书划线、链接标题、库内摘录最终都落成干净的
//     普通 Markdown（引用块 / 标准链接 / 双链），停用插件后依然可读。
//   - 保守：识别不出明确信号的文本一律返回 null，粘贴行为 100% 不受影响。
//   - 零 innerHTML：浮层只用 Obsidian 的 DOM helper。

import { requestUrl, setIcon } from "obsidian";
import { fmtDate, fmtTime, weekdayName } from "./parser";
import { t } from "./i18n";
import { visibleViewport } from "./mobile-navbar";
import type { MemoTemplate } from "./types";

// ---------------------------------------------------------------- 模板展开

const CURSOR_MARK = "{{cursor}}";

/**
 * 展开模板正文里的占位符。
 * `{{cursor}}` 不出现在结果里，只留下它原本所在的位置，供调用方放光标。
 */
export function expandTemplate(
  body: string,
  now: Date = new Date(),
  locale: "zh-CN" | "en-US" = "zh-CN"
): { text: string; cursorOffset: number } {
  const expanded = body
    .replace(/\{\{date\}\}/g, fmtDate(now))
    .replace(/\{\{time\}\}/g, fmtTime(now))
    .replace(/\{\{weekday\}\}/g, weekdayName(locale, now.getDay()));
  const first = expanded.indexOf(CURSOR_MARK);
  if (first < 0) return { text: expanded, cursorOffset: expanded.length };
  // 第一处标记之前没有别的标记，所以它的下标在去掉标记后的文本里不变。
  return { text: expanded.split(CURSOR_MARK).join(""), cursorOffset: first };
}

// ---------------------------------------------------------------- 读书划线

const BOOK_TITLE_RE = /《([^》\n]+)》/;
const KINDLE_MARKER_RE =
  /^\s*(?:-\s*)?(?:Your Highlight on\b.*|您在位置\s*#?[\d\s\-–—]+的标注.*|您在第\s*\d+\s*页的标注.*)$/i;
const KINDLE_SEPARATOR_RE = /^=+$/;
const TITLE_AUTHOR_RE = /^\s*(.{1,80}?)\s*[（(][^)）]{1,40}[)）]\s*$/;
const ATTRIBUTION_RE = /^\s*[—–-]{1,2}\s*《[^》\n]+》\s*$/;
const TITLE_HEADER_RE = /^\s*《[^》\n]+》\s*$/;
const EXCERPT_FROM_RE = /^\s*摘自\s*《[^》\n]+》\s*$/;
const TIMESTAMP_RE =
  /^\s*\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\s*$/;
const WEREAD_STRONG_RE = /◆|原文[：:]|来自微信读书|摘自《/;

/** 标签名只保留中文、字母、数字和下划线，空格与标点全部去掉。 */
function sanitizeBookTag(title: string): string {
  return title.replace(/[^A-Za-z0-9_\u4e00-\u9fff]/g, "");
}

function isNoiseLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return (
    KINDLE_MARKER_RE.test(line) ||
    KINDLE_SEPARATOR_RE.test(trimmed) ||
    ATTRIBUTION_RE.test(line) ||
    TITLE_HEADER_RE.test(line) ||
    EXCERPT_FROM_RE.test(line) ||
    TIMESTAMP_RE.test(line) ||
    trimmed.includes("来自微信读书")
  );
}

/** 去掉微信读书的行首标记；整行只有标记时返回 null（当噪音丢掉）。 */
function stripWeReadMarkers(line: string): string | null {
  let rest = line.trim().replace(/^◆\s*/, "");
  const labelled = /^(?:原文|想法|点评|划线)(?:[：:]\s*(.*))?$/.exec(rest);
  if (labelled) {
    const tail = (labelled[1] ?? "").trim();
    return tail === "" ? null : tail;
  }
  return rest;
}

function toBlockquote(lines: string[]): string {
  return lines
    .map((line) => (line.trim() === "" ? ">" : `> ${line.replace(/\s+$/, "")}`))
    .join("\n");
}

/**
 * 识别微信读书 / Kindle 复制出来的划线，转成引用块 + `#阅读/书名`。
 * 普通文字和链接一律返回 null，交给浏览器默认粘贴。
 */
export function parseReadingHighlight(plainText: string): string | null {
  const text = (plainText ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return null;
  // 链接不是划线，绝不拦。
  if (isSingleBareUrl(text)) return null;
  if (/^\[[^\]\n]*\]\([^)\n]*\)$/.test(text)) return null;

  const lines = text.split("\n");
  const markerIndex = lines.findIndex((line) => KINDLE_MARKER_RE.test(line));
  const isKindle = markerIndex >= 0;

  // Kindle 把「书名 (作者)」放在标注行之前；放在正文之后的也能认出来。
  const titleCandidates = lines.filter(
    (line) =>
      !isNoiseLine(line) &&
      !KINDLE_MARKER_RE.test(line) &&
      TITLE_AUTHOR_RE.test(line)
  );
  const titleAuthorLine = isKindle
    ? (lines
        .slice(0, markerIndex)
        .find((line) => titleCandidates.includes(line)) ??
      titleCandidates[titleCandidates.length - 1])
    : titleCandidates[0];

  const bookTitle = (BOOK_TITLE_RE.exec(text)?.[1] ?? "").trim();
  const authorTitle = (TITLE_AUTHOR_RE.exec(titleAuthorLine ?? "")?.[1] ?? "").trim();
  // 署名 / 出处行里的《书名》最可靠；正文里顺嘴提到的另一本书不能抢走标签。
  const metaTitle = lines
    .filter(
      (line) =>
        ATTRIBUTION_RE.test(line) ||
        EXCERPT_FROM_RE.test(line) ||
        TITLE_HEADER_RE.test(line) ||
        line.includes("来自微信读书")
    )
    .map((line) => (BOOK_TITLE_RE.exec(line)?.[1] ?? "").trim())
    .find((value) => value !== "");
  // Kindle 的「书名 (作者)」是官方元数据，比正文里出现的《…》更权威。
  const title =
    metaTitle ||
    (isKindle ? authorTitle || bookTitle : bookTitle) ||
    authorTitle;
  if (!title) return null;
  // Kindle 认出了「书名 (作者)」就一定要把它摘出引用块，哪怕正文里也有《…》。
  const titleLine = isKindle
    ? (titleAuthorLine ?? "")
    : metaTitle || bookTitle
      ? ""
      : (titleAuthorLine ?? "");

  if (!isKindle) {
    const hasSignal =
      WEREAD_STRONG_RE.test(text) ||
      lines.some((line) => ATTRIBUTION_RE.test(line)) ||
      (lines.some((line) => TITLE_HEADER_RE.test(line)) &&
        lines.some((line) => TIMESTAMP_RE.test(line)));
    if (!hasSignal) return null;
  }

  const body: string[] = [];
  for (const line of lines) {
    if (isNoiseLine(line)) continue;
    if (titleLine && line === titleLine) continue;
    const stripped = isKindle ? line.trim() : stripWeReadMarkers(line);
    if (stripped === null) continue;
    body.push(stripped);
  }
  while (body.length && body[0].trim() === "") body.shift();
  while (body.length && body[body.length - 1].trim() === "") body.pop();
  if (body.length === 0) return null;

  const tag = sanitizeBookTag(title);
  // 全英文的划线别硬塞进 #阅读 —— 英文读者用的是 #reading。
  const cjk = /[\u4e00-\u9fff]/;
  const prefix =
    cjk.test(title) || body.some((line) => cjk.test(line)) ? "#阅读" : "#reading";
  const tail = tag
    ? `——《${title}》 ${prefix}/${tag}`
    : `——《${title}》 ${prefix}`;
  return `${toBlockquote(body)}\n\n${tail}`;
}

// ---------------------------------------------------------------- 链接标题

/** 整段文本就是一条裸链接时返回它，否则返回 null。 */
export function isSingleBareUrl(text: string): string | null {
  const trimmed = (text ?? "").trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return null;
  // 已经在 Markdown 链接里（`[title](url)`）的片段不再重复包一层。
  if (trimmed.includes("](")) return null;
  return trimmed;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  middot: "·",
  hellip: "…",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  copy: "©",
  reg: "®",
  trade: "™",
  laquo: "«",
  raquo: "»",
  bull: "•",
  times: "×",
  divide: "÷",
  ensp: " ",
  emsp: " ",
};

/** 标题过长会把 `[title](url)` 撑爆，截断到 120 字并留一个省略号。 */
const TITLE_MAX_LENGTH = 120;

function decodeEntities(raw: string): string {
  return raw.replace(
    /&(#x?[0-9a-fA-F]+|[a-zA-Z]+);?/g,
    (full: string, body: string): string => {
      if (body.startsWith("#")) {
        const hex = body[1] === "x" || body[1] === "X";
        const code = parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return full;
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return NAMED_ENTITIES[body.toLowerCase()] ?? full;
    }
  );
}

/** 取出 HTML 的 <title>，解码实体并去掉会破坏 `[title](url)` 的方括号。 */
export function extractHtmlTitle(html: string): string | null {
  // 注释和 <svg> 里都可能有假的 <title>，必须先清掉再看 <head>。
  const source = (html ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<svg[\s\S]*?<\/svg>/gi, "");
  const headEnd = source.search(/<\/head>/i);
  const scope = headEnd >= 0 ? source.slice(0, headEnd) : source;
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(scope);
  if (!match) return null;
  const title = decodeEntities(match[1])
    .replace(/\s+/g, " ")
    .replace(/[[\]]/g, "")
    .trim();
  if (!title.length) return null;
  return title.length > TITLE_MAX_LENGTH
    ? `${title.slice(0, TITLE_MAX_LENGTH)}…`
    : title;
}

/** `[title](url)`；URL 里有括号或空白时目标必须用尖括号包起来，否则 Markdown 会断。 */
export function formatMarkdownLink(title: string, url: string): string {
  return /[()\s]/.test(url) ? `[${title}](<${url}>)` : `[${title}](${url})`;
}

/** 抓网页标题；超时、非 2xx 或任何异常都返回 null，永不抛出。 */
export async function fetchUrlTitle(
  url: string,
  timeoutMs = 4000
): Promise<string | null> {
  const request = Promise.resolve()
    .then(() =>
      requestUrl({
        url,
        method: "GET",
        headers: { Accept: "text/html" },
        throw: false,
      })
    )
    .catch(() => null);

  let timer: number | undefined;
  try {
    const response =
      typeof window === "undefined"
        ? await request
        : await Promise.race([
            request,
            new Promise<null>((resolve) => {
              timer = window.setTimeout(() => resolve(null), timeoutMs);
            }),
          ]);
    if (!response) return null;
    if (response.status < 200 || response.status >= 300) return null;
    const headers: Record<string, string> | undefined = response.headers;
    if (headers) {
      const contentType = Object.entries(headers).find(
        ([key]) => key.toLowerCase() === "content-type"
      )?.[1];
      if (contentType && !/text\/html|application\/xhtml\+xml/i.test(contentType)) {
        return null;
      }
    }
    const text = typeof response.text === "string" ? response.text : "";
    // 非 UTF-8 页面解出来是一串替换字符，标题必然是坏的。
    if (/\uFFFD{2,}/.test(text)) return null;
    return extractHtmlTitle(text);
  } catch {
    return null;
  } finally {
    if (timer !== undefined && typeof window !== "undefined") {
      window.clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------- 库内摘录

const HEADING_RE = /^#{1,6}\s+(.+?)\s*#*$/;
const FENCE_RE = /^\s{0,3}(?:```|~~~)/;

/** 从 lineIndex 往上找最近的标题；代码围栏里的 `#` 不算标题。 */
export function findNearestHeading(
  lines: string[],
  lineIndex: number
): string | null {
  const inFence: boolean[] = [];
  let open = false;
  for (const line of lines) {
    inFence.push(open);
    if (FENCE_RE.test(line)) open = !open;
  }
  for (let i = Math.min(lineIndex, lines.length - 1); i >= 0; i--) {
    if (inFence[i]) continue;
    const match = HEADING_RE.exec(lines[i]);
    if (match) return match[1].trim();
  }
  return null;
}

/** 选中文本 → 引用块 + 指向来源（可带标题）的双链。 */
export function buildVaultExcerpt(
  selectedText: string,
  sourceFilePath: string,
  heading: string | null
): string {
  const quote = toBlockquote((selectedText ?? "").trim().split(/\r?\n/));
  const path = (sourceFilePath ?? "").trim();
  if (!path) return quote;
  const target = path.replace(/\.md$/i, "");
  const link = `[[${target}${heading ? `#${heading}` : ""}]]`;
  return `${quote}\n\n${link}`;
}

// ---------------------------------------------------------------- 模板浮层

let activeTemplateClose: (() => void) | null = null;
let activeTemplateAnchor: HTMLElement | null = null;

/** 关掉正在显示的模板浮层（视图卸载 / 重新渲染时调用）。 */
export function closeActiveTemplateMenu(): void {
  activeTemplateClose?.();
}

/** 打开「插入模板」浮层：键盘可导航，点击或回车即插入。 */
export function openTemplateMenu(
  anchor: HTMLElement,
  templates: MemoTemplate[],
  onPick: (tpl: MemoTemplate) => void
): void {
  // 同一个按钮再点一次 = 收起，而不是叠一层。
  if (activeTemplateClose && activeTemplateAnchor === anchor) {
    closeActiveTemplateMenu();
    return;
  }
  closeActiveTemplateMenu();

  const list = Array.isArray(templates) ? templates : [];
  const menu = activeDocument.body.createDiv({
    cls: "memoria-tag-suggest memoria-template-menu",
  });
  menu.setAttr("role", "listbox");
  anchor.setAttr("aria-expanded", "true");
  // 点浮层不要抢走输入框焦点
  menu.addEventListener("mousedown", (e) => e.preventDefault());

  let activeIndex = list.length ? 0 : -1;
  const items: HTMLElement[] = [];

  const select = (tpl: MemoTemplate): void => {
    close();
    onPick(tpl);
  };
  const refreshActive = (): void => {
    items.forEach((item, index) => {
      const active = index === activeIndex;
      item.toggleClass("active", active);
      item.setAttr("aria-selected", String(active));
    });
    items[activeIndex]?.scrollIntoView({ block: "nearest" });
  };
  const close = (): void => {
    anchor.setAttr("aria-expanded", "false");
    activeDocument.removeEventListener("mousedown", onOutside, true);
    activeDocument.removeEventListener("keydown", onKeydown, true);
    activeDocument.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", close);
    menu.remove();
    if (activeTemplateClose === close) {
      activeTemplateClose = null;
      activeTemplateAnchor = null;
    }
  };

  if (list.length === 0) {
    menu.createDiv({
      cls: "memoria-tag-suggest-item is-empty",
      text: t("settings.templates.empty"),
    });
  }
  list.forEach((tpl, index) => {
    const item = menu.createDiv({
      cls: "memoria-tag-suggest-item",
      attr: { role: "option", "aria-selected": "false" },
    });
    const icon = item.createSpan({ cls: "memoria-tag-suggest-icon" });
    setIcon(icon, "layout-template");
    item.createSpan({ cls: "memoria-tag-suggest-name", text: tpl.name || tpl.id });
    item.addEventListener("click", () => select(tpl));
    items.push(item);
  });

  const onOutside = (event: MouseEvent): void => {
    const target = event.target as Node;
    if (menu.contains(target) || anchor.contains(target)) return;
    close();
  };
  const onKeydown = (event: KeyboardEvent): void => {
    if (
      event.isComposing ||
      (event as KeyboardEvent & { keyCode?: number }).keyCode === 229
    ) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      anchor.focus();
      return;
    }
    if (list.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      activeIndex =
        (activeIndex + (event.key === "ArrowDown" ? 1 : -1) + list.length) %
        list.length;
      refreshActive();
      return;
    }
    if (event.key === "Enter" && activeIndex >= 0) {
      event.preventDefault();
      event.stopPropagation();
      const tpl = list[activeIndex];
      if (tpl) select(tpl);
    }
  };
  const onScroll = (event: Event): void => {
    if (menu.contains(event.target as Node)) return;
    close();
  };

  const rect = anchor.getBoundingClientRect();
  const visible = visibleViewport(menu.ownerDocument);
  const maxWidth = Math.max(160, Math.min(280, visible.width - 16));
  menu.setCssStyles({
    minWidth: `${Math.max(rect.width, 180)}px`,
    maxWidth: `${maxWidth}px`,
    left: `${Math.min(Math.max(8, rect.left), Math.max(8, visible.width - maxWidth - 8))}px`,
  });
  const desired = Math.min(menu.scrollHeight, 280);
  const below = visible.height - rect.bottom - 8;
  const above = rect.top - 8;
  if (below < Math.min(desired, 160) && above > below) {
    const clamped = Math.max(80, Math.min(desired, above));
    menu.setCssStyles({
      maxHeight: `${clamped}px`,
      top: `${Math.max(8, rect.top - clamped - 4)}px`,
    });
  } else {
    menu.setCssStyles({
      maxHeight: `${Math.max(80, Math.min(280, below))}px`,
      top: `${rect.bottom + 4}px`,
    });
  }

  refreshActive();
  activeTemplateClose = close;
  activeTemplateAnchor = anchor;
  activeDocument.addEventListener("mousedown", onOutside, true);
  activeDocument.addEventListener("keydown", onKeydown, true);
  activeDocument.addEventListener("scroll", onScroll, true);
  window.addEventListener("resize", close);
}
