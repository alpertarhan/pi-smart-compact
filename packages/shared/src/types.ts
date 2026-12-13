/**
 * Core type definitions for the Smart Compact extension.
 */

import type {
 Model,
 Api,
 ThinkingLevel,
 NestedToolCalls,
 ProviderHeaders,
} from "@earendil-works/pi-ai";
import type { SectionKind } from "./domain/summary-schema.ts";
import type { ReaderIdentity, TokenEstimator } from "./utils/tokens.ts";

/**
 * Run-scoped pricing for the active reader: one calibration snapshot, factors
 * captured at creation (and at first use per identity) so a mid-run summary
 * calibration can never silently reprice an in-flight basis. The estimator
 * functions only ever read messages; they never rewrite signed content.
 */
export interface UsagePricing {
  reader: ReaderIdentity;
  /** Reader-domain message price (replay rules included). */
  estimate: TokenEstimator;
  /** Producer-domain price for the model that measured the anchor. */
  estimateAs: (identity: { provider: string; model: string; api?: string }) => TokenEstimator;
  /** Factor fingerprint for memo keying; contains no secrets. */
  factors: () => string;
}

export type ContextEditKind = "trim" | "rewind" | "navigation" | "compaction";

/** Session type classification */
export type SessionType =
 | "implementation"
 | "review"
 | "debugging"
 | "discussion";

export const COMPRESSION_PROFILES = ["light", "balanced", "aggressive"] as const;
export type CompressionProfile = (typeof COMPRESSION_PROFILES)[number];
export const EFFECTIVE_COMPACTION_MODES = ["fast", "balanced", "thorough"] as const;
export type EffectiveCompactionMode = (typeof EFFECTIVE_COMPACTION_MODES)[number];
/** `aggressive` is accepted only as a legacy input and resolves to Fast. */
export type CompactionMode = "auto" | EffectiveCompactionMode | "aggressive";
type AutoTriggerStrategy = "native-hook" | "settled" | "background";
type AgentToolAccess = "inherit" | "enabled" | "disabled";

export interface ProfileConfig {
 summaryBudgetTokens: number;
 keepRecentTokens: number;
 minChunkTokens: number;
 maxChunkTokens: number;
 singlePassMaxTokens: number;
 batchMaxTokens: number;
}

export type MemoryBackend = "hindsight" | "mnemopi";
/**
 * What wrote the committed summary. `fallback`: an LLM summary was planned or
 * attempted, but deterministic text was committed. `zero-call`: a deterministic
 * summary chosen on purpose (fast mode), not a fallback.
 */
export type SummarySource = "llm" | "fallback" | "zero-call";

export interface CompactConfig {
 /** Execution preset. */
 mode: CompactionMode;
 profiles: Record<CompressionProfile, ProfileConfig>;
 summaryModel: string | null;
 segmentationModel: string | null;
 verificationModel: string | null;
 summaryThinkingLevel: ThinkingLevel | null;
 segmentationThinkingLevel: ThinkingLevel | null;
 /** Whether Smart Compact inherits, enables, or disables its agent tool. */
 agentToolAccess: AgentToolAccess;
 /** Model-visible tool groups: on demand, all permitted groups, or none. */
 toolLoading: "lazy" | "eager" | "off";
 autoTrigger: boolean;
 /** Show the policy status line in Pi's footer. */
 showStatus: boolean;
 /** Native hook, idle pressure trigger, or early background preparation plus idle trigger. */
 autoTriggerStrategy: AutoTriggerStrategy;
 autoTriggerTimeoutMs: number;
 backupEnabled: boolean;
 backupDir: string;
 minContextPercent: number; // Don't compact below this threshold
 /**
  * Early cleanup / optional background preparation threshold.
  * null = Auto (adaptive lead before minContextPercent). An explicit value must
  * be below the effective minContextPercent, which stays the apply gate.
  */
 prepareContextPercent: number | null;
 /**
  * 0 = off. Otherwise automatic trigger/preparation percentages use
  * min(model.contextWindow, maxContextTokens); hard headroom checks do not.
  */
 maxContextTokens: number;
 /** Approval gate: manual compaction apply, early anchor cleanup and project-memory save/resolve dialogs. false = standing approval, no dialogs; an early anchor then gets no early cleanup. */
 requireApproval: boolean;
 scrubSecrets: boolean;
 scrubPii: boolean;
 maxLlmCalls: number; // 0 = selected mode cap
 /** Explicit aggregate prompt-token cap; 0 uses the selected mode's safe cap. */
 maxLlmInputTokens: number;
 /** Whole-run time limit in ms; 0 = no limit. */
 maxLatencyMs: number;
 /** Staged-summary retention before commit; default 5 minutes. */
 pendingTtlMs: number;
 zeroCallEnabled: boolean;
 /** Memory destination for confirmed save/recall tools. `local` never contacts a server. */
 memoryBackend: MemoryBackend;
 /** Hindsight API base URL (https; plain http only for loopback). */
 hindsightBaseUrl: string | null;
 /** Hindsight memory bank; required explicitly, never inferred. */
 hindsightBankId: string | null;
 /** Name of the environment variable holding the Hindsight API key; never the key itself. */
 hindsightApiKeyEnv: string | null;
 /** Hindsight request timeout. */
 hindsightTimeoutMs: number;
 /**
  * Mnemopi data directory: absolute or `~/` path. null = the dedicated
  * Smart Compact-owned directory under Pi's agent directory.
  */
 mnemopiDataDir: string | null;
 /** Spill oversized safe tool results before they enter model context. */
 artifactOffloadEnabled: boolean;
 /** Recoverable context hygiene, independent of automatic compaction. */
 contextHygieneEnabled: boolean;
 /** Session anchors and context navigation; independent of recoverable cleanup. */
 contextNavigationEnabled: boolean;
 contextRecallEnabled: boolean;
 contextPivotEnabled: boolean;
 /** File paths that must always survive compaction, regardless of what the
  *  LLM summary chooses to include. Surfaced in the summary's Files Read. */
 pinPaths: string[];
}

