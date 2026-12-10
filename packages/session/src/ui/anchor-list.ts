/**
 * Human session navigation on one list: browse this session's anchors, return
 * to one, or mark this point. The list closes before any dialog or mutation
 * opens, so the session tree is never navigated underneath it.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type Component, type SettingItem, truncateToWidth } from "@earendil-works/pi-tui";
import type { AnchorRecord, NavigationPanelActions } from "../../../shared/src/app/navigation-types.ts";
import { SmartSettingsList } from "../../../shared/src/ui/settings-list.ts";
import { TextPanel } from "../../../shared/src/ui/text-panel.ts";
import { sanitizeVisible } from "../../../shared/src/ui/tool-rows.ts";
import { errorDetail } from "../../../shared/src/utils/issues.ts";
import { when } from "./screens.ts";

const PAGE = 100;
const SUMMARY_CHARS = 600;
const SETTINGS_HINT = "Return to an anchor is off in Settings › Agent tools & navigation.";
const OFF_NOTICE = "Session navigation is off. Turn it on in Settings › Agent tools & navigation.";
const WARNING =
  "Only the conversation moves. Files, running processes and anything else changed since this anchor stay as they are; nothing is rolled back.\n" +
  "The conversation since then stays saved on its own branch.";

type Choice = { kind: "close" } | { kind: "return"; anchor: AnchorRecord } | { kind: "mark" };

export function clip(text: string, max: number): string {
  return truncateToWidth(sanitizeVisible(text), max, "…");
}

function allAnchors(actions: NavigationPanelActions): AnchorRecord[] {
  const anchors: AnchorRecord[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const page = actions.list({ limit: PAGE, offset });
    anchors.push(...page.anchors);
    offset = page.nextOffset;
  }
  return anchors;
}

/** Why a return cannot happen now, or undefined when it can. */
function returnBlock(actions: NavigationPanelActions): string | undefined {
  const availability = actions.availability();
  return availability.pivot ? availability.mutationBlocked : SETTINGS_HINT;
}

/** Open the anchors list; a chosen action runs after it has closed. */
export async function showAnchorList(ctx: ExtensionCommandContext, actions: NavigationPanelActions): Promise<void> {
  if (!actions.availability().enabled) return ctx.ui.notify(OFF_NOTICE, "info");
  const anchors = allAnchors(actions);
  const blocked = returnBlock(actions);

  const choice = await ctx.ui.custom<Choice>((tui, theme, keybindings, done) => {
    const dim = (text: string) => theme.fg("dim", text);
    const items: SettingItem[] = anchors.map((anchor, index) => ({
      id: "anchor:" + index,
      label: sanitizeVisible(anchor.data.name),
      currentValue: when(anchor.timestamp) + (anchor.onBranch ? "" : " · other branch"),
      description: clip(anchor.data.summary, SUMMARY_CHARS),
    }));
    if (!items.length) items.push({ id: "empty", label: "No anchors yet", currentValue: "", description: "Press n to mark this point." });

    const selected = () => {
      const id = list.selectedId();
      return id?.startsWith("anchor:") ? anchors[Number(id.slice(7))] : undefined;
    };
    const list = new SmartSettingsList(
      items,
      Math.max(6, Math.min(20, tui.terminal.rows - 16)),
      () => { },
      () => done({ kind: "close" }),
      () => { },
      new Set(),
      () => {
        const anchor = selected();
        if (!anchor) return true;
        if (blocked) ctx.ui.notify(blocked, "info");
        else done({ kind: "return", anchor });
        return true;
      },
      null,
    );
    let viewer: TextPanel | undefined;

    const component: Component & { capturesViewportInput: boolean } = {
      // Pi gives page and prompt-jump keys to the transcript unless the focused component claims them.
      capturesViewportInput: true,
      render(width: number) {
        if (viewer) return viewer.render(width);
        return [
          theme.fg("accent", theme.bold("Smart compact anchors · " + anchors.length)),
          ...(blocked ? [dim(blocked)] : []),
          dim("↑↓ move · Enter return · v view · n mark this point · Esc close"),
          ...list.render(width),
        ];
      },
      invalidate() { },
      handleInput(input: string) {
        if (viewer) viewer.handleInput(input);
        else if (keybindings.matches(input, "tui.select.cancel")) done({ kind: "close" });
        else if (input === "n") done({ kind: "mark" });
        else if (input === "v" && selected()) {
          const anchor = selected()!;
          viewer = new TextPanel(
            () => [theme.bold(sanitizeVisible(anchor.data.name)), "", ...sanitizeVisible(anchor.data.summary).split("\n")],
            () => { viewer = undefined; tui.requestRender(); },
          );
        } else list.handleInput(input);
        tui.requestRender();
      },
    };
    return component;
  });

  if (choice.kind === "return") await returnTo(ctx, actions, choice.anchor);
  else if (choice.kind === "mark") await mark(ctx, actions);
}

async function returnTo(ctx: ExtensionCommandContext, actions: NavigationPanelActions, anchor: AnchorRecord): Promise<void> {
  const name = sanitizeVisible(anchor.data.name);
  const block = actions.availability().enabled ? returnBlock(actions) : OFF_NOTICE;
  if (block) return ctx.ui.notify(block, "info");
  const carryover = await ctx.ui.editor("Carry over to " + name + ": facts, decisions, next steps");
  if (!carryover?.trim()) return ctx.ui.notify("Nothing was carried over, so the conversation stays where it is.", "info");
  const confirmed = await ctx.ui.confirm("Return to " + name + "?", clip(carryover, SUMMARY_CHARS) + "\n\n" + WARNING);
  if (!confirmed) return;
  try {
    const result = await actions.pivot(anchor.id, carryover);
    ctx.ui.notify(result.message, result.ok ? "info" : "error");
  } catch (error) {
    ctx.ui.notify("Return to anchor failed: " + errorDetail(error), "error");
  }
}

async function mark(ctx: ExtensionCommandContext, actions: NavigationPanelActions): Promise<void> {
  const blocked = actions.availability().mutationBlocked;
  if (blocked) return ctx.ui.notify(blocked, "info");
  const name = (await ctx.ui.input("Anchor name", "A short name you will recognize later, such as before-refactor"))?.trim();
  if (!name) return;
  let summary = "";
  for (;;) {
    const text = await ctx.ui.editor("Summary for " + name + ": goal, decisions, state of the work", summary || undefined);
    if (!text?.trim()) return;
    summary = text;
    try {
      const result = await actions.create(name, summary);
      ctx.ui.notify(result.message, result.ok ? "info" : "error");
      if (result.ok) return;
    } catch (error) {
      ctx.ui.notify(errorDetail(error), "error");
    }
  }
}
