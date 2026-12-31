import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { SettingItem } from "@earendil-works/pi-tui";
import type {
  GlobalConfigPath,
  GlobalConfigValue,
} from "../../../shared/src/utils/config.ts";
import type { CompactConfig } from "../../../shared/src/types.ts";
import {
  BACKUP_DIR_SETTING,
  type GlobalConfigWriter,
  HINDSIGHT_SETTINGS,
  inputEffectiveDescription,
  inputLabel,
  type InputSetting,
  LIMIT_SETTINGS,
  MIN_CONTEXT_SETTING,
  MAX_CONTEXT_SETTING,
  PREPARE_CONTEXT_SETTING,
  MNEMOPI_DATA_DIR_SETTING,
  MODEL_SETTINGS,
  PIN_PATHS_SETTING,
} from "./settings-complex.ts";
import type { SmartExtensions } from "../../../shared/src/app/extensions.ts";
import type { ModelFeasibility } from "../app/model-feasibility.ts";
import { errorDetail, notifyUser } from "../../../shared/src/utils/issues.ts";
import type { ConfigPatch } from "./profiles.ts";
import type { GlobalSettingApplied, GlobalSettingsCoordinator } from "./settings-overlay.ts";

const BOOLEAN_VALUES = [true, false] as const;
const THINKING_VALUES = [
  null,
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export interface GlobalChoiceSetting {
  id: GlobalConfigPath;
  label: string;
  description: string;
  values: readonly GlobalConfigValue[];
  /** Display names for stored string values; stored values never change. */
  labels?: Readonly<Record<string, string>>;
}

type Inactive = (config: CompactConfig) => string | undefined;

export type SessionField = "agentToolAccess" | "autoTrigger" | "showStatus";
export type BudgetMode = "thorough" | "balanced" | "fast";
type RetentionKind = "backup" | "cache";

type Row =
  | { kind: "choice"; setting: GlobalChoiceSetting; inactive?: Inactive }
  | { kind: "input"; setting: InputSetting; inactive?: Inactive }
  | { kind: "model"; id: (typeof MODEL_SETTINGS)[number]["id"] }
  | { kind: "session"; field: SessionField; label: string }
  | { kind: "preset" }
  | { kind: "routing" }
  | { kind: "budget"; mode: BudgetMode }
  | { kind: "retention"; id: RetentionKind; label: string; inactive?: Inactive };

export type CategoryId = "session" | "compaction" | "models" | "agent" | "context" | "memory" | "privacy";

interface Group {
  name: string;
  category: CategoryId;
  rows: readonly Row[];
}

/** The main settings page: one entry per category, in screen order. */
export const CATEGORIES: readonly { id: CategoryId; label: string; scope: "branch" | "global"; summary: string }[] = [
  { id: "session", label: "This session", scope: "branch", summary: "Agent access, automatic compaction and footer status." },
  { id: "compaction", label: "Compaction", scope: "global", summary: "Mode preset, when compaction starts, thresholds and approval." },
  { id: "models", label: "Models & budgets", scope: "global", summary: "Model routing, per-stage models, thinking effort and mode budgets." },
  { id: "agent", label: "Agent", scope: "global", summary: "Agent tools and the limits on summary model calls." },
  { id: "context", label: "Context & navigation", scope: "global", summary: "Anchors, automatic cleanup, huge outputs, pinned paths and the footer." },
  { id: "memory", label: "Memory", scope: "global", summary: "Memory store and its connection." },
  { id: "privacy", label: "Privacy & storage", scope: "global", summary: "Secret and personal-data scrubbing, backups and retention." },
];

export interface CategoryEnv {
  ctx: ExtensionCommandContext;
  requestRender: () => void;
  coordinator: GlobalSettingsCoordinator;
  onApplied: GlobalSettingApplied;
  writeConfig: GlobalConfigWriter;
  /** Writes a whole patch atomically and applies runtime state for it. */
  writePatch: (patch: ConfigPatch) => Promise<CompactConfig>;
  /** Capacity snapshot for per-stage model pickers; absent = every model selectable. */
  feasibility?: ModelFeasibility;
}

const needsAutoTrigger: Inactive = (config) =>
  config.autoTrigger ? undefined : "turn on Automatic compaction first";
const needsMnemopi: Inactive = (config) =>
  config.memoryBackend === "mnemopi" ? undefined : "used only when Memory store = Mnemopi";
const needsHindsight: Inactive = (config) =>
  config.memoryBackend === "hindsight" ? undefined : "used only when Memory store = Hindsight server";
const needsBackups: Inactive = (config) =>
  config.backupEnabled ? undefined : "turn on Backups first";
const needsNavigation: Inactive = (config) =>
  config.contextNavigationEnabled ? undefined : "turn on Session navigation first";

const choice = (setting: GlobalChoiceSetting, inactive?: Inactive): Row => ({ kind: "choice", setting, ...(inactive ? { inactive } : {}) });
const input = (setting: InputSetting, inactive?: Inactive): Row => ({ kind: "input", setting, ...(inactive ? { inactive } : {}) });
const limit = (id: GlobalConfigPath): Row => input(LIMIT_SETTINGS.find((setting) => setting.id === id)!);

/** Display names for autoTriggerStrategy; stored values never change. */
export const START_WHEN = {
  "native-hook": "Before Pi's compaction",
  settled: "When idle",
  background: "Prepare in background",
} as const;

const AUTO_TRIGGER: GlobalChoiceSetting = {
  id: "autoTrigger",
  label: "Automatic compaction",
  description: "Lets Smart Compact compact without being asked; Start when decides how. /smart-compact run always works.",
  values: BOOLEAN_VALUES,
};
const AGENT_ACCESS: GlobalChoiceSetting = {
  id: "agentToolAccess",
  label: "Agent can compact",
  description: "Lets the agent start compaction with the smart_compact tool. Follow Pi uses Pi's tool settings.",
  values: ["inherit", "enabled", "disabled"],
  labels: { inherit: "Follow Pi", enabled: "Allowed", disabled: "Not allowed" },
};
const SHOW_STATUS: GlobalChoiceSetting = {
  id: "showStatus",
  label: "Footer status",
  description: "Show Smart Compact's footer segment: compaction state, failures and warnings.",
  values: BOOLEAN_VALUES,
};

/** Every setting, in screen order; the first row of a group carries the group name. */
const GROUPS: readonly Group[] = [
  {
    name: "This session",
    category: "session",
    rows: [
      { kind: "session", field: "agentToolAccess", label: AGENT_ACCESS.label },
      { kind: "session", field: "autoTrigger", label: AUTO_TRIGGER.label },
      { kind: "session", field: "showStatus", label: SHOW_STATUS.label },
    ],
  },
  { name: "Presets", category: "compaction", rows: [{ kind: "preset" }] },
  { name: "Presets", category: "models", rows: [{ kind: "routing" }] },
  { name: "Models", category: "models", rows: MODEL_SETTINGS.map((setting): Row => ({ kind: "model", id: setting.id })) },
  {
    name: "Compaction",
    category: "compaction",
    rows: [
      choice(AUTO_TRIGGER),
      choice({
        id: "autoTriggerStrategy",
        label: "Start when",
        description: "Before Pi's compaction: runs only when Pi's own auto-compaction fires, so Pi's compaction must be on. When idle / Prepare in background: Smart Compact starts by itself, even if Pi's auto-compaction is off.",
        values: ["native-hook", "settled", "background"],
        labels: START_WHEN,
      }, needsAutoTrigger),
      // These gates also serve hygiene and agent tools when automatic compaction is off.
      input(MIN_CONTEXT_SETTING),
      input(MAX_CONTEXT_SETTING),
      input(PREPARE_CONTEXT_SETTING),
      choice({
        id: "mode",
        label: "Mode",
        description: "Speed versus thoroughness of the smart summary. Auto picks Fast, Balanced, or Thorough per run. Each mode's token budgets: Mode budgets below.",
        values: ["auto", "fast", "balanced", "thorough"],
        // A raw stored legacy `mode: "aggressive"` loads and runs as Fast; show it that way.
        labels: { auto: "Auto (recommended)", fast: "Fast", balanced: "Balanced", thorough: "Thorough", aggressive: "Fast" },
      }),
      choice({
        id: "requireApproval",
        label: "Ask before applying",
        description: "Shows a manual /smart-compact result for approval before it replaces the conversation. Also gates early-anchor cleanup and project-memory save/resolve dialogs.",
        values: BOOLEAN_VALUES,
      }),
      limit("pendingTtlMs"),
    ],
  },
  {
    name: "Agent",
    category: "agent",
    rows: [
      choice(AGENT_ACCESS),
      choice({
        id: "toolLoading",
        label: "Agent tools",
        description: "Always available (default): permitted tools stay visible with a stable prompt prefix. On demand saves initial schema tokens but later loading can rebuild the cache. Off disables agent context tools, not human commands. Host permissions still apply.",
        values: ["lazy", "eager", "off"],
        labels: { lazy: "On demand", eager: "Always available", off: "Off" },
      }),
      limit("maxLlmCalls"),
      limit("maxLlmInputTokens"),
      limit("maxLatencyMs"),
      limit("autoTriggerTimeoutMs"),
    ],
  },
  {
    name: "Session",
    category: "context",
    rows: [
      choice({
        id: "contextNavigationEnabled",
        label: "Session navigation",
        description: "Named anchors that mark points in this conversation, plus search and returning to them. Off stops everything below; recorded anchors and the settings below are kept.",
        values: BOOLEAN_VALUES,
      }),
      choice({
        id: "contextRecallEnabled",
        label: "Search other sessions",
        description: "Finds anchors saved in earlier sessions, all projects from the anchors list. Results are read-only history, never instructions.",
        values: BOOLEAN_VALUES,
      }, needsNavigation),
      choice({
        id: "contextPivotEnabled",
        label: "Return to an anchor",
        description: "Moves the conversation back to an anchor on a new branch, with a required note of what to carry over. Files and running processes are not rolled back.",
        values: BOOLEAN_VALUES,
      }, needsNavigation),
      choice({
        id: "contextCacheRetention",
        label: "Claude 1h cache",
        description: "Applies once a session has an anchor and Pi uses long cache retention. After a long pause (default) writes messages to the cheaper 5-minute cache until the first pause over five minutes. Always suits sessions with many long pauses.",
        values: ["auto", "long"],
        labels: { auto: "After a long pause", long: "Always" },
      }, needsNavigation),
    ],
  },
  {
    name: "Cleanup",
    category: "context",
    rows: [
      choice({
        id: "contextHygieneEnabled",
        label: "Automatic cleanup",
        description: "Archives safe old output in batches under context pressure; preserves recent turns, instructions and signed thinking dependencies. Cleanup and compaction use the same pressure window.",
        values: BOOLEAN_VALUES,
      }),
    ],
  },
  {
    name: "Output",
    category: "context",
    rows: [
      choice({
        id: "artifactOffloadEnabled",
        label: "Exp · Offload huge outputs",
        description: "Stores very large tool outputs outside the context and keeps a searchable preview.",
        values: BOOLEAN_VALUES,
      }),
      input(PIN_PATHS_SETTING),
      choice(SHOW_STATUS),
    ],
  },
  {
    name: "Memory",
    category: "memory",
    rows: [
      choice({
        id: "memoryBackend",
        label: "Memory store",
        description:
          "Hindsight server: uses only your existing server; nothing is stored or searched locally. Mnemopi: separate local SQLite store per project, text search only (no embeddings or model calls); needs the optional Mnemopi component and Bun 1.3.14+ (/smart-compact status shows the install command).",
        values: ["mnemopi", "hindsight"],
        labels: { hindsight: "Hindsight server", mnemopi: "Mnemopi (local SQLite)" },
      }),
      ...HINDSIGHT_SETTINGS.map((setting) => input(setting, needsHindsight)),
      input(MNEMOPI_DATA_DIR_SETTING, needsMnemopi),
    ],
  },
  {
    name: "Privacy",
    category: "privacy",
    rows: [
      choice({
        id: "scrubSecrets",
        label: "Scrub secrets",
        description: "Removes likely keys and tokens before anything is sent to a model or saved.",
        values: BOOLEAN_VALUES,
      }),
      choice({
        id: "scrubPii",
        label: "Scrub personal data",
        description: "Removes emails, phone numbers, and card numbers before anything is sent or saved.",
        values: BOOLEAN_VALUES,
      }),
    ],
  },
  {
    name: "Backups",
    category: "privacy",
    rows: [
      choice({
        id: "backupEnabled",
        label: "Backups",
        description: "Saves the full conversation before a compaction replaces it, so it can be restored.",
        values: BOOLEAN_VALUES,
      }),
      input(BACKUP_DIR_SETTING, needsBackups),
      { kind: "retention", id: "backup", label: "Backup retention", inactive: needsBackups },
      { kind: "retention", id: "cache", label: "Cache retention" },
    ],
  },
  {
    name: "Thinking",
    category: "models",
    rows: [
      choice({
        id: "summaryThinkingLevel",
        label: "Summary thinking",
        description: "Reasoning effort for writing the final summary. Higher is slower and costs more.",
        values: THINKING_VALUES,
      }),
      choice({
        id: "segmentationThinkingLevel",
        label: "Map thinking",
        description: "Reasoning effort for writing batch notes.",
        values: THINKING_VALUES,
      }),
    ],
  },
  {
    name: "Mode budgets",
    category: "models",
    rows: (["thorough", "balanced", "fast"] as const).map((mode): Row => ({ kind: "budget", mode })),
  },
];

/** Rows that need the Session package (anchors, search, return); the Memory category needs Memory. */
const SESSION_ROWS = new Set(["contextNavigationEnabled", "contextRecallEnabled", "contextPivotEnabled", "contextCacheRetention"]);

/** The categories and rows to show; with no extensions given, everything (flat-list callers). */
export function visibleCategories(extensions?: SmartExtensions): typeof CATEGORIES {
  if (!extensions) return CATEGORIES;
  return CATEGORIES.filter(category => category.id !== "memory" || extensions.memory)
    .map(category => category.id === "context" && !extensions.session
      ? { ...category, label: "Context", summary: "Automatic cleanup, huge outputs, pinned paths and the footer." }
      : category);
}

export function visibleRows(extensions?: SmartExtensions): typeof ROWS {
  if (!extensions) return ROWS;
  return ROWS.filter(({ category, row }) =>
    category === "memory" ? !!extensions.memory
      : !(row.kind === "choice" && SESSION_ROWS.has(row.setting.id) && !extensions.session));
}

export const ROWS: readonly { group: string; category: CategoryId; first: boolean; row: Row }[] = GROUPS.flatMap((group) =>
  group.rows.map((row, index) => ({ group: group.name, category: group.category, first: index === 0, row })),
);

/** Item id of a row; the three session overrides share their keys with global rows, so they get a prefix. */
export function rowId(row: Row): string {
  switch (row.kind) {
    case "choice":
    case "input":
      return row.setting.id;
    case "model":
      return row.id;
    case "session":
      return "session:" + row.field;
    case "preset":
    case "routing":
      return row.kind;
    case "budget":
      return row.mode;
    case "retention":
      return "retention:" + row.id;
  }
}

export async function resetInput(env: CategoryEnv, setting: InputSetting, item: SettingItem): Promise<CompactConfig | undefined> {
  try {
    const config = await env.writeConfig(setting.id, undefined);
    item.label = inputLabel(setting);
    item.currentValue = setting.format(undefined);
    item.description = inputEffectiveDescription(setting, config);
    env.requestRender();
    return config;
  } catch (error) {
    notifyUser(env.ctx, "Setting not reset: " + errorDetail(error), "error");
    return undefined;
  }
}
