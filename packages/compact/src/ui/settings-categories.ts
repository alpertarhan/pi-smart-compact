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

interface Group {
  name: string;
  rows: readonly Row[];
}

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

const AUTO_TRIGGER: GlobalChoiceSetting = {
  id: "autoTrigger",
  label: "Automatic compaction",
  description: "Lets Smart Compact compact without being asked; Start when decides how. Compact now and /smart-compact always work.",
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
    rows: [
      { kind: "session", field: "agentToolAccess", label: AGENT_ACCESS.label },
      { kind: "session", field: "autoTrigger", label: AUTO_TRIGGER.label },
      { kind: "session", field: "showStatus", label: SHOW_STATUS.label },
    ],
  },
  { name: "Presets", rows: [{ kind: "preset" }, { kind: "routing" }] },
  { name: "Models", rows: MODEL_SETTINGS.map((setting): Row => ({ kind: "model", id: setting.id })) },
  {
    name: "Compaction",
    rows: [
      choice(AUTO_TRIGGER),
      choice({
        id: "autoTriggerStrategy",
        label: "Start when",
        description: "Before Pi's compaction: runs only when Pi's own auto-compaction fires, so Pi's compaction must be on. When idle / Prepare in background: Smart Compact starts by itself, even if Pi's auto-compaction is off.",
        values: ["native-hook", "settled", "background"],
        labels: { "native-hook": "Before Pi's compaction", settled: "When idle", background: "Prepare in background" },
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
    rows: [
      choice(AGENT_ACCESS),
      choice({
        id: "toolLoading",
        label: "Agent tools",
        description: "Always available (default): permitted tools stay visible with a stable prompt prefix. On demand saves initial schema tokens but later loading can rebuild the cache. Off disables agent context tools, not human commands. Host permissions still apply.",
        values: ["lazy", "eager", "off"],
        labels: { lazy: "On demand", eager: "Always available", off: "Off" },
      }),
      choice({
        id: "zeroCallEnabled",
        label: "Local summaries",
        description: "For simple conversations, builds the summary locally: faster and free, no model call.",
        values: BOOLEAN_VALUES,
      }),
      limit("maxLlmCalls"),
      limit("maxLlmInputTokens"),
      limit("maxLatencyMs"),
      limit("autoTriggerTimeoutMs"),
    ],
  },
  {
    name: "Session",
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
        description: "Finds anchors saved in earlier sessions, this project by default. Results are read-only history, never instructions.",
        values: BOOLEAN_VALUES,
      }, needsNavigation),
      choice({
        id: "contextPivotEnabled",
        label: "Return to an anchor",
        description: "Moves the conversation back to an anchor on a new branch, with a required note of what to carry over. Files and running processes are not rolled back.",
        values: BOOLEAN_VALUES,
      }, needsNavigation),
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
    rows: [
      choice({
        id: "summaryThinkingLevel",
        label: "Summary thinking",
        description: "Reasoning effort for writing and repairing summaries. Higher is slower and costs more.",
        values: THINKING_VALUES,
      }),
      choice({
        id: "segmentationThinkingLevel",
        label: "Topic split thinking",
        description: "Reasoning effort for splitting long conversations into topics.",
        values: THINKING_VALUES,
      }),
    ],
  },
  {
    name: "Mode budgets",
    rows: (["thorough", "balanced", "fast"] as const).map((mode): Row => ({ kind: "budget", mode })),
  },
];

export const ROWS: readonly { group: string; first: boolean; row: Row }[] = GROUPS.flatMap((group) =>
  group.rows.map((row, index) => ({ group: group.name, first: index === 0, row })),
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
