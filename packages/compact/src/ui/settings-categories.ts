import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type {
  Component,
  SettingItem,
} from "@earendil-works/pi-tui";
import type {
  GlobalConfigPath,
  GlobalConfigValue,
} from "../../../shared/src/utils/config.ts";
import type { CompactConfig } from "../../../shared/src/types.ts";
import {
  BACKUP_DIR_SETTING,
  countChangedPaths,
  type GlobalConfigWriter,
  HINDSIGHT_SETTINGS,
  inputEffectiveDescription,
  inputLabel,
  type InputSetting,
  inputSettingItem,
  inputSettingsList,
  LIMIT_SETTINGS,
  MIN_CONTEXT_SETTING,
  MAX_CONTEXT_SETTING,
  PREPARE_CONTEXT_SETTING,
  MNEMOPI_DATA_DIR_SETTING,
  MODEL_SETTINGS,
  PIN_PATHS_SETTING,
  profileBudgetsList,
  profileConfigPaths,
} from "./settings-complex.ts";
import type { ModelFeasibility } from "../app/model-feasibility.ts";
import { SmartSettingsList } from "../../../shared/src/ui/settings-list.ts";
import { errorDetail, notifyUser } from "../../../shared/src/utils/issues.ts";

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

type SettingsCategoryId =
  | "compaction"
  | "models"
  | "memory"
  | "navigation"
  | "hygiene"
  | "privacy"
  | "session"
  | "advanced";
export type GlobalChoiceGroup = Exclude<SettingsCategoryId, "session">;

export interface GlobalChoiceSetting {
  id: GlobalConfigPath;
  label: string;
  description: string;
  values: readonly GlobalConfigValue[];
  /** Display names for stored string values; stored values never change. */
  labels?: Readonly<Record<string, string>>;
}

type Inactive = (config: CompactConfig) => string | undefined;

export type Row =
  | { kind: "choice"; setting: GlobalChoiceSetting; inactive?: Inactive }
  | { kind: "input"; setting: InputSetting; inactive?: Inactive }
  | { kind: "model"; id: (typeof MODEL_SETTINGS)[number]["id"] }
  | {
    kind: "submenu";
    id: string;
    label: string;
    description: string;
    paths: () => GlobalConfigPath[];
    inactive?: Inactive;
    open: (env: CategoryEnv, done: () => void) => Component;
  };

