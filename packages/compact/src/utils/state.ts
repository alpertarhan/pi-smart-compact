/**
 * Build structured machine-readable compaction state.
 * Produced alongside the human-readable Markdown summary.
 * Supports cross-compaction tracking and delta computation.
 */

import fs from "node:fs";
import path from "node:path";
import type {
 StructuredExtraction,
 OpenLoop,
 CompactionState,
 ExplorationReport,
 LoopOverride,
 ContinuityOverride,
 ContinuityScope,
 LlmMessage,
 GoalEvidence,
} from "../../../shared/src/types.ts";
import {
 VERSION,
 SEVEN_DAYS_MS,
 STATE_SNAPSHOT_MAX_FILES,
 TRUNC,
 ID_PREFIX,
 MAX_STATE_OPEN_LOOPS,
} from "../../../shared/src/constants.ts";
import { inferSessionType } from "./helpers.ts";
import { normalizeFactKey } from "../../../shared/src/utils/text.ts";
import {
 HISTORY_SUMMARY_RE,
 isCompactionStatusText,
 isProgressCheck,
 isNonLiveConstraintText,
 isInjectedMessage,
 isTransientToolDiagnostic,
 latestRawAssertions,
 extractText,
 collapseDecisionsByQuestion,
 type RawGoalEvidence,
} from "./extraction.ts";
import { releasesConstraint, supersedesConstraint } from "../phases/verify.ts";
import { errorDetail, recordIssue } from "../../../shared/src/utils/issues.ts";
import * as log from "../../../shared/src/utils/logger.ts";
import {
 compactionStateFile,
 scopedCompactionStateFile,
} from "../../../shared/src/infra/paths.ts";
import { writeJsonSync, readJsonSync } from "../../../shared/src/infra/fs.ts";
import {
 parseSummary,
 findSection,
 upsertSection,
 renderSummary,
 appendToSection,
 summaryEvidenceLine,
 PRIOR_GOAL_LABEL,
 LATEST_DIRECTION_LABEL,
 CARRIED_GOAL_LABEL,
} from "../domain/summary-parse.ts";
import { buildPathNeedles } from "./file-needles.ts";

function getStatePath(projectId: string, state?: CompactionState): string {
 if (!state?.scope) return compactionStateFile(projectId);
 if (!state.scope.branchHeadId)
  throw new Error("Scoped compaction state requires branchHeadId");
 return scopedCompactionStateFile(
  projectId,
  state.scope.sessionId,
  state.scope.branchHeadId,
 );
}

export function sanitizeCompactionStateEvidence(
 state: CompactionState,
): CompactionState {
 const isNoise = (text: string) =>
  isTransientToolDiagnostic(text.replace(/^Unresolved error:\s*/i, ""));
 const goal =
  state.goal && !isCompactionStatusText(state.goal) && !isProgressCheck(state.goal) ? state.goal : null;
 const decisions = state.decisions.filter(
  (item) => item.type !== "implicit" || !HISTORY_SUMMARY_RE.test(item.summary),
 );
 const constraints = state.constraints.filter(
  (item) => !isNonLiveConstraintText(item.text),
 );
 const unresolvedErrors = state.unresolvedErrors.filter(
  (item) => !isNoise(item.message),
 );
 const resolvedErrors = state.resolvedErrors.filter(
  (item) => !isNoise(item.message),
 );
 const openLoops = state.openLoops.filter((item) => {
  if (isNoise(item.summary)) return false;
  if ((item.type !== "blocked" && item.type !== "follow-up") || !isProgressCheck(item.summary)) return true;
  return state.loopOverrides?.some(o => o.pinned && o.summaryKey === normalizeFactKey(item.summary));
 });
 const criticalContext = state.criticalContext.filter(
  (item) => !isNoise(item),
 );
 if (
  goal === state.goal &&
  decisions.length === state.decisions.length &&
  constraints.length === state.constraints.length &&
  unresolvedErrors.length === state.unresolvedErrors.length &&
  resolvedErrors.length === state.resolvedErrors.length &&
  openLoops.length === state.openLoops.length &&
  criticalContext.length === state.criticalContext.length
 )
  return state;
 return {
  ...state,
  goal,
  ...(state.goal && !goal ? { goalKey: undefined } : {}),
  decisions,
  constraints,
  unresolvedErrors,
  resolvedErrors,
  openLoops,
  criticalContext,
 };
}

/**
 * The one expiry clock for loader and sweep: a present updatedAt decides (a
 * non-number gives NaN, so the state is kept); only a missing one uses mtime.
 */
function isExpiredState(
 updatedAt: unknown,
 mtimeMs: () => number,
 now = Date.now(),
): boolean {
 return now - ((updatedAt || mtimeMs()) as number) > SEVEN_DAYS_MS;
}

const STATE_ARRAY_FIELDS = [
 "constraints", "decisions", "unresolvedErrors", "resolvedErrors", "openLoops",
 "criticalContext", "modifiedFiles", "readFiles", "deletedFiles", "topics", "nextActions",
] as const;

function freshState(
 fp: string,
 data: CompactionState | null,
 readOnly = false,
): CompactionState | null {
 if (!data) return null;
 const mtimeMs = () => {
  try {
   return fs.statSync(fp).mtimeMs;
  } catch (e) {
   log.debug("statSync failed for state file", e);
   return 0;
  }
 };
 if (isExpiredState(data.updatedAt, mtimeMs)) {
  if (readOnly) return null;
  try {
   fs.unlinkSync(fp);
  } catch (error) {
   log.debug("stale state cleanup failed", error);
  }
  return null;
 }
 // The merge and sanitize steps dereference these; a damaged file is no state.
 if (!STATE_ARRAY_FIELDS.every((key) => Array.isArray(data[key]))) return null;
 if (data.goal != null && typeof data.goal !== "string") return null;
 for (const key of ["loopOverrides", "factOverrides"] as const) {
  if (data[key] !== undefined && !Array.isArray(data[key])) return null;
 }
 return sanitizeCompactionStateEvidence(data);
}

function pruneScopedStateSnapshots(target: string): void {
 try {
  const dir = path.dirname(target);
  const snapshots = fs
   .readdirSync(dir, { withFileTypes: true })
   .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
   .map((entry) => {
    const file = path.join(dir, entry.name);
    return { file, mtimeMs: fs.statSync(file).mtimeMs };
   })
   .filter((entry) => entry.file !== target)
   .sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file));
  for (const snapshot of snapshots.slice(
   Math.max(0, STATE_SNAPSHOT_MAX_FILES - 1),
  )) {
   try {
    fs.unlinkSync(snapshot.file);
   } catch (error) {
    log.debug("state snapshot cleanup failed", error);
   }
  }
 } catch (error) {
  log.debug("state snapshot retention failed", error);
 }
}

const STATE_SWEEP_GRACE_MS = 60_000;
let stateSweepScheduled = false;

/** Test seam: lets a test observe the once-per-process schedule again. */
export function resetStateSweepForTests(): void {
 stateSweepScheduled = false;
}

/**
 * Age-sweep the state store: expired snapshots (same clock as freshState),
 * stale temp files, then empty session and project dirs. Entries younger than
 * the grace period are left alone so a concurrent save is never raced.
 */
