/**
 * Constants, prompts, and profile defaults.
 */

import type { CompactConfig, CompressionProfile, EffectiveCompactionMode, ProfileConfig } from "./types.ts";

/**
 * Single-source-of-truth note: this literal is rewritten in place by
 * `scripts/sync-version.ts` (wired to `prebuild`/`prepublishOnly`) from
 * `package.json#version`. Do not hand-edit this line for releases; bump
 * package.json and run `bun run sync-version`.
 */
export const VERSION = "11.2.2";

export const MEMORY_STATUS_TYPE = "smart-compact-memory-status";
/** Engine tag a block-engine compaction writes into its details; the base is read back only from entries carrying it. */
export const BLOCK_ENGINE_ID = "block/1";
export const CONSTRAINT_STORE_CAP = 2_000;

/**
 * Opt-in components that are not installed with the extension: optional peer
 * dependencies in package.json, pinned to the versions the release audit
 * exercises. The audit fails if these drift from the manifest.
 */
export const OPTIONAL_COMPONENTS = {
 mnemopi: { name: "@oh-my-pi/pi-mnemopi", version: "19.6.1", enables: "Mnemopi memory store" },
 bun: { name: "bun", version: "1.4.5", enables: "Mnemopi worker runtime when no Bun 1.3.14+ is on PATH" },
} as const;
export const CHARS_PER_TOKEN = 3.8;
export const MIN_COMPACTION_SAVING_RATIO = 0.1;
export const ESTIMATOR_ROUNDING_TOLERANCE_TOKENS = 1;
/** Share of the planned post-compaction target a rendered handoff may overshoot. */
export const YIELD_TARGET_TOLERANCE_RATIO = 0.05;
/** Space reserved in the window plan for handoff sections added after reduction. */
export const POST_SUMMARY_RESERVE_RATIO = 0.25;
/** Upper bound used to price open work in the window plan. */
export const MAX_STATE_OPEN_LOOPS = 25;
/** Auto compaction must yield to native recovery instead of blocking the host indefinitely. */
export const AUTO_TRIGGER_TIMEOUT_CAP_MS = 300_000;
/** Provider-call ceiling for the synchronous session_before_compact hook. */
export const AUTO_TRIGGER_MAX_LLM_CALLS = 4;
/** Reasoning models spend output tokens on thinking before visible text (MiniMax ignores budget_tokens). */
export const REASONING_OUTPUT_HEADROOM_TOKENS = 16_384;
/** Suppress proactive settled-trigger churn after any confirmed compaction. */
export const SETTLED_TRIGGER_COOLDOWN_MS = 10 * 60_000;
/**
 * Minimum uncached prompt tokens (input + cacheWrite) for a host request to
 * count as a prompt-cache rebuild. Anthropic caches need >=1024-4096-token
 * prefixes and every turn legitimately re-sends the new tail uncached (tool
 * results, user input: routinely a few thousand tokens); 16k sits clearly
 * above that tail noise while staying far below a real prefix rebuild.
 */
export const REBUILD_MIN_TOKENS = 16_384;

/** Consecutive large zero-read requests before a route is flagged cache-inactive. */
export const CACHE_INACTIVE_ROUTE_MIN_REQUESTS = 3;
/** Prompt floor for the inactive-route streak; covers every documented provider minimum. */
export const CACHE_INACTIVE_ROUTE_MIN_PROMPT_TOKENS = 4_096;
/** First-party Anthropic long-context pricing starts above this many prompt tokens. */
export const LONG_CONTEXT_PRICING_THRESHOLD_TOKENS = 200_000;
/**
 * Further requests within which a warm-cache automatic trim must pay back its
 * prefix rewrite; sessions rarely run that many requests without another prefix change.
 */
export const AUTO_TRIM_BREAK_EVEN_REQUESTS = 24;
/** Server-side budget for one Hindsight recall; rendered output is also capped locally. */
export const HINDSIGHT_RECALL_MAX_TOKENS = 2048;

/** Positive per-run bounds shared by CLI and tool arguments; config separately allows 0 as a mode-derived sentinel. */
export const BUDGET_LIMITS = {
 CALLS: { min: 1, max: 100 },
 INPUT_TOKENS: { min: 10_000, max: 1_000_000 },
 LATENCY_MS: { min: 5_000, max: 600_000 },
} as const;

/** Transcript tag for Pi custom messages; the reducer names the same label. */
export const EXTENSION_MESSAGE_LABEL = "Extension message";
/** customType of a user-requested backup restore: the user's own transcript, so it keeps user provenance. */
export const RESTORE_CUSTOM_TYPE = "smart-compact-restore";
/** customType of a peer message that the agent-mesh extension delivers into the session. */
export const AGENT_MESH_TYPE = "agent_mesh";

