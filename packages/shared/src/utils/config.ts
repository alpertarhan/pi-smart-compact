import fs from "node:fs";
import path from "node:path";
import {
 CONFIG_KEY,
 CONFIG_KEY_ALT,
 DEFAULT_CONFIG,
 PROFILES,
} from "../constants.ts";
import { acquireLock, atomicWriteFile } from "../infra/fs.ts";
import { defaultBackupDir, settingsFile } from "../infra/paths.ts";
import {
 COMPRESSION_PROFILES,
 type CompactConfig,
 type CompressionProfile,
 type ProfileConfig,
} from "../types.ts";
import * as log from "./logger.ts";
import { errorDetail, reportIssue } from "./issues.ts";
import { isPlainObject, isOneOf } from "./type-guards.ts";
import { PROFILE_NUMERIC_KEYS, configIssue, effectiveApplyPercent, validNumericLimit, validateProspectiveSmartCompactConfig, validateSmartCompactConfig } from "./config-validate.ts";
export { isValidMnemopiDataDir, validateSmartCompactConfig } from "./config-validate.ts";

type TopLevelConfigKey = Exclude<keyof CompactConfig, "profiles">;
type ProfileNumericKey = (typeof PROFILE_NUMERIC_KEYS)[number];
export type GlobalConfigPath =
 | TopLevelConfigKey
 | `profiles.${CompressionProfile}.${ProfileNumericKey}`;
export type GlobalConfigValue =
 | CompactConfig[TopLevelConfigKey]
 | ProfileConfig[ProfileNumericKey]
 | undefined;

export function readGlobalConfigValue(
 configPath: GlobalConfigPath,
): GlobalConfigValue {
 assertGlobalConfigPath(configPath);
 try {
  const section = configuredSection(readSettingsRoot(settingsFile()));
  validateSmartCompactConfig(section);
  return cloneGlobalConfigValue(configPathValue(section, configPath));
 } catch {
  return undefined;
 }
}
function cloneProfiles(
 profiles: Record<CompressionProfile, ProfileConfig>,
): Record<CompressionProfile, ProfileConfig> {
 return Object.fromEntries(
  COMPRESSION_PROFILES.map((name) => [name, { ...profiles[name] }]),
 ) as Record<CompressionProfile, ProfileConfig>;
}

function cloneConfig(config: CompactConfig): CompactConfig {
 return {
  ...config,
  profiles: cloneProfiles(config.profiles),
  pinPaths: [...config.pinPaths],
 };
}

function defaultConfig(): CompactConfig {
 return cloneConfig({
  ...DEFAULT_CONFIG,
  backupDir: defaultBackupDir(),
 });
}

function cloneGlobalConfigValue(value: GlobalConfigValue): GlobalConfigValue {
 return Array.isArray(value) ? [...value] : value;
}

function readSettingsRoot(file: string): Record<string, unknown> {
 if (!fs.existsSync(file)) return {};
 let parsed: unknown;
 try {
  parsed = JSON.parse(fs.readFileSync(file, "utf8"));
 } catch {
  throw new Error("settings.json must contain valid JSON");
 }
 if (!isPlainObject(parsed)) {
  throw new Error("settings.json root must be an object");
 }
 return parsed;
}

function configuredSection(root: Record<string, unknown>): Record<string, unknown> {
 const selected = Object.hasOwn(root, CONFIG_KEY)
  ? root[CONFIG_KEY]
  : (root[CONFIG_KEY_ALT] ?? {});
 if (!isPlainObject(selected)) {
  throw new Error("smartCompact must be an object");
 }
 return structuredClone(selected);
}

function deleteEmptyProfileContainers(
 section: Record<string, unknown>,
 profile: CompressionProfile,
): void {
 if (!isPlainObject(section.profiles)) return;
 if (isPlainObject(section.profiles[profile])) {
  const values = section.profiles[profile] as Record<string, unknown>;
  if (Object.keys(values).length === 0) delete section.profiles[profile];
 }
 if (Object.keys(section.profiles).length === 0) delete section.profiles;
}

function setConfigPath(
 section: Record<string, unknown>,
 configPath: GlobalConfigPath,
 value: GlobalConfigValue,
): void {
 const parts = configPath.split(".");
 if (parts[0] !== "profiles") {
  if (value === undefined) delete section[configPath];
  else section[configPath] = value;
  return;
 }

 const [, profile, key] = parts as [
  "profiles",
  CompressionProfile,
  ProfileNumericKey,
 ];
 if (!isPlainObject(section.profiles)) section.profiles = {};
 const profiles = section.profiles as Record<string, unknown>;
 if (!isPlainObject(profiles[profile])) profiles[profile] = {};
 const values = profiles[profile] as Record<string, unknown>;
 if (value === undefined) delete values[key];
 else values[key] = value;
 deleteEmptyProfileContainers(section, profile);
}

function assertGlobalConfigPath(configPath: string): asserts configPath is GlobalConfigPath {
 if (configPath !== "profiles" && Object.hasOwn(DEFAULT_CONFIG, configPath)) {
  return;
 }
 const parts = configPath.split(".");
 if (
  parts.length === 3 &&
  parts[0] === "profiles" &&
  isOneOf(COMPRESSION_PROFILES, parts[1]) &&
  isOneOf(PROFILE_NUMERIC_KEYS, parts[2])
 ) {
  return;
 }
 throw new Error(`Unknown smartCompact setting path: ${configPath}`);
}

function configPathValue(
 section: Record<string, unknown>,
 configPath: GlobalConfigPath,
): GlobalConfigValue {
 const parts = configPath.split(".");
 if (parts[0] !== "profiles") {
  return section[configPath] as GlobalConfigValue;
 }
 const [, profile, key] = parts;
 if (!isPlainObject(section.profiles)) return undefined;
 const values = section.profiles[profile];
 return isPlainObject(values) ? (values[key] as GlobalConfigValue) : undefined;
}