export interface ProviderCapabilities {
 maxOutputTokens: number;
 supportsTools: boolean | "probe";
 tokenRatioEstimate: number;
 concurrencyLimit: number;
 cacheStrategy: "anthropic" | "openai" | "none";
 /** Provider-specific auto-trigger timeout multiplier. Slower providers get more headroom. */
 timeoutMultiplier: number;
 /** Suggested upper bound for single-pass compaction before chunking is preferred. */
 singlePassTokenMultiplier: number;
 /** Documented prompt-cache control surface; see ProviderCacheCaps. */
 cacheControl: ProviderCacheCaps;
}

/**
 * Prompt-cache control surface documented by each provider.
 *
 * Values record provider documentation, not pi-ai wiring: a capability stored
 * here is not automatically exercised. Unverified providers keep the implicit
 * default so existing behavior (and anchor-cache rewriting) is never lost on
 * a guess.
 */
export interface ProviderCacheCaps {
 /**
  * Where the provider honors explicit cache markers:
  *  - "explicit-message": per-message cache_control breakpoints (Anthropic native)
  *  - "explicit-toplevel": only a top-level cache_control field is honored; message-level markers are ignored (Moonshot's Anthropic-compatible endpoint)
  *  - "implicit": automatic prefix caching, no marker contract documented
  *  - "none": no prompt caching documented
  */
 level: "explicit-message" | "explicit-toplevel" | "implicit" | "none";
 /** Wire-selectable cache TTLs (ms); empty when the provider owns retention. */
 ttlOptionsMs: readonly number[];
 /** Cache-write price multiplier over base input for the priciest selectable tier; 1 = no premium. */
 writeMultiplier: number;
 /** Typical cache-read multiplier over base input; 1 = no discount. Informational — economics use model cost. */
 readMultiplier: number;
}

export interface LLMCallMetric {
 phase:
 | "probe"
 | "explore"
 | "explore-loop"
 | "explore-retry"
 | "explore-direct"
 | "single-pass"
 | "batch"
 | "assemble"
 | "patch";
 model: string;
 provider?: string;
 inputTokens: number;
 outputTokens: number;
 cacheHitTokens: number;
 cacheWriteTokens: number;
 latencyMs: number;
 success: boolean;
 /** Content-free provider failure category; never stores response/error text. */
 failureKind?: TelemetryFailureKind;
 /** True when provider usage was absent or partial and local estimates were used. */
 usageEstimated?: boolean;
 /** How this route authenticates; subscription usage must never be priced at API rates. */
 billing?: "api" | "subscription";
}

export type ProviderRouteStage = "explore" | "synthesize" | "verify";