export const MODE_FOR_PROFILE = {
 light: "thorough",
 balanced: "balanced",
 aggressive: "fast",
} as const satisfies Record<CompressionProfile, EffectiveCompactionMode>;

export const PROFILES: Record<CompressionProfile, ProfileConfig> = {
 light: {
  summaryBudgetTokens: 10000,
  keepRecentTokens: 30000,
  singlePassMaxTokens: 40000,
  batchMaxTokens: 30000,
 },
 balanced: {
  summaryBudgetTokens: 6000,
  keepRecentTokens: 20000,
  singlePassMaxTokens: 30000,
  batchMaxTokens: 24000,
 },
 aggressive: {
  summaryBudgetTokens: 3000,
  keepRecentTokens: 10000,
  singlePassMaxTokens: 20000,
  batchMaxTokens: 18000,
 },
};

export const PROFILE_NUMERIC_BOUNDS = {
 summaryBudgetTokens: [256, 100_000],
 keepRecentTokens: [1_000, 500_000],
 singlePassMaxTokens: [1_000, 500_000],
 batchMaxTokens: [1_000, 500_000],
} as const;

/** Status warns above this model window when maxContextTokens is off. */
export const LARGE_CONTEXT_WINDOW_TOKENS = 400_000;

export const CONFIG_NUMERIC_LIMITS = {
 minContextPercent: { min: 0, max: 100, integer: false },
 prepareContextPercent: { min: 0, max: 100, integer: false },
 autoTriggerTimeoutMs: { min: 1_000, max: 300_000, integer: true },
 maxLlmCalls: { min: 0, max: 100, integer: true },
 maxLlmInputTokens: { min: 0, max: 1_000_000, integer: true },
 maxContextTokens: { min: 16_384, max: 2_000_000, integer: true, zeroOrRange: true },
 maxLatencyMs: {
  min: 5_000,
  max: 7_200_000,
  integer: true,
  zeroOrRange: true,
 },
 pendingTtlMs: { min: 1_000, max: 3_600_000, integer: true },
 hindsightTimeoutMs: { min: 1_000, max: 60_000, integer: true },
} as const;

export const DEFAULT_CONFIG: CompactConfig = {
 mode: "auto" as const,
 profiles: PROFILES,
 summaryModel: null,
 segmentationModel: null,
 summaryThinkingLevel: "minimal" as const,
 segmentationThinkingLevel: "minimal" as const,
 agentToolAccess: "inherit" as const,
 toolLoading: "eager" as const,
 autoTrigger: true,
 showStatus: true,
 autoTriggerStrategy: "settled" as const,
 autoTriggerTimeoutMs: 300000,
 backupEnabled: true,
 backupDir: "",
 minContextPercent: 80, // Two phases: early cleanup, then compaction; tool share is not fullness.
 prepareContextPercent: null, // Auto: adaptive lead before minContextPercent
 maxContextTokens: 0, // 0 = off; else caps the window used by automatic trigger/preparation percentages
 requireApproval: true,
 scrubSecrets: true,
 scrubPii: false,
 maxLlmCalls: 8,
 maxLlmInputTokens: 0,
 maxLatencyMs: 0,
 pendingTtlMs: 300000,
 memoryBackend: "mnemopi" as const,
 hindsightBaseUrl: null,
 hindsightBankId: null,
 hindsightApiKeyEnv: null,
 hindsightTimeoutMs: 12000,
 mnemopiDataDir: null,
 artifactOffloadEnabled: false,
 contextHygieneEnabled: true,
 contextNavigationEnabled: true,
 contextRecallEnabled: true,
 contextPivotEnabled: true,
 contextCacheRetention: "auto" as const,
 pinPaths: [],
};

export const NO_OP_RE =
 /applied:\s*0\b|no changes applied|nothing to (?:do|change)|\b0 edits? applied/i;

// ── Log prefix ──
export const LOG_PREFIX = "[smart-compact]";

// ── Thresholds ──
export const MIN_TOKEN_THRESHOLD = 5000;

// ── Backup retention policy ──
//
// Backups are written every successful compaction; without retention the
// directory grows without bound. We cap by both count (most recent N kept)
// and age (anything older is dropped). Pruning runs asynchronously so the
// compact path doesn't pay the readdir/stat cost in the hot loop.
export const BACKUP_MAX_FILES = 20;
export const BACKUP_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

// ── Shared durations (eliminate duplicated 7d×3 / 1h×2 inline literals) ──
export const FIVE_MINUTES_MS = 5 * 60 * 1000;
export const ONE_HOUR_MS = 60 * 60 * 1000;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
export const STATE_SNAPSHOT_MAX_FILES = 64;

// Filename prefix used only to prune caches from older releases.
export const EXTRACTION_CACHE_PREFIX = "compact-extraction-";

