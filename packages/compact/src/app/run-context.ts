/**
 * Per-run pipeline context as a typed stage chain: each step takes the previous stage type and
 * returns the next, so skipping or reordering a step is a compile error. Steps mutate and cast
 * the same object (no per-step copy of ~30 fields); advance() verifies the single stage
 * field against the stage order and each stage's required fields at runtime.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model, Api, ProviderHeaders } from "@earendil-works/pi-ai";
import type {
  CompressionProfile, CompactionMode, EffectiveCompactionMode, LlmMessage, StructuredExtraction,
  ExplorationReport, ChunkSummary, SessionMessageEntry, PipelinePhaseTiming,
  CompactConfig, ProfileConfig, ProviderCapabilities, SmartCompactDetails,
  CompactionState, ContinuityOverride, ContinuityScope, OpenLoop, Cell, PreparedConversationBackup, GoalEvidence,
  UsagePricing, TelemetryFailureKind,
} from "../../../shared/src/types.ts";
import type { EngineRunInfo } from "./steps/engine-metrics.ts";
import type { PendingSlot } from "./pending-slot.ts";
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
  verifyModel: Model<Api>;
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
  readonly stage: "prepared" | "windowed" | "recovered" | "tiered" | "extracted" | "synthesized" | "verified" | "reduced" | "stated";
  config: CompactConfig;
  readerSignature?: string;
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
  verifyAuth?: ResolvedAuth;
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
  /** Locally estimated upper bound for synthesis plus deterministic post-processing. */
  finalSummaryAllowanceTokens?: number;
  targetAfterTokens: number;
  hardBoundaryAdjusted: boolean;
  viable: boolean;
  reason: CompactionPlanReason;
  relaxedSoftBoundaries: RelaxedSoftBoundary[];
}

interface WindowedExt extends PreparedExt {
  readonly stage: "windowed" | "recovered" | "tiered" | "extracted" | "synthesized" | "verified" | "reduced" | "stated";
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
}
export type WindowedRc = RcBase & WindowedExt;

// ── Stage 3: Recovered ───────────────────────────────────────────────────────

interface RecoveredExt extends WindowedExt {
  readonly stage: "recovered" | "tiered" | "extracted" | "synthesized" | "verified" | "reduced" | "stated";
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
  readonly stage: "tiered" | "extracted" | "synthesized" | "verified" | "reduced" | "stated";
  tier: ActiveTier;
}
export type TieredRc = RcBase & TieredExt;

// ── Stage 5: Extracted ───────────────────────────────────────────────────────

interface ExtractedExt extends TieredExt {
  readonly stage: "extracted" | "synthesized" | "verified" | "reduced" | "stated";
  pruning: PruningResult;
  currentEntryIds: string[];
  currentKeptEntryIds: string[];
  extraction: StructuredExtraction;
  toolEvidence?: ToolEvidence;
  extractionCacheMissReason?: string;
  prevContext: string;
  projectCtx: string;
  projectId: string;
  continuityScope: ContinuityScope;
  previousState: CompactionState | null;
  /**
   * Preview of the merged continuity the post-state gate verifies against
   * (`previewMergedContinuity`). Synthesis, the deterministic floor and the
   * post-synthesis gate use it as their continuity so every stage requires
   * the same evidence; `previousState` stays the delta/loop baseline.
   */
  verificationContinuity: CompactionState;
  /** Constraints retired this run (superseded by later user messages). */
  factOverrides: ContinuityOverride[];
  /** Raw resolved goal pair for the deterministic fallback policy, scrubbed.
   * Additive optional: absent on runs produced before this field existed. */
  goalEvidence?: GoalEvidence;
  /**
   * Serialized pruned conversation text. Computed once in `extractWithCache`
   * and reused by `summarizeConversation` so we don't `serializeConversation`
   * the same 5000-message array twice on the hot path. `convTokens` is the
   * cached `estimateTokens(convText)` value.
   */
  convText: string;
  convTokens: number;
  backupPath: string | null;
  /** Scrubbed exact payload staged in memory and written only after apply confirmation. */
  preparedBackup?: PreparedConversationBackup;
}
export type ExtractedRc = RcBase & ExtractedExt;

// ── Stage 6: Synthesized ─────────────────────────────────────────────────────

interface SynthesizedExt extends ExtractedExt {
  readonly stage: "synthesized" | "verified" | "reduced" | "stated";
  finalSummary: string;
  method: "eesv" | "single-pass" | "heuristic";
  methodForMetrics: string;
  generationFallbacks: string[];
  llmCalls: number;
  summaries: ChunkSummary[];
  explorationReport: ExplorationReport | null;
  explorationRounds: number;
  chunkCount: number;
}
export type SynthesizedRc = RcBase & SynthesizedExt;

