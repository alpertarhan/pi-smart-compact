import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CONFIG_NUMERIC_LIMITS, DEFAULT_CONFIG, MODE_FOR_PROFILE, PROFILE_NUMERIC_BOUNDS } from "../constants.ts";
import { home, settingsFile } from "../infra/paths.ts";
import { COMPRESSION_PROFILES, EFFECTIVE_COMPACTION_MODES, type CompressionProfile, type ProfileConfig } from "../types.ts";
import { reportIssue } from "./issues.ts";
import { isPlainObject, isOneOf } from "./type-guards.ts";
import type { GlobalConfigPath } from "./config.ts";

const VALID_MODES = ["auto", ...EFFECTIVE_COMPACTION_MODES] as const;
const VALID_AUTO_TRIGGER_STRATEGIES = ["native-hook", "settled", "background"] as const;
const VALID_AGENT_TOOL_ACCESS = ["inherit", "enabled", "disabled"] as const;
const VALID_TOOL_LOADING = ["lazy", "eager", "off"] as const;
const VALID_CACHE_RETENTION = ["auto", "long"] as const;
const VALID_THINKING_LEVELS = [
 "minimal",
 "low",
 "medium",
 "high",
 "xhigh",
 "max",
] as const;
const BOOLEAN_KEYS = [
 "autoTrigger",
 "showStatus",
 "backupEnabled",
 "requireApproval",
 "scrubSecrets",
 "scrubPii",
 "artifactOffloadEnabled",
 "contextHygieneEnabled",
 "contextNavigationEnabled",
 "contextRecallEnabled",
 "contextPivotEnabled",
] as const satisfies readonly GlobalConfigPath[];
const NULLABLE_MODEL_KEYS = [
 "summaryModel",
 "segmentationModel",
] as const satisfies readonly GlobalConfigPath[];
const THINKING_KEYS = [
 "summaryThinkingLevel",
 "segmentationThinkingLevel",
] as const satisfies readonly GlobalConfigPath[];
export const PROFILE_NUMERIC_KEYS = [
 "summaryBudgetTokens",
 "keepRecentTokens",
 "singlePassMaxTokens",
 "batchMaxTokens",
] as const satisfies readonly (keyof ProfileConfig)[];

/** >0 while validating a prospective write: that state is not on disk, so nothing is reported. */
let prospectiveValidation = 0;

export function configIssue(key: string, message: string): void {
 if (prospectiveValidation > 0) return;
 reportIssue({
  key: "config." + key,
  message:
   "settings.json: " +
   message.replace(/^smart-compact config: /, "") +
   " Fix it in " + settingsFile() + " or /smart-compact settings.",
 });
}

function discard(
 sc: Record<string, unknown>,
 key: string,
 message: string,
): void {
 configIssue(key, message);
 delete sc[key];
}

