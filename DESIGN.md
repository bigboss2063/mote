# Mote Design System

**Direction:** Swiss Archival Ledger (structure) + Warm Parchment & Highlighter Canary (palette).
**Design Charter:** See [PRODUCT.md](./PRODUCT.md).

---

## 1. Visual Direction & Architectural Principles

Mote pairs **editorial warm paper surfaces** with **structural Swiss hairline grids** so fleeting capture feels calm inside Obsidian while remaining unmistakable:

1. **No Redundant Timestamp Filenames:** Entries are stored on disk as `YYYY-MM-DD HH.mm.md`, so the memo card omits the filename slug and leads directly with tabular time (`HH:mm`).
2. **Swiss Archival Ledger Grid:** Desktop rows use a horizontal two-column ledger rhythm (`64px` time column | `minmax(0, 1fr)` content + footer with tags and quiet neutral `link-2` counter `N` accented only when expanded, plus floating desktop hover actions) separated by crisp `1px` rules (`--memoria-border-subtle`) instead of stacked rounded outer cards.
3. **Rule-First Sidebar Hierarchy:** The overview widget (Heatmap / Calendar / Buddy) and compact single-line stats strip sit unboxed above a `2px` hairline daily-goal meter. Navigation (`Daily Review` + 4 core views: `all`, `today`, `pinned`, `todo`), collapsible `筛选` / `Filters`, and collapsible `#tags` share uniform `6px 10px` item padding, `16px` icon rhythm, and flush right-aligned bare `tabular-nums` counts (no nested box-in-box badges or circle pills; pending Daily Review signals softly with a `5px` amber indicator dot).
4. **Contextual Topbar & Icon Parity:** The topbar mirrors the active filter's Lucide icon, title, and count; AI Insight, Year Panorama, Data Report, and More share uniform icon-button chrome in `.memoria-topbar-tools`.
5. **Group Headers (`N 条` / `N`):** Day headers and the pinned group rule span full ledger width with left-aligned date/group labels and right-aligned tabular counts (`N 条` in `zh-CN`, `N` in `en-US`).

---

## 2. Color Tokens (WCAG AA >= 4.5:1)

All semantic UI colors live in [`styles.css`](./styles.css) on `.memoria-root` and companion leaves (`.memoria-stats-view`, `.memoria-year-view`, `.memoria-insight-view`, `.memoria-modal`, etc.).

### Light Mode (`.theme-light` — Warm Parchment & Highlighter Ink)

| Semantic Token | Value | Role |
|---|---|---|
| `--memoria-surface-1` (`--memoria-slate-1`) | `#ffffff` | Primary feed & composer paper |
| `--memoria-surface-2` (`--memoria-slate-2`) | `#f6f4ee` | Sidebar warm parchment, subtle row hover |
| `--memoria-surface-3` (`--memoria-slate-3`) | `#f4f1ea` | Search input, callouts, proof-sheet blockquotes |
| `--memoria-surface-4` (`--memoria-slate-4`) | `#ece8de` | Hover fill |
| `--memoria-border-subtle` (`--memoria-slate-6`) | `#e8e4da` | Hairline row & section rules |
| `--memoria-border` (`--memoria-slate-7`) | `#d8d2c5` | Control outlines |
| `--memoria-text-1` (`--memoria-slate-12`) | `#181715` | Primary ink & headings |
| `--memoria-text-2` (`--memoria-slate-11`) | `#524e46` | Secondary labels & metadata |
| `--memoria-text-3` (`--memoria-slate-10`) | `#666158` | Muted counts & placeholders (AA compliant) |
| `--memoria-accent-fill` | `#ffe169` | Highlighter Canary active nav / perspective fill |
| `--memoria-accent-on-fill` | `#181715` | Foreground ink on Highlighter Canary fill |
| `--memoria-ink-border` | `#181715` | Crisp 1px boundary on active Highlighter items & composer focus |
| `--memoria-accent-solid` | `#181715` | Primary CTA background (`#ffffff` contrast via `--memoria-accent-contrast`) |
| `--memoria-accent-text` | `#9a4608` | Readable warm amber text/link accent on parchment |
| `--memoria-pin-bg` / `--memoria-pin-border` | `#fdfaf0` / `#ded5b8` | Pinned entry wash & rule |
| `--memoria-heat-1..4` | `#fef08a`, `#fde047`, `#f59e0b`, `#b45309` | Amber heatmap scale (`--memoria-heat-4-contrast: #ffffff`) |
| `--memoria-danger-text` / `--memoria-danger-solid` | `#ce2c31` / `#e5484d` | Destructive states |

