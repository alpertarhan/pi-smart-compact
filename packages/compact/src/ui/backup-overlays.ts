import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { SmartSettingsList } from "../../../shared/src/ui/settings-list.ts";
import { TRUNC } from "../../../shared/src/constants.ts";
import { rangeText, ScrollState } from "../../../shared/src/ui/scroll.ts";
import { rule } from "../../../shared/src/ui/rule.ts";
import { sanitizeVisible } from "../../../shared/src/ui/tool-rows.ts";
import type { BackupEntry } from "../utils/backups.ts";

export async function showUndoList(
  ctx: ExtensionCommandContext,
  backups: BackupEntry[],
): Promise<{ path: string; action: "restore" | "view" } | null> {
  return ctx.ui.custom<{ path: string; action: "restore" | "view" } | null>((tui, theme, keys, done) => {
    const items = backups.map(backup => ({
      id: backup.path,
      label: new Date(backup.date).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" }) +
        "  ·  " + Math.max(1, Math.round(backup.sizeBytes / 1_024)) + "KB",
      currentValue: sanitizeVisible(backup.sessionId.slice(0, TRUNC.SESSION_ID_DISPLAY)),
    }));
    const list = new SmartSettingsList(items, 12, () => {}, () => done(null));
    list.hint = "↑↓ move · Enter restore · v view · Esc close";
    return {
      capturesViewportInput: true,
      render(width: number) {
        list.setMaxVisible(Math.min(12, tui.terminal.rows - 11), Math.max(4, tui.terminal.rows - 7));
        return [
          truncateToWidth(theme.fg("accent", theme.bold("  Smart compact undo")), width),
          truncateToWidth(theme.fg("dim", "  Restore a backup into a new session"), width),
          "",
          ...list.render(width),
        ];
      },
      invalidate: () => list.invalidate(),
      handleInput(input: string) {
        const path = list.selectedId();
        if (path && input === "v") return done({ path, action: "view" });
        if (path && keys.matches(input, "tui.select.confirm")) return done({ path, action: "restore" });
        list.handleInput(input);
        tui.requestRender();
      },
    };
  });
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
      const scroll = new ScrollState();
      let pageSize = 1;
      return {
        capturesViewportInput: true,
        render(width: number) {
          pageSize = Math.max(1, Math.min(40, tui.terminal.rows - 9));
          const output: string[] = [
            truncateToWidth(
              theme.fg("accent", theme.bold("  Backup content")) +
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
          scroll.handle(data, keybindings, Math.max(0, lines.length - pageSize), pageSize);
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