// ── ID prefixes (were inline string literals scattered across modules) ──
export const ID_PREFIX = {
 PROJECT: "proj-",
 COMPACT_SESSION: "sc-",
 MULTI_TOOL_USE_SYNTHETIC: "mtu_",
 OPEN_LOOP: "loop-",
 DECISION: "decision-",
 ERROR: "error-",
} as const;

// ── Tuning factors (calibration EMA/clamp + constraint confidence) ──
export const TUNING = {
 EMA_PREV: 0.7,
 EMA_SAMPLE: 0.3,
 CALIBRATION_CLAMP_MIN: 0.3,
 CALIBRATION_CLAMP_MAX: 3.0,
 CONFIDENCE_HIGH: 0.85,
 CONFIDENCE_MEDIUM: 0.8,
 CONFIDENCE_LOW: 0.6,
} as const;

// ── Truncation budgets (named, not inline literals) ──
export const TRUNC = {
 // storage caps (extraction produces, state re-caps defensively)
 MESSAGE: 300,
 ERROR_DETAIL: 500,
 DECISION_SUMMARY: 200,
 USER_RESPONSE: 300,
 CONSTRAINT_TEXT: 300,
 OPEN_LOOP_SUMMARY: 120,
 TIMELINE_EVENT: 150,
 TIMELINE_ERROR: 100,
 // prompt / context snippets
 SNIPPET: 80,
 PREVIEW: 150,
 PREVIEW_MID: 200,
 DETAIL: 300,
 PREVIEW_LONG: 400,
 PREVIEW_XL: 500,
 PREVIOUS_SUMMARY: 12_000,
 CONTINUITY_CAPSULE: 4_000,
 DECISION_DETAIL: 60,
 TOPIC_LABEL: 100,
 // hash / id / display
 PROJ_ID_HASH: 12,
 CONV_HASH: 8,
 RESULT_GAPS: 5,
 SESSION_ID_DISPLAY: 20,
 ERROR_SNIPPET: 30,
 TIMELINE_DISPLAY: 10,
 BACKUP_PREVIEW_LINES: 5,
 FINGERPRINT_SEG: 2,
} as const;

// ── Pruning ──
export const MAX_TOOL_OUTPUT_CHARS = 800;

// ── Error detection (shared by pruning + extraction) ──
/** Shell-output patterns signalling a likely error even in a non-`isError` result. */
export const LIKELY_ERROR_RE =
 /(?:command not found|no such file|permission denied|syntax error|cannot find|module not found|compilation error|build failed|test failed|^FAIL\b|ERROR:)/i;
/** Conservative risk lines kept in a trim marker's digest (errors, failures, warnings, exits). */
export const TRIM_RISK_LINE_RE =
 /\b(?:error|fail(?:ed|ure)|warn(?:ing)?|exception|traceback|panic|exit code|exited with|command not found|permission denied|ENOENT|EACCES)\b/i;
/** Trim marker digest bounds: line 1 always kept; later lines dropped from the end to fit. */
export const TRIM_MARKER_MAX_LINES = 6;
export const TRIM_MARKER_MAX_CHARS = 400;
/** Schema cap for agent prose (rewind reports, anchor summaries, pivot carryovers): far above
 * every in-context budget, so an overlong text is shortened once instead of rejected and retried. */
export const AGENT_TEXT_MAX_CHARS = 262_144;
/** How far forward to look for a retry of the same tool after an error. */
export const ERROR_RETRY_WINDOW = 6;
/** How far forward to look for that retry's resolving (non-error) result. */
export const ERROR_RESOLVE_WINDOW = 10;
/** Handoff seed cap (same as a pivot carryover); recall gets a bounded share. */
export const HANDOFF_MAX_CHARS = 16_000;
export const HANDOFF_PREVIEW_LINES = 12;
export const HANDOFF_RECALL_MAX_CHARS = 6_000;
export const HANDOFF_RECALL_LIMIT = 5;
/** Parent sessions `smart_context scope=lineage` follows through `parentSession` headers, and the largest file it loads. */
export const LINEAGE_MAX_DEPTH = 3;
export const LINEAGE_MAX_FILE_BYTES = 64 * 1024 * 1024;

// ── Per-run metrics buffer ──
// MetricsSink keeps at most this many records; once exceeded it trims to half.
export const METRICS_BUFFER_MAX = 200;
// Append-only runtime JSONL logs are tail-read and capped on disk. Five MiB
// keeps thousands of recent runs without allowing years of silent growth.
export const RUNTIME_LOG_MAX_BYTES = 5 * 1024 * 1024;

// ── Config keys ──
export const CONFIG_KEY = "smartCompact";
export const CONFIG_KEY_ALT = "semanticCompact";