export function sweepStateStore(keep?: string): void {
 const now = Date.now();
 const grace = (mtimeMs: number) => now - mtimeMs > STATE_SWEEP_GRACE_MS;
 const each = (
  dir: string,
  fn: (full: string, entry: fs.Dirent) => void,
 ): void => {
  let entries: fs.Dirent[];
  try {
   entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
   log.debug("state sweep readdir failed", error);
   return;
  }
  for (const entry of entries) {
   try {
    fn(path.join(dir, entry.name), entry);
   } catch (error) {
    log.debug("state sweep entry failed", error);
   }
  }
 };
 const sweepFile = (file: string, entry: fs.Dirent): void => {
  if (!entry.isFile() || file === keep) return;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || !grace(stat.mtimeMs)) return;
  if (entry.name.includes(".json.tmp.")) {
   fs.unlinkSync(file);
   return;
  }
  if (!entry.name.endsWith(".json")) return;
  const updatedAt = readJsonSync<{ updatedAt?: unknown }>(file)?.updatedAt;
  if (!isExpiredState(updatedAt, () => stat.mtimeMs, now)) return;
  // A save may have renamed fresh content onto the path since we read it.
  if (fs.lstatSync(file).mtimeMs !== stat.mtimeMs) return;
  fs.unlinkSync(file);
 };
 const sweepDir = (
  dir: string,
  entry: fs.Dirent,
  children: (full: string, child: fs.Dirent) => void,
 ): void => {
  if (!entry.isDirectory()) return;
  // Read before descending: removing children bumps the dir's own mtime.
  const stat = fs.lstatSync(dir);
  each(dir, children);
  if (stat.isDirectory() && grace(stat.mtimeMs)) {
   try {
    fs.rmdirSync(dir);
   } catch {
    // Not empty or already gone.
   }
  }
 };
 each(path.dirname(compactionStateFile("_")), (project, entry) => {
  if (entry.isFile()) return sweepFile(project, entry);
  sweepDir(project, entry, (session, sessionEntry) =>
   sweepDir(session, sessionEntry, sweepFile),
  );
 });
}

function scheduleStateSweep(keep: string): void {
 if (stateSweepScheduled) return;
 stateSweepScheduled = true;
 setTimeout(() => {
  try {
   sweepStateStore(keep);
  } catch (error) {
   log.debug("state sweep failed", error);
  }
 });
}

/**
 * Persist compaction state for cross-compaction tracking.
 *
 * Atomic temp+rename writes via writeJsonSync ensure that a crash mid-save
 * leaves the previous valid state file untouched instead of a truncated JSON
 * blob that would crash the next loadCompactionState parse.
 */
export function saveCompactionState(
 projectId: string,
 state: CompactionState,
): boolean {
 try {
  const target = getStatePath(projectId, state);
  writeJsonSync(target, sanitizeCompactionStateEvidence(state), true);
  if (state.scope) pruneScopedStateSnapshots(target);
  scheduleStateSweep(target);
  return true;
 } catch (error) {
  recordIssue({ key: "state.save", message: "Continuity state could not be saved (" + errorDetail(error) + ").", error });
  return false;
 }
}

/**
 * The sidecar the block engine writes (5.3): no state, only the loop overrides,
 * in a padded shape under scope schema 3. rc.1 and 10.9.0 skip it by the schema
 * check instead of failing on a missing array; reading it back is the switch.
 */
export function paddedOverrideState(
 scope: ContinuityScope,
 loopOverrides: LoopOverride[],
 extraction?: Parameters<typeof inferSessionType>[0],
): CompactionState {
	return {
		...Object.fromEntries(STATE_ARRAY_FIELDS.map((key) => [key, []])),
		goal: null,
		loopOverrides,
		updatedAt: Date.now(),
		sessionType: extraction ? inferSessionType(extraction, null) : "discussion",
		compactionVersion: VERSION,
		scope: { ...scope, schemaVersion: 3 },
	} as CompactionState;
}

/**
 * Carry overrides saved at the same branch head after `state` was built (the
 * open-loop manager writes them directly) into `state`; the newer snapshot wins
 * per key. Synchronous, so no write can interleave between this and the save.
 */
export function carryNewerOverrides(
 projectId: string,
 state: CompactionState,
): CompactionState {
 const scope = state.scope;
 if (!scope?.branchHeadId) return state;
 const saved = loadOverrideSnapshot({ projectId, sessionId: scope.sessionId }, [scope.branchHeadId]);
 if (
  saved?.scope?.branchHeadId !== scope.branchHeadId ||
  !((saved.updatedAt ?? 0) > (state.updatedAt ?? 0))
 )
  return state;
 const loopOverrides = mergeBy(
  saved.loopOverrides ?? [],
  state.loopOverrides ?? [],
  (item) => item.summaryKey,
  100,
 );
 if (scope.schemaVersion === 3) return { ...state, loopOverrides };
 const factOverrides = mergeBy(
  saved.factOverrides ?? [],
  state.factOverrides ?? [],
  (item) => item.kind + ":" + item.summaryKey,
  50,
 );
 const active = applyContinuityOverrides(state, factOverrides);
 return {
  ...active,
  openLoops: applyLoopOverrides(active.openLoops, loopOverrides),
  ...(loopOverrides.length ? { loopOverrides } : {}),
  ...(factOverrides.length ? { factOverrides } : {}),
 };
}

/**
 * Load previous compaction state for delta computation.
 */
export function loadCompactionState(projectId: string): CompactionState | null {
 const fp = getStatePath(projectId);
 return freshState(fp, readJsonSync<CompactionState>(fp));
}

export function loadScopedCompactionState(
 scope: Pick<ContinuityScope, "projectId" | "sessionId"> &
  Partial<Pick<ContinuityScope, "branchHeadId">>,
 branchEntryIds: readonly string[] = [],
 options: { readOnly?: boolean } = {},
): CompactionState | null {
 const valid = (
  state: CompactionState | null,
  branchHeadId?: string,
 ): state is CompactionState & {
  scope: ContinuityScope & { branchHeadId: string };
 } =>
  Boolean(
   state?.scope?.schemaVersion === 2 &&
   state.scope.projectId === scope.projectId &&
   state.scope.sessionId === scope.sessionId &&
   typeof state.scope.branchHeadId === "string" &&
   (!branchHeadId || state.scope.branchHeadId === branchHeadId),
  );

 for (const { fp, branchHeadId } of snapshotsNewestFirst(scope, branchEntryIds)) {
  const state = freshState(fp, readJsonSync<CompactionState>(fp), options.readOnly);
  if (valid(state, branchHeadId)) return state;
 }

 return null;
}

type SnapshotScope = Pick<ContinuityScope, "projectId" | "sessionId"> &
 Partial<Pick<ContinuityScope, "branchHeadId">>;

