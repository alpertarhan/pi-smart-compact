/**
 * Human session navigation on one list: browse this session's anchors, return
 * to one, or mark this point. The list closes before any dialog or mutation
 * opens, so the session tree is never navigated underneath it.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type Component, type SettingItem, truncateToWidth } from "@earendil-works/pi-tui";
import type { AnchorRecallHit, AnchorRecord, NavigationPanelActions } from "../../../shared/src/app/navigation-types.ts";
import { SmartSettingsList } from "../../../shared/src/ui/settings-list.ts";
import { TextPanel } from "../../../shared/src/ui/text-panel.ts";
import { sanitizeVisible } from "../../../shared/src/ui/tool-rows.ts";
import { errorDetail } from "../../../shared/src/utils/issues.ts";

const PAGE = 100;
const MAX_HITS = 200;
const SUMMARY_CHARS = 600;
const SETTINGS_HINT = "Return to an anchor is off. Enable smartCompact.contextPivotEnabled in settings.json.";
const OFF_NOTICE = "Session navigation is off. Enable smartCompact.contextNavigationEnabled in settings.json.";
const RECALL_OFF_NOTICE = "Searching other sessions is off. Enable smartCompact.contextRecallEnabled in settings.json.";
const WARNING =
  "Only the conversation moves. Files, running processes and anything else changed since this anchor stay as they are; nothing is rolled back.\n" +
  "The conversation since then stays saved on its own branch.";

type Choice = { kind: "close" } | { kind: "return"; anchor: AnchorRecord } | { kind: "mark" } | { kind: "search" };

type Scope = "cwd" | "all";

/** Hits of one search; absent means this session's anchors. */
interface Found { hits: AnchorRecallHit[]; words: string; scope: Scope }

function when(timestamp: string): string {
  return new Date(timestamp).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
}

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

async function search(actions: NavigationPanelActions, words: string, scope: Scope, signal?: AbortSignal): Promise<AnchorRecallHit[]> {
  const hits: AnchorRecallHit[] = [];
  for (let offset: number | null = 0; offset !== null && hits.length < MAX_HITS;) {
    const page = await actions.recall({ scope, ...(words ? { keyword: words } : {}), limit: PAGE, offset, ...(signal ? { signal } : {}) });
    hits.push(...page.anchors);
    offset = page.nextOffset;
  }
  return hits.slice(0, MAX_HITS);
}

/** Why a return cannot happen now, or undefined when it can. */
function returnBlock(actions: NavigationPanelActions): string | undefined {
  const availability = actions.availability();
  return availability.pivot ? availability.mutationBlocked : SETTINGS_HINT;
}

/** Open the anchors list; a chosen action runs after it has closed. */
export async function showAnchorList(ctx: ExtensionCommandContext, actions: NavigationPanelActions): Promise<void> {
  if (!actions.availability().enabled) return ctx.ui.notify(OFF_NOTICE, "info");
  let found: Found | undefined;
  let again: string | undefined;
  for (;;) {
    const choice = await openList(ctx, actions, found, again);
    again = undefined;
    if (choice.kind === "mark") {
      await mark(ctx, actions);
      // The new anchor belongs to this session, so the list comes back to it even when n was pressed in a search.
      found = undefined;
      continue;
    }
    if (choice.kind === "return") {
      // Go back or Esc on the way to a return is one level back: the list again, on the same anchor.
      if ((await returnTo(ctx, actions, choice.anchor)) !== "left") return;
      again = choice.anchor.id;
      continue;
    }
    if (choice.kind !== "search") return;
    if (found?.scope === "all") { found = undefined; continue; }
    // s searches this project first, then widens to all projects with the same words.
    const scope: Scope = found ? "all" : "cwd";
    const words = found?.words ?? (await ctx.ui.input("Search this project's anchors", "Words in the name or summary; leave empty for the newest anchors"))?.trim();
    if (words === undefined) continue;
    // One of Pi's dialogs holds the wait, so a long scan never looks like a frozen editor. The same signal closes the dialog when the scan is done and stops the scan when Esc does.
    const controller = new AbortController();
    const waiting: Promise<string | undefined> = ctx.ui.select("Searching " + (scope === "all" ? "all projects" : "this project") + (words ? " for “" + sanitizeVisible(words) + "”" : "") + "…", ["Cancel"], { signal: controller.signal });
    const outcome = search(actions, words, scope, controller.signal).then((hits) => ({ hits }), (error: unknown) => ({ error }));
    const first = await Promise.race([outcome, waiting]);
    controller.abort();
    if (first === undefined || typeof first === "string") {
      ctx.ui.notify("Search cancelled.", "info");
      continue;
    }
    if ("error" in first) {
      ctx.ui.notify("Search failed: " + errorDetail(first.error), "error");
      continue;
    }
    found = { hits: first.hits, words, scope };
  }
}

