# Smart Compact TUI design

Mode: operate. These screens are used repeatedly to complete a task, so they
are quiet, aligned and predictable. Nothing is decorative.

## Colour roles
Only the theme's existing roles: accent (title, the footer
segment while compacting), dim (hints, subtitles, footer), warning (notices, the
footer segment when a compaction is due), success (a fresh compaction result in the
footer segment), error (a failed one), borderMuted (inner rules). No new colours.

## Home
The bare command opens a keyboard menu with Status highlighted. Context usage, trigger and mode come from the current session and configuration. Do not scan sessions, count backups or plan a summary here. Anchors and Handoff rows show only when the Session package is loaded; Extensions is always present. Status and Settings return to their row on Home; direct commands close instead.

## Settings
The first page shows This session, Compaction, Models & budgets, Agent, Context & navigation, Memory and Privacy & storage. The first group shows branch overrides; the rest count saved values. A page header identifies the group and scope. Returning to a group restores the selection.

- `•` marks an explicitly saved value. `r` resets it or restores inheritance for a branch override. Inside an editor, `r` types a character.
- Inactive rows are dimmed with a reason. Read-only retention rows do not advertise reset. `Exp ·` marks experimental rows.
- Presets, routing, model selection and each mode's four token budgets open inside their group. Esc backs out one level.
- Use the current terminal height for paging. Keep shortcuts visible when the selected description wraps.

## Extensions
One list with a row per optional package (Session, Memory), same keys and row shape as the other lists. The value is the state in plain words: not loaded, needs settings, or ready. The description says the next step: the Pi install command and `/reload` when not loaded, the missing setting when it needs settings, the related action when ready. Agent tools off is a separate line. Opening the page never installs, connects or changes a setting, and a config that is present is not shown as a verified connection. Settings of an absent package are hidden, not greyed.

## Status
State, blockers, warnings, agent access, issues and recent runs come first. Enter opens details. Open issues (`i`) has pin, dismiss/reopen and priority controls. Metrics (`m`) and Storage (`s`) open scrollable reports, not transcript entries. Only Storage scans session files. Show the wait and let Esc cancel it. Without a UI, print one full report.

## Undo list
One list of backups, newest first, under the title `Smart compact undo`. Enter restores the selected backup into a new session, `v` opens the backup in the scrolling viewer, Esc closes. The dim hint reads `↑↓ move · Enter restore · v view · Esc close`.

## Anchors list
One list of this session's anchors, newest first, under the title `Smart compact anchors · <count>`, same keys and row shape as the other lists. The value is the time, then ` · other branch` for an anchor off this branch; the description is the summary, cut at 600 characters. Enter opens the carryover editor (an empty text reopens it; Esc leaves) and then a choice that starts on Go back, so nothing returns without both; Esc on the editor and Go back on the choice open the list again on the same anchor; `v` shows the full summary in the text panel; `n` marks this point through Pi's input and editor and comes back to this session's list; `s` searches this project's earlier sessions, widens to all projects when pressed again, and returns to this session the third time. A search waits in one of Pi's dialogs, which the end of the scan closes and Esc stops. Hits from other sessions are read-only: they can be viewed, never returned to. Show return and view keys only when available.

## Rules for every screen
- Every rendered line is cut with truncateToWidth to the terminal width.
- Horizontal rules come from `rule()` (packages/shared/src/ui/rule.ts) or DynamicBorder.
- Scrolling screens share ScrollState: ↑↓, PgUp/PgDn, Home/End; the text panel has no "a–b of n" position line.
- Esc goes back one level; on the top level of a screen it closes it.
- Changes are written when made. There is no draft and nothing to confirm on close.
- Glyphs are limited to `─`, `·`, `•`, `›`, `‹`; no new emoji, boxes or icons.