function validateBasicFields(sc: Record<string, unknown>): void {
 if (!("agentToolAccess" in sc) && typeof sc.agentToolEnabled === "boolean") {
  configIssue(
   "agentToolEnabled",
   "agentToolEnabled is deprecated; converted to agentToolAccess for now.",
  );
  sc.agentToolAccess = sc.agentToolEnabled ? "enabled" : "disabled";
 }
 delete sc.agentToolEnabled;
 if (
  "agentToolAccess" in sc &&
  !isOneOf(VALID_AGENT_TOOL_ACCESS, sc.agentToolAccess)
 ) {
  discard(
   sc,
   "agentToolAccess",
   "smart-compact config: agentToolAccess must be inherit|enabled|disabled.",
  );
 }
 if ("toolLoading" in sc && !isOneOf(VALID_TOOL_LOADING, sc.toolLoading)) {
  discard(sc, "toolLoading", "smart-compact config: toolLoading must be lazy|eager|off.");
 }
 if ("contextCacheRetention" in sc && !isOneOf(VALID_CACHE_RETENTION, sc.contextCacheRetention)) {
  discard(sc, "contextCacheRetention", "smart-compact config: contextCacheRetention must be auto|long.");
 }
 if (sc.mode === "aggressive") {
  configIssue("mode", "mode 'aggressive' is deprecated; using 'fast'.");
  sc.mode = MODE_FOR_PROFILE.aggressive;
 }
 if ("mode" in sc && !isOneOf(VALID_MODES, sc.mode)) {
  discard(
   sc,
   "mode",
   "smart-compact config: invalid mode '" +
   sc.mode +
   "', expected auto|fast|balanced|thorough. Using default 'auto'.",
  );
 }
 if ("profile" in sc && !isOneOf(COMPRESSION_PROFILES, sc.profile)) {
  discard(
   sc,
   "profile",
   "smart-compact config: invalid profile '" +
   sc.profile +
   "', expected light|balanced|aggressive. Using default 'balanced'.",
  );
 }
 if (
  "autoTriggerStrategy" in sc &&
  !isOneOf(VALID_AUTO_TRIGGER_STRATEGIES, sc.autoTriggerStrategy)
 ) {
  discard(
   sc,
   "autoTriggerStrategy",
   "smart-compact config: autoTriggerStrategy must be native-hook|settled|background, got " +
   String(sc.autoTriggerStrategy) +
   ". Using default '" +
   DEFAULT_CONFIG.autoTriggerStrategy +
   "'.",
  );
 }
 for (const key of BOOLEAN_KEYS) {
  if (key in sc && typeof sc[key] !== "boolean") {
   discard(
    sc,
    key,
    "smart-compact config: " +
    key +
    " must be boolean, got " +
    typeof sc[key],
   );
  }
 }
 for (const key of NULLABLE_MODEL_KEYS) {
  if (key in sc && sc[key] !== null && typeof sc[key] !== "string") {
   discard(
    sc,
    key,
    "smart-compact config: " +
    key +
    " must be string|null, got " +
    typeof sc[key],
   );
  }
 }
 for (const key of THINKING_KEYS) {
  const value = sc[key];
  if (
   key in sc &&
   value !== null &&
   !(
    typeof value === "string" &&
    isOneOf(VALID_THINKING_LEVELS, value)
   )
  ) {
   discard(
    sc,
    key,
    "smart-compact config: " +
    key +
    " must be minimal|low|medium|high|xhigh|max|null.",
   );
  }
 }
}

/** Per-profile chunk sizes were removed with the chunked pipeline; the value is each profile's last default. */
const REMOVED_PROFILE_KEYS: Readonly<Record<string, Readonly<Record<CompressionProfile, number>>>> = {
 minChunkTokens: { light: 800, balanced: 500, aggressive: 300 },
 maxChunkTokens: { light: 12000, balanced: 8000, aggressive: 6000 },
};

function validateProfiles(sc: Record<string, unknown>): void {
 if (!("profiles" in sc)) return;
 if (
  !isPlainObject(sc.profiles)
 ) {
  discard(
   sc,
   "profiles",
   "smart-compact config: profiles must be an object, got " +
   typeof sc.profiles,
  );
  return;
 }
 const profiles = sc.profiles as Record<string, unknown>;
 for (const [profileName, value] of Object.entries(profiles)) {
  if (!isOneOf(COMPRESSION_PROFILES, profileName)) {
   discard(
    profiles,
    profileName,
    "smart-compact config: ignoring unknown profile override '" +
    profileName +
    "'.",
   );
   continue;
  }
  if (!isPlainObject(value)) {
   discard(
    profiles,
    profileName,
    "smart-compact config: profile '" +
    profileName +
    "' must be an object.",
   );
   continue;
  }
  const profileCfg = value;
  for (const [key, raw] of Object.entries(profileCfg)) {
   const removed = REMOVED_PROFILE_KEYS[key];
   if (removed) {
    if (raw !== removed[profileName as CompressionProfile]) {
     configIssue("profiles." + profileName + "." + key, "profiles." + profileName + "." + key + " was removed and is ignored.");
    }
    delete profileCfg[key];
    continue;
   }
   if (!isOneOf(PROFILE_NUMERIC_KEYS, key)) {
    discard(
     profileCfg,
     key,
     "smart-compact config: ignoring unknown profile key '" +
     profileName +
     "." +
     key +
     "'.",
    );
    continue;
   }
   const [min, max] =
    PROFILE_NUMERIC_BOUNDS[key as keyof typeof PROFILE_NUMERIC_BOUNDS];
   if (
    typeof raw !== "number" ||
    !Number.isSafeInteger(raw) ||
    raw < min ||
    raw > max
   ) {
    discard(
     profileCfg,
     key,
     "smart-compact config: profile '" +
     profileName +
     "." +
     key +
     "' must be an integer in " +
     min +
     "–" +
     max +
     ".",
    );
   }
  }
 }
}