/** The snapshot files that exist on the ancestry, newest first: one directory listing, then a name check. */
function snapshotsNewestFirst(
 scope: SnapshotScope,
 branchEntryIds: readonly string[],
): Array<{ fp: string; branchHeadId: string }> {
 let availableSnapshots = new Set<string>();
 try {
  const probe = scopedCompactionStateFile(
   scope.projectId,
   scope.sessionId,
   "__snapshot__",
  );
  availableSnapshots = new Set(
   fs
    .readdirSync(path.dirname(probe), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name),
  );
 } catch {
  // No branch snapshot directory yet.
 }
 const ancestry = Array.from(
  new Set([
   ...branchEntryIds,
   ...(scope.branchHeadId ? [scope.branchHeadId] : []),
  ]),
 ).reverse();
 return ancestry.flatMap((branchHeadId) => {
  const fp = scopedCompactionStateFile(
   scope.projectId,
   scope.sessionId,
   branchHeadId,
  );
  return availableSnapshots.has(path.basename(fp)) ? [{ fp, branchHeadId }] : [];
 });
}

/**
 * The loop overrides of the newest snapshot on the ancestry, whatever its schema: a schema-2
 * state keeps them beside its arrays, and the block engine's schema-3 sidecar (5.3) holds only
 * them. State readers keep loadScopedCompactionState, which skips schema 3 as rc.1 and 10.9.0 do.
 */
export function loadScopedLoopOverrides(
 scope: SnapshotScope,
 branchEntryIds: readonly string[] = [],
): LoopOverride[] | null {
 const state = loadOverrideSnapshot(scope, branchEntryIds);
 return state ? state.loopOverrides ?? [] : null;
}

function loadOverrideSnapshot(scope: SnapshotScope, branchEntryIds: readonly string[]): CompactionState | null {
 for (const { fp, branchHeadId } of snapshotsNewestFirst(scope, branchEntryIds)) {
  const state = freshState(fp, readJsonSync<CompactionState>(fp), true);
  if (!isCompactionStateRecord(state)) continue;
  const owner = state.scope;
  if (
   owner &&
   (owner.schemaVersion === 2 || owner.schemaVersion === 3) &&
   owner.projectId === scope.projectId &&
   owner.sessionId === scope.sessionId &&
   owner.branchHeadId === branchHeadId
  )
   return state;
 }

 return null;
}

export function loadPinnedIssueIds(scope: ContinuityScope, previousState: CompactionState | null): Set<string> {
 // shortcut: newer schema-2 pins win across engine switches until the state reader handles schema 3.
 const overrides = loadScopedLoopOverrides(scope, scope.branchAncestryIds) ?? previousState?.loopOverrides ?? [];
 return new Set(overrides.filter(override => override.pinned).map(override => override.id));
}

export function applyLoopOverrides(
 loops: OpenLoop[],
 overrides: LoopOverride[],
): OpenLoop[] {
 // Loop ids are positional (`loop-1`, `loop-2`) and regenerated every run;
 // normalized summary identity is the only stable cross-compaction key.
 const bySummary = new Map(
  overrides.map((override) => [override.summaryKey, override]),
 );
 return loops
  .map((loop) => {
   const override = bySummary.get(normalizeFactKey(loop.summary));
   return override
    ? {
     ...loop,
     ...(override.status ? { status: override.status } : {}),
     ...(override.priority ? { priority: override.priority } : {}),
    }
    : loop;
  })
  .sort((a, b) => {
   const aOverride = bySummary.get(normalizeFactKey(a.summary));
   const bOverride = bySummary.get(normalizeFactKey(b.summary));
   return (
    Number(Boolean(bOverride?.pinned)) - Number(Boolean(aOverride?.pinned))
   );
  });
}

/**
 * Save loop overrides onto the freshest state of this branch: a screen can stay open for minutes
 * and a compaction may have committed meanwhile. `fallback` is used when no state can be reloaded.
 */
export function saveLoopOverrides(
 scope: { projectId: string; sessionId: string },
 ancestry: readonly string[],
 fallback: CompactionState,
 overrides: LoopOverride[],
): boolean {
 const { projectId, sessionId } = scope;
 const current = loadScopedCompactionState({ projectId, sessionId }, ancestry) ?? fallback;
 current.loopOverrides = overrides;
 current.openLoops = applyLoopOverrides(current.openLoops, overrides);
 const branchHeadId = ancestry.at(-1);
 if (branchHeadId) {
  current.scope = {
   ...current.scope,
   schemaVersion: 2,
   projectId,
   sessionId,
   branchHeadId,
   branchAncestryIds: ancestry.slice(-100),
  };
 }
 current.updatedAt = Date.now();
 return saveCompactionState(projectId, current);
}

/** The normalized goal identity of a state: its stored key, else the key of its goal text. */
function goalKeyOf(state: Pick<CompactionState, "goalKey" | "goal">): string {
 return state.goalKey ?? (state.goal ? normalizeFactKey(state.goal) : "");
}

export function upsertLoopOverride(
 overrides: LoopOverride[],
 loop: OpenLoop,
 patch: Partial<Omit<LoopOverride, "id" | "summaryKey">>,
): LoopOverride[] {
 const summaryKey = normalizeFactKey(loop.summary);
 const index = overrides.findIndex(
  (override) => override.summaryKey === summaryKey,
 );
 const next: LoopOverride = {
  ...(index >= 0 ? overrides[index] : { id: loop.id, summaryKey }),
  ...patch,
  id: loop.id,
  summaryKey,
 };
 return index < 0 ? [...overrides, next] : overrides.with(index, next);
}

export function upsertContinuityOverride(
 overrides: ContinuityOverride[],
 kind: ContinuityOverride["kind"],
 text: string,
 patch: Pick<ContinuityOverride, "status"> &
  Partial<Pick<ContinuityOverride, "replacement">>,
): ContinuityOverride[] {
 const summaryKey = normalizeFactKey(text);
 const index = overrides.findIndex(
  (item) => item.kind === kind && item.summaryKey === summaryKey,
 );
 const next: ContinuityOverride = {
  ...(index >= 0
   ? overrides[index]
   : { id: kind + "-override-" + (overrides.length + 1), kind, summaryKey }),
  ...patch,
  kind,
  summaryKey,
  updatedAt: Date.now(),
 };
 return index < 0 ? [...overrides, next] : overrides.with(index, next);
}

/**
 * Retire constraints the conversation has since released.
 *
 * A rule stated once ("don't push yet") and released later ("push it now")
 * used to live forever: continuity merges it into every later state, and the
 * gate then reads the factually correct summary as a contradiction (-20, an
 * unpatchable gap) on every run. The newer user message is the better evidence,
 * so it supersedes the constraint instead of losing to it — the released rule
 * is kept as critical context, not as a rule the summary must still satisfy.
 *
 * Only *later* user messages count, and only an explicit polarity flip on the
 * same concepts (the same check the gate uses) — a restatement does not retire.
 * A newer required rule the gate reads as contradicting an older one retires it
 * too: the gate can never accept both.
 */
