import { StringEnum } from "../../../shared/src/infra/string-enum.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
 expandedRow,
 failedRow,
 rawFallbackRow,
 safeArg,
 statusLabel,
 type ToolRowResult,
 tryRow,
} from "../../../shared/src/ui/tool-rows.ts";
import { Type } from "typebox";
import type { SmartExtensions } from "../../../shared/src/app/extensions.ts";
import type { CompactConfig } from "../../../shared/src/types.ts";
import { loadConfig } from "../../../shared/src/utils/config.ts";
import { readContextGuide } from "../../../shared/src/app/context-guide.ts";

const GROUPS = {
 navigation: ["smart_navigation"],
 history: ["smart_context"],
 memory: ["smart_recall", "smart_save_memory"],
 compaction: ["smart_compact"],
} as const;
type ContextToolGroup = keyof typeof GROUPS;
const GROUP_NAMES = Object.keys(GROUPS) as ContextToolGroup[];
const LOADER = "smart_tools";
const OWN_TOOLS: readonly string[] = [LOADER, ...Object.values(GROUPS).flat()];

export interface ContextToolExposure {
 /** Reconcile settings without changing which lazy groups were requested. */
 apply(): void;
 /** Forget lazy requests before the branch policy calls apply(). */
 atBoundary(): void;
 beforeTree(): void;
 afterTree(): void;
 load(group: ContextToolGroup): string[];
 /** Whether the agent can call the group now or load it through the visible loader. */
 reachable(group: ContextToolGroup): boolean;
 unload(group: ContextToolGroup): void;
 status(): { mode: CompactConfig["toolLoading"]; groups: Array<{ group: ContextToolGroup; available: boolean; active: string[] }> };
}

/** The sole owner of our tool visibility. Never scans memory or session files. */
export function createContextToolExposure(pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools">, options: {
 extensions?: SmartExtensions;
 config?: () => CompactConfig;
 compactionAccess: () => CompactConfig["agentToolAccess"];
}): ContextToolExposure {
 const config = options.config ?? loadConfig;
 const loaded = new Set<ContextToolGroup>();
 let selection = new Map<string, "eligible" | "shown">();
 let previous: Set<string> | undefined;
 const installed = (group: ContextToolGroup): boolean => {
  if (!options.extensions) return true;
  if (group === "navigation") return !!options.extensions.session;
  if (group === "memory") return !!options.extensions.memory;
  return true;
 };
 const permitted = (group: ContextToolGroup, settings: CompactConfig): boolean => {
  if (!installed(group)) return false;
  if (settings.toolLoading === "off") return false;
  if (group === "navigation") return settings.contextNavigationEnabled;
  if (group === "compaction") return options.compactionAccess() !== "disabled";
  return true;
 };
 // Only the initial selection and subsequent /tools edits grant eligibility.
 const selectionFor = (active: Set<string>, unload?: ContextToolGroup) => {
  const next = new Map(selection);
  if (unload) for (const name of GROUPS[unload]) {
   if (next.get(name) === "shown") next.set(name, "eligible");
  }
  for (const name of OWN_TOOLS) {
   if (previous?.has(name) === active.has(name)) continue;
   if (active.has(name)) next.set(name, previous ? "shown" : "eligible");
   else next.delete(name);
  }
  return next;
 };
 const apply = (unload?: ContextToolGroup): void => {
  const settings = config();
  const before = new Set(pi.getActiveTools());
  const next = selectionFor(before, unload);
  const active = new Set(before);
  const select = (name: string, wanted: boolean) => {
   if (wanted && next.has(name)) active.add(name);
   else active.delete(name);
  };
  // In eager mode every group is already loaded, so the loader's schema is
  // pure per-request overhead; it appears when loading becomes meaningful
  // (lazy), or when the user explicitly showed it in /tools; off hides it like every group.
  select(LOADER, settings.toolLoading === "lazy" || (settings.toolLoading === "eager" && next.get(LOADER) === "shown"));
  for (const group of GROUP_NAMES) {
   if (!installed(group)) continue;
   for (const name of GROUPS[group]) {
    select(name, permitted(group, settings) && (settings.toolLoading === "eager" || loaded.has(group) || next.get(name) === "shown"));
   }
  }
  if (active.size !== before.size || [...before].some(name => !active.has(name))) pi.setActiveTools([...active]);
  // A host allowlist may refuse additions. Its actual result, not our wish, wins.
  previous = new Set(pi.getActiveTools());
  for (const name of OWN_TOOLS) {
   if (active.has(name) && !previous.has(name)) next.delete(name);
  }
  selection = next;
 };
 const reachable = (group: ContextToolGroup, settings: CompactConfig, active: Set<string>): boolean => {
  if (!permitted(group, settings)) return false;
  const names = GROUPS[group];
  if (names.some(name => active.has(name))) return true;
  return active.has(LOADER) && names.some(name => selection.has(name) && !previous?.has(name));
 };
 const status = () => {
  const settings = config();
  const active = new Set(pi.getActiveTools());
  return {
   mode: settings.toolLoading,
   groups: GROUP_NAMES.filter(installed).map(group => ({ group, available: reachable(group, settings, active), active: GROUPS[group].filter(name => active.has(name)) })),
  };
 };
 return {
  apply,
  atBoundary() { loaded.clear(); },
  beforeTree() {
   const active = new Set(pi.getActiveTools());
   selection = selectionFor(active);
   previous = active;
  },
  afterTree() {
   loaded.clear();
   // Pi has replayed the destination's tools, not a new /tools selection.
   previous = new Set(pi.getActiveTools());
  },
  load(group) {
   if (!installed(group)) throw new Error(`${group} is not loaded. See /smart-compact extensions.`);
   if (!permitted(group, config())) throw new Error(`${group} tools are disabled in Smart Compact settings or branch policy.`);
   const had = loaded.has(group);
   loaded.add(group);
   try {
    apply();
    const active = pi.getActiveTools();
    const names = GROUPS[group].filter(name => active.includes(name));
    if (!names.length) throw new Error(`${group} tools are excluded by Pi's tool selection. Ask the user to enable them with /tools.`);
    return names;
   } catch (error) { if (!had) loaded.delete(group); throw error; }
  },
  reachable: group => reachable(group, config(), new Set(pi.getActiveTools())),
  unload(group) {
   if (!installed(group)) throw new Error(`${group} is not loaded. See /smart-compact extensions.`);
   const had = loaded.delete(group);
   try { apply(group); } catch (error) {
    if (had) loaded.add(group);
    throw error;
   }
  },
  status,
 };
}

