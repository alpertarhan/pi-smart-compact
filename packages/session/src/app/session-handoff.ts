/**
 * User-requested handoff into a new Pi session. The seed is assembled from
 * state Smart Compact already recorded (anchor, continuity ledger, pinned
 * paths, memory recall); no model writes it.
 */
import type { ExtensionCommandContext, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, HANDOFF_MAX_CHARS, HANDOFF_PREVIEW_LINES, HANDOFF_RECALL_MAX_CHARS } from "../../../shared/src/constants.ts";
import { SecretScrubber } from "../../../shared/src/domain/scrub.ts";
import { boundedBranchLineageIds, resolveSessionId } from "../../../shared/src/infra/session-identity.ts";
import type { CompactConfig, CompactionState } from "../../../shared/src/types.ts";
import type { CompactStateReader } from "../../../shared/src/app/extensions.ts";
export type { CompactStateReader } from "../../../shared/src/app/extensions.ts";
import { loadConfig } from "../../../shared/src/utils/config.ts";
import { deriveProjectIdFromCwd } from "../../../shared/src/utils/fingerprint.ts";
import { errorDetail, notifyUser } from "../../../shared/src/utils/issues.ts";
import { isRecord } from "../../../shared/src/utils/type-guards.ts";
import { ANCHOR_CUSTOM_TYPE, ANCHOR_NAME_LIMIT, ANCHOR_SUMMARY_LIMIT, anchorFromEntry, boundedAnchorSummary, currentAnchorFilter } from "../../../shared/src/app/navigation-data.ts";
import type { HandoffRecall } from "../../../shared/src/app/navigation-types.ts";
import { showHandoffPanel } from "../ui/handoff-overlay.ts";
import { handoffHeader, type Handoff, type HandoffSources, type PreparedHandoff } from "./handoff-model.ts";

export type { HandoffSources, PreparedHandoff } from "./handoff-model.ts";