export function retireSupersededConstraints(
 constraints: ReadonlyArray<{ text: string; index?: number; confidence?: number }>,
 msgs: LlmMessage[],
 overrides: ContinuityOverride[],
): ContinuityOverride[] {
 if (!constraints.length) return overrides;
 const userTexts: Array<{ index: number; text: string }> = [];
 for (let i = 0; i < msgs.length; i++) {
  if (msgs[i]?.role !== "user") continue;
  const text = extractText(msgs[i].content).trim();
  if (text.length < 4 || text.startsWith("/")) continue;
  // A peer request or injected rule set is not the user releasing their rule.
  if (isNonLiveConstraintText(text) || isInjectedMessage(msgs[i], text)) continue;
  userTexts.push({ index: i, text: text.slice(0, TRUNC.MESSAGE) });
 }
 // Callers pass the union of current extraction and previous-state copies;
 // their origin/index fields are copies too (cache merges graft origin onto
 // summary copies). Freshness is proven only by raw human typing in the
 // current window: the latest such message is the rule's effective position.
 const rawAssertionOf = latestRawAssertions(
  msgs,
  constraints.map((item) => item.text),
 );
 // A genuinely newer typing — the raw message's timestamp is after the
 // override decision — revives a rule an older override retired. A raw
 // occurrence without a timestamp cannot prove it is newer than the
 // decision, so the override stands; a later release re-creates it anyway.
 const revives = (item: ContinuityOverride): boolean => {
  if (item.kind !== "constraint" || item.status === "active") return false;
  const raw = rawAssertionOf(item.summaryKey);
  return raw?.timestamp !== undefined && raw.timestamp > item.updatedAt;
 };
 const cleared = overrides.filter((item) => !revives(item));
 let next = cleared.length === overrides.length ? overrides : cleared;
 // The gate's evidence threshold: only rules it requires can block it.
 const required = (item: { confidence?: number }) => (item.confidence ?? 1) >= 0.8;
 for (const [position, constraint] of constraints.entries()) {
  // A rule raw-typed in this window stands at its latest typing; without
  // one, a state-carried constraint has no index and every current message
  // is newer, while a carried copy sits at its summary boundary.
  const from =
   rawAssertionOf(constraint.text)?.index ?? constraint.index ?? -1;
  const release =
   userTexts.find(
    (msg) =>
     msg.index > from && releasesConstraint(constraint.text, msg.text),
   )?.text ??
   (required(constraint)
    ? constraints.find(
     (other, otherPosition) =>
      other.index !== undefined &&
      (other.index > from || (other.index === from && otherPosition > position)) &&
      required(other) &&
      supersedesConstraint(constraint.text, other.text),
    )?.text
    : undefined);
  if (!release) continue;
  next = upsertContinuityOverride(next, "constraint", constraint.text, {
   status: "superseded",
   replacement: release.slice(0, TRUNC.CONSTRAINT_TEXT),
  });
 }
 return next;
}

function applyContinuityOverrides(
 state: CompactionState,
 overrides: ContinuityOverride[],
): CompactionState {
 const inactive = new Set(
  overrides
   .filter((item) => item.status !== "active")
   .map((item) => item.kind + ":" + item.summaryKey),
 );
 const replacements = overrides
  .filter((item) => item.status === "superseded" && item.replacement)
  .map((item) => "Superseded " + item.kind + ": " + item.replacement);
 const cleanState = sanitizeCompactionStateEvidence(state);
 return {
  ...cleanState,
  decisions: cleanState.decisions.filter(
   (item) => !inactive.has("decision:" + normalizeFactKey(item.summary)),
  ),
  constraints: cleanState.constraints.filter(
   (item) => !inactive.has("constraint:" + normalizeFactKey(item.text)),
  ),
  unresolvedErrors: cleanState.unresolvedErrors.filter(
   (item) => !inactive.has("error:" + normalizeFactKey(item.message)),
  ),
  openLoops: cleanState.openLoops.filter(
   (item) => !inactive.has("loop:" + normalizeFactKey(item.summary)),
  ),
  criticalContext: mergeBy(
   replacements,
   cleanState.criticalContext,
   normalizeFactKey,
   20,
  ),
  factOverrides: overrides,
 };
}

export function buildCompactionState(
 extraction: StructuredExtraction,
 openLoops: OpenLoop[],
 report: ExplorationReport | null,
 nextActions: string[],
 criticalContext: string[],
 loopOverrides: LoopOverride[] = [],
): CompactionState {
 let decisionId = 0;
 let constraintId = 0;
 let errorId = 0;

 // Precompute path-suffix needles once (drops generic basenames like index.ts
 // so an error about lib/index.ts doesn't attach to src/index.ts). Same helper
 // extractOpenLoops uses, keeping error→file attribution consistent pipeline-wide.
 const fileNeedles = extraction.modifiedFiles.map((f) => ({
  path: f.path,
  needles: buildPathNeedles(f.path),
 }));

 return {
  goal: extraction.mainGoal,
  goalKey: extraction.mainGoal
   ? normalizeFactKey(extraction.mainGoal)
   : undefined,
  decisions: extraction.decisions.map((d) => ({
   id: ID_PREFIX.DECISION + ++decisionId,
   summary: d.summary.slice(0, TRUNC.DECISION_SUMMARY),
   ...(d.userResponse
    ? { userResponse: d.userResponse.slice(0, TRUNC.USER_RESPONSE) }
    : {}),
   type: d.type,
  })),
  constraints: extraction.constraints.map((c) => ({
   id: "constraint-" + ++constraintId,
   text: c.text.slice(0, TRUNC.CONSTRAINT_TEXT),
   category: c.category,
   confidence: c.confidence,
   ...(c.origin ? { origin: c.origin } : {}),
  })),
  modifiedFiles: extraction.modifiedFiles.map((f) => f.path),
  readFiles: extraction.readFiles,
  deletedFiles: extraction.deletedFiles,
  unresolvedErrors: extraction.errors
   .filter((e) => !e.resolved)
   .map((e) => {
    const msgLower = e.message.toLowerCase();
    const match = fileNeedles.find(({ needles }) =>
     needles.some((n) => msgLower.includes(n)),
    );
    return {
     id: ID_PREFIX.ERROR + ++errorId,
     message: e.message.slice(0, TRUNC.MESSAGE),
     tool: e.tool,
     files: match ? [match.path] : [],
    };
   }),
  resolvedErrors: extraction.errors
   .filter((e) => e.resolved)
   .map((e) => ({
    id: ID_PREFIX.ERROR + ++errorId,
    message: e.message.slice(0, TRUNC.MESSAGE),
    tool: e.tool,
   })),
  openLoops,
  ...(loopOverrides.length ? { loopOverrides } : {}),
  topics: extraction.topics.map((t, i) => ({
   title: t.primaryFile
    ? t.primaryFile.split("/").pop() + " (" + t.type + ")"
    : "Topic " + (i + 1),
   type: t.type,
   priority: t.errorDensity > 2 ? "high" : "normal",
  })),
  nextActions,
  criticalContext,
  sessionType: inferSessionType(extraction, report),
  compactionVersion: VERSION,
  updatedAt: Date.now(),
 };
}

function mergeBy<T>(
 current: T[],
 previous: T[],
 key: (item: T) => string,
 limit: number,
): T[] {
 const seen = new Set<string>();
 return [...current, ...previous]
  .filter((item) => {
   const normalized = key(item);
   if (!normalized || seen.has(normalized)) return false;
   seen.add(normalized);
   return true;
  })
  .slice(0, limit);
}