interface NumericRule {
 key: string;
 valid: (value: number) => boolean;
 message: (value: unknown) => string;
}

function validNumericLimit(
 key: keyof typeof CONFIG_NUMERIC_LIMITS,
 value: number,
): boolean {
 const limit = CONFIG_NUMERIC_LIMITS[key];
 return (
  Number.isFinite(value) &&
  (!limit.integer || Number.isSafeInteger(value)) &&
  ((value >= limit.min && value <= limit.max) ||
   ("zeroOrRange" in limit && limit.zeroOrRange && value === 0))
 );
}

const NUMERIC_RULES: readonly NumericRule[] = [
 {
  key: "autoTriggerTimeoutMs",
  valid: (value) => validNumericLimit("autoTriggerTimeoutMs", value),
  message: (value) =>
   "smart-compact config: autoTriggerTimeoutMs must be 1000–300000, got " +
   value +
   ". Using default " +
   DEFAULT_CONFIG.autoTriggerTimeoutMs +
   "ms.",
 },
 {
  key: "maxLlmCalls",
  valid: (value) => validNumericLimit("maxLlmCalls", value),
  message: () =>
   "smart-compact config: maxLlmCalls must be 0–100; 0 uses the selected mode cap.",
 },
 {
  key: "maxLlmInputTokens",
  valid: (value) => validNumericLimit("maxLlmInputTokens", value),
  message: () =>
   "smart-compact config: maxLlmInputTokens must be 0–1000000; 0 uses the mode cap.",
 },
 {
  key: "maxContextTokens",
  valid: (value) => validNumericLimit("maxContextTokens", value),
  message: () =>
   "smart-compact config: maxContextTokens must be 0 or 16384–2000000; using 0 (off).",
 },
 {
  key: "maxLatencyMs",
  valid: (value) => validNumericLimit("maxLatencyMs", value),
  message: () =>
   "smart-compact config: maxLatencyMs must be 0 or 5000–7200000; 0 means unlimited.",
 },
 {
  key: "pendingTtlMs",
  valid: (value) => validNumericLimit("pendingTtlMs", value),
  message: () =>
   "smart-compact config: pendingTtlMs must be 1000–3600000 (staged summary TTL).",
 },
 {
  key: "hindsightTimeoutMs",
  valid: (value) => validNumericLimit("hindsightTimeoutMs", value),
  message: () =>
   "smart-compact config: hindsightTimeoutMs must be 1000–60000; using default.",
 },
 {
  key: "minContextPercent",
  valid: (value) => validNumericLimit("minContextPercent", value),
  message: (value) =>
   "smart-compact config: minContextPercent must be 0–100, got " +
   value +
   ". Using default " +
   DEFAULT_CONFIG.minContextPercent +
   ".",
 },
];

function validateLimits(sc: Record<string, unknown>): void {
 for (const rule of NUMERIC_RULES) {
  if (!(rule.key in sc)) continue;
  const value = sc[rule.key];
  if (typeof value !== "number" || !rule.valid(value)) {
   discard(sc, rule.key, rule.message(value));
  }
 }
 if (
  "backupDir" in sc &&
  sc.backupDir !== undefined &&
  typeof sc.backupDir !== "string"
 ) {
  discard(
   sc,
   "backupDir",
   "smart-compact config: backupDir must be a string, got " +
   typeof sc.backupDir +
   ". Using default.",
  );
 } else if (typeof sc.backupDir === "string" && sc.backupDir.trim()) {
  // A relative path would resolve against the process cwd and land backups inside a project.
  const value = sc.backupDir.trim();
  if (!isValidMnemopiDataDir(value)) {
   discard(
    sc,
    "backupDir",
    "smart-compact config: backupDir must be an absolute or ~/ path (relative paths are not allowed); using the default directory.",
   );
  } else {
   sc.backupDir = value.startsWith("~/") ? path.join(home(), value.slice(2)) : value;
  }
 }
 if (
  "pinPaths" in sc &&
  sc.pinPaths !== undefined &&
  (!Array.isArray(sc.pinPaths) ||
   !sc.pinPaths.every((value) => typeof value === "string"))
 ) {
  discard(
   sc,
   "pinPaths",
   "smart-compact config: pinPaths must be a string[], ignoring.",
  );
 }
}

