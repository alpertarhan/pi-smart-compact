# Smart Compact TUI design

Mode: operate. These screens are used repeatedly to complete a task, so they
are quiet, aligned and predictable. Nothing is decorative.

## Colour roles
Only the theme's existing roles: accent (title, active tab, frame, the footer
segment while compacting), dim (hints, subtitles, footer), warning (notices, the
footer segment when a compaction is due), success (a fresh compaction result in the
footer segment), error (a failed one), borderMuted (inner rules). No new colours.

## Settings screen
Top to bottom:
1. Accent rule, then the title `Smart Compact Settings`.
2. Tab header: the active tab in brackets and accent bold, others dim, two spaces
   apart. ` •` after a name means a setting on that tab differs from its default.
   If the header does not fit, it collapses to `‹ [Models] ›  2/8`.
3. Muted rule, then dim lines: the tab's description and its save scope (Branch has one line: its description is the scope).
4. Optional warning (wrapped to the width), a blank line, then the list.
5. Dim footer with the keys: `←→/Tab tab · ↑↓ move · Enter change/open · r reset · Esc close`.
   It is hidden while an editor is open; editors print their own key hint.
6. Accent rule.

## Rules for every screen
- Every rendered line is cut with truncateToWidth to the terminal width.
- Horizontal rules come from `rule()` (packages/shared/src/ui/rule.ts) or DynamicBorder.
- Scrolling screens share ScrollState: ↑↓, PgUp/PgDn, Home/End; the text panel has no "a–b of n" position line.
- Esc goes back one level; on the top level of a screen it closes it.
- Changes are written when made. There is no draft and nothing to confirm on close.
- Glyphs are limited to `─`, `·`, `•`, `›`, `‹`; no new emoji, boxes or icons; the dashboard header keeps its existing `📊`.
