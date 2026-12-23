import fs from "node:fs";
import path from "node:path";
import type {
 OpenLoop,
 CompactionState,
 LoopOverride,
 ContinuityOverride,
 ContinuityScope,
} from "../../../shared/src/types.ts";
import {
 VERSION,
 SEVEN_DAYS_MS,
 STATE_SNAPSHOT_MAX_FILES,
 HANDOFF_PREVIEW_LINES,
 TRUNC,
} from "../../../shared/src/constants.ts";
import { normalizeFactKey } from "../../../shared/src/utils/text.ts";
import {
 HISTORY_SUMMARY_RE,
 isCompactionStatusText,
 isProgressCheck,
 isNonLiveConstraintText,
 isTransientToolDiagnostic,
} from "./extraction.ts";
import { sweepLegacyExtractionCaches } from "./cache.ts";
import { errorDetail, recordIssue } from "../../../shared/src/utils/issues.ts";
import * as log from "../../../shared/src/utils/logger.ts";
import {
 compactionStateFile,
 scopedCompactionStateFile,
} from "../../../shared/src/infra/paths.ts";
import { writeJsonSync, readJsonSync } from "../../../shared/src/infra/fs.ts";
import { decisionPriority, legacyGoal, observation, pastDecision, transient } from "../domain/continuity.ts";
import { decisionSource, directiveKey, labelledEvidence, summaryEvidenceLine } from "../domain/summary-parse.ts";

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
 if (data.loopOverrides?.some(item => typeof item?.summaryKey !== "string")) return null;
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
   sweepLegacyExtractionCaches();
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
): CompactionState {
	return {
		...Object.fromEntries(STATE_ARRAY_FIELDS.map((key) => [key, []])),
		goal: null,
		loopOverrides,
		updatedAt: Date.now(),
		sessionType: "discussion",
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

export function renderContinuityCapsule(
 state: CompactionState,
 maxChars: number = TRUNC.CONTINUITY_CAPSULE,
 existing = "",
): string {
 const haystack = normalizeFactKey(existing);
 const lines = ["## Continuity Ledger"];
 let room = Math.min(maxChars, TRUNC.CONTINUITY_CAPSULE) - lines[0].length;
 const append = (line: string) => {
  if (line.length + 1 <= room) {
   lines.push(line);
   room -= line.length + 1;
   return true;
  }
  return false;
 };
 const add = (label: string, text: string) =>
  !text || haystack.includes(normalizeFactKey(text)) || append("- " + label + ": " + text);
 const history = (label: string, value: string) => add(label, summaryEvidenceLine(value, TRUNC.MESSAGE));
 if (state.goal && legacyGoal(state)) {
  const goal = directiveKey(state.goal);
  if (goal && !state.decisions.some(item => item.origin === "user" && directiveKey(item.summary).startsWith(goal))) history("Goal", state.goal);
 }

 // A missing condition can reverse a rule. Never show a prefix or half a dialog.
 let omitted = 0;
 const whole = (label: string, value: string, response = "", source = "") => {
  if (value.length > TRUNC.CONTINUITY_CAPSULE || response.length > TRUNC.CONTINUITY_CAPSULE) {
   omitted++;
   return;
  }
  if (!add(label, labelledEvidence(value, response, source))) omitted++;
 };
 for (const item of state.constraints) if (!transient(item.text)) whole("Constraint", item.text);
 const decisions = state.decisions.filter(item => item.origin !== "peer" && !pastDecision(item.summary, item.userResponse));
 if (lines.length + decisions.length >= HANDOFF_PREVIEW_LINES
   || decisions.reduce((n, item) => n + item.summary.length + (item.userResponse?.length ?? 0) + 20, 0) > room) {
  decisions.sort((a, b) => decisionPriority(b.origin) - decisionPriority(a.origin));
 }
 for (const item of decisions) whole("Decision", item.summary, item.userResponse, decisionSource(item.origin));
 while (omitted) {
  const notice = `[${omitted} ${omitted === 1 ? "entry" : "entries"} omitted]`;
  if (append(notice)) break;
  if (lines.length === 1) return "";
  room += lines.pop()!.length + 1;
  omitted++;
 }
 for (const item of state.unresolvedErrors)
  history("Unresolved error", item.message);
 for (const item of state.resolvedErrors.slice(-5))
  history("Resolved error", item.message);
 for (const item of state.openLoops.filter(
  (loop) => loop.status !== "resolved" && !observation(loop.summary),
 ))
  history("Open loop", item.summary);
 for (const item of state.criticalContext) history("Critical", item);
 return lines.length > 1 ? lines.join("\n") : "";
}