const HINDSIGHT_BANK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/;

export function validHindsightBankId(value: string): boolean {
 return HINDSIGHT_BANK_ID_PATTERN.test(value);
}

export function validHindsightBaseUrl(value: string): boolean {
 try {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === "https:") return true;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
   url.protocol === "http:" &&
   (host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host))
  );
 } catch {
  return false;
 }
}

/**
 * Mnemopi data directory: absolute, or `~/` followed by a path. Relative paths
 * are rejected rather than resolved against an arbitrary cwd; so are bare `~`,
 * `~user` and control characters.
 */
export function isValidMnemopiDataDir(value: string): boolean {
 if (/[\u0000-\u001f\u007f]/.test(value)) return false;
 if (value.startsWith("~/")) return value.length > 2;
 return path.isAbsolute(value);
}

function validateMnemopiDataDir(sc: Record<string, unknown>): string | undefined {
 if (!("mnemopiDataDir" in sc) || sc.mnemopiDataDir === null) return;
 const value = sc.mnemopiDataDir;
 if (typeof value === "string" && !value.trim()) {
  sc.mnemopiDataDir = null; // blank = default directory
  return;
 }
 if (typeof value !== "string" || !isValidMnemopiDataDir(value.trim())) {
  // Never echo the rejected value.
  discard(
   sc,
   "mnemopiDataDir",
   "smart-compact config: mnemopiDataDir must be an absolute or ~/ path (relative paths are not allowed).",
  );
  return "mnemopiDataDir";
 }
 sc.mnemopiDataDir = value.trim();
}

function validateMemoryBackend(sc: Record<string, unknown>): string | undefined {
 let invalid: string | undefined;
 if (sc.memoryBackend === "local") {
  // Nearest local equivalent of the removed context graph; its facts are not migrated.
  configIssue(
   "memoryBackend",
   "memoryBackend 'local' no longer exists: the local context graph was removed and 'local' now means Mnemopi. Using 'mnemopi'; old graph facts are not migrated.",
  );
  sc.memoryBackend = "mnemopi";
 } else if (
  "memoryBackend" in sc &&
  sc.memoryBackend !== "hindsight" &&
  sc.memoryBackend !== "mnemopi"
 ) {
  discard(
   sc,
   "memoryBackend",
   "smart-compact config: memoryBackend must be mnemopi|hindsight; Memory is paused.",
  );
  invalid = "memoryBackend";
 }
 const stringRules: Array<[string, (value: string) => boolean, string]> = [
  [
   "hindsightBaseUrl",
   validHindsightBaseUrl,
   "an https URL without credentials, query, or fragment (http only for loopback)",
  ],
  [
   "hindsightBankId",
   validHindsightBankId,
   "1–128 characters of letters, digits, '.', '_' or '-'",
  ],
  [
   "hindsightApiKeyEnv",
   (value) => ENV_NAME_PATTERN.test(value),
   "an environment variable NAME such as HINDSIGHT_API_TOKEN, not the key",
  ],
 ];
 for (const [key, valid, expected] of stringRules) {
  if (!(key in sc) || sc[key] === null) continue;
  if (typeof sc[key] !== "string" || !valid(sc[key])) {
   // Never echo the rejected value: it may be a pasted secret.
   discard(sc, key, "smart-compact config: " + key + " must be " + expected + ".");
   if (sc.memoryBackend === "hindsight") invalid ??= key;
  }
 }
 return invalid;
}

/**
 * prepareContextPercent: null (Auto) or 0–100 strictly below the effective
 * apply gate (the user's valid minContextPercent, else the default). Runs after
 * validateLimits so an invalid minContextPercent has already been discarded.
 */
function validatePrepareContextPercent(sc: Record<string, unknown>): void {
 if (!("prepareContextPercent" in sc) || sc.prepareContextPercent === null) return;
 const value = sc.prepareContextPercent;
 if (typeof value !== "number" || !validNumericLimit("prepareContextPercent", value)) {
  discard(
   sc,
   "prepareContextPercent",
   "smart-compact config: prepareContextPercent must be null (Auto) or 0–100; using Auto.",
  );
  return;
 }
 const apply = effectiveApplyPercent(sc);
 if (value >= apply) {
  discard(
   sc,
   "prepareContextPercent",
   "smart-compact config: prepareContextPercent (" + value +
   ") must be below minContextPercent (" + apply + "); using Auto.",
  );
 }
}