async function openList(ctx: ExtensionCommandContext, actions: NavigationPanelActions, found: Found | undefined, selectId?: string): Promise<Choice> {
  const anchors: AnchorRecord[] = found?.hits ?? allAnchors(actions);
  const blocked = found ? undefined : returnBlock(actions);

  return ctx.ui.custom<Choice>((tui, theme, keybindings, done) => {
    const dim = (text: string) => theme.fg("dim", text);
    const project = (hit: AnchorRecallHit) => hit.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? hit.sessionId;
    const items: SettingItem[] = anchors.map((anchor, index) => ({
      id: "anchor:" + index,
      label: sanitizeVisible(anchor.data.name),
      currentValue: found
        ? when(anchor.timestamp) + " · " + sanitizeVisible(project(anchor as AnchorRecallHit))
        : when(anchor.timestamp) + (anchor.onBranch ? "" : " · other branch"),
      description: clip(anchor.data.summary, SUMMARY_CHARS),
    }));
    if (!items.length) items.push(found
      ? { id: "empty", label: "No matching anchors", currentValue: "", description: "Other words may match: " + (found.scope === "all" ? "s returns to this session." : "s searches all projects.") }
      : { id: "empty", label: "No anchors yet", currentValue: "", description: "Press n to mark this point." });

    const selected = () => {
      const id = list.selectedId();
      return id?.startsWith("anchor:") ? anchors[Number(id.slice(7))] : undefined;
    };
    let viewer: TextPanel | undefined;
    const view = () => {
      const anchor = selected();
      if (!anchor) return;
      const hit = found ? (anchor as AnchorRecallHit) : undefined;
      viewer = new TextPanel(
        () => [
          theme.bold(sanitizeVisible(anchor.data.name)),
          ...(hit ? [sanitizeVisible(project(hit)), "Session " + sanitizeVisible(hit.sessionId.slice(0, 8)), when(hit.timestamp)] : []),
          "",
          ...sanitizeVisible(anchor.data.summary).split("\n"),
        ],
        () => { viewer = undefined; tui.requestRender(); },
      );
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
        if (found) view();
        else if (blocked) ctx.ui.notify(blocked, "info");
        else done({ kind: "return", anchor });
        return true;
      },
      null,
    );
    const searchHint = found ? (found.scope === "all" ? "back to this session" : "all projects") : "search this project";
    list.hint = (anchors.length ? "↑↓ move · " + (found ? "Enter view · " : (blocked ? "" : "Enter return · ") + "v view · ") : "") +
      "n mark · " + (found || actions.availability().recall ? "s " + searchHint + " · " : "") + "Esc close";
    if (selectId) {
      const index = anchors.findIndex((anchor) => anchor.id === selectId);
      if (index >= 0) list.selectItem("anchor:" + index);
    }

    const component: Component & { capturesViewportInput: boolean } = {
      // Pi gives page and prompt-jump keys to the transcript unless the focused component claims them.
      capturesViewportInput: true,
      render(width: number) {
        const rows = tui.terminal.rows;
        if (viewer) return viewer.render(width, rows);
        list.setMaxVisible(Math.max(6, Math.min(20, rows - 16)), Math.max(9, rows - (blocked ? 6 : 5)));
        const title = "Smart compact anchors · " + (found ? (found.scope === "all" ? "all projects" : "this project") + " · " : "") +
          anchors.length + (found?.words ? " · “" + sanitizeVisible(found.words) + "”" : "");
        return [
          theme.fg("accent", theme.bold(truncateToWidth(title, width, "…"))),
          ...(blocked ? [dim(truncateToWidth(blocked, width, "…"))] : []),
          ...list.render(width),
        ];
      },
      invalidate() { },
      handleInput(input: string) {
        if (viewer) viewer.handleInput(input);
        else if (keybindings.matches(input, "tui.select.cancel")) done({ kind: "close" });
        else if (input === "n") done({ kind: "mark" });
        else if (input === "s") {
          if (found || actions.availability().recall) done({ kind: "search" });
          else ctx.ui.notify(RECALL_OFF_NOTICE, "info");
        } else if (input === "v") view();
        else list.handleInput(input);
        tui.requestRender();
      },
    };
    return component;
  });
}

/** `left` when the user stepped back before anything moved: the list opens again on that anchor. */
async function returnTo(ctx: ExtensionCommandContext, actions: NavigationPanelActions, anchor: AnchorRecord): Promise<"left" | "done"> {
  const name = sanitizeVisible(anchor.data.name);
  const block = actions.availability().enabled ? returnBlock(actions) : OFF_NOTICE;
  if (block) {
    ctx.ui.notify(block, "info");
    return "done";
  }
  const title = "Carry over to " + name + ": facts, decisions, next steps";
  // An empty carryover reopens the editor with the text, as the panel's field did; Esc leaves.
  let carryover = await ctx.ui.editor(title);
  while (carryover !== undefined && !carryover.trim()) carryover = await ctx.ui.editor(title, carryover);
  if (carryover === undefined) return "left";
  // Pi's confirm starts on Yes; one more Enter would return. The first choice here is the way out.
  const choice = await ctx.ui.select("Return to " + name + "?\n" + clip(carryover, SUMMARY_CHARS) + "\n\n" + WARNING, ["Go back", "Return to this anchor"]);
  if (choice !== "Return to this anchor") return "left";
  try {
    const result = await actions.pivot(anchor.id, carryover);
    ctx.ui.notify(result.message, result.ok ? "info" : "error");
  } catch (error) {
    ctx.ui.notify("Return to anchor failed: " + errorDetail(error), "error");
  }
  return "done";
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