export interface ProviderRouteMetric {
 stage: ProviderRouteStage;
 provider: string;
 model: string;
 calls: number;
 successes: number;
 failures?: Partial<Record<TelemetryFailureKind, number>>;
 avgLatencyMs: number;
 inputTokens: number;
 /** Provider prompt-cache tokens, kept split from input/output for quota honesty. */
 cacheReadTokens?: number;
 cacheWriteTokens?: number;
 outputTokens: number;
 /** "estimated" when any contributing call lacked provider usage. */
 usageBasis?: "reported" | "estimated";
 /** Subscription (OAuth) routes are not billable at API prices. */
 billing?: "api" | "subscription";
 /** Stage-local summary quality before deterministic/LLM repair. */
 qualityScore?: number;
 qualityBasis?: "pre-repair-verification";
}

export interface PipelinePhaseTiming {
 phase:
 | "prepare"
 | "recover"
 | "prune"
 | "extract"
 | "explore"
 | "synthesize"
 | "verify"
 | "state"
 | "persist"
 | "damage";
 durationMs: number;
}

export type TelemetryFailureKind =
 | "cancelled"
 | "timeout"
 | "rate-limit"
 | "authentication"
 | "budget"
 | "output-limit"
 | "provider"
 | "persistence"
 | "validation"
 | "verification"
 | "yield"
 | "internal";
export type VerificationGateStage = "post-synthesis" | "post-state";

/** Content-free planner versus verified-summary estimator evidence. */
interface YieldEvidence {
 plannedAfterTokens?: number;
 plannedSavedTokens?: number;
 plannedYield?: number;
 estimatedAfterTokens?: number;
 estimatedSavedTokens?: number;
 estimatedYield?: number;
 retainedTailTokens?: number;
 summaryTokens?: number;
 summaryBudgetTokens?: number;
 targetAfterTokens?: number;
 relaxedSoftBoundaries?: Array<"recent-user-turn" | "anchor" | "topical">;
 hardBoundaryAdjusted?: boolean;
}

export interface CompactMetricsEntry extends YieldEvidence {
 ts: string;
 /** Local-only lifecycle id used to join post-compaction observations. */
 runId?: string;
 metricsSchemaVersion?: 2;
 version?: string;
 failureKind?: TelemetryFailureKind;
 sessionId: string;
 totalCalls: number;
 totalInput: number;
 totalOutput: number;
 totalCacheHit: number;
 totalCacheWrite?: number;
 avgLatency: number;
 cacheHitRate: number;
 /** Deterministic extraction-cache stats, distinct from provider prompt-cache. */
 extractionCacheHits?: number;
 extractionCacheMisses?: number;
 extractionCacheHitRate?: number;
 extractionCacheMissReason?: string;
 profile?: string;
 mode?: CompactionMode;
 tier?: string;
 method?: string;
 model?: string;
 provider?: string;
 runType?: "manual" | "auto" | "tool";
 /** "discarded" = speculative preparation completed but was never applied. */
 status?: "success" | "timeout" | "error" | "dry-run" | "cancelled" | "discarded";
 /** Set when this run's summary came from speculative background preparation. */
 preparation?: "background";
 /** Why prepared work was dropped; only meaningful with status "discarded". */
 preparationDiscardReason?: PreparationDiscardReason;
 /** Creation-to-ready latency of the reused preparation, when known. */
 preparationReadyMs?: number;
 /** Ready-to-apply wait of the reused preparation, when known. */
 preparationWaitMs?: number;
 contextPercent?: number;
 toolPercent?: number;
 tokensBefore?: number;
 tokensSaved?: number;
 pruneSavedTokens?: number;
 chunkCount?: number;
 /** Archived outputs re-read (smart_context read/search hits) since the previous compaction. */
 archivedReads?: number;
 fallbackReason?: string;
 /** Absent for native and pre-10.7.4 records; derive with `summarySourceOf`. */
 summarySource?: SummarySource;
 /** Content-free synthesis fallback labels in occurrence order. */
 generationFallbacks?: string[];
 verificationScore?: number;
 verificationGaps?: number;
 initialVerificationScore?: number;
 deterministicPatchCount?: number;
 llmPatched?: boolean;
 qualityFloorUsed?: boolean;
 remainingVerificationGaps?: number;
 /** Content-free kinds retained when verification fails before state commit. */
 verificationGapKinds?: VerificationGap["kind"][];
 /** Which fail-closed gate rejected the candidate; no summary content is retained. */
 verificationStage?: VerificationGateStage;
 phaseTimings?: PipelinePhaseTiming[];
 durationMs?: number;
 redactions?: number;
 providerRoutes?: ProviderRouteMetric[];
 /** Durable post-apply side effects; compaction itself may still have succeeded. */
 persistenceStatus?: "complete" | "partial";
 persistenceFailures?: string[];
 /** Block engine runs only; every field below is absent on older rows. */
 engine?: "block/1";
 /** 1 reducer on the summary model, 2 retried on the map model, 3 notes only. */
 engineRung?: 1 | 2 | 3;
 mapCalls?: number;
 mapFallbacks?: number;
 /** Block entries passed over as bases because their block could not be read; maps not sent because the request would not fit the model's context window. */
 basesSkipped?: number;
 mapsSkipped?: number;
 /** Peer requests closed because the agent's own reply succeeded; peer requests still open two or more generations after they arrived. */
 peerAnswered?: number;
 peerOpenOver2?: number;
 parseFailures?: number;
 opsApplied?: number;
 opsRejected?: number;
 literalsRejected?: number;
 autoClosed?: number;
 reopened?: number;
 /** Path or command tokens the render marked " (unverified)". */
 proseUnverified?: number;
 /** Absent when usage was estimated, a route is a subscription or a model has no price. */
 costUsd?: number;
 /** Flat, content-free counters of the strict rules (spec 3.6), keyed by name. */
 harm?: Record<string, number>;
 mapInputTokens?: number;
}

