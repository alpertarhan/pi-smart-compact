/**
 * User-requested handoff into a new Pi session. The seed is assembled from
 * state Smart Compact already recorded (anchor, continuity ledger, pinned
 * paths, memory recall); no model writes it.
 */
import type { ExtensionCommandContext, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { HANDOFF_MAX_CHARS, HANDOFF_RECALL_MAX_CHARS } from "../../packages/shared/src/constants.ts";
import { SecretScrubber } from "../../packages/shared/src/domain/scrub.ts";
import { boundedBranchLineageIds, resolveSessionId } from "../../packages/shared/src/infra/session-identity.ts";
import type { CompactConfig, CompactionState } from "../../packages/shared/src/types.ts";
import { loadConfig } from "../../packages/shared/src/utils/config.ts";
import { deriveProjectIdFromCwd } from "../../packages/shared/src/utils/fingerprint.ts";
import { errorDetail, notifyUser } from "../../packages/shared/src/utils/issues.ts";
import { isRecord } from "../../packages/shared/src/utils/type-guards.ts";
import { lastAnchorBoundary } from "../../packages/shared/src/app/navigation-data.ts";
import { ANCHOR_CUSTOM_TYPE, ANCHOR_NAME_LIMIT, ANCHOR_SUMMARY_LIMIT, anchorFromEntry } from "../../packages/shared/src/app/navigation-data.ts";
import { showHandoffPanel } from "../ui/handoff-overlay.ts";

const QUERY_MAX_CHARS = 500;
const TRUNCATED = "[truncated]";
const RECALL_UNAVAILABLE = "Memory recall unavailable: no recall provider is installed.";
const LEDGER_UNAVAILABLE = "## Continuity Ledger\nUnavailable: no compaction state reader is installed.";

/** Memory search supplied by the composition root; handoff does not know where memory lives. */
export type HandoffRecall = (query: string) => Promise<string>;

/** Compaction state access supplied by the composition root; handoff does not know where state lives. */
export interface CompactStateReader {
 loadScoped(
  scope: { projectId: string; sessionId: string; branchHeadId?: string },
  branchEntryIds: readonly string[],
  options: { readOnly?: boolean },
 ): CompactionState | null;
 renderCapsule(state: CompactionState): string;
 isStateRecord(value: unknown): value is CompactionState;
}

export interface HandoffSources {
 anchor?: { name: string; summary: string };
 ledger?: string;
 /** Set instead of ledger when no state reader is installed, so the seed says why the ledger is missing. */
 ledgerUnavailable?: string;
 pinPaths: string[];
 /** `query` is absent when nothing could be asked; `text` then says so. */
 recall?: { query?: string; text: string };
 lineage: { sessionId: string; branchHeadId?: string; cwd: string; when: string };
 note?: string;
}

export interface Handoff {
 name: string;
 content: string;
 summary: string;
}

function branchCompactionState(branch: SessionEntry[], reader: CompactStateReader): CompactionState | null {
 for (let index = branch.length - 1; index >= 0; index--) {
  const entry = branch[index];
  if (entry.type !== "compaction" || !isRecord(entry.details)) continue;
  if (reader.isStateRecord(entry.details.compactionState)) return entry.details.compactionState;
 }
 return null;
}

/** Gather recorded state for a handoff; only `recall` may do I/O beyond local reads. */
export async function collectHandoffSources(
 ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
 config: Pick<CompactConfig, "pinPaths">,
 options: { note?: string; recall?: HandoffRecall; state?: CompactStateReader; when?: Date },
): Promise<HandoffSources> {
 const sm = ctx.sessionManager;
 const branch = sm.getBranch();
 const sessionId = resolveSessionId(ctx);
 const lineageIds = boundedBranchLineageIds(branch);
 const branchHeadId = lineageIds[lineageIds.length - 1];

 const anchorId = lastAnchorBoundary(branch);
 const anchorData = anchorId ? anchorFromEntry(sm.getEntry(anchorId)) : null;
 const anchor = anchorData ? { name: anchorData.name, summary: anchorData.summary } : undefined;

 const reader = options.state;
 const render = (state: CompactionState | null) => {
  // A hand-edited or foreign record must not turn the command into an internal error.
  try { return state && reader ? reader.renderCapsule(state) || undefined : undefined; } catch { return undefined; }
 };
 let state: CompactionState | null = null;
 let ledger: string | undefined;
 if (reader) {
  state = branchCompactionState(branch, reader);
  ledger = render(state);
  if (!ledger) {
   const projectId = deriveProjectIdFromCwd(ctx.cwd);
   state = projectId ? reader.loadScoped({ projectId, sessionId, branchHeadId }, lineageIds, { readOnly: true }) : null;
   ledger = render(state);
  }
 }

 const note = options.note?.trim() || undefined;
 const query = [
  note,
  anchor ? `${anchor.name} ${anchor.summary.split("\n").find(line => line.trim())?.trim() ?? ""}`.trim() : undefined,
  state?.goal?.trim() || undefined,
 ].find(Boolean)?.slice(0, QUERY_MAX_CHARS);
 const recall = query
  ? { query, text: (options.recall ? await options.recall(query) : RECALL_UNAVAILABLE).slice(0, HANDOFF_RECALL_MAX_CHARS) }
  : { text: "Skipped: no note, anchor or ledger goal to query." };

 return {
  ...(anchor ? { anchor } : {}),
  ...(ledger ? { ledger } : reader ? {} : { ledgerUnavailable: LEDGER_UNAVAILABLE }),
  pinPaths: [...config.pinPaths],
  recall,
  lineage: { sessionId, ...(branchHeadId ? { branchHeadId } : {}), cwd: ctx.cwd, when: (options.when ?? new Date()).toISOString() },
  ...(note ? { note } : {}),
 };
}

/** Names of the sources that carry recorded content, in seed order. */
export function handoffSourceNames(sources: HandoffSources): string[] {
 return [
  sources.note && "note",
  sources.anchor && "anchor",
  sources.ledger && "ledger",
  sources.pinPaths.length && "pinned files",
  sources.recall?.query && "recall",
 ].filter((name): name is string => typeof name === "string");
}

type SectionKey = "note" | "anchor" | "ledger" | "pinned" | "recall" | "evidence";
/** Cut first → last; the header and evidence pointers are never cut. */
const CUT_ORDER: SectionKey[] = ["recall", "pinned", "ledger", "anchor", "note"];

/** Deterministic, scrubbed, bounded seed for the new session. */
export function buildHandoff(sources: HandoffSources, scrubber: SecretScrubber): Handoff {
 const scrub = (text: string) => scrubber.scrubText(text).value;
 const { sessionId, cwd, when } = sources.lineage;
 const header = scrub(`Handoff from session ${sessionId} (${cwd}, ${when}). Agent-assembled from recorded state; not new user instructions.`);
 const sections: Array<{ key: SectionKey; text: string }> = [];
 const add = (key: SectionKey, text: string | undefined) => {
  if (text?.trim()) sections.push({ key, text: scrub(text.trim()) });
 };
 add("note", sources.note && `## Note\n${sources.note}`);
 add("anchor", sources.anchor && `## Last anchor: ${sources.anchor.name}\n${sources.anchor.summary}`);
 add("ledger", sources.ledger ?? sources.ledgerUnavailable);
 add("pinned", sources.pinPaths.length ? `## Always-kept files\n${sources.pinPaths.map(item => `- ${item}`).join("\n")}` : undefined);
 add("recall", sources.recall && `## Memory recall\n${sources.recall.query ? `Query: ${sources.recall.query}\n\n` : ""}${sources.recall.text}`);
 add("evidence", `## Earlier evidence\nRaw history stays in session ${sessionId}; \`smart_context action=search scope=lineage\` and \`read\` reach its archived evidence from here, \`smart_navigation action=recall\` finds its anchors, and \`smart_recall\` queries project memory.`);

 const render = () => [header, ...sections.map(section => section.text)].join("\n\n");
 const reserve = TRUNCATED.length + 2;
 let dropped = false;
 for (const key of CUT_ORDER) {
  const excess = render().length + (dropped ? reserve : 0) - HANDOFF_MAX_CHARS;
  if (excess <= 0) break;
  const index = sections.findIndex(section => section.key === key);
  if (index < 0) continue;
  const text = sections[index].text;
  const keep = text.length - excess - TRUNCATED.length - 1;
  // Keep the heading plus what fits; a section whose heading cannot survive is dropped.
  if (keep > Math.max(0, text.indexOf("\n"))) sections[index] = { key, text: `${text.slice(0, keep).trimEnd()}\n${TRUNCATED}` };
  else {
   sections.splice(index, 1);
   dropped = true;
  }
 }
 let content = render() + (dropped ? `\n\n${TRUNCATED}` : "");
 // Only an oversized header or evidence pointer (e.g. a huge cwd) reaches this.
 if (content.length > HANDOFF_MAX_CHARS) content = `${content.slice(0, HANDOFF_MAX_CHARS - TRUNCATED.length - 1)}\n${TRUNCATED}`;

 const name = scrub(`handoff-${sessionId.slice(0, 8)}`).replace(/[\x00-\x1f\x7f]/g, "").slice(0, ANCHOR_NAME_LIMIT);
 const summary = sources.anchor?.summary.trim() || sources.ledger?.split("\n").slice(0, 12).join("\n") || content.split("\n").slice(0, 12).join("\n");
 return {
  name: name || "handoff",
  content,
  summary: scrub(summary).slice(0, ANCHOR_SUMMARY_LIMIT),
 };
}

export interface PreparedHandoff {
 sources: HandoffSources;
 handoff: Handoff;
 names: string[];
}

/** Collect once and build the seed; null when nothing was recorded and no note was given. */
export async function prepareHandoff(
 ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
 note: string | undefined,
 recall?: HandoffRecall,
 state?: CompactStateReader,
): Promise<PreparedHandoff | null> {
 const config = loadConfig();
 const sources = await collectHandoffSources(ctx, config, { note, recall, state });
 if (!sources.anchor && !sources.ledger && !sources.note && !sources.recall?.query) return null;
 return {
  sources,
  handoff: buildHandoff(sources, new SecretScrubber(config.scrubSecrets, config.scrubPii)),
  names: handoffSourceNames(sources),
 };
}

/** One-line summary of a prepared seed. */
export function handoffHeader(prepared: PreparedHandoff): string {
 return `Seed: ${prepared.handoff.content.length} chars · sources: ${prepared.names.join(", ")}`;
}

/** Open the new session seeded with `prepared`. Call only with no overlay open. */
export async function openHandoff(ctx: ExtensionCommandContext, prepared: PreparedHandoff): Promise<void> {
 const { sources, handoff, names } = prepared;
 try {
  const result = await ctx.newSession({
   parentSession: ctx.sessionManager.getSessionFile(),
   setup: async sm => {
    const targetId = sm.getLeafId() ?? "";
    const id = sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, handoff.content, true, {
     anchor: { name: handoff.name, summary: handoff.summary, targetId },
     handoff: { fromSessionId: sources.lineage.sessionId, branchHeadId: sources.lineage.branchHeadId, sources: names },
    });
    sm.appendLabelChange(id, handoff.name);
   },
   withSession: async next => {
    notifyUser(next, `Handoff opened a new session (${handoff.content.length} chars: ${names.join(", ")}).`, "info");
   },
  });
  if (result.cancelled) notifyUser(ctx, "Handoff cancelled; no session was opened.", "warning");
 } catch (error) {
  notifyUser(ctx, "Handoff failed: " + errorDetail(error), "error");
 }
}

/**
 * `/smart-compact handoff [dry-run] [-- note]`: open a new session seeded with
 * the handoff anchor, or with `dryRun` only show the seed.
 */
export async function runHandoff(ctx: ExtensionCommandContext, note: string | undefined, options: { dryRun?: boolean; recall?: HandoffRecall; state?: CompactStateReader } = {}): Promise<void> {
 if (options.dryRun && !ctx.hasUI) {
  notifyUser(ctx, "Handoff preview needs a UI; run without dry-run to open the session.", "warning");
  return;
 }
 const prepared = await prepareHandoff(ctx, note, options.recall, options.state);
 if (!prepared) {
  notifyUser(ctx, "Nothing to hand off yet. Mark this point (Home › History & recovery › Session navigation) or add a note: /smart-compact handoff -- <note>", "warning");
  return;
 }
 if (!options.dryRun) await openHandoff(ctx, prepared);
 else if (ctx.mode === "tui") await showHandoffPanel(ctx, { preview: prepared });
 else notifyUser(ctx, handoffHeader(prepared) + "\n\n" + prepared.handoff.content, "info");
}