const LOOP_PRIORITY: Record<OpenLoop["priority"], number> = {
 critical: 0,
 high: 1,
 normal: 2,
 low: 3,
};

/** Active work must consume the bounded loop budget before resolved history. */
function mergeOpenLoops(current: OpenLoop[], previous: OpenLoop[]): OpenLoop[] {
 return mergeBy(
  current,
  previous,
  (item) => normalizeFactKey(item.summary),
  Number.MAX_SAFE_INTEGER,
 )
  .map((item, order) => ({ item, order }))
  .sort(
   (a, b) =>
    Number(a.item.status === "resolved") -
    Number(b.item.status === "resolved") ||
    LOOP_PRIORITY[a.item.priority] - LOOP_PRIORITY[b.item.priority] ||
    a.order - b.order,
  )
  .slice(0, MAX_STATE_OPEN_LOOPS)
  .map(({ item }, index) => ({
   ...item,
   id: ID_PREFIX.OPEN_LOOP + (index + 1),
  }));
}

/**
 * The continuity the post-state gate verifies against, computed before any
 * summary exists. The state step merges the previous snapshot with the
 * current extraction and bounds every collection, so a fact the previous
 * snapshot carried can fall off a bound (constraints are capped at 30) or be
 * retired by an override. Synthesis, the deterministic floor and the
 * post-synthesis gate verify against this preview so a summary is built from,
 * and held to, the same required evidence the final gate demands; a line that
 * was required at one gate and merely present at the next is exactly what the
 * contradiction scan reads as summary-authored text. Loops, next actions and
 * critical context come from the summary itself and are not required
 * evidence, so they are left empty here; `deletedFiles` keeps the merge's
 * view (the state step additionally drops paths that exist on disk, which can
 * only remove a requirement).
 */
export function previewMergedContinuity(
 extraction: StructuredExtraction,
 previous: CompactionState | null,
 factOverrides: readonly ContinuityOverride[],
): CompactionState {
 const current = buildCompactionState(
  extraction, [], null, [], [], previous?.loopOverrides ?? [],
 );
 current.factOverrides = factOverrides.length
  ? [...factOverrides]
  : (previous?.factOverrides ?? []);
 return mergeCompactionStates(previous, current);
}

/**
 * Conservative cross-compaction merge: neither absence nor free-form goal text
 * is evidence that a decision, constraint, error, or loop was resolved.
 * Current facts win, old unresolved facts remain, and every collection is
 * bounded so continuity cannot grow without limit. Goal shifts are recorded as
 * context; only positive resolution evidence or an explicit override retires a fact.
 */
export function mergeCompactionStates(
 previous: CompactionState | null,
 current: CompactionState,
): CompactionState {
 if (!previous) {
  const active = applyContinuityOverrides(
   current,
   current.factOverrides ?? [],
  );
  return {
   ...active,
   // Same active-answer contract as the merged branch: a first compaction
   // of a window that re-asked a question carries one answer, not both.
   decisions: collapseDecisionsByQuestion(active.decisions).map(
    (item, index) => ({ ...item, id: ID_PREFIX.DECISION + (index + 1) }),
   ),
   openLoops: mergeOpenLoops(active.openLoops, []),
  };
 }
 const factOverrides = mergeBy(
  current.factOverrides ?? [],
  previous.factOverrides ?? [],
  (item) => item.kind + ":" + item.summaryKey,
  50,
 );
 const activeCurrent = applyContinuityOverrides(current, factOverrides);
 const activePrevious = applyContinuityOverrides(previous, factOverrides);
 const currentPresent = new Set(
  [...activeCurrent.modifiedFiles, ...activeCurrent.readFiles].map(
   normalizeFactKey,
  ),
 );
 const currentDeleted = new Set(
  activeCurrent.deletedFiles.map(normalizeFactKey),
 );
 const resolvedKeys = new Set(
  activeCurrent.resolvedErrors.map((error) =>
   normalizeFactKey(error.message),
  ),
 );
 // A bugfix loop dies with its error: when the error text now shows up in
 // resolvedErrors, the loop recorded from it is resolved too. Loop summaries
 // are truncated error messages, so a resolved key that *starts with* the
 // loop's normalized summary also retires it (full message ⊃ truncated slice).
 // Without this, a loop outlives its error forever and verify re-injects it
 // into every summary ("no unresolved errors" + zombie loop = contradiction).
 const isResolvedLoop = (loop: OpenLoop): boolean => {
  if (loop.type !== "bugfix" || loop.status !== "open") return false;
  const summaryKey = normalizeFactKey(loop.summary);
  if (summaryKey.length < 16) return false; // too short to prefix-match safely
  for (const key of resolvedKeys) {
   if (
    key === summaryKey ||
    (key.length > summaryKey.length && key.startsWith(summaryKey))
   )
    return true;
  }
  return false;
 };
 // Decisions: one authoritative record per question across BOTH windows.
 // Chronological collapse (previous is older) selects the latest ANSWERED
 // record wholesale — its answer AND its provenance (type, index) — so an
 // answered explicit record is never re-typed by a later answer-less
 // re-ask, and an answer is never grafted onto unrelated metadata. Display
 // keeps the current-first bounded ordering afterwards.
 const collapsedCurrent = collapseDecisionsByQuestion(activeCurrent.decisions);
 const collapsedPrevious = collapseDecisionsByQuestion(
  activePrevious.decisions,
 );
 const authoritative = collapseDecisionsByQuestion([
  ...collapsedPrevious,
  ...collapsedCurrent,
 ]);
 const currentKeys = new Set(
  collapsedCurrent.map((item) => normalizeFactKey(item.summary)),
 );
 const decisions = [
  ...authoritative.filter((item) =>
   currentKeys.has(normalizeFactKey(item.summary)),
  ),
  ...authoritative.filter(
   (item) => !currentKeys.has(normalizeFactKey(item.summary)),
  ),
 ]
  .slice(0, 30)
  .map((item, index) => ({ ...item, id: ID_PREFIX.DECISION + (index + 1) }));
 // An equal current record is often only the summary's copy of a rule the
 // user typed in an earlier window (or the earlier copy in the same run's
 // cache merge); current-first ordering must not downgrade that proof, no
 // matter which side of the merge holds the human-origin record.
 const humanConstraintKeys = new Set(
  [...activeCurrent.constraints, ...activePrevious.constraints]
   .filter((item) => item.origin === "human")
   .map((item) => normalizeFactKey(item.text)),
 );
 const constraints = mergeBy(
  activeCurrent.constraints,
  activePrevious.constraints,
  (item) => normalizeFactKey(item.text),
  30,
 ).map((item, index) => ({
  ...item,
  ...(item.origin !== "human" &&
   humanConstraintKeys.has(normalizeFactKey(item.text))
   ? { origin: "human" as const }
   : {}),
  id: "constraint-" + (index + 1),
 }));
 const unresolvedErrors = mergeBy(
  activeCurrent.unresolvedErrors,
  activePrevious.unresolvedErrors.filter(
   (error) => !resolvedKeys.has(normalizeFactKey(error.message)),
  ),
  (item) => normalizeFactKey(item.message),
  15,
 ).map((item, index) => ({ ...item, id: ID_PREFIX.ERROR + (index + 1) }));
 const openLoops = mergeOpenLoops(
  activeCurrent.openLoops,
  activePrevious.openLoops.map((loop) =>
   isResolvedLoop(loop) ? { ...loop, status: "resolved" } : loop,
  ),
 );
 const currentGoalKey = goalKeyOf(activeCurrent);
 const previousGoalKey = goalKeyOf(activePrevious);
 // "Previous goal:" lines are transient breadcrumbs, not durable facts: strip
 // stale ones from the previous context so at most the LATEST one survives
 // (a plain mergeBy would accumulate up to 20 stale goals and starve real
 // critical context). ponytail: goal identity is still "last user message";
 // if drift matters later, extraction needs a real goal tracker.
 const PREV_GOAL_PREFIX = "Previous goal: ";
 const durablePreviousContext = activePrevious.criticalContext.filter(
  (line) => !line.startsWith(PREV_GOAL_PREFIX),
 );
 const oldGoal =
  activePrevious.goal?.trim() &&
  previousGoalKey &&
  currentGoalKey &&
  previousGoalKey !== currentGoalKey &&
  normalizeFactKey(activePrevious.goal ?? "") !==
   normalizeFactKey(activeCurrent.goal ?? "")
   ? [PREV_GOAL_PREFIX + activePrevious.goal]
   : [];
 return applyContinuityOverrides(
  {
   ...activeCurrent,
   goal: activeCurrent.goal ?? activePrevious.goal,
   goalKey: activeCurrent.goal
    ? currentGoalKey || undefined
    : (activePrevious.goalKey ?? previousGoalKey) || undefined,
   decisions,
   constraints,
   modifiedFiles: mergeBy(
    activeCurrent.modifiedFiles,
    activePrevious.modifiedFiles.filter(
     (file) => !currentDeleted.has(normalizeFactKey(file)),
    ),
    normalizeFactKey,
    100,
   ),
   readFiles: mergeBy(
    activeCurrent.readFiles,
    activePrevious.readFiles.filter(
     (file) => !currentDeleted.has(normalizeFactKey(file)),
    ),
    normalizeFactKey,
    100,
   ),
   deletedFiles: mergeBy(
    activeCurrent.deletedFiles,
    activePrevious.deletedFiles.filter(
     (file) => !currentPresent.has(normalizeFactKey(file)),
    ),
    normalizeFactKey,
    50,
   ),
   unresolvedErrors,
   resolvedErrors: mergeBy(
    activeCurrent.resolvedErrors,
    activePrevious.resolvedErrors,
    (item) => normalizeFactKey(item.message),
    20,
   ),
   openLoops,
   loopOverrides: mergeBy(
    activeCurrent.loopOverrides ?? [],
    activePrevious.loopOverrides ?? [],
    (item) => item.summaryKey,
    50,
   ),
   factOverrides,
   topics: mergeBy(
    activeCurrent.topics,
    activePrevious.topics,
    (item) => normalizeFactKey(item.title),
    30,
   ),
   nextActions: mergeBy(
    activeCurrent.nextActions,
    activePrevious.nextActions,
    normalizeFactKey,
    15,
   ),
   criticalContext: mergeBy(
    [...oldGoal, ...activeCurrent.criticalContext],
    durablePreviousContext,
    normalizeFactKey,
    20,
   ),
   updatedAt: Date.now(),
  },
  factOverrides,
 );
}