/** Content-free reasons speculative preparation can be dropped unused. */
export type PreparationDiscardReason =
 | "ttl"
 | "branch"
 | "config"
 | "session"
 | "superseded"
 | "cancelled"
 | "stale";

export interface TopicBoundary {
 afterIndex: number;
 topic: string;
 priority: "critical" | "high" | "normal" | "low";
 confidence: number;
}

export interface ChunkSummary {
 topic: string;
 startIndex: number;
 endIndex: number;
 summary: string;
 keyDecisions: string[];
 filesModified: string[];
 filesRead: string[];
 filesDeleted: string[];
 priority: "critical" | "high" | "normal" | "low";
}

export interface SmartCompactDetails extends YieldEvidence {
 /** Correlates session_before_compact staging with session_compact commit. */
 runId?: string;
 method: "eesv" | "single-pass" | "heuristic" | "native";
 generationFallbacks?: string[];
 summarySource?: SummarySource;
 chunkCount: number;
 topics: string[];
 readFiles: string[];
 modifiedFiles: string[];
 totalMessages: number;
 totalTokensSummarized: number;
 llmCalls: number;
 profile: CompressionProfile;
 mode?: EffectiveCompactionMode;
 backupPath: string | null;
 tokensSaved: number;
 verified: boolean;
 gaps: string[];
 explorationRounds: number;
 explorationBoundaries: number;
 model: string;
 providerRoutes?: { explore: string; synthesize: string; verify: string };
 version?: string;
 /** Absent when the engine did not measure coverage. */
 qualityScore?: number;
 tokensBefore: number;
 provenance?: VerificationProvenance;
 redactions?: number;
 compactionState?: CompactionState;
 openLoops?: OpenLoop[];
 /** Set by the block engine (11.0.0-rc.2); absent on every earlier entry. */
 engine?: "block/1";
 block?: ContinuityBlock;
 engineRung?: 1 | 2 | 3;
 /** Block entries passed over as bases because their block could not be read; maps not sent because the request would not fit the model's context window. */
 basesSkipped?: number;
 mapsSkipped?: number;
 /** Block engine: identifiers named in user, peer and assistant text (tool results excluded): distinct commit hashes and file references. */
 identifiersSeen?: number;
 /** Block engine: how many of the seen identifiers the rendered handoff still names. */
 identifiersKept?: number;
}


/**
 * Tiny mutable single-slot ref cell. We use it (instead of bare
 * `{ value: T | null }` literals scattered across modules) for shared
 * mutable boundaries between the extension entry point and the
 * orchestrator — e.g. the run-active flag and the external cancellation
 * handle. Named explicitly so its purpose is obvious at the call site.
 *
 * Note: the *pending-compaction* slot intentionally does NOT use `Cell` —
 * it goes through the encapsulated `PendingSlot` API in
 * `src/app/pending-slot.ts` which enforces TTL + session-id invariants.
 */
export interface Cell<T> {
 value: T;
}