### Dark Mode (`.theme-dark` — Warm Charcoal & Amber Gold)

| Semantic Token | Value | Role |
|---|---|---|
| `--memoria-surface-1` (`--memoria-slate-1`) | `#141412` | Primary workspace canvas |
| `--memoria-surface-2` (`--memoria-slate-2`) | `#1a1916` | Sidebar charcoal parchment, subtle row hover |
| `--memoria-surface-3` (`--memoria-slate-3`) | `#1e1d19` | Search input, callouts, proof-sheet blockquotes |
| `--memoria-surface-4` (`--memoria-slate-4`) | `#24221d` | Hover fill |
| `--memoria-border-subtle` (`--memoria-slate-6`) | `#282620` | Hairline row & section rules |
| `--memoria-border` (`--memoria-slate-7`) | `#3a372f` | Control outlines |
| `--memoria-text-1` (`--memoria-slate-12`) | `#f2efe8` | Warm alabaster primary text |
| `--memoria-text-2` (`--memoria-slate-11`) | `#b8b2a4` | Secondary labels & metadata |
| `--memoria-text-3` (`--memoria-slate-10`) | `#948e80` | Muted counts & placeholders (AA compliant) |
| `--memoria-accent-fill` | `#332b13` | Deep amber active nav / perspective wash |
| `--memoria-accent-on-fill` | `#fce068` | Bright canary foreground on active wash |
| `--memoria-ink-border` | `#8a7846` | Brass 1px active border |
| `--memoria-accent-solid` | `#f2c94c` | Primary CTA amber gold (`#141412` contrast via `--memoria-accent-contrast`) |
| `--memoria-accent-text` | `#facc15` | High-contrast link & active text accent |
| `--memoria-pin-bg` / `--memoria-pin-border` | `#1e1c14` / `#4a3f20` | Dark pinned entry wash & rule |
| `--memoria-heat-1..4` | `#3c3315`, `#65511a`, `#a57e1f`, `#eab308` | Dark amber heatmap scale (`--memoria-heat-4-contrast: #141412`) |

---

## 3. Scale & Motion Discipline

- **Typography Scale (3 core steps):**
  - `--memoria-font-xs: 12px` (metadata, timestamps, tags, backlinks, stat labels)
  - `--memoria-font-body: 14px` (entry body, navigation items, controls)
  - `--memoria-font-title: 20px` (view titles, scaled KPI numerals `clamp(22px, 2.2vw, 28px)` in `.mstat-bignum-num`)
  - Numerals across timestamps, stats, KPI tiles, and counts strictly use `font-variant-numeric: tabular-nums`.
- **Border Radii (4 steps + pill):**
  - `--memoria-radius-cell: 2px` (heatmap tiles, inline callouts/code markers)
  - `--memoria-radius-xs: 4px` (buttons, tags, inline highlights)
  - `--memoria-radius-control: 6px` (nav items, inputs, perspective cards)
  - `--memoria-radius-container: 8px` (composer card, popovers, panels)
  - `--memoria-radius-pill: 999px` (counts, filter chips)
- **Elevation & Motion:**
  - `--memoria-motion: 200ms ease-out` (opacity/color transitions only; no decorative motion).
  - Shadows are directional with negative spread (`--memoria-focus-shadow`, `--memoria-shadow-popover`, `--memoria-shadow-modal`)—never zero-offset colored blur halos.
  - Native crispness: custom `::selection` highlight (`--memoria-selection-bg`), warm `--memoria-caret`, and `scrollbar-width: thin`.

---

## 4. Component & Responsive Grammar