/** Host-compaction-entry state guard (same shape contract as the handoff
 * reader; a foreign or hand-edited record is rejected, never trusted). */
export function isCompactionStateRecord(value: unknown): value is CompactionState {
 return (
 typeof value === "object" &&
 value !== null &&
 ((value as CompactionState).goal === null || typeof (value as CompactionState).goal === "string") &&
 Array.isArray((value as CompactionState).constraints) &&
 Array.isArray((value as CompactionState).decisions) &&
 Array.isArray((value as CompactionState).unresolvedErrors) &&
 Array.isArray((value as CompactionState).resolvedErrors) &&
 Array.isArray((value as CompactionState).openLoops) &&
 Array.isArray((value as CompactionState).criticalContext)
 );
}

/** Raw state recorded on the most recent ACTIVE compaction boundary. Only the
 * first compaction entry from the branch end is read: an entry without our
 * guarded state means a newer boundary exists and older entries are
 * pre-boundary history, so they are never searched. This is the structured
 * carrier that survives host compaction independently of the scoped state
 * file (persist writes it into the entry's details). */
export function activeCarrierCompactionState(branch: unknown): CompactionState | null {
 if (!Array.isArray(branch)) return null;
 for (let i = branch.length - 1; i >= 0; i--) {
 const entry = branch[i] as { type?: unknown; details?: unknown } | null;
 if (!entry || entry.type !== "compaction") continue;
 const details = entry.details as { compactionState?: unknown } | null;
 return details && isCompactionStateRecord(details.compactionState)
 ? details.compactionState
 : null;
 }
 return null;
}

const GOAL_LABEL_PREFIXES = [PRIOR_GOAL_LABEL, LATEST_DIRECTION_LABEL, CARRIED_GOAL_LABEL] as const;

function isGoalLabelShaped(text: string): boolean {
 return GOAL_LABEL_PREFIXES.some((prefix) => text.includes(prefix));
}

/** Resolve the run's authoritative raw goal pair from message-pure evidence
 * plus the two owned metadata sources: the scoped state file and the active
 * native compaction-entry carrier. The SAME resolved pair drives rendering
 * and persistence; rendered label text never derives authority here. */
export function resolveGoalEvidence(
 raw: RawGoalEvidence,
 scoped: CompactionState | null,
 carrier: CompactionState | null,
): GoalEvidence {
 // The latest ACTIVE guarded carrier is the goal authority — it is the most
 // recent APPLIED compaction. A scoped file is consulted only when no
 // applicable carrier exists; its updatedAt timestamp is never goal authority
 // (an unrelated fact write can bump it while carrying an old goal chain).
 const goalSource = carrier ?? scoped;
 // Optional new field on legacy/foreign records: validate at use, never
 // coerce. A malformed priorGoal is treated as absent and the state's other
 // facts stay usable; no string conversion can gain authority.
 const rawPriorGoal =
 typeof goalSource?.priorGoal === "string" && goalSource.priorGoal && !isProgressCheck(goalSource.priorGoal)
 ? goalSource.priorGoal
 : null;
 const rawGoal =
 typeof goalSource?.goal === "string" && !isProgressCheck(goalSource.goal)
 ? goalSource.goal
 : null;
 // Bound the carried-raw direction ONCE at resolution, exactly like prior:
 // renderers truncate to TRUNC.MESSAGE anyway, and an unbounded legacy/
 // carrier goal would make verification compare against text no renderer
 // can emit, wedging the gate (missing-goal forever). A stored goal that
 // sanitizes to empty is not raw authority.
 const boundedRawGoal = rawGoal
 ? summaryEvidenceLine(rawGoal, TRUNC.MESSAGE)
 : null;
 let direction = raw.direction;
 let directionSource: GoalEvidence["directionSource"] =
 raw.directionSource === "user-turn" ? "user-turn" : "carried-text";
 if (
 raw.directionSource !== "user-turn" &&
 rawGoal &&
 !isGoalLabelShaped(rawGoal) &&
 boundedRawGoal
 ) {
 // Raw owned metadata beats the rendered host-summary Goal section — but
 // only when it is genuinely raw: label-shaped stored text (an opaque
 // composite that once reached persistence) is rejected, so nothing gains
 // raw authority merely by being saved, and a composite is never
 // re-derived as the direction.
 direction = boundedRawGoal;
 directionSource = "carried-raw";
 }
 let prior: string | null = null;
 if (direction && directionSource !== "carried-text") {
 const bounded = (value: string) => summaryEvidenceLine(value, TRUNC.MESSAGE);
 if (rawPriorGoal && !isGoalLabelShaped(rawPriorGoal))
 prior = bounded(rawPriorGoal);
 else if (!goalSource && raw.hostSummaryGoal && !isGoalLabelShaped(raw.hostSummaryGoal))
 // No owned metadata at all: a host summary's single semantic Goal is
 // legitimate prior evidence, but label-shaped text is rejected outright.
 prior = bounded(raw.hostSummaryGoal);
 else if (rawGoal && rawGoal !== direction && !isGoalLabelShaped(rawGoal))
 prior = bounded(rawGoal);
 if (prior === direction) prior = null;
 }
 return {
 prior,
 direction,
 directionSource,
 pair: !!(prior && direction && prior !== direction),
 };
}