export type MetricsSnapshot = Omit<CompactMetricsEntry, "ts" | "sessionId">;

export interface PreparedConversationBackup {
 path: string;
 /** Eager payload retained for compatibility with direct callers. */
 content?: string;
 /** Deferred exact payload; materialized only after native apply confirmation. */
 materialize?: () => string;
 sessionId: string;
 createdAt: string;
 /** Pre-compaction leaf used for an exact, non-duplicating restore fork. */
 branchLeafId?: string;
 contextTokens?: number;
}

export interface PendingCompaction {
 /** Entry id of the block base the summary was staged on (4.5); null when there was none, absent for the old engine. */
 blockBaseEntryId?: string | null;
 /** Unique lifecycle correlation id persisted in compaction details. */
 runId: string;
 /** Set when the run itself asked Pi to apply it (manual run); a rejected candidate then cancels instead of falling back. */
 applyRequested?: boolean;
 /**
  * Runtime-only immutable pricing carried from the prepared run. PendingCompaction
  * lives in the in-memory pending slot (with its callbacks) and is never serialized;
  * this lets revalidation reprice a proven-stale measurement in the same domain.
  */
 usagePricing?: UsagePricing;
 /**
  * Runtime raw kept-tail baseline advanced on every successful revalidation,
  * so revalidating a returned candidate is idempotent: an append is charged
  * once, never twice. Derived from the staging snapshot when absent.
  */
 tailBaselineTokens?: number;
 summary: string;
 firstKeptEntryId: string;
 /** Branch head that produced this summary; must still be in active ancestry. */
 originBranchHeadId: string;
 /** Reader identity and limits captured before preparation; absent proof cannot be reused. */
 readerSignature?: string;
 /** Content proof for the projected snapshot; appended tail messages are allowed. */
 contextSnapshot?: { messageCount: number; hash: string };
 tokensBefore: number;
 details: SmartCompactDetails;
 /** Complete metrics payload, appended only after Pi emits session_compact. */
 metricsSnapshot?: MetricsSnapshot;
 compactionState?: CompactionState;
 /** Exact backup source, written only after native apply confirmation. */
 preparedBackup?: PreparedConversationBackup;
 /**
  * Project id + extraction snapshot for durable-state persistence after
  * Pi confirms the entry via `session_compact`. Consuming in
  * `session_before_compact` only stages the candidate; it is not a commit.
  */
 projectId?: string;
 extraction?: StructuredExtraction;
 /**
  * Originating pi session id. Used by `session_before_compact` to refuse a
  * pending payload that was prepared by a different session (e.g. when two
  * pi sessions share the same Node process via sub-agents). Without this
  * guard, session A's prepared summary could be applied to session B and
  * silently corrupt its conversation.
  */
 sessionId: string;
}

export interface ModelOption {
 value: string;
 label: string;
 model: Model<Api>;
 /**
  * Tri-state tool support hint:
  *   true   - confirmed (cached or known-good provider)
  *   false  - confirmed unsupported (cached after a failed probe)
  *   "probe" - unknown; will be runtime-probed during exploration
  */
 supportsTools: boolean | "probe";
}

export type VerificationGap =
 | { kind: "missing-section"; section: SectionKind }
 | { kind: "missing-file"; path: string }
 | { kind: "missing-read-file"; path: string }
 | { kind: "missing-deleted-file"; path: string }
 | { kind: "missing-error"; message: string; resolved?: boolean }
 | { kind: "missing-constraint"; text: string; /** Where the required rule came from, for diagnosis. */ origin?: string }
 | { kind: "missing-decision"; summary: string; answer?: string }
 | { kind: "missing-goal"; goal: string }
 | { kind: "missing-prior-goal"; prior: string }
 | { kind: "fabricated-file"; ref: string }
 | { kind: "inconsistency"; detail: string }
 | { kind: "unsupported-claim"; claim: string }
 | { kind: "missing-open-loops"; unresolvedCount: number };

export interface VerificationResult {
 ok: boolean;
 gaps: VerificationGap[];
 score: number;
}

/** Resolved raw goal evidence for the deterministic fallback pair policy
 * (user-approved: keep the previously tracked goal and the latest user
 * direction under separate honest labels). Values are raw and bounded —
 * never rendered label text — and carry no authority beyond their source. */
