import {
  DynamicBorder,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  Container,
  SelectList,
  Text,
  truncateToWidth,
  type SelectItem,
} from "@earendil-works/pi-tui";
import { TRUNC } from "../../../shared/src/constants.ts";
import { rangeText, ScrollState } from "../../../shared/src/ui/scroll.ts";
import { rule } from "../../../shared/src/ui/rule.ts";
import { sanitizeVisible } from "../../../shared/src/ui/tool-rows.ts";
import type { BackupEntry } from "../utils/backups.ts";

function pickOne<T extends string>(
  ctx: ExtensionCommandContext,
  title: string,
  subtitle: string,
  items: SelectItem[],
  hint: string,
): Promise<T | null> {
  return ctx.ui.custom<T | null>((tui, theme, _keybindings, done) => {
    const border = () => new DynamicBorder((value: string) => theme.fg("accent", value));
    const select = new SelectList(items, Math.min(items.length, 12), {
      selectedPrefix: (value) => theme.fg("accent", value),
      selectedText: (value) => theme.fg("accent", value),
      description: (value) => theme.fg("muted", value),
      scrollInfo: (value) => theme.fg("dim", value),
      noMatch: (value) => theme.fg("warning", value),
    });
    select.onSelect = (item) => done(item.value as T);
    select.onCancel = () => done(null);
    const container = new Container();
    for (const child of [
      border(),
      new Text(theme.fg("accent", theme.bold(title)), 1, 0),
      new Text(theme.fg("dim", subtitle), 0, 0),
      new Text("", 0, 0),
      select,
      new Text("", 0, 0),
      new Text(theme.fg("dim", hint), 0, 0),
      border(),
    ])
      container.addChild(child);
    return {
      render: (width: number) => container.render(width),
      invalidate: () => container.invalidate(),
      handleInput(data: string) {
        select.handleInput(data);
        tui.requestRender();
      },
    };
  });
}

/** Picker for `/smart-compact restore` — list backups, return the chosen path. */
export function showRestorePicker(
  ctx: ExtensionCommandContext,
  backups: BackupEntry[],
): Promise<string | null> {
  return pickOne(
    ctx,
    "  ↩ Smart Compact — Restore",
    "  Pick a backup to view its pre-compaction content",
    backups.map((backup) => ({
      value: backup.path,
      label:
        new Date(backup.date).toLocaleString() +
        "  ·  " +
        Math.max(1, Math.round(backup.sizeBytes / 1_024)) +
        "KB",
      description: backup.sessionId.slice(0, TRUNC.SESSION_ID_DISPLAY),
    })),
    "  ↑↓ navigate · enter view · esc cancel",
  );
}

/** Scrollable viewer for a restored backup's content. */
export async function showBackupViewer(
  ctx: ExtensionCommandContext,
  content: string,
  file: string,
): Promise<void> {
  await ctx.ui.custom<void>(
    (tui, theme, keybindings, done) => {
      const lines = sanitizeVisible(content).split("\n");
      const pageSize = 40;
      const scroll = new ScrollState();
      const maxScroll = Math.max(0, lines.length - pageSize);
      return {
        render(width: number) {
          const output: string[] = [
            truncateToWidth(
              theme.fg("accent", theme.bold("  ↩ Restored backup")) +
                theme.fg(
                  "dim",
                  "  ·  " +
                    lines.length +
                    " lines · " +
                    Math.max(1, Math.round(content.length / 1_024)) +
                    "KB",
                ),
              width,
            ),
            truncateToWidth(theme.fg("dim", "  " + file), width),
            truncateToWidth(
              rule(width, (text) => theme.fg("borderMuted", text)),
              width,
            ),
          ];
          const [start, end] = scroll.window(lines.length, pageSize);
          for (const line of lines.slice(start, end)) {
            output.push(truncateToWidth(theme.fg("text", line), width));
          }
          if (lines.length > pageSize) {
            output.push(
              truncateToWidth(
                theme.fg("dim", "  showing " + rangeText(start, end, lines.length)),
                width,
              ),
            );
          }
          output.push(
            "",
            truncateToWidth(
              theme.fg(
                "dim",
                "  ↑↓ scroll · pgup/pgdn · home/end · esc/q close",
              ),
              width,
            ),
          );
          return output;
        },
        invalidate() {},
        handleInput(data: string) {
          if (keybindings.matches(data, "tui.select.cancel") || data === "q") {
            done(undefined);
            return;
          }
          scroll.handle(data, keybindings, maxScroll, pageSize);
          tui.requestRender();
        },
      };
    },
    {
      overlay: true,
      overlayOptions: { width: "85%", anchor: "center", maxHeight: "85%" },
    },
  );
}

/** Action menu after a backup is picked: view its content or restore it. */
export function showRestoreAction(
  ctx: ExtensionCommandContext,
  backupPath: string,
): Promise<"view" | "restore" | null> {
  return pickOne(
    ctx,
    "  ↩ Restore action",
    "  " + backupPath,
    [
      {
        value: "view",
        label: "View content",
        description: "Read the pre-compaction conversation",
      },
      {
        value: "restore",
        label: "Restore into a new session",
        description: "Fork from here + inject this backup as context",
      },
    ],
    "  ↑↓ navigate · enter select · esc cancel",
  );
}