const QUERY_MAX_CHARS = 500;
const TRUNCATED = "[truncated]";
const RECALL_UNAVAILABLE = "Memory recall unavailable: no recall provider is installed.";
const LEDGER_UNAVAILABLE = "## Continuity Ledger\nUnavailable: no compaction state reader is installed.";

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

 const current = currentAnchorFilter(branch);
 let anchor: HandoffSources["anchor"];
 for (let i = branch.length - 1; i >= 0; i--) {
  const data = anchorFromEntry(branch[i]);
  if (!data || !current(data)) continue;
  anchor = { name: data.name, summary: data.summary };
  break;
 }

 const reader = options.state;
 const render = (state: CompactionState | null) => {
  // A hand-edited or foreign record must not turn the command into an internal error.
  try { return state && reader ? reader.renderCapsule(state) || undefined : undefined; } catch { return undefined; }
 };
 let state: CompactionState | null = null;
 let ledger: string | undefined;
 if (reader) {
  const projectId = deriveProjectIdFromCwd(ctx.cwd);
  const block = reader.branchBlockState?.(branch, projectId ? { projectId, sessionId, branchAncestryIds: lineageIds } : undefined);
  state = block ?? branchCompactionState(branch, reader);
  ledger = render(state);
  if (!ledger && !block) {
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
function handoffSourceNames(sources: HandoffSources): string[] {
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
export function buildHandoff(
 sources: HandoffSources,
 scrubber: SecretScrubber,
 config: Pick<CompactConfig, "toolLoading" | "contextNavigationEnabled" | "contextRecallEnabled"> = DEFAULT_CONFIG,
): Handoff {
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
 const pointers: string[] = [];
 if (config.toolLoading !== "off") {
  if (!sources.ledgerUnavailable) pointers.push("`smart_context action=search scope=lineage` and `read` reach its archived evidence from here");
  if (config.contextNavigationEnabled && config.contextRecallEnabled) pointers.push("`smart_navigation action=recall` finds its anchors");
  if (sources.recall) pointers.push("`smart_recall` queries project memory");
 }
 if (pointers.length === 3) pointers[2] = "and " + pointers[2];
 const hint = pointers.length ? "; " + pointers.join(", ") : "";
 add("evidence", `## Earlier evidence\nRaw history stays in session ${sessionId}${hint}.`);

 const render = (parts = sections) => [header, ...parts.map(section => section.text)].join("\n\n");
 const reserve = TRUNCATED.length + 2;
 let dropped = false;
 for (const key of CUT_ORDER) {
  const excess = render().length + (dropped ? reserve : 0) - HANDOFF_MAX_CHARS;
  if (excess <= 0) break;
  const index = sections.findIndex(section => section.key === key);
  if (index < 0) continue;
  const text = sections[index].text;
  const limit = text.length - excess - TRUNCATED.length - 1;
  // A partial ledger line can lose the exception to a rule.
  const keep = key === "ledger" ? text.lastIndexOf("\n", limit) : limit;
  const heading = text.indexOf("\n");
  if ((key === "anchor" || key === "note") && heading >= 0 && keep >= heading) {
   const title = text.slice(0, heading + 1);
   sections[index].text = title + (key === "note" ? TRUNCATED
    : boundedAnchorSummary(text.slice(title.length), text.length - excess - title.length));
  } else if (heading >= 0 && keep > heading) {
   sections[index].text = `${text.slice(0, keep).trimEnd()}\n${TRUNCATED}`;
  } else {
   sections.splice(index, 1);
   dropped = true;
  }
 }
 let content = render() + (dropped ? `\n\n${TRUNCATED}` : "");
 // Only an oversized header or evidence pointer (e.g. a huge cwd) reaches this.
 if (content.length > HANDOFF_MAX_CHARS) content = `${content.slice(0, HANDOFF_MAX_CHARS - TRUNCATED.length - 1)}\n${TRUNCATED}`;

 const name = scrub(`handoff-${sessionId.slice(0, 8)}`).replace(/[\x00-\x1f\x7f]/g, "").slice(0, ANCHOR_NAME_LIMIT);
 const summary = () => {
  const anchor = sources.anchor?.summary.trim();
  if (anchor) return boundedAnchorSummary(scrub(anchor));
  if (sources.ledger) return boundedAnchorSummary(scrub(sources.ledger), ANCHOR_SUMMARY_LIMIT, HANDOFF_PREVIEW_LINES);
  // Only the assembler knows where a free-form note ends.
  for (let count = sections.length; count >= 0; count--) {
   const preview = scrub(count === sections.length ? content : render(sections.slice(0, count)) + "\n" + TRUNCATED);
   if (preview.length <= ANCHOR_SUMMARY_LIMIT && preview.split("\n", HANDOFF_PREVIEW_LINES + 1).length <= HANDOFF_PREVIEW_LINES) return preview;
  }
  return TRUNCATED;
 };
 return { name: name || "handoff", content, summary: summary() };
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
 if (!recall) delete sources.recall;
 if (!sources.anchor && !sources.ledger && !sources.note && !sources.recall?.query) return null;
 return {
  sources,
  handoff: buildHandoff(sources, new SecretScrubber(config.scrubSecrets, config.scrubPii), config),
  names: handoffSourceNames(sources),
 };
}

/** Open the new session seeded with `prepared`. Call only with no overlay open. */
export async function openHandoff(ctx: ExtensionCommandContext, prepared: PreparedHandoff): Promise<void> {
 const { sources, handoff, names } = prepared;
 // Pi treats a throw inside setup as fatal, so setup keeps its error for the notice below.
 let unwritten: unknown;
 try {
  const result = await ctx.newSession({
   parentSession: ctx.sessionManager.getSessionFile(),
   setup: async sm => {
    try {
     const targetId = sm.getLeafId() ?? "";
     const id = sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, handoff.content, true, {
      anchor: { name: handoff.name, summary: handoff.summary, targetId },
      handoff: { fromSessionId: sources.lineage.sessionId, branchHeadId: sources.lineage.branchHeadId, sources: names },
     });
     sm.appendLabelChange(id, handoff.name);
    } catch (error) {
     unwritten = error;
    }
   },
   withSession: async next => {
    notifyUser(next, unwritten
     ? "Handoff opened a session but could not finish writing the handoff: " + errorDetail(unwritten)
     : `Handoff opened a new session (${handoff.content.length} chars: ${names.join(", ")}).`, unwritten ? "error" : "info");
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
  const command = options.state ? "/smart-compact" : "/smart-session";
  notifyUser(ctx, `Nothing to hand off yet. Mark this point with ${command} context or add a note: ${command} handoff -- <note>`, "warning");
  return;
 }
 if (!options.dryRun) await openHandoff(ctx, prepared);
 else if (ctx.mode === "tui") await showHandoffPanel(ctx, { preview: prepared });
 else notifyUser(ctx, handoffHeader(prepared) + "\n\n" + prepared.handoff.content, "info");
}