export interface GoalEvidence {
 /** Raw previously-tracked goal anchor, when source-backed evidence exists. */
 prior: string | null;
 /** Raw latest substantive user direction ("user-turn"/"carried-raw"), or
  * opaque carried host text ("carried-text") that must never be re-labeled. */
 direction: string | null;
 directionSource: "user-turn" | "carried-raw" | "carried-text";
 /** True when prior and direction both exist and differ: render both labels. */
 pair: boolean;
 /** Set only by call sites that know the summary under verification is this
  * extension's own deterministic output (fallback floor / zero-call). */
 ownedFallback?: boolean;
}

export interface VerificationProvenance {
 initialScore?: number;
 deterministicPatched: VerificationGap[];
 llmPatched: boolean;
 qualityFloorUsed?: boolean;
 finalScore?: number;
 remainingGaps: VerificationGap[];
}

export interface ExplorationReport {
 boundaries: TopicBoundary[];
 mainGoal: string;
 sessionType: SessionType;
 enrichedConstraints: string[];
 crossReferences: string[];
 statusAssessment: { done: string[]; inProgress: string[]; blocked: string[] };
 criticalContext: string[];
 keyDecisions: string[];
}

export interface MediaAttachment {
 index: number;
 kind: "image" | "file" | "audio" | "video" | "unknown";
 mimeType?: string;
 name?: string;
 sizeBytes?: number;
 source?: string;
}
export interface ExtractionEvidenceOverflow {
 modifiedFiles?: number;
 referencedFiles?: number;
 readFiles?: number;
 deletedFiles?: number;
 errors?: number;
 decisions?: number;
 constraints?: number;
 topics?: number;
 timeline?: number;
 mediaAttachments?: number;
}

export interface StructuredExtraction {
 modifiedFiles: Array<{
  path: string;
  toolCalls: number;
  lastModifiedIndex: number;
 }>;
 readFiles: string[];
 deletedFiles: string[];
 /** File paths grounded in compacted source evidence but not necessarily touched by a tool. */
 referencedFiles?: string[];
 mediaAttachments?: MediaAttachment[];
 errors: Array<{
  index: number;
  tool: string;
  message: string;
  retryAttempted: boolean;
  resolved: boolean;
  /** Stable failed-operation identity used to reconcile incremental retries without source messages. */
  operationSignature?: string;
  /** Window index of the result that resolved it, when one did. */
  resolvedAt?: number;
 }>;
 decisions: Array<{
  index: number;
  type: "explicit" | "implicit";
  summary: string;
  userResponse?: string;
 }>;
 constraints: Array<{
  index: number;
  text: string;
  category: "requirement" | "preference" | "prohibition";
  confidence: number;
  /** Set only when mining saw the user type this rule as a live human turn;
   *  carried summaries and custom/peer quotes never get it. */
  origin?: "human";
 }>;
 topics: Array<{
  startIndex: number;
  endIndex: number;
  primaryFile: string | null;
  type: "implementation" | "debugging" | "exploration" | "review";
  errorDensity: number;
 }>;
 timeline: Array<{ index: number; event: string; summary: string }>;
 mainGoal: string | null;
 lastUserMessages: string[];
 lastErrors: string[];
 messageCount: number;
 /** Counts of older, lower-priority evidence omitted from the bounded summary domain. */
 evidenceOverflow?: ExtractionEvidenceOverflow;
}

export interface LlmChunk {
 startIndex: number;
 endIndex: number;
 tokenEstimate: number;
 topic: string;
 priority: "critical" | "high" | "normal" | "low";
 messages: LlmMessage[];
}

export interface LlmMessage {
 /** Includes system: the host's system turns pass its message converter unchanged. */
 role: "user" | "assistant" | "toolResult" | "system";
 content?: unknown;
 isError?: boolean;
 toolCallId?: string;
 /**
  * Optional tool name on `toolResult` messages. Some providers require it
  * alongside `toolCallId` (Anthropic), others ignore it. We store it when
  * we know it so the explore-loop can round-trip the metadata back to the
  * provider without re-fetching the original toolCall block.
  */
 toolName?: string;
 nestedCalls?: NestedToolCalls;
 timestamp?: number;
 /** Extension that injected this message (Pi custom_message); convertToLlm presents it as a user turn. Never human input. */
 customType?: string;
}

export interface CacheAwareOptions {
 apiKey?: string;
 headers?: ProviderHeaders;
 maxTokens?: number;
 maxRetries?: number;
 codexWatchdogMs?: number;
 signal?: AbortSignal;
 reasoning?: ThinkingLevel;
 cacheRetention?: "none" | "short" | "long";
 sessionId?: string;
}