/** Build the bounded, deterministic context that must survive every generation. */
export function renderContinuityCapsule(
 state: CompactionState,
 maxChars: number = TRUNC.CONTINUITY_CAPSULE,
 existing = "",
): string {
 const haystack = normalizeFactKey(existing);
 const lines: string[] = ["## Continuity Ledger"];
 const add = (label: string, value: string, maxLength: number = TRUNC.MESSAGE) => {
  const text = summaryEvidenceLine(value, maxLength);
  if (!text || haystack.includes(normalizeFactKey(text))) return;
  const line = "- " + label + ": " + text;
  if (lines.join("\n").length + line.length + 1 <= maxChars) lines.push(line);
 };
 if (state.goal) add("Goal", state.goal);
 for (const item of state.constraints) add("Constraint", item.text);
 for (const item of state.decisions) {
  // Preserve each bounded source field separately: slicing the composite
  // (question + arrow + answer) at MESSAGE length would cut a 300-char
  // answer mid-sentence, and verification's answer pairing then sees a
  // partial answer that conflicts with the real one.
  const question = summaryEvidenceLine(item.summary, TRUNC.DECISION_SUMMARY);
  const answer = item.userResponse
   ? summaryEvidenceLine(item.userResponse, TRUNC.USER_RESPONSE)
   : "";
  const decisionLine = question + (answer ? " → " + answer : "");
  if (decisionLine) add("Decision", decisionLine, decisionLine.length);
 }
 for (const item of state.unresolvedErrors)
  add("Unresolved error", item.message);
 for (const item of state.resolvedErrors.slice(-5))
  add("Resolved error", item.message);
 for (const item of state.openLoops.filter(
  (loop) => loop.status !== "resolved",
 ))
  add("Open loop", item.summary);
 for (const item of state.criticalContext) add("Critical", item);
 return lines.length > 1 ? lines.join("\n") : "";
}

/**
 * Inject Open Loops section into the Markdown summary.
 *
 * Implementation goes through the canonical summary parser so that string
 * variants of "## Next Steps" (different capitalization, an extra blank line,
 * H3 instead of H2) still result in `Open Loops` being placed *before* the
 * next-steps section. Falls back to append-at-end when the section is absent.
 */
export function injectOpenLoopsSection(
 summary: string,
 openLoops: OpenLoop[],
): string {
 if (!openLoops.length) return summary;

 const body = openLoops
  .map((l) => {
   const prio =
    l.priority === "critical" || l.priority === "high"
     ? "[" + l.priority + "] "
     : "";
   const files = l.files
    .map((file) => summaryEvidenceLine(file, TRUNC.MESSAGE))
    .filter(Boolean);
   const suffix = files.length ? " — " + files.join(", ") : "";
   return (
    "- " +
    prio +
    summaryEvidenceLine(l.summary, TRUNC.OPEN_LOOP_SUMMARY) +
    suffix
   );
  })
  .join("\n");

 const parsed = parseSummary(summary);
 const updated = upsertSection(parsed, "open-loops", body, "next-steps");
 return renderSummary(updated);
}

/**
 * Compute delta between previous and current compaction state.
 */
interface CompactionDelta {
 /** Decisions added since last compaction */
 newDecisions: string[];
 /** Decisions that appear to have been superseded or removed */
 removedDecisions: string[];
 /** Open loops that were resolved */
 resolvedLoops: string[];
 /** Open loops still open from last time */
 persistentLoops: string[];
 /** New open loops */
 newLoops: string[];
 /** Files modified since last compaction */
 newModifiedFiles: string[];
 /** Errors that were resolved since last compaction */
 resolvedErrors: string[];
 /** New unresolved errors */
 newErrors: string[];
 /** Goal changed? */
 goalChanged: boolean;
 /** Previous goal if changed */
 previousGoal: string | null;
}

