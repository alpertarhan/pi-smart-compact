import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { SmartSettingsList } from "../../../shared/src/ui/settings-list.ts";
import { loadConfig } from "../../../shared/src/utils/config.ts";
import type { SmartExtensions } from "../../../shared/src/app/extensions.ts";
import type { SmartCompactPolicy } from "../app/smart-compact-policy.ts";
import { START_WHEN } from "./settings-categories.ts";

const actions = [
 ["status", "Status", "Issues, runs and storage"],
 ["run", "Compact now", "Summarize this conversation"],
 ["trim", "Clean up", "Queue trim without a model call"],
 ["context", "Anchors", "Mark, view or return"],
 ["handoff", "Handoff", "Prepare a new session"],
 ["undo", "Undo", "View or restore a backup"],
 ["extensions", "Extensions", "Session and Memory add-ons"],
 ["settings", "Settings", "Session and global defaults"],
] as const;

export const HOME_VERBS = actions.map(([verb]) => verb);

/** Verbs that can work with the loaded add-ons: anchors and handoff need Session. */
export function homeVerbs(extensions: SmartExtensions): string[] {
 return HOME_VERBS.filter((verb) => extensions.session || (verb !== "context" && verb !== "handoff"));
}

export function showHome(ctx: ExtensionCommandContext, policy: SmartCompactPolicy, selected: string, extensions: SmartExtensions, saved: string[] = []): Promise<string | undefined> {
 const verbs = homeVerbs(extensions);
 const shown = actions.filter(([verb]) => verbs.includes(verb));
 const config = loadConfig();
 const trigger = policy.snapshot().autoTrigger ? START_WHEN[config.autoTriggerStrategy] : "Off";
 const usage = ctx.getContextUsage();
 const context = usage?.tokens == null || !usage.contextWindow
  ? "not measured yet"
  : Math.round(usage.tokens / usage.contextWindow * 100) + "% · " +
    usage.tokens.toLocaleString("en-US") + " / " + usage.contextWindow.toLocaleString("en-US");
 return ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
  const list = new SmartSettingsList(
   shown.map(([id, label, value]) => ({
    id, label,
    currentValue: id === "extensions" && saved.length ? "Saved settings: " + saved.join(", ") + " · see setup" : value,
   })),
   shown.length, () => {}, () => done(undefined), undefined, undefined,
   (id) => { done(id); return true; }, "close",
  );
  list.selectItem(selected);
  return {
   capturesViewportInput: true,
   render(width: number) {
    list.setMaxVisible(tui.terminal.rows - 9, Math.max(4, tui.terminal.rows - 6));
    return [
     truncateToWidth(theme.fg("accent", theme.bold("Smart Compact")), width),
     truncateToWidth("  Context   " + context, width),
     truncateToWidth("  Auto      " + trigger + " · Mode: " + config.mode, width),
     "",
     ...list.render(width),
    ];
   },
   handleInput(input: string) { list.handleInput(input); tui.requestRender(); },
   invalidate() { list.invalidate(); },
  };
 });
}
