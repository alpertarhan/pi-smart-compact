/**
 * Per-run pipeline context as a typed stage chain: each step takes the previous stage type and
 * returns the next, so skipping or reordering a step is a compile error. Steps mutate and cast
 * the same object (no per-step copy of ~30 fields); advance() verifies the single stage
 * field against the stage order and each stage's required fields at runtime.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model, Api, ProviderHeaders } from "@earendil-works/pi-ai";
import type {
  CompressionProfile, CompactionMode, EffectiveCompactionMode, LlmMessage,
  SessionMessageEntry, PipelinePhaseTiming,
  CompactConfig, ProfileConfig, ProviderCapabilities, SmartCompactDetails,
  CompactionState, ContinuityScope, LoopOverride, Cell, PreparedConversationBackup,
  UsagePricing, TelemetryFailureKind,
} from "../../../shared/src/types.ts";
import type { EngineRunInfo } from "./steps/engine-metrics.ts";
import type { RenderInput } from "../engine/render.ts";
import type { PendingSlot, ReaderProof } from "./pending-slot.ts";
import type { ToolEvidence } from "../utils/extraction.ts";
import type { PruningResult } from "../utils/pruning.ts";
import type { CompactionTier } from "../utils/helpers.ts";
import type { TokenEstimator } from "../../../shared/src/utils/tokens.ts";
import type { SmartCompactServices } from "../infra/services.ts";
import type { SessionRunLock } from "../../../shared/src/app/session-run-lock.ts";

// ── Shared infra types (unchanged) ───────────────────────────────────────────

export type Notifier = (msg: string, type?: "info" | "success" | "warning" | "error") => void;

interface CancellationToken {
  controller: AbortController;
  signal: AbortSignal;
  /** Set when the auto-trigger hard timeout fires. */
  timedOut: boolean;
  /** Active setTimeout handle. Cleared in finally so we never leak timers. */
  timeoutId: ReturnType<typeof setTimeout> | null;
}

interface RunFlags {
  verbose: boolean;
  dryRun: boolean;
  autoTriggered: boolean;
  skipCompact: boolean;
  force: boolean;
  /** Pi is retrying a provider turn that exceeded the active model window. */
  overflowRecovery?: boolean;
  /** Pi is compacting now and writes its own summary if this run declines. */
  hostRequested?: boolean;
  /** Old tool output in the kept part may become markers: cleanup is on and the agent can read the originals back. */
  trimKept?: boolean;
}

export interface ResolvedAuth {
  apiKey: string;
  headers?: ProviderHeaders;
}

// ── Stage 0: Base ────────────────────────────────────────────────────────────
//
// Guaranteed before any step runs; later stages add to it via intersection types.

export interface RcBase {
  /** Unique id for correlating staged and applied compaction lifecycle events. */
  runId: string;
  // ExtensionContext is the narrower base shared with the event-handler ctx.
  // The pipeline never calls command-only methods (waitForIdle, newSession,
  // fork, navigate), so narrowing here lets both interactive commands and
  // `session_before_compact` events feed this same orchestrator without a
  // cast — the type system enforces the "shared surface" invariant.
  ctx: ExtensionContext;
  /** Optional caller snapshot; prepareRun loads config only when absent. */
  config?: CompactConfig;
  notify: Notifier;
  vlog: (msg: string) => void;
  services: SmartCompactServices;
  cancellation: CancellationToken;
  pendingRef: PendingSlot;
  isRunning: Cell<boolean> | SessionRunLock;
  /** Removes a staged commit candidate when native apply fails. */
  onNativeApplyError?: (runId: string, error: Error) => boolean;
  flags: RunFlags;
  userNote?: string;
  focus?: string;
  maxLlmCalls?: number;
  maxLlmInputTokens?: number;
  timeoutMs: number;
  phaseTimings: PipelinePhaseTiming[];
  pipelineStart: number;
  phaseStart: number;
  summaryModel: Model<Api>;
  segModel: Model<Api>;
  modelLabel: string;
  requestedMode: CompactionMode;
  mode: EffectiveCompactionMode;
  profile: CompressionProfile;
  /** Set when the block engine ran: counters for the metrics row, in memory only. */
  engineRun?: EngineRunInfo;
  /** Why a run completed on a degraded path; recorded on its success row, which stays a success. */
  failureKind?: TelemetryFailureKind;
  /** Latest stage reached; absent until advance() runs the first time. */
  stage?: StageName;
}