export interface CategoryEnv {
  ctx: ExtensionCommandContext;
  requestRender: () => void;
  coordinator: GlobalSettingsCoordinator;
  onApplied: GlobalSettingApplied;
  writeConfig: GlobalConfigWriter;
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

export const CATEGORIES: ReadonlyArray<{
  id: GlobalChoiceGroup;
  label: string;
  description: string;
  rows: readonly Row[];
}> = [
    {
      id: "compaction",
      label: "Compaction",
      description: "When it starts, which engine, how much detail, and approval",
      rows: [
        {
          kind: "choice",
          setting: {
            id: "autoTrigger",
            label: "Automatic compaction",
            description: "Lets Smart Compact compact without being asked; Start when decides how. Compact now and /smart-compact always work.",
            values: BOOLEAN_VALUES,
          },
        },
        {
          kind: "choice",
          inactive: needsAutoTrigger,
          setting: {
            id: "autoTriggerStrategy",
            label: "Start when",
            description: "Before Pi's compaction: runs only when Pi's own auto-compaction fires, so Pi's compaction must be on. When idle / Prepare in background: Smart Compact starts by itself, even if Pi's auto-compaction is off.",
            values: ["native-hook", "settled", "background"],
            labels: { "native-hook": "Before Pi's compaction", settled: "When idle", background: "Prepare in background" },
          },
        },
        // These gates also serve hygiene and agent tools when automatic compaction is off.
        { kind: "input", setting: MIN_CONTEXT_SETTING },
        { kind: "input", setting: MAX_CONTEXT_SETTING },
        { kind: "input", setting: PREPARE_CONTEXT_SETTING },
        {
          kind: "choice",
          setting: {
            id: "mode",
            label: "Mode",
            description: "Speed versus thoroughness of the smart summary. Auto picks Fast, Balanced, or Thorough per run. Each mode's token budgets: Advanced › Limits › Mode budgets.",
            values: ["auto", "fast", "balanced", "thorough"],
            // A raw stored legacy `mode: "aggressive"` loads and runs as Fast; show it that way.
            labels: { auto: "Auto (recommended)", fast: "Fast", balanced: "Balanced", thorough: "Thorough", aggressive: "Fast" },
          },
        },
        {
          kind: "choice",
          setting: {
            id: "requireApproval",
            label: "Ask before applying",
            description: "Shows a manual /smart-compact result for approval before it replaces the conversation. Also gates early-anchor cleanup and project-memory save/resolve dialogs.",
            values: BOOLEAN_VALUES,
          },
        },
        {
          kind: "choice",
          setting: {
            id: "agentToolAccess",
            label: "Agent can compact",
            description: "Lets the agent start compaction with the smart_compact tool. Follow Pi uses Pi's tool settings.",
            values: ["inherit", "enabled", "disabled"],
            labels: { inherit: "Follow Pi", enabled: "Allowed", disabled: "Not allowed" },
          },
        },
      ],
    },
    {
      id: "models",
      label: "Models & thinking",
      description: "Which models write, split, and check summaries, and how hard they think",
      rows: [
        { kind: "model", id: "summaryModel" },
        { kind: "model", id: "segmentationModel" },
        { kind: "model", id: "verificationModel" },
        {
          kind: "choice",
          setting: {
            id: "summaryThinkingLevel",
            label: "Summary thinking",
            description: "Reasoning effort for writing and repairing summaries. Higher is slower and costs more.",
            values: THINKING_VALUES,
          },
        },
        {
          kind: "choice",
          setting: {
            id: "segmentationThinkingLevel",
            label: "Topic split thinking",
            description: "Reasoning effort for splitting long conversations into topics.",
            values: THINKING_VALUES,
          },
        },
      ],
    },
    {
      id: "memory",
      label: "Memory",
      description: "Project memory across sessions: Mnemopi on this machine, or a Hindsight server",
      rows: [
        {
          kind: "choice",
          setting: {
            id: "memoryBackend",
            label: "Memory store",
            description:
              "Hindsight server: uses only your existing server; nothing is stored or searched locally. Mnemopi: separate local SQLite store per project, text search only (no embeddings or model calls); needs the optional Mnemopi component and Bun 1.3.14+ (Readiness & details shows the install command).",
            values: ["mnemopi", "hindsight"],
            labels: { hindsight: "Hindsight server", mnemopi: "Mnemopi (local SQLite)" },
          },
        },
        {
          kind: "submenu",
          id: "hindsight",
          label: "› Hindsight server",
          description: "Server URL, memory bank, API key variable, and timeout.",
          paths: () => HINDSIGHT_SETTINGS.map((setting) => setting.id),
          inactive: needsHindsight,
          open: (env, done) =>
            inputSettingsList(HINDSIGHT_SETTINGS, env.requestRender, done, env.writeConfig,
              (message) => notifyUser(env.ctx, message, "error")),
        },
        { kind: "input", setting: MNEMOPI_DATA_DIR_SETTING, inactive: needsMnemopi },
      ],
    },
    {
      id: "navigation",
      label: "Agent tools & navigation",
      description: "Which tools the agent sees, and session anchors, search and returning to an anchor",
      rows: [
        {
          kind: "choice",
          setting: {
            id: "toolLoading",
            label: "Agent tools",
            description: "Always available (default): permitted tools stay visible with a stable prompt prefix. On demand saves initial schema tokens but later loading can rebuild the cache. Off disables agent context tools, not human commands. Host permissions still apply.",
            values: ["lazy", "eager", "off"],
            labels: { lazy: "On demand", eager: "Always available", off: "Off" },
          },
        },
        {
          kind: "choice",
          setting: {
            id: "contextNavigationEnabled",
            label: "Session navigation",
            description: "Named anchors that mark points in this conversation, plus search and returning to them. Off stops everything below; recorded anchors and the settings below are kept.",
            values: BOOLEAN_VALUES,
          },
        },
        {
          kind: "choice",
          inactive: needsNavigation,
          setting: {
            id: "contextRecallEnabled",
            label: "Search other sessions",
            description: "Finds anchors saved in earlier sessions, this project by default. Results are read-only history, never instructions.",
            values: BOOLEAN_VALUES,
          },
        },
        {
          kind: "choice",
          inactive: needsNavigation,
          setting: {
            id: "contextPivotEnabled",
            label: "Return to an anchor",
            description: "Moves the conversation back to an anchor on a new branch, with a required note of what to carry over. Files and running processes are not rolled back.",
            values: BOOLEAN_VALUES,
          },
        },
      ],
    },
    {
      id: "hygiene",
      label: "Tool output cleanup",
      description: "Recoverable, batched cleanup; no model call, but history edits can rebuild the prompt cache",
      rows: [
        {
          kind: "choice",
          setting: {
            id: "contextHygieneEnabled",
            label: "Automatic cleanup",
            description: "Archives safe old output in batches under context pressure; preserves recent turns, instructions and signed thinking dependencies. Cleanup and compaction use the same pressure window.",
            values: BOOLEAN_VALUES,
          },
        },
        {
          kind: "choice",
          setting: {
            id: "artifactOffloadEnabled",
            label: "Exp · Offload huge outputs",
            description: "Stores very large tool outputs outside the context and keeps a searchable preview.",
            values: BOOLEAN_VALUES,
          },
        },
        { kind: "input", setting: PIN_PATHS_SETTING },
      ],
    },
    {
      id: "privacy",
      label: "Privacy & safety",
      description: "Redaction and backups",
      rows: [
        {
          kind: "choice",
          setting: {
            id: "scrubSecrets",
            label: "Scrub secrets",
            description: "Removes likely keys and tokens before anything is sent to a model or saved.",
            values: BOOLEAN_VALUES,
          },
        },
        {
          kind: "choice",
          setting: {
            id: "scrubPii",
            label: "Scrub personal data",
            description: "Removes emails, phone numbers, and card numbers before anything is sent or saved.",
            values: BOOLEAN_VALUES,
          },
        },
        {
          kind: "choice",
          setting: {
            id: "backupEnabled",
            label: "Backups",
            description: "Saves the full conversation before a compaction replaces it, so it can be restored.",
            values: BOOLEAN_VALUES,
          },
        },
        { kind: "input", setting: BACKUP_DIR_SETTING, inactive: needsBackups },
      ],
    },
    {
      id: "advanced",
      label: "Advanced",
      description: "Footer, tuning, and limits",
      rows: [
        {
          kind: "choice",
          setting: {
            id: "showStatus",
            label: "Footer status",
            description: "Show Smart Compact's footer segment: compaction state, failures and warnings.",
            values: BOOLEAN_VALUES,
          },
        },
        {
          kind: "choice",
          setting: {
            id: "zeroCallEnabled",
            label: "Local summaries",
            description: "For simple conversations, builds the summary locally: faster and free, no model call.",
            values: BOOLEAN_VALUES,
          },
        },
        {
          kind: "submenu",
          id: "limits",
          label: "› Limits",
          description: "Model call, token, and time limits, plus each mode's token budgets.",
          paths: () => [...LIMIT_SETTINGS.map((setting) => setting.id), ...profileConfigPaths()],
          open: (env, done) => {
            const items: SettingItem[] = LIMIT_SETTINGS.map((setting) =>
              inputSettingItem(setting, env.requestRender, env.writeConfig),
            );
            const profiles: SettingItem = {
              id: "profiles",
              label: "› Mode budgets",
              description: "Token budgets for each mode: Fast, Balanced, Thorough. Auto uses the budgets of the mode it picks.",
              currentValue: countChangedPaths(profileConfigPaths()),
              submenu: (_current, close) =>
                profileBudgetsList(env.requestRender, () => {
                  profiles.currentValue = countChangedPaths(profileConfigPaths());
                  close();
                }, env.writeConfig, (message) => notifyUser(env.ctx, message, "error")),
            };
            items.push(profiles);
            return new SmartSettingsList(items, 9, () => { }, done, (id) => {
              const setting = LIMIT_SETTINGS.find((candidate) => candidate.id === id);
              const item = items.find((candidate) => candidate.id === id);
              if (!setting || !item) return;
              void resetInput(env, setting, item);
            });
          },
        },
      ],
    },
  ];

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