- **Memo Card (`.memoria-card`):**
  - Desktop (`> 820px`): CSS Grid `grid-template-columns: 64px minmax(0, 1fr)`, separating time anchor (`grid-column: 1`) from the full-width prose (auto-collapsing after `12` lines by default in `cozy` mode or `8` lines in `compact` preview, with a subtle bottom fade and neutral collapse toggle), media, footer (`tags` + quiet neutral `link-2` counter `N`, highlighted in Highlighter Canary only while `.is-expanded`), and inline connections drawer (`grid-column: 2`). Desktop action buttons float top-right on `:hover` / `:focus-within` without reserving an empty right column or extra bottom row height.
  - Narrow / Mobile (`@media (max-width: 820px)`, `@media (max-width: 680px)`, `.memoria-root.memoria-narrow-panel`, `body.is-mobile`): collapses to `flex-direction: column` with deterministic visual reading order (`1: time-col`, `2: reply-context`, `3: body`, `4: img-grid`, `5: collapse-toggle`, `6: card-foot`, `7: inline-followup`, `8: connections-drawer`), placing touch actions cleanly inline at the end of `.memoria-card-foot`.
  - **Leading Quote Context Header (`.memoria-reply-context`):** a follow-up memo keeps its first-line `[[父笔记|↗]]` out of the rendered body and instead shows a one-line context button above it — `corner-down-right` glyph + parent timestamp + cleaned excerpt for a live memo, `sparkles` glyph + insight title for a live insight, and a non-interactive `.is-missing` variant (`原笔记已删除` / `Original note deleted`) when the target is gone. The header is resolved live from the connection index on every render, never from the Markdown render cache, so an edited or deleted parent is reflected immediately.
  - **Two-Layer Connection Grammar:** `关联 N` / `Links N` is the explicit layer and `发现` / `Discover` is the discovery layer; they are mutually exclusive tabs of one inline `.memoria-connections-drawer` and never list the same memo twice.
    - `关联 N` covers two sources that add up exactly (`N === lineage nodes − 1 + external links`): the **directed lineage** (`思考脉络` / `Thread`), rendered as a `.memoria-thread-rail` timeline that walks *up* through what the memo cites and *down* through what cites it — never sideways through a shared hub — with direct neighbours carrying a direction badge (`引用自` / `追记` / `互相引用`), the current memo marked `.is-current` / `aria-current`, far relatives showing time and excerpt only, and a truncation note when `maxNodes` cuts the chain; and **external links** (`外部引用` / `Vault & Insights`) listing insight and vault-note sources with a kind chip, a direction chip (`引用了这条` / `本文提及` / `互相引用`), title, folder, and a lazily loaded excerpt of the citing line.
    - `发现` runs BM25 / tag / semantic / link recall inline with `excludeFiles` set to everything already shown under `关联`, adapting cleanly to phones and narrow side panes without heavy desktop modals.
  - **Inline Follow-up (`.memoria-inline-followup`):** mounts directly above the drawer, opens with a draft-restoring textarea plus a tag suggester, and offers a `转到顶部编辑` / `Full composer` escalate button that hands the current draft to the main composer and closes the box — long follow-ups never have to be squeezed into a card. The timeline's `.memoria-thread-continue` button opens the same composer in expand-only mode.
  - Blockquotes & Callouts: styled as warm proof-sheet slabs (`--memoria-surface-3`, `1px` top & bottom rules)—no heavy `3px` left border stripes.
- **Data Report & Year Panorama:**
  - `.mstat-overview` uses hairline-divided architectural KPI columns (`border-top: 1px solid var(--memoria-ink-border)`, vertical `--memoria-border-subtle` dividers), adapting cleanly into a hairline `2×2` grid below `680px` and in `.is-narrow-pane`.
  - Both 365-day `.mstat-yh-cell` and `.memoria-year-day` share `--memoria-heat-1..4` with offset outline focus/selection rings.
- **AI Insight:**
  - Range controls and perspective selector stay clean un-tinted configuration surfaces until selected (`.is-active` uses `--memoria-accent-fill` + `--memoria-ink-border` + `--memoria-accent-on-fill`).

---

## 5. Preserved Test & Obsidian Invariants

These invariants are enforced by the automated test suite in `tests/` and must remain intact in future edits:

- `--memoria-input-min` remains `96px` on desktop and `56px` inside `@media (max-width: 680px)` on `.memoria-input` (`tests/input-autosize.test.mjs`).
- `.memoria-input-toolbar` keeps `align-items: flex-start`; button sizes/clearance contracts in `.memoria-cancel-btn`, `.memoria-submit-btn`, `.memoria-edit-datetime`, `.memoria-insight-doc-foot`, `.is-mobile .memoria-insight-view .memoria-insight-body`, and `.memoria-insight-foot` remain intact (`tests/input-layout.test.mjs`).
- `body.is-phone` initializes `--mote-mobile-navbar-clearance: 0px` and `--mote-mobile-navbar-fixed-clearance: 0px` (`tests/mobile-clearance.test.mjs`).
- `card.addEventListener("dblclick", ...)` is bound directly on `.memoria-card` prior to child rendering (`tests/card-interaction.test.mjs`), and narrow-pane drawer classes (`.memoria-narrow-panel`) follow [`src/view.ts`](./src/view.ts) & [`tests/narrow-pane.test.mjs`](./tests/narrow-pane.test.mjs).