// ── Stage 1: Prepared ────────────────────────────────────────────────────────

interface PreparedExt {
  /** Latest stage reached; set by advance(), which checks the order at runtime. */
  readonly stage: "prepared" | "windowed" | "recovered" | "tiered" | "extracted" | "reduced";
  config: CompactConfig;
  reader: ReaderProof;
  profileCfg: ProfileConfig;
  providerCaps: ProviderCapabilities;
  estimator: TokenEstimator;
  /** Prices what the ACTIVE model's wire carries (replay proxies, image rules). */
  readerEstimator: TokenEstimator;
  /** Run-scoped immutable pricing snapshot for contextUsage basis computation. */
  usagePricing: UsagePricing;
  summaryAuth?: ResolvedAuth;
  /** Optional routes resolve credentials only when the stage actually runs. */
  segAuth?: ResolvedAuth;
}
export type PreparedRc = RcBase & PreparedExt;

// ── Stage 2: Windowed ────────────────────────────────────────────────────────
//
// After `resolveCompactionWindow` picks the prefix of branch messages to
// summarize. Returning null from that step means "conversation too short" —
// callers must handle the null before treating an Rc as Windowed.

export type RelaxedSoftBoundary = "recent-user-turn" | "anchor" | "topical";
export type CompactionPlanReason =
  | "viable"
  | "no-eligible-prefix"
  | "unsafe-tool-boundary"
  | "retention-target-exceeded"
  | "mode-target-not-met"
  | "insufficient-projected-saving";

export interface CompactionWindowPlan {
  keepFrom: number;
  compactTokens: number;
  retainedTokens: number;
  projectedAfterTokens: number;
  projectedSavedTokens: number;
  projectedYield: number;
  fixedContextTokens: number;
  retentionTargetTokens: number;
  summaryBudgetTokens: number;
  /** Locally estimated upper bound for the rendered handoff. */
  finalSummaryAllowanceTokens?: number;
  targetAfterTokens: number;
  hardBoundaryAdjusted: boolean;
  viable: boolean;
  reason: CompactionPlanReason;
  relaxedSoftBoundaries: RelaxedSoftBoundary[];
}

interface WindowedExt extends PreparedExt {
  readonly stage: "windowed" | "recovered" | "tiered" | "extracted" | "reduced";
  sessionId: string;
  branch: unknown[];
  msgs: SessionMessageEntry[];
  totalTokens: number;
  contextPercent: number;
  toolPercent: number;
  keepFrom: number;
  toCompact: SessionMessageEntry[];
  firstKeptId: string;
  /** Estimated tokens replaced by the summary, normalized to Pi's measured context. */
  compactTokens: number;
  /** Estimated retained-tail tokens, normalized to Pi's measured context. */
  accTokens: number;
  /** Content-free plan used to gate execution and, later, preview it in the UI. */
  compactionPlan: CompactionWindowPlan;
  /** Kept tool outputs this compaction shortens. */
  keptTrim?: SmartCompactDetails["keptTrim"];
}
export type WindowedRc = RcBase & WindowedExt;

// ── Stage 3: Recovered ───────────────────────────────────────────────────────

interface RecoveredExt extends WindowedExt {
  readonly stage: "recovered" | "tiered" | "extracted" | "reduced";
  llmMessages: LlmMessage[];
  /** Entry id aligned 1:1 with `llmMessages` after convertToLlm filtering. */
  llmEntryIds: string[];
}
export type RecoveredRc = RcBase & RecoveredExt;

