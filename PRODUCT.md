# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Obsidian desktop and mobile users capturing fleeting thoughts during daily work and later searching, reviewing, and synthesizing them across their vault.

## Product Purpose

Low-friction fleeting-note capture inside Obsidian stored as plain, timestamp-named Markdown files (`<folder>/YYYY/YYYY-MM-DD HH.mm.md`) with native Obsidian `[[wikilink]]` references, heatmaps/calendar/buddy, data report, yearly panorama, and optional BYOK AI insights.

## Positioning

One-memo-one-file plain Markdown architecture with zero frontmatter lock-in—renaming a file updates its timestamp and preserves vault-wide wikilinks even without the plugin.

## Operating Context

Embedded inside Obsidian leaves (main tab, split view, narrow side panes, iPad split view, mobile with virtual keyboard and `.mobile-navbar`, plus Style Context transparent backgrounds).

## Capabilities and Constraints

- Preserve pure `.md` one-memo-per-file storage (`<folder>/YYYY/YYYY-MM-DD HH.mm.md`, `_insights/`); deletion goes through Obsidian's native trash (`fileManager.trashFile`) rather than a plugin-owned `_trash/` folder, and any legacy `_trash/` files already on disk stay invisible to the plugin.
- Preserve mobile FAB mode, virtual-keyboard clearance measurement, and narrow-pane drawer layout.
- Preserve Vim keyboard navigation, `zh-CN` / `en-US` i18n, zero `innerHTML` (`eslint-plugin-obsidianmd`), and all existing unit-test CSS/DOM contracts.
- Preserve Style Context transparent workspace background compatibility.

## Brand Commitments

`Mote` feather identity; calm warm-paper editorial craft in Light & Dark modes that coexists naturally with Obsidian's neutral workspace chrome without external colored framing or redundant timestamp-filename noise.

## Product Principles

- Plain Markdown sovereignty over proprietary databases.
- Immediate zero-modal capture that stays out of the way while writing.
- Strict visual hierarchy and working-memory restraint in navigation and reading flow.
- Cross-surface consistency across timeline feed, data report, year panorama, and AI insight.
