import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { CompactConfig, CompactionState, ContextEditKind, ContinuityScope, MemoryBackend } from "../types.ts";
import type { ContextPressureProvider, HandoffRecall, NavigationPanelActions } from "./navigation-types.ts";
import { loadConfig } from "../utils/config.ts";
import { flushIssues } from "../utils/issues.ts";

/** The latest navigation event the footer can name: an anchor, or a rewind with what it landed on. */
export interface NavigationSignal {
  kind: "anchor" | "rewound";
  label: string;
  /** The entry that recorded the event: a new one is news. */
  id: string;
}
export interface NavigationController {
 isPending(ctx: ExtensionContext): boolean;
 refresh(ctx: ExtensionContext): void;
 /** The footer's latest navigation event: the latest anchor, or the latest rewind while it is newer. */
 signal(ctx: ExtensionContext): NavigationSignal | undefined;
 panel(ctx: ExtensionCommandContext): NavigationPanelActions;
 handleCommand(args: string, ctx: ExtensionCommandContext): Promise<boolean>;
}

export interface CompactionDelta {
 fromGeneration: number;
 toGeneration: number;
 added: number;
 updated: number;
 closed: number;
 reopened: number;
 superseded: number;
 missing: number;
}

export interface NavigationHooks {
 config?: () => CompactConfig;
 /** Only Compact can establish that two stored blocks belong to the same history. */
 compactionDelta?(branch: readonly SessionEntry[], anchorIndex: number): CompactionDelta | undefined;
 mutationBlocked?: (ctx: ExtensionContext) => string | undefined;
 /** Absent: no ctx badge, and the early-anchor gate treats pressure as unavailable (fails closed). */
 contextPressure?: ContextPressureProvider;
 /** Anchor creation may request one safe consolidation, without invalidating prepared compaction. */
 onAnchor?: (ctx: ExtensionContext, originId: string, callId?: string, signal?: AbortSignal, userConfirmed?: boolean) => string;
 /** The footer line's owner redraws it; called wherever navigation's facts on the line may have changed. */
 onFooterRefresh?: (ctx: ExtensionContext) => void;
 /** Staging-time signal: queued and about-to-apply pivots, never append-only anchors. */
 onContextChange?: (ctx: ExtensionContext) => void;
 /** Commit-time signal: fires only after Pi applied a pivot's tree navigation. */
 onContextEdit?: (ctx: ExtensionContext, kind: ContextEditKind) => void;
 /** Slash command (without the slash) whose handler calls handleCommand; the owner of navigation must register it. */
 applyCommand?: string;
}

/** Compaction state access supplied by the composition root; handoff does not know where state lives. */
export interface CompactStateReader {
 branchBlockState?(
  branch: readonly SessionEntry[],
  scope?: Pick<ContinuityScope, "projectId" | "sessionId" | "branchAncestryIds">,
 ): CompactionState | null;
 loadScoped(
  scope: { projectId: string; sessionId: string; branchHeadId?: string },
  branchEntryIds: readonly string[],
  options: { readOnly?: boolean },
 ): CompactionState | null;
 renderCapsule(state: CompactionState): string;
 isStateRecord(value: unknown): value is CompactionState;
}

export interface SmartExtensions {
 compact?: CompactStateReader;
 session?: NavigationController & {
  openAnchors(ctx: ExtensionCommandContext): Promise<void>;
  handoff(ctx: ExtensionCommandContext, note?: string, dryRun?: boolean): Promise<void>;
 };
 memory?: {
  readiness(config: CompactConfig): Promise<{ backend: MemoryBackend; ready: boolean; reason: string }>;
  destination(config: CompactConfig, projectId: string | null): { dbPath?: string; baseUrl?: string; bankId?: string };
  recall(ctx: ExtensionContext): HandoffRecall;
 };
}

type Links = SmartExtensions & { hooks: NavigationHooks };
const LINK_EVENT = "smart-compact.extensions.v1";

/** Pi loads separate bundles. Share one object per host bus, never process-wide or across reloads. */
export function extensionLinks(pi: Pick<ExtensionAPI, "events">): Links {
 const request: { links?: Links } = {};
 pi.events?.emit?.(LINK_EVENT, request);
 if (request.links) return request.links;
 const links: Links = { hooks: {} };
 pi.events?.on?.(LINK_EVENT, data => {
  if (data && typeof data === "object") Object.assign(data, { links });
 });
 return links;
}

/** Old anchors stay in the branch but are not compaction inputs without Session. */
export function compactConfig(extensions: SmartExtensions = {}): CompactConfig {
 const config = loadConfig();
 if (!extensions.session) config.contextNavigationEnabled = false;
 return config;
}

/** With Compact present its loader owns visibility, including lazy activation and /tools overrides. */
export function standaloneTools(pi: ExtensionAPI, links: SmartExtensions, names: string[]): void {
 const hidden = new Set<string>();
 const apply = (_event: unknown, ctx: ExtensionContext) => {
  if (links.compact) return;
  const config = loadConfig();
  flushIssues(ctx);
  const enabled = config.toolLoading !== "off" && (config.contextNavigationEnabled || !names.includes("smart_navigation"));
  if (enabled && !hidden.size) return;
  const active = new Set(pi.getActiveTools());
  const before = active.size;
  for (const name of names) {
   if (!enabled && active.delete(name)) hidden.add(name);
   else if (enabled && hidden.delete(name)) active.add(name);
  }
  if (active.size !== before) pi.setActiveTools([...active]);
 };
 pi.on("session_start", apply);
 pi.on("before_agent_start", apply);
}