export function registerContextToolLoader(pi: ExtensionAPI, exposure: ContextToolExposure): void {
 pi.registerTool({
  name: LOADER,
  label: "Context Tools",
  description: "Load optional tool groups on demand (navigation, history, memory, compaction); guide/status inspect them.",
  parameters: Type.Object({
   action: StringEnum(["load", "unload", "guide", "status"] as const),
   group: Type.Optional(StringEnum(GROUP_NAMES)),
  }),
  executionMode: "sequential",
  async execute(_id, params, signal) {
   if (signal?.aborted) throw new Error("Tool loading cancelled.");
   if (loadConfig().toolLoading === "off" || !pi.getActiveTools().includes(LOADER)) throw new Error("Context tools are disabled in Pi settings or /tools.");
   let text: string;
   let details: unknown = undefined;
   if (params.action === "guide") text = await readContextGuide();
   else if (params.action === "status") {
    const status = exposure.status();
    text = JSON.stringify(status);
    details = { display: { kind: "tool-groups" }, status };
   } else {
    if (!params.group) throw new Error(`${params.action} requires a group.`);
    if (params.action === "load") {
     const names = exposure.load(params.group);
     text = `Loaded: ${names.join(", ")}. Available on the next model turn; no feature instructions were injected.`;
     details = { display: { state: "loaded", group: params.group, tools: names } };
    } else {
     if (loadConfig().toolLoading === "eager") throw new Error("Eager mode keeps tools loaded. Select On demand or Off in /smart-compact settings before unloading a group.");
     exposure.unload(params.group);
     text = `Unloaded ${params.group}. No files or session history changed.`;
     details = { display: { state: "unloaded", group: params.group } };
    }
   }
   return { content: [{ type: "text", text }], details };
  },
  renderCall(args, theme) {
   const label = theme.fg("toolTitle", "smart_tools ");
   const action = safeArg(args.action, 20);
   const group = safeArg(args.group, 40);
   return new Text(label + theme.fg("accent", action) + (group ? " " + theme.fg("dim", group) : ""), 0, 0);
  },
  renderResult(result, options, theme, context) {
   return tryRow(theme, () => renderToolsRow(result, theme, context, options.expanded), result, options.expanded);
  },
 });
}

function renderToolsRow(
  result: ToolRowResult,
  theme: import("@earendil-works/pi-coding-agent").Theme,
  context: { isError: boolean },
  expanded: boolean,
): Text {
  if (context.isError) return failedRow(theme, result, expanded, "smart_tools failed:");
  const details = result.details as { display?: { state?: string; kind?: string; group?: string; tools?: string[] }; status?: { mode?: string; groups?: Array<{ group: string; available: boolean; active: string[] }> } } | undefined;
  if (!details) return rawFallbackRow(theme, result, expanded);
  const lines: string[] = [];
  if (details.display?.state === "loaded") {
   lines.push(statusLabel(theme, "done") + " " + theme.fg("muted", "loaded " + String(details.display.group)));
   if (details.display.tools?.length) {
    lines.push(theme.fg("dim", details.display.tools.join(", ")));
   }
   return new Text(lines.join("\n"), 0, 0);
  }
  if (details.display?.state === "unloaded") {
   lines.push(statusLabel(theme, "info") + " " + theme.fg("muted", "unloaded " + String(details.display.group)));
   return new Text(lines.join("\n"), 0, 0);
  }
  if (details.display?.kind === "tool-groups" && details.status) {
   lines.push(theme.fg("muted", "mode: ") + theme.fg("accent", String(details.status.mode ?? "")));
   for (const group of details.status.groups ?? []) {
    const marker = group.active.length
     ? theme.fg("success", "●")
     : group.available
      ? theme.fg("dim", "○")
      : theme.fg("error", "✕");
    const state = group.active.length
     ? group.active.length + " active"
     : group.available
      ? "available"
      : "disabled";
    lines.push(marker + " " + group.group + " " + theme.fg("dim", state));
   }
   return expanded ? expandedRow(theme, result, lines) : new Text(lines.join("\n"), 0, 0);
  }
  return rawFallbackRow(theme, result, expanded);
}