/**
 * Compact summary of an entry-ID list used for cache prefix matching.
 *
 * Storing the full id array on disk balloons the cache file linearly with
 * session length (5k msgs ⇒ ~100KB rewritten on every compact). The fingerprint
 * captures everything `extractWithCache` actually checks:
 *
 *  - `count` — array length, used to bound the prefix verification.
 *  - `prefixHash` — sha256 over `ids.join("\n")`, used to *prove* the cached
 *    prefix is a prefix of the current run without storing the full list.
 *  - `tail` — last few ids verbatim, used as a fast first-line sanity check
 *    before computing the hash. Cheap O(K) string compare.
 */
export interface EntryIdFingerprint {
 count: number;
 prefixHash: string;
 tail: string[];
}

export interface CachedExtraction {
 lastMessageIndex: number;
 extraction: StructuredExtraction;
 messageCount: number;
 timestamp: number;
 /** First/last entry IDs for branch-aware cache invalidation */
 firstEntryId?: string;
 lastEntryId?: string;
 /** Compact branch fingerprint. */
 entryIdsFp?: EntryIdFingerprint;
 /** Compact pruned fingerprint. */
 keptEntryIdsFp?: EntryIdFingerprint;
 /** Hash of the exact pruned message domain; IDs alone do not capture context edits. */
 messagePrefixHash?: string;
 /** Package VERSION that wrote this cache. Missing/old/malformed stamps are
  *  cache misses: fingerprints prove the message domain, not the extractor. */
 generation?: string;
}

/** An open loop — unresolved task detected during compaction */
export interface OpenLoop {
 id: string;
 type: "bugfix" | "follow-up" | "blocked" | "pending" | "retry";
 priority: "critical" | "high" | "normal" | "low";
 status: "open" | "in-progress" | "resolved";
 summary: string;
 files: string[];
 sourceIndex?: number;
}

export interface LoopOverride {
 id: string;
 summaryKey: string;
 status?: OpenLoop["status"];
 priority?: OpenLoop["priority"];
 pinned?: boolean;
}

type ContinuityFactKind = "decision" | "constraint" | "error" | "loop";
export interface ContinuityOverride {
 id: string;
 kind: ContinuityFactKind;
 summaryKey: string;
 status: "active" | "resolved" | "superseded";
 replacement?: string;
 updatedAt: number;
}

/** Durable scope for state reuse: project identity + session + branch ancestry. */
export interface ContinuityScope {
 /** 2: the legacy state. 3: the block engine's padded override payload (5.3), which every reader of 2 skips by this check. */
 schemaVersion: 2 | 3;
 projectId: string;
 sessionId: string;
 branchHeadId?: string;
 /** Bounded active ancestry used to resolve facts without touching siblings. */
 branchAncestryIds?: string[];
}

/** One line of the block's history: what a generation finished, or what was said in its window. History, not state: no status, no authority, never read by applyOps. */
export interface BlockRecentItem {
 kind: "done" | "said";
 /** done: one line of the reducer's outcome text; said: a verbatim quote of one peer or user message */
 text: string;
 gen: number;
 /** said only: the sender named in the message header, or "user" */
 from?: string;
 /** said only, peer only: the id in the message header, so a window overlap does not quote a message twice */
 messageId?: string;
 /** how the line got there: a quote the reducer nominated, code filled, or code chose as the generation's rules; an outcome the reducer wrote or code took from a modified file */
 by?: "nominated" | "filled" | "rules" | "outcome" | "file";
 /** said only: who said it, read from the message. A line without it is shown as a peer line, whatever its name. */
 origin?: "peer" | "user";
}

/** The continuity block: the only state the block engine carries between compactions (engine "block/1"). */
export type BlockKind = "constraint" | "decision" | "issue";
export type BlockOrigin = "user" | "peer" | "model" | "observed";

export interface BlockEntry {
 /** kind letter + block.seq, assigned by code and never reused: "c3", "d2", "i7" */
 id: string;
 kind: BlockKind;
 /** decision / issue: at most 300 chars; constraint: a contained, scrubbed user or peer quote, stored whole */
 text: string;
 status: "open" | "closed" | "superseded";
 /** peer = an agent_mesh request; never promoted to user */
 origin: BlockOrigin;
 /** branch entry ids inside block.cover: opening evidence first, closing evidence appended */
 ev: string[];
 rejected?: string;
 /** issue only: signature of the failing call */
 sig?: string;
 by?: string;
 gen: number;
 born: number;
 /** peer only: sender name copied from the message header */
 from?: string;
 /** peer only: the id in the message header; the agent's own successful reply to it closes the entry */
 messageId?: string;
 closedGen?: number;
}