function sameJsonValue(
 left: GlobalConfigValue,
 right: GlobalConfigValue,
): boolean {
 return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Persist one extension-owned global setting without replacing other Pi or
 * extension settings. Passing undefined removes the override so the built-in
 * default becomes effective again.
 */
export async function writeGlobalConfigValue(
 configPath: GlobalConfigPath,
 value: GlobalConfigValue,
): Promise<CompactConfig> {
 return writeGlobalConfigValues({ [configPath]: value } as Partial<Record<GlobalConfigPath, GlobalConfigValue>>);
}

/**
 * Persist several global settings as one change: a single read-modify-write
 * under the settings lock, validated as a whole, written only if every value
 * survives validation (all-or-nothing). `undefined` removes an override.
 */
export async function writeGlobalConfigValues(
 patch: Partial<Record<GlobalConfigPath, GlobalConfigValue>>,
): Promise<CompactConfig> {
 const entries = Object.entries(patch) as Array<[GlobalConfigPath, GlobalConfigValue]>;
 if (!entries.length) throw new Error("No smartCompact settings to write");
 for (const [configPath] of entries) assertGlobalConfigPath(configPath);
 const file = settingsFile();
 const release = await acquireLock(file);
 try {
  const root = readSettingsRoot(file);
  const section = configuredSection(root);
  for (const [configPath, value] of entries) {
   setConfigPath(section, configPath, cloneGlobalConfigValue(value));
   if (value === undefined && configPath === "agentToolAccess") {
    delete section.agentToolEnabled;
   }
  }
  const validated = structuredClone(section);
  validateProspectiveSmartCompactConfig(validated);
  for (const [configPath] of entries) assertPrepareBelowApply(section, validated, configPath);
  for (const [configPath, value] of entries) {
   if (!sameJsonValue(configPathValue(validated, configPath), value)) {
    throw new Error(`Invalid smartCompact setting: ${configPath}`);
   }
  }

  root[CONFIG_KEY] = section;
  // The alias is read only while the main key is absent; leaving it behind
  // turns later edits to it into silent no-ops.
  delete root[CONFIG_KEY_ALT];
  // Write through a symlinked settings.json (dotfiles) instead of replacing
  // the link with a plain file: rename the temp file over the link target.
  let dest = file;
  try { dest = fs.realpathSync(file); } catch {
    // A dangling link (target not created yet) still names where to write.
    try { dest = path.resolve(path.dirname(file), fs.readlinkSync(file)); } catch { /* missing: write the path itself */ }
  }
  await atomicWriteFile(dest, JSON.stringify(root, null, 2) + "\n");
  resetConfigCache();
  return loadConfig();
 } finally {
  release();
 }
}

/**
 * A write must not leave an explicit prepare threshold at or above the apply
 * gate (validation would silently turn it back into Auto on the next load).
 */
function assertPrepareBelowApply(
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

let cachedConfig: CompactConfig | null = null;
let cachedMtime = 0;
let cachedPath: string | null = null;

/** Test helper — forces the next loadConfig() to re-read settings.json. */
export function resetConfigCache(): void {
 cachedConfig = null;
 cachedMtime = 0;
 cachedPath = null;
}

export function loadConfig(): CompactConfig {
 try {
  const file = settingsFile();
  const stat = fs.statSync(file);
  if (cachedConfig && cachedPath === file && stat.mtimeMs === cachedMtime)
   return cloneConfig(cachedConfig);
  const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
  const raw = isPlainObject(parsed) ? parsed : {};
  if (raw !== parsed) {
   configIssue("root", "the root must be a JSON object; using defaults.");
  }
  const configured = Object.hasOwn(raw, CONFIG_KEY)
   ? raw[CONFIG_KEY]
   : (raw[CONFIG_KEY_ALT] ?? {});
  const sc = isPlainObject(configured) ? configured : {};
  if (sc !== configured) {
   configIssue("smartCompact", "smartCompact must be an object; using defaults.");
  }
  // Validation drops the removed key, so read it first.
  const legacyProfile = sc.profile;
  validateSmartCompactConfig(sc);
  const merged = { ...defaultConfig(), ...sc } as CompactConfig;
  if (!("mode" in sc) && isOneOf(COMPRESSION_PROFILES, legacyProfile)) {
   merged.mode =
    legacyProfile === "light"
     ? "thorough"
     : legacyProfile === "aggressive"
      ? "fast"
      : "balanced";
  }
  if (sc.profiles) {
   const overrides = sc.profiles as Record<
    CompressionProfile,
    Partial<ProfileConfig>
   >;
   merged.profiles = Object.fromEntries(
    COMPRESSION_PROFILES.map((name) => [
     name,
     { ...PROFILES[name], ...overrides[name] },
    ]),
   ) as Record<CompressionProfile, ProfileConfig>;
  }
  if (!merged.backupDir) merged.backupDir = defaultBackupDir();
  cachedConfig = merged;
  cachedMtime = stat.mtimeMs;
  cachedPath = file;
  return cloneConfig(cachedConfig);
 } catch (error) {
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
   log.debug("loadConfig: settings.json not found, using defaults");
  } else {
   reportIssue({
    key: "config.unreadable",
    message:
     "settings.json could not be read (" +
     errorDetail(error) +
     "). Smart Compact uses defaults. Fix the JSON in " + settingsFile() + ".",
    error,
   });
  }
  cachedConfig = defaultConfig();
  cachedPath = null;
  return cloneConfig(cachedConfig);
 }
}