function effectiveApplyPercent(sc: Record<string, unknown>): number {
 return typeof sc.minContextPercent === "number" ? sc.minContextPercent : DEFAULT_CONFIG.minContextPercent;
}

/** A rejected destination must not redirect Memory to a default store or drop its authentication. */
export function validateSmartCompactConfig(sc: Record<string, unknown>): string | undefined {
 validateBasicFields(sc);
 validateProfiles(sc);
 validateLimits(sc);
 validatePrepareContextPercent(sc);
 const selection = validateMemoryBackend(sc);
 const directory = validateMnemopiDataDir(sc);
 dropRemovedKeys(sc);
 return selection ?? (sc.memoryBackend === "hindsight" ? undefined : directory);
}

/** Removed settings and the default each had. Add one row per removal; stored copies are ignored. */
const REMOVED_KEYS: ReadonlyArray<readonly [key: string, lastDefault: unknown, hint?: string]> = [
 ["compactionEngines", ["eesv"]],
 ["telemetryChannel", "stable"],
 ["contextGraphEnabled", true],
 // loadConfig reads it first: while mode is unset a stored profile still picks the mode.
 ["profile", "balanced", "Set mode instead."],
 ["autoTrimBreakEvenRequests", 24],
 ["autoTrimMinSavingChars", 16_384],
 ["hindsightRecallMaxTokens", 2048],
 ["contextAnchorCacheEnabled", true],
 ["contextAnchorStatusEnabled", true],
 ["contextGuidanceEnabled", true],
 // No default ever shipped in this tree (it arrived already removed), so every stored value is reported.
 ["hindsightLocalFallback", undefined],
 ["pendingFingerprintTtlMs", 0],
 ["codexMaxCallMs", 0],
 ["focusWeighting", true],
 ["contextPressureOnly", true],
 ["visualArchiveEnabled", false],
 ["providerContextEditing", "off"],
 ["promptCacheRoutingEnabled", false],
 ["adaptiveDamageFeedback", false],
 ["onlineDamageMonitor", true],
 ["verificationModel", null, "The summary model now runs every reduce step."],
 ["zeroCallEnabled", true],
];

/** Silent for the old default; a different value is user intent that is now lost, so say so. */
function dropRemovedKeys(sc: Record<string, unknown>): void {
 for (const [key, lastDefault, hint] of REMOVED_KEYS) {
  if (!(key in sc)) continue;
  if (!isDeepStrictEqual(sc[key], lastDefault)) {
   configIssue(key, key + " was removed and is ignored." + (hint ? " " + hint : ""));
  }
  delete sc[key];
 }
}

/** Validates a state that is not on disk: nothing is reported while it runs, whatever fails. */
export function validateProspectiveSmartCompactConfig(section: Record<string, unknown>): void {
 prospectiveValidation++;
 try {
  validateSmartCompactConfig(section);
 } finally {
  prospectiveValidation--;
 }
}

/**
 * A write must not leave an explicit prepare threshold at or above the apply
 * gate (validation would silently turn it back into Auto on the next load).
 */
export function assertPrepareBelowApply(
 section: Record<string, unknown>,
 validated: Record<string, unknown>,
 configPath: GlobalConfigPath,
): void {
 if (configPath !== "prepareContextPercent" && configPath !== "minContextPercent") return;
 const prepare = section.prepareContextPercent;
 if (typeof prepare !== "number" || !Number.isFinite(prepare) || "prepareContextPercent" in validated) return;
 if (!validNumericLimit("prepareContextPercent", prepare)) return; // range error: generic path
 const apply = effectiveApplyPercent(validated);
 throw new Error(
  configPath === "prepareContextPercent"
   ? `Prepare at context % (${prepare}) must be below Start at context % (${apply}). Enter a lower value or auto.`
   : `Start at context % (${apply}) must stay above Prepare at context % (${prepare}). Lower Prepare at context % or set it to auto first.`,
 );
}