export interface ContinuityBlock {
 v: 1;
 /** +1 per compaction */
 gen: number;
 /** next id counter */
 seq: number;
 /** latest user direction (a code-copied quote or a reducer line) */
 goal: string | null;
 /** first and last branch entry id this generation compacted */
 cover: { from: string; to: string };
 entries: BlockEntry[];
 /** this generation's drop / reject notices, rendered into the handoff, then cleared */
 notes?: string[];
 /** The newest outcomes and quotes, bounded by fitBlock; absent on blocks written before it existed, which read as no history */
 recent?: BlockRecentItem[];
}

export type BlockOp =
 | { op: "add"; kind: BlockKind; lit?: string; text?: string; rejected?: string; ev?: string[] }
 | { op: "update"; id: string; lit?: string; text?: string; rejected?: string; ev?: string[] }
 | { op: "close"; id: string; ev: string[] }
 | { op: "reopen"; id: string; ev: string[] }
 | { op: "supersede"; id: string; kind?: BlockKind; lit?: string; text?: string; ev: string[] };

export interface ProgressItem { t: string; s: "observed" | "planned"; ev?: string[] }

export interface ReducerOutput {
 goal?: { lit: string } | { text: string };
 ops: BlockOp[];
 /** ops of the reply that were not objects and were dropped */
 droppedOps?: number;
 done: ProgressItem[];
 inFlight: ProgressItem[];
 /** the first item is the single next action */
 next: string[];
 blocker?: string;
 /** q<n> of at most four QUOTES entries: the peer and user messages to carry verbatim */
 quotes?: string[];
}

/** A contained literal of the scan's index: { m, s, role } from a map note, resolved by code. */
export interface BlockLiteral {
 text: string;
 entryId: string;
 role: "constraint" | "path" | "command" | "error";
 origin: BlockOrigin;
 from?: string;
 messageId?: string;
}

/** Structured machine-readable compaction state */
export interface CompactionState {
 goal: string | null;
 /** Deterministic extraction identity; unlike `goal`, never stores an LLM paraphrase. */
 goalKey?: string;
 /** Raw previously-tracked goal anchor kept by deterministic fallback runs
  * (user-approved pair policy). Never holds rendered label text; a successful
  * LLM semantic goal clears it. Additive optional; absent on legacy states. */
 priorGoal?: string;
 decisions: Array<{
  id: string;
  summary: string;
  userResponse?: string;
  type: "explicit" | "implicit";
 }>;
 constraints: Array<{
  id: string;
  text: string;
  category: "requirement" | "preference" | "prohibition";
  confidence: number;
  /** Durable copy of the extraction origin: the rule was typed by the user in
   *  an earlier window. Additive optional; absent on legacy states. */
  origin?: "human";
 }>;
 modifiedFiles: string[];
 readFiles: string[];
 deletedFiles: string[];
 unresolvedErrors: Array<{
  id: string;
  message: string;
  tool: string;
  files: string[];
 }>;
 resolvedErrors: Array<{ id: string; message: string; tool: string }>;
 openLoops: OpenLoop[];
 loopOverrides?: LoopOverride[];
 factOverrides?: ContinuityOverride[];
 scope?: ContinuityScope;
 topics: Array<{ title: string; type: string; priority: string }>;
 nextActions: string[];
 criticalContext: string[];
 sessionType: SessionType;
 compactionVersion: string;
 updatedAt?: number;
}

/** Shared session message entry type (branch entry filter) */
export interface SessionMessageEntry {
 type: "message";
 id: string;
 message: LlmMessage;
 /** Set for custom messages: `message` is their convertToLlm user turn, which drops the type. */
 customType?: string;
 /** Intentional host projection: never replace it with raw JSONL content. */
 contextEdited?: boolean;
}

export interface ProgressState {
 phase: number;
 phaseName: string;
 detail: string;
 extraction?: StructuredExtraction;
 explorationRounds?: number;
 totalBatches?: number;
 currentBatch?: number;
 model?: string;
 profile?: string;
 mode?: CompactionMode;
}