// ── Stage 4: Tiered ──────────────────────────────────────────────────────────
//
// After `selectTier`. This is an admission gate plus a pressure label for
// telemetry/UI: execution depth is controlled separately by CompactionMode.
// If the tier is "none" the orchestrator bails before any further work.

export type ActiveTier = Exclude<CompactionTier, "none">;

interface TieredExt extends RecoveredExt {
  readonly stage: "tiered" | "extracted" | "reduced";
  tier: ActiveTier;
}
export type TieredRc = RcBase & TieredExt;

// ── Stage 5: Extracted ───────────────────────────────────────────────────────

interface ExtractedExt extends TieredExt {
  readonly stage: "extracted" | "reduced";
  pruning: PruningResult;
  currentKeptEntryIds: string[];
  toolEvidence?: ToolEvidence;
  prevContext: string;
  interruptedResearch?: RenderInput["interruptedResearch"] & { isCurrent: (branch: unknown[]) => boolean };
  projectId: string;
  continuityScope: ContinuityScope;
  loopOverrides: LoopOverride[];
  backupPath: string | null;
  preparedBackup?: PreparedConversationBackup;
}
export type ExtractedRc = RcBase & ExtractedExt;

export interface ReducedRc extends ExtractedRc {
  readonly stage: "reduced";
  finalSummary: string;
  generationFallbacks: string[];
  llmCalls: number;
  chunkCount: number;
  compactionState: CompactionState;
  details: SmartCompactDetails;
  tokensSaved: number;
}

export type RunContext = ReducedRc;

/** Record an already-measured phase and advance the phase boundary. */
export function markMeasuredPhase(
  rc: RcBase,
  phase: PipelinePhaseTiming["phase"],
  startMs: number,
  endMs = Date.now(),
): void {
  rc.phaseTimings.push({ phase, durationMs: Math.max(0, endMs - startMs) });
  rc.phaseStart = endMs;
}

/** Mark the boundary between two pipeline phases for the metrics log. */
export function markPhase(rc: RcBase, phase: PipelinePhaseTiming["phase"]): void {
  markMeasuredPhase(rc, phase, rc.phaseStart);
}

export const STAGE_ORDER = ["prepared", "windowed", "recovered", "tiered", "extracted", "reduced"] as const;
const STAGE_REQUIRED_FIELDS: Record<StageName, readonly string[]> = {
  prepared: ["config", "profileCfg", "providerCaps", "estimator"],
  windowed: ["sessionId", "branch", "msgs", "toCompact", "totalTokens", "contextPercent", "keepFrom", "firstKeptId"],
  recovered: ["llmMessages", "llmEntryIds"],
  tiered: ["tier"],
  extracted: ["pruning", "currentKeptEntryIds", "continuityScope", "loopOverrides"],
  reduced: ["finalSummary", "generationFallbacks", "llmCalls", "chunkCount", "compactionState", "details", "tokensSaved"],
};

/** Runtime-checked, in-place transition between adjacent pipeline stages. */
export type StageName = (typeof STAGE_ORDER)[number];

export function advance<TIn extends RcBase, TOut extends TIn>(rc: TIn, stage: StageName): TOut {
  const index = STAGE_ORDER.indexOf(stage);
  if (index < 0) throw new Error("Unknown pipeline stage: " + String(stage));
  const previous = STAGE_ORDER[index - 1];
  if (rc.stage !== previous) {
    throw new Error("Pipeline stage out of order: " + stage + " requires " + (previous ?? "an unstarted run") + ", not " + String(rc.stage));
  }
  for (const field of STAGE_REQUIRED_FIELDS[stage]) {
    if (!(field in rc)) throw new Error("Pipeline stage " + stage + " missing field: " + field);
  }
  Object.assign(rc, { stage });
  return rc as TOut;
}