// ── Stage 7: Verified ────────────────────────────────────────────────────────

interface VerifiedExt extends SynthesizedExt {
  readonly stage: "verified" | "reduced" | "stated";
  verificationScore: number;
  verificationGaps: string[];
  verificationProvenance: import("../../../shared/src/types.ts").VerificationProvenance & { initialScore: number; finalScore: number };
  verified: boolean;
}
export type VerifiedRc = RcBase & VerifiedExt;

// ── Stage 8: Stated (final) ──────────────────────────────────────────────────
//
// After `buildState`: `applyCompaction`, `runDamageDetection` and
// `recordSuccessMetrics` rely on these fields.

interface StatedExt extends Omit<VerifiedExt, "verificationScore" | "verificationProvenance"> {
  verificationScore: number | undefined;
  verificationProvenance: import("../../../shared/src/types.ts").VerificationProvenance;
  readonly stage: "reduced" | "stated";
  openLoops: OpenLoop[];
  compactionState: CompactionState;
  details: SmartCompactDetails;
  tokensSaved: number;
}
/** The block engine's single stage after extract: the summary fields of synthesized and verified together. */
interface ReducedExt extends Omit<ExtractedExt, "stage"> {
  readonly stage: "reduced" | "stated";
  finalSummary: string;
  method: SynthesizedExt["method"];
  methodForMetrics: string;
  generationFallbacks: string[];
  llmCalls: number;
  summaries: ChunkSummary[];
  explorationRounds: number;
  chunkCount: number;
  verificationScore: number | undefined;
  verificationProvenance: import("../../../shared/src/types.ts").VerificationProvenance;
  verified: boolean;
}
export type ReducedRc = RcBase & ReducedExt;

export type StatedRc = RcBase & StatedExt;

/** Alias for steps that only run after buildState (persist.ts, tests). */
export type RunContext = StatedRc;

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

export const STAGE_ORDER = [
  "prepared", "windowed", "recovered", "tiered",
  "extracted", "synthesized", "verified", "reduced", "stated",
] as const;
/** The stage each one may follow; the block engine replaces synthesized and verified with one reduced stage. */
const STAGE_AFTER: Record<StageName, readonly StageName[]> = {
  prepared: [], windowed: ["prepared"], recovered: ["windowed"], tiered: ["recovered"], extracted: ["tiered"],
  synthesized: ["extracted"], verified: ["synthesized"], reduced: ["extracted"], stated: ["verified", "reduced"],
};
const STAGE_REQUIRED_FIELDS: Record<StageName, readonly string[]> = {
  prepared: ["config", "profileCfg", "providerCaps", "estimator"],
  windowed: ["sessionId", "branch", "msgs", "toCompact", "totalTokens", "contextPercent", "keepFrom", "firstKeptId"],
  recovered: ["llmMessages", "llmEntryIds"],
  tiered: ["tier"],
  extracted: ["pruning", "currentEntryIds", "currentKeptEntryIds", "extraction", "convText", "convTokens"],
  synthesized: ["finalSummary", "method", "methodForMetrics", "generationFallbacks", "llmCalls", "summaries", "explorationRounds", "chunkCount"],
  verified: ["verificationScore", "verificationGaps", "verificationProvenance", "verified"],
  reduced: ["finalSummary", "method", "methodForMetrics", "generationFallbacks", "llmCalls", "summaries", "explorationRounds", "chunkCount", "verificationScore", "verificationProvenance", "verified"],
  stated: ["openLoops", "compactionState", "details", "tokensSaved"],
};

/** Runtime-checked, in-place transition between adjacent pipeline stages. */
export type StageName = (typeof STAGE_ORDER)[number];

export function advance<TIn extends RcBase, TOut extends TIn>(rc: TIn, stage: StageName): TOut {
	if (!STAGE_ORDER.includes(stage)) throw new Error("Unknown pipeline stage: " + String(stage));
	const marker = stage;
	const allowed = STAGE_AFTER[marker];
	const current = rc.stage;
	// A fresh run has no stage yet; only the first stage may follow that.
	const inOrder = allowed.length ? current !== undefined && allowed.includes(current) : current === undefined;
	if (!inOrder) {
		throw new Error("Pipeline stage out of order: " + marker + " requires " + (allowed.join(" or ") || "an unstarted run") + ", not " + String(current));
	}
  for (const field of STAGE_REQUIRED_FIELDS[marker]) {
    if (!(field in rc)) throw new Error("Pipeline stage " + marker + " missing field: " + field);
	}
	Object.assign(rc, { stage: marker });
	// SAFETY: the order and every field required by this stage were checked
	// above before setting the stage name.
	return rc as unknown as TOut;
}