export function computeDelta(
 prev: CompactionState,
 current: CompactionState,
): CompactionDelta {
 // Match on full canonical fact identity. Extraction is deterministic, so the
 // same item yields identical text across compactions.
 const overrides = current.factOverrides ?? [];
 const retired = (kind: ContinuityOverride["kind"]): Set<string> =>
  new Set(
   overrides
    .filter((item) => item.kind === kind && item.status !== "active")
    .map((item) => item.summaryKey),
  );

 // Decisions
 const prevDecisionTexts = new Set(
  prev.decisions.map((d) => normalizeFactKey(d.summary)),
 );
 const newDecisions = current.decisions
  .filter((d) => !prevDecisionTexts.has(normalizeFactKey(d.summary)))
  .map((d) => d.summary);
 const retiredDecisions = retired("decision");
 const removedDecisions = prev.decisions
  .filter((d) => retiredDecisions.has(normalizeFactKey(d.summary)))
  .map((d) => d.summary);

 // Open loops (summaries are already bounded to ~120 chars at extraction time)
 const prevLoopSummaries = new Map(
  prev.openLoops
   .filter((loop) => loop.status !== "resolved")
   .map((l) => [normalizeFactKey(l.summary), l]),
 );
 const currLoopKeys = new Set(
  current.openLoops
   .filter((loop) => loop.status !== "resolved")
   .map((l) => normalizeFactKey(l.summary)),
 );
 const resolvedLoopKeys = new Set([
  ...current.openLoops
   .filter((loop) => loop.status === "resolved")
   .map((loop) => normalizeFactKey(loop.summary)),
  ...(current.loopOverrides ?? [])
   .filter((item) => item.status === "resolved")
   .map((item) => item.summaryKey),
  ...retired("loop"),
 ]);
 const resolvedLoops: string[] = [];
 const persistentLoops: string[] = [];
 for (const [k, loop] of prevLoopSummaries) {
  if (currLoopKeys.has(k)) persistentLoops.push(loop.summary);
  else if (resolvedLoopKeys.has(k)) resolvedLoops.push(loop.summary);
 }
 const newLoops = current.openLoops
  .filter((loop) => loop.status !== "resolved")
  .filter((l) => !prevLoopSummaries.has(normalizeFactKey(l.summary)))
  .map((l) => l.summary);

 // Files: diff sets
 const prevFiles = new Set(prev.modifiedFiles);
 const newModifiedFiles = current.modifiedFiles.filter(
  (f) => !prevFiles.has(f),
 );

 // Errors (messages bounded to ~300 chars at build time)
 const prevErrorMsgs = new Set(
  prev.unresolvedErrors.map((e) => normalizeFactKey(e.message)),
 );
 const resolvedErrorKeys = new Set([
  ...current.resolvedErrors.map((error) => normalizeFactKey(error.message)),
  ...retired("error"),
 ]);
 const resolvedErrors = prev.unresolvedErrors
  .filter((e) => resolvedErrorKeys.has(normalizeFactKey(e.message)))
  .map((e) => e.message);
 const newErrors = current.unresolvedErrors
  .filter((e) => !prevErrorMsgs.has(normalizeFactKey(e.message)))
  .map((e) => e.message);

 const previousGoalKey = goalKeyOf(prev);
 const currentGoalKey = goalKeyOf(current);
 const goalChanged = Boolean(
  previousGoalKey &&
   currentGoalKey &&
   previousGoalKey !== currentGoalKey &&
   normalizeFactKey(prev.goal ?? "") !== normalizeFactKey(current.goal ?? ""),
 );

 return {
  newDecisions,
  removedDecisions,
  resolvedLoops,
  persistentLoops,
  newLoops,
  newModifiedFiles,
  resolvedErrors,
  newErrors,
  goalChanged,
  previousGoal: goalChanged ? prev.goal : null,
 };
}

export function hasDeltaChanges(delta: CompactionDelta): boolean {
 return (
  delta.goalChanged ||
  [
   delta.removedDecisions, delta.resolvedLoops, delta.newLoops, delta.newDecisions,
   delta.resolvedErrors, delta.newErrors, delta.newModifiedFiles,
  ].some((list) => list.length > 0)
 );
}

/**
 * Format delta as Markdown section for injection into summary.
 */
export function formatDeltaSection(delta: CompactionDelta): string {
 const lines: string[] = ["## Changes Since Last Compaction", ""];
 const safe = (value: string, max: number) => summaryEvidenceLine(value, max);

 if (delta.goalChanged) {
  lines.push(
   "- **Goal shifted**: " +
   safe(delta.previousGoal ?? "?", TRUNC.MESSAGE) +
   " → see current goal above",
  );
 }

 const rows: [string, string[], number, string, boolean?][] = [
  ["Resolved loops", delta.resolvedLoops, TRUNC.DECISION_DETAIL, ", ", true],
  ["Still open", delta.persistentLoops, TRUNC.DECISION_DETAIL, "; "],
  ["New loops", delta.newLoops, TRUNC.DECISION_DETAIL, "; "],
  ["New decisions", delta.newDecisions, TRUNC.SNIPPET, "; "],
  ["Removed decisions", delta.removedDecisions, TRUNC.SNIPPET, "; ", true],
  ["Resolved errors", delta.resolvedErrors, TRUNC.DECISION_DETAIL, "; "],
  ["New errors", delta.newErrors, TRUNC.DECISION_DETAIL, "; "],
  ["New files touched", delta.newModifiedFiles, TRUNC.MESSAGE, ", "],
 ];
 for (const [label, items, max, sep, strike] of rows) {
  if (!items.length) continue;
  const wrap = strike ? "~~" : "";
  lines.push(
   `- **${label}**: ` +
   items.map((s) => wrap + safe(s, max) + wrap).join(sep),
  );
 }

 lines.push("");
 return lines.join("\n");
}

/**
 * Inject delta section into summary.
 *
 * Placement priority:
 *  1. Immediately after `## Open Loops` if present.
 *  2. Immediately before `## Next Steps` otherwise.
 *  3. Append at the end.
 *
 * Works on the canonical parsed form, so heading-format drift cannot misorder
 * the delta section.
 */
export function injectDeltaSection(
 summary: string,
 delta: CompactionDelta,
): string {
 if (!hasDeltaChanges(delta)) return summary;

 const body = formatDeltaSection(delta)
  // Drop the heading line; upsertSection adds the canonical one back.
  .replace(/^## Changes Since Last Compaction\s*\n?/i, "")
  .trim();
 if (!body) return summary;

 const parsed = parseSummary(summary);
 const hasOpenLoops = parsed.sections.some((s) => s.kind === "open-loops");
 // Placement priority:
 //   1. If an `Open Loops` section exists, anchor the delta directly *after*
 //      it so the reader sees `… Open Loops → Changes → Next Steps …`.
 //   2. Otherwise anchor directly *before* `Next Steps`.
 // The `upsertSection` helper falls back to append-at-end when neither anchor
 // is found, so the delta is never silently dropped.
 const placement = hasOpenLoops
  ? { after: "open-loops" as const }
  : { before: "next-steps" as const };
 const updated = upsertSection(parsed, "changes", body, placement);
 return renderSummary(updated);
}

/**
 * Ensure user-pinned paths ("never compact") appear in the summary. Any pinned
 * path not already mentioned is appended to the Files Read section so it
 * survives compaction regardless of what the LLM chose to include. This is a
 * deterministic, LLM-free guarantee — the pin wins over synthesis output.
 */
export function ensurePinnedPaths(
 summary: string,
 pinned: readonly string[],
): string {
 if (!pinned.length) return summary;
 const lower = summary.toLowerCase();
 const missing = pinned
  .map((path) => summaryEvidenceLine(path, TRUNC.MESSAGE))
  .filter((path) => path && !lower.includes(path.toLowerCase()));
 if (!missing.length) return summary;
 const parsed = parseSummary(summary);
 const updated = appendToSection(
  parsed,
  "files-read",
  missing.map((p) => "- " + p).join("\n"),
  "- Pinned by config (always preserved):",
 );
 return renderSummary(updated);
}

/**
 * Extract next actions from the summary's "Next Steps" section.
 */
export function extractNextActions(summary: string): string[] {
 // Canonical parser (not a raw `## Next Steps` regex) so H1/H2 and capitalization
 // drift ("## Next steps") still resolve — the rest of the pipeline moved off
 // substring scanning for the same reason.
 const section = findSection(summary, "next-steps");
 if (!section) return [];
 return section.body
  .split("\n")
  .map((l) => l.replace(/^\d+\.\s*/, "").trim())
  .filter((l) => l.length > 0);
}

/**
 * Extract critical context lines from the summary.
 */
export function extractCriticalContext(summary: string): string[] {
 const section = findSection(summary, "critical-context");
 if (!section) return [];
 return section.body
  .split("\n")
  .map((l) => l.replace(/^-\s*/, "").trim())
  .filter((l) => l.length > 0);
}
