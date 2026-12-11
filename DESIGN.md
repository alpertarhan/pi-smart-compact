# Smart Compact TUI design

Mode: operate. These screens are used repeatedly to complete a task, so they
are quiet, aligned and predictable. Nothing is decorative.

## Colour roles
Only the theme's existing roles: accent (title, the footer
segment while compacting), dim (hints, subtitles, footer), warning (notices, the
footer segment when a compaction is due), success (a fresh compaction result in the
footer segment), error (a failed one), borderMuted (inner rules). No new colours.

## Settings screen
One list of rows, no tabs. Top to bottom:
1. The title `Smart Compact settings`, an optional warning about ignored settings.json values (wrapped to the width), a blank line.
2. The list. The first row of a group carries the group name as `<Group> · <label>`; the other rows keep their label. Groups in order: This session, Presets, Models, Compaction, Agent, Session, Output, Memory, Privacy, Backups, Thinking, Mode budgets.
3. This session comes first: the overrides for the current branch, valued `inherits` or the override. Every other row is saved for all projects; ` •` after a label means the saved value differs from the default.
4. A row with no effect now is dimmed with `inactive ·` before its value, and its description starts with the reason.
5. Rows that need more than a toggle open a nested list: the presets, model routing, the model pickers and the three mode budgets (six keys each). `Exp ·` marks an experimental row.
6. The Backups group ends with two read-only rows, backup and cache retention, taken from the code; their description says they cannot be changed.
7. The selected row's description, then the dim hint `↑↓ choose · Enter select · Esc close`. `r` resets the selected row to its default, or a This session row to `inherits`; it is passed through while an editor is open, so typing "r" never resets anything. There is no search: it would take the `r` key.

The list shows as many rows as fit (`rows - 16`, between 6 and 20) and claims the page keys, so PageUp/PageDown scroll it and not the transcript.

## Status list
One list under the title `Smart compact status`, same keys and row shape as the settings list. Top to bottom: State (mode, trigger, blocked, warnings), Agent tool, Open issues, Recent issues, Last runs, Storage. The first row of a section carries the section name as `<Section> · <label>`. On an open issue `p` pins, `d` dismisses and `r` cycles the priority; each is saved when pressed. `m` writes the metrics report and the full storage inventory into the transcript. Esc closes. Without a UI the same data prints as one text report.

## Undo list
One list of backups, newest first, under the title `Smart compact undo`. Enter restores the selected backup into a new session, `v` opens the backup in the scrolling viewer, Esc closes. The dim hint reads `↑↓ move · Enter restore · v view · Esc close`.

## Anchors list
One list of this session's anchors, newest first, under the title `Smart compact anchors · <count>`, same keys and row shape as the other lists. The value is the time, then ` · other branch` for an anchor off this branch; the description is the summary, cut at 600 characters. Enter opens the carryover editor (an empty text reopens it; Esc leaves) and then a choice that starts on Go back, so nothing returns without both; Esc on the editor and Go back on the choice open the list again on the same anchor; `v` shows the full summary in the text panel; `n` marks this point through Pi's input and editor and comes back to this session's list; `s` searches this project's earlier sessions, widens to all projects when pressed again, and returns to this session the third time. A search waits in one of Pi's dialogs, which the end of the scan closes and Esc stops. Hits from other sessions are read-only: they can be viewed, never returned to. The dim hint reads `↑↓ move · Enter return · v view · n mark · s search this project · Esc close`.

## Rules for every screen
- Every rendered line is cut with truncateToWidth to the terminal width.
- Horizontal rules come from `rule()` (packages/shared/src/ui/rule.ts) or DynamicBorder.
- Scrolling screens share ScrollState: ↑↓, PgUp/PgDn, Home/End; the text panel has no "a–b of n" position line.
- Esc goes back one level; on the top level of a screen it closes it.
- Changes are written when made. There is no draft and nothing to confirm on close.
- Glyphs are limited to `─`, `·`, `•`, `›`, `‹`; no new emoji, boxes or icons.
