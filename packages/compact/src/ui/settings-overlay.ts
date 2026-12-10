import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type Component, Container, type Focusable, type SettingItem, Text } from "@earendil-works/pi-tui";
import {
  loadConfig,
  readGlobalConfigValue,
  type GlobalConfigPath,
  type GlobalConfigValue,
  writeGlobalConfigValue,
  writeGlobalConfigValues,
} from "../../../shared/src/utils/config.ts";
import type { CompactConfig } from "../../../shared/src/types.ts";
import {
  type GlobalConfigWriter,
  inputEffectiveDescription,
  inputSettingItem,
  modeBudgetItems,
  MODEL_SETTINGS,
  modelSettingItem,
} from "./settings-complex.ts";
import {
  type BudgetMode,
  type CategoryEnv,
  type GlobalChoiceSetting,
  resetInput,
  ROWS,
  rowId,
  type SessionField,
} from "./settings-categories.ts";
import {
  BEHAVIOR_PROFILES,
  type ConfigPatch,
  deriveBehaviorProfile,
  deriveModelProfile,
  modelProfilePatch,
} from "./profiles.ts";
import { storageRetention } from "../app/artifact-storage.ts";
import type { ModelFeasibility } from "../app/model-feasibility.ts";
import { CHANGED_MARK, SmartSettingsList } from "../../../shared/src/ui/settings-list.ts";
import { DEFAULT_CONFIG } from "../../../shared/src/constants.ts";
import { errorDetail, notifyUser, recentIssues } from "../../../shared/src/utils/issues.ts";
import type {
  SmartCompactPolicy,
  SmartCompactPolicySnapshot,
} from "../app/smart-compact-policy.ts";

function enabled(value: boolean): "enabled" | "disabled" {
  return value ? "enabled" : "disabled";
}

type GlobalSettingWriter = typeof updateGlobalChoiceSetting;
export type GlobalSettingApplied = (
  path: GlobalConfigPath,
  config: CompactConfig,
) => void | Promise<void>;

interface GlobalSettingState {
  display: string;
  config?: CompactConfig;
}

export class GlobalSettingsCoordinator {
  private queue: Promise<void> = Promise.resolve();
  private readonly confirmed = new Map<string, string>();
  private confirmedConfig: CompactConfig | undefined;
  private readonly pending = new Map<
    string,
    { revision: number; display: string }
  >();
  private readonly listeners = new Map<
    string,
    Set<(state: GlobalSettingState) => void>
  >();

  constructor(
    private readonly writer: GlobalSettingWriter = updateGlobalChoiceSetting,
  ) { }

  display(id: GlobalConfigPath): string {
    return (
      this.pending.get(id)?.display ??
      displayFor(id, readGlobalConfigValue(id))
    );
  }

  subscribe(
    ids: readonly GlobalConfigPath[],
    listener: (id: GlobalConfigPath, state: GlobalSettingState) => void,
  ): () => void {
    const registrations: Array<[
      GlobalConfigPath,
      (state: GlobalSettingState) => void,
    ]> = [];
    for (const id of ids) {
      const callbacks = this.listeners.get(id) ?? new Set();
      const callback = (state: GlobalSettingState) => listener(id, state);
      callbacks.add(callback);
      this.listeners.set(id, callbacks);
      registrations.push([id, callback]);
    }
    return () => {
      for (const [id, callback] of registrations) {
        const callbacks = this.listeners.get(id);
        callbacks?.delete(callback);
        if (callbacks?.size === 0) this.listeners.delete(id);
      }
    };
  }

  submit(
    id: GlobalConfigPath,
    display: string,
    onError: (message: string) => void,
    onApplied: GlobalSettingApplied = () => { },
  ): void {
    if (this.pending.size === 0) this.confirmedConfig = loadConfig();
    if (!this.pending.has(id)) {
      this.confirmed.set(id, displayFor(id, readGlobalConfigValue(id)));
    }
    const revision = (this.pending.get(id)?.revision ?? 0) + 1;
    this.pending.set(id, { revision, display });
    this.queue = this.queue.then(async () => {
      try {
        const config = await this.writer(id, display);
        await onApplied(id, config);
        this.confirmed.set(id, display);
        this.confirmedConfig = config;
        if (this.pending.get(id)?.revision === revision) {
          this.pending.delete(id);
          this.emit(id, { display, config });
        }
      } catch (error) {
        onError(errorDetail(error));
        if (this.pending.get(id)?.revision === revision) {
          this.pending.delete(id);
          this.emit(id, {
            display: this.confirmed.get(id) ?? displayFor(id, undefined),
            config: this.confirmedConfig,
          });
        }
      }
    });
  }

  settled(): Promise<void> {
    return this.queue;
  }

  private emit(id: string, state: GlobalSettingState): void {
    for (const listener of this.listeners.get(id) ?? []) listener(state);
  }
}

const CHOICE_BY_ID = new Map<string, GlobalChoiceSetting>(
  ROWS.flatMap(({ row }) => (row.kind === "choice" ? [[row.setting.id as string, row.setting] as const] : [])),
);

function valueDisplay(setting: GlobalChoiceSetting | undefined, value: GlobalConfigValue): string {
  if (value === null) return "provider default";
  if (typeof value === "boolean") return enabled(value);
  if (typeof value === "string" && setting?.labels?.[value]) return setting.labels[value];
  return String(value);
}

const DEFAULT_PREFIX = "default · ";

function defaultDisplay(setting: GlobalChoiceSetting | undefined): string {
  if (!setting) return "default";
  const builtIn = DEFAULT_CONFIG[setting.id as keyof typeof DEFAULT_CONFIG] as GlobalConfigValue;
  return builtIn === undefined ? "default" : DEFAULT_PREFIX + valueDisplay(setting, builtIn);
}

function displayFor(id: string, value: GlobalConfigValue): string {
  const setting = CHOICE_BY_ID.get(id);
  return value === undefined ? defaultDisplay(setting) : valueDisplay(setting, value);
}

function choiceValue(
  setting: GlobalChoiceSetting,
  display: string,
): GlobalConfigValue {
  if (display === "default" || display.startsWith(DEFAULT_PREFIX)) return undefined;
  const value = setting.values.find(
    (candidate) => valueDisplay(setting, candidate) === display,
  );
  if (value === undefined) {
    throw new Error(`Invalid value for ${setting.id}: ${display}`);
  }
  return value;
}

function rowDescription(description: string, inactiveReason: string | undefined): string {
  return inactiveReason ? `Inactive: ${inactiveReason}. ${description}` : description;
}

function effectiveChoiceDescription(
  setting: GlobalChoiceSetting,
  config: CompactConfig,
): string {
  const effective = config[setting.id as keyof CompactConfig] as GlobalConfigValue;
  // With no saved mode, only a legacy `profile` can move the loaded mode off its default.
  const legacy = setting.id === "mode" && effective !== DEFAULT_CONFIG.mode && readGlobalConfigValue("mode") === undefined;
  return `${setting.description} Now: ${valueDisplay(setting, effective)}${legacy ? " (from the legacy profile setting)" : ""}.`;
}

export async function updateGlobalChoiceSetting(
  id: string,
  display: string,
): Promise<CompactConfig> {
  const setting = CHOICE_BY_ID.get(id);
  if (!setting) throw new Error(`Unknown global choice setting: ${id}`);
  return writeGlobalConfigValue(setting.id, choiceValue(setting, display));
}

function effectiveDescription(
  field: SessionField,
  policy: SmartCompactPolicySnapshot,
): string {
  const scope = "This conversation branch only. inherits = use the saved setting.";
  return field === "agentToolAccess"
    ? `${scope} Effective tool state: ${enabled(policy.agentToolEnabled)}`
    : `${scope} Effective value: ${enabled(policy[field])}`;
}

/** Branch agent access shows the same names as the saved setting. */
const AGENT_ACCESS_LABELS = CHOICE_BY_ID.get("agentToolAccess")!.labels!;

const INHERITS = "inherits";
const SESSION_PREFIX = "session:";

function sessionItem(field: SessionField, label: string, policy: SmartCompactPolicy): SettingItem {
  return {
    id: SESSION_PREFIX + field,
    label,
    description: effectiveDescription(field, policy.snapshot()),
    currentValue: sessionDisplay(field, policy),
    values: [INHERITS, ...(field === "agentToolAccess" ? Object.values(AGENT_ACCESS_LABELS) : ["enabled", "disabled"])],
  };
}

function sessionDisplay(field: SessionField, policy: SmartCompactPolicy): string {
  const override = policy.branchOverrides()[field];
  if (override === undefined) return INHERITS;
  if (typeof override === "boolean") return enabled(override);
  return AGENT_ACCESS_LABELS[override];
}

function updateSessionSetting(
  policy: SmartCompactPolicy,
  ctx: ExtensionCommandContext,
  field: SessionField,
  value: string,
) {
  if (value === INHERITS) return policy.reset(field, ctx);
  switch (field) {
    case "agentToolAccess": {
      const access = Object.entries(AGENT_ACCESS_LABELS).find(([, label]) => label === value)?.[0] ?? value;
      if (access !== "inherit" && access !== "enabled" && access !== "disabled") {
        throw new Error(`Invalid agent access value: ${value}`);
      }
      return policy.update({ agentToolAccess: access }, ctx);
    }
    case "autoTrigger":
      return policy.update({ autoTrigger: value === "enabled" }, ctx);
    case "showStatus":
      return policy.update({ showStatus: value === "enabled" }, ctx);
  }
}

export function modelPicker(
  ctx: ExtensionCommandContext,
  feasibility: ModelFeasibility | undefined,
  apply: (patch: ConfigPatch) => Promise<unknown>,
  done: (label?: string) => void,
  notify: (message: string) => void,
): SmartSettingsList {
  const models = ctx.modelRegistry.getAvailable()
    .slice()
    .sort((a, b) => (a.provider + "/" + a.id).localeCompare(b.provider + "/" + b.id));
  const byId = new Map(models.map((model) => [model.provider + "/" + model.id, model]));
  const verdict = (model: Model<Api>) => feasibility?.(model, "summary") ?? { selectable: true };
  const rows: SettingItem[] = models.map((model) => {
    const check = verdict(model);
    return {
      id: model.provider + "/" + model.id,
      label: model.provider + "/" + model.id,
      currentValue: check.selectable ? "" : "unavailable",
      description: check.selectable
        ? model.name + ". Segmentation and verification use it too."
        : "Cannot be used for the summary: " + (check.reason ?? "not eligible.").replace(/([^.])$/, "$1."),
    };
  });
  if (!rows.length) {
    rows.push({ id: "none", label: "No models", currentValue: "", description: "No model has credentials. Log in with /login or set a provider API key." });
  }
  return new SmartSettingsList(rows, 9, () => { }, () => done(), () => { }, new Set(), (id) => {
    const model = byId.get(id);
    if (!model || !verdict(model).selectable) return true; // visible but not selectable
    void apply(modelProfilePatch("summary", id)).then(
      () => done(deriveModelProfile(loadConfig()).label),
      (error: unknown) => notify(errorDetail(error)),
    );
    return true;
  });
}

/** Everything a settings list needs from its host; only `policy` and `ctx` are required. */
export interface SettingsEnv {
  policy: SmartCompactPolicy;
  ctx: ExtensionCommandContext;
  requestRender?: () => void;
  coordinator?: GlobalSettingsCoordinator;
  onApplied?: GlobalSettingApplied;
  writeConfig?: GlobalConfigWriter;
  writePatch?: (patch: ConfigPatch) => Promise<CompactConfig>;
  feasibility?: ModelFeasibility;
}

interface SettingsListOptions {
  maxVisible?: number;
  /** Item ids to show, without group names; a host screen that lists only part of the settings. */
  only?: readonly string[];
}

const dayWord = (days: number) => days + (days === 1 ? " day" : " days");

function retentionRow(id: "backup" | "cache"): Pick<SettingItem, "currentValue" | "description"> {
  const retention = storageRetention();
  return id === "backup"
    ? {
      currentValue: `up to ${retention.backupMaxFiles} files, ${dayWord(retention.backupMaxAgeDays)}`,
      description: "Older conversation backups are deleted automatically. This cannot be changed here.",
    }
    : {
      currentValue: "pruned after " + dayWord(retention.extractionCachePruneDays),
      description: "Saved extraction results are pruned automatically. This cannot be changed here.",
    };
}

/** The settings screen: every row in one list; part of it when `options.only` names ids. */
export function createSettingsList(settings: SettingsEnv, onClose: () => void, options: SettingsListOptions = {}): SmartSettingsList {
  const { policy, ctx } = settings;
  const requestRender = settings.requestRender ?? (() => { });
  const coordinator = settings.coordinator ?? new GlobalSettingsCoordinator();
  const onApplied = settings.onApplied ?? (() => { });
  const baseWriter = settings.writeConfig ?? writeGlobalConfigValue;
  const writePatch = settings.writePatch ?? appliedPatchWriter(onApplied);
  const onError = (message: string) => notifyUser(ctx, message, "error");
  const entries = ROWS.filter(({ row }) => !options.only || options.only.includes(rowId(row)));
  const items: SettingItem[] = [];
  const inactiveIds = new Set<string>();
  const rowsById = new Map(entries.map(({ row }) => [rowId(row), row]));
  let list: SmartSettingsList;

  const writeAndRefresh: GlobalConfigWriter = async (id, value) => {
    const config = await baseWriter(id, value);
    refresh(config);
    return config;
  };
  const categoryEnv: CategoryEnv = {
    ctx, requestRender, coordinator, onApplied, writeConfig: writeAndRefresh, writePatch,
    ...(settings.feasibility ? { feasibility: settings.feasibility } : {}),
  };
  const changed = (path: GlobalConfigPath) => readGlobalConfigValue(path) !== undefined;
  const title = (index: number, label: string, mark = false) =>
    (options.only || !entries[index]!.first ? "" : entries[index]!.group + " · ") + label + (mark ? CHANGED_MARK : "");

  /** A preset or routing write changed keys other rows show; re-read them. */
  const patchAndRefresh = async (patch: ConfigPatch) => {
    const config = await writePatch(patch);
    items.forEach((item, index) => {
      const row = entries[index]!.row;
      if (row.kind === "choice") item.currentValue = coordinator.display(row.setting.id);
      else if (row.kind === "model") {
        const stored = readGlobalConfigValue(row.id);
        item.currentValue = typeof stored === "string" ? stored : "default";
      }
    });
    refresh(config);
    return config;
  };

  const refresh = (config: CompactConfig): void => {
    entries.forEach(({ row }, index) => {
      const item = items[index]!;
      const reason = "inactive" in row && row.inactive ? row.inactive(config) : undefined;
      if (reason) inactiveIds.add(item.id);
      else inactiveIds.delete(item.id);
      switch (row.kind) {
        case "choice":
          item.label = title(index, row.setting.label, changed(row.setting.id));
          item.description = rowDescription(effectiveChoiceDescription(row.setting, config), reason);
          break;
        case "input":
          item.label = title(index, row.setting.label, changed(row.setting.id));
          item.description = rowDescription(inputEffectiveDescription(row.setting, config), reason);
          break;
        case "model":
          item.label = title(index, MODEL_SETTINGS.find((setting) => setting.id === row.id)!.label, changed(row.id));
          break;
        case "session":
          item.label = title(index, row.label);
          item.description = effectiveDescription(row.field, policy.snapshot());
          break;
        case "preset": {
          const profile = deriveBehaviorProfile(config);
          item.label = title(index, "Mode preset");
          item.currentValue = profile.label;
          item.description = (profile.detail ? profile.detail + " " : "") +
            "Sets who starts cleanup and compaction, in one save. Each key stays editable below.";
          break;
        }
        case "routing": {
          const profile = deriveModelProfile(config);
          item.label = title(index, "Model routing");
          item.currentValue = profile.label;
          item.description = (profile.detail ? profile.detail + " " : "") +
            "One chat model for every stage, or one summary model. Per-stage models are in Models.";
          break;
        }
        case "budget":
          item.label = title(index, MODE_LABEL[row.mode] + " budgets");
          break;
        case "retention":
          item.label = title(index, row.label);
          item.description = rowDescription(retentionRow(row.id).description!, reason);
          break;
      }
    });
    requestRender();
  };

  const budgets = entries.some(({ row }) => row.kind === "budget") ? modeBudgetItems(requestRender, writeAndRefresh, onError) : [];
  for (const { row } of entries) {
    switch (row.kind) {
      case "choice":
        items.push({
          id: row.setting.id,
          label: row.setting.label,
          currentValue: coordinator.display(row.setting.id),
          values: [defaultDisplay(row.setting), ...row.setting.values.map((value) => valueDisplay(row.setting, value))],
        });
        break;
      case "input":
        items.push(inputSettingItem(row.setting, requestRender, baseWriter, refresh));
        break;
      case "model":
        items.push(modelSettingItem(row.id, ctx, requestRender, writeAndRefresh, settings.feasibility));
        break;
      case "session":
        items.push(sessionItem(row.field, row.label, policy));
        break;
      case "preset":
        items.push({
          id: "preset", label: "", currentValue: "",
          submenu: (_current, close) => presetList(patchAndRefresh, close, onError),
        });
        break;
      case "routing":
        items.push({
          id: "routing", label: "", currentValue: "",
          submenu: (_current, close) => routingList(ctx, settings.feasibility, patchAndRefresh, close, onError),
        });
        break;
      case "budget":
        items.push(budgets.find((item) => item.id === row.mode)!);
        break;
      case "retention":
        items.push({ id: rowId(row), label: "", ...retentionRow(row.id) } as SettingItem);
        break;
    }
  }
  refresh(loadConfig());

  const applySession = (id: string, value: string) => {
    const field = id.slice(SESSION_PREFIX.length) as SessionField;
    try {
      const result = updateSessionSetting(policy, ctx, field, value);
      const item = items.find((candidate) => candidate.id === id);
      if (item) item.description = effectiveDescription(field, result.policy);
      if (!result.ok) {
        notifyUser(ctx, result.error, "error");
        list.updateValue(id, sessionDisplay(field, policy));
      }
    } catch (error) {
      notifyUser(ctx, "Setting not applied: " + errorDetail(error), "error");
      list.updateValue(id, sessionDisplay(field, policy));
    }
  };
  const submit = (setting: GlobalChoiceSetting, display: string) =>
    coordinator.submit(setting.id, display, onError, onApplied);

  list = new SmartSettingsList(
    items,
    options.maxVisible ?? 9,
    (id, value) => {
      const row = rowsById.get(id);
      if (row?.kind === "choice") submit(row.setting, value);
      else if (row?.kind === "session") applySession(id, value);
    },
    () => {
      unsubscribe();
      onClose();
    },
    (id) => {
      const row = rowsById.get(id);
      const item = items.find((candidate) => candidate.id === id);
      if (!row || !item) return;
      if (row.kind === "choice") {
        const display = defaultDisplay(row.setting);
        list.updateValue(id, display);
        submit(row.setting, display);
      } else if (row.kind === "session") {
        list.updateValue(id, INHERITS);
        applySession(id, INHERITS);
      } else if (row.kind === "input") {
        void resetInput(categoryEnv, row.setting, item).then((config) => config && refresh(config));
      } else if (row.kind === "model") {
        void writeAndRefresh(row.id, undefined).then(
          () => {
            item.currentValue = "default";
            requestRender();
          },
          (error) => notifyUser(ctx, "Setting not reset: " + errorDetail(error), "error"),
        );
      }
    },
    inactiveIds,
  );
  const choiceIds = entries.flatMap(({ row }) => (row.kind === "choice" ? [row.setting.id] : []));
  const unsubscribe = coordinator.subscribe(choiceIds, (id, state) => {
    list.updateValue(id, state.display);
    refresh(state.config ?? loadConfig());
  });
  return list;
}

const MODE_LABEL: Record<BudgetMode, string> = { thorough: "Thorough", balanced: "Balanced", fast: "Fast" };

/** A radio list of the behavior presets; Enter writes the preset's keys in one save. */
function presetList(
  apply: (patch: ConfigPatch) => Promise<unknown>,
  close: () => void,
  onError: (message: string) => void,
): SmartSettingsList {
  const now = deriveBehaviorProfile(loadConfig());
  return new SmartSettingsList(
    BEHAVIOR_PROFILES.map((option) => ({
      id: option.id,
      label: option.label,
      currentValue: option.id === now.id ? "current" : "",
      description: option.summary,
    })),
    9, () => { }, () => close(), () => { }, new Set(),
    (id) => {
      const option = BEHAVIOR_PROFILES.find((candidate) => candidate.id === id);
      if (!option) return true;
      void apply(option.patch).then(() => close(), (error: unknown) => onError(errorDetail(error)));
      return true;
    },
  );
}

function routingList(
  ctx: ExtensionCommandContext,
  feasibility: ModelFeasibility | undefined,
  apply: (patch: ConfigPatch) => Promise<unknown>,
  close: () => void,
  onError: (message: string) => void,
): SmartSettingsList {
  const now = deriveModelProfile(loadConfig());
  const rows: SettingItem[] = [
    {
      id: "chat",
      label: "Chat model",
      currentValue: now.id === "chat" ? "current" : "",
      description: "Every stage uses the model you are chatting with.",
    },
    {
      id: "summary",
      label: "Choose summary model",
      currentValue: now.id === "summary" ? String(loadConfig().summaryModel) : "",
      description: "One model writes the summary; segmentation and verification inherit it.",
      // Picking closes both lists; Esc goes back one level without writing.
      submenu: (_current, back) =>
        modelPicker(ctx, feasibility, apply, (label) => (label === undefined ? back() : close()), onError),
    },
  ];
  return new SmartSettingsList(rows, 9, () => { }, () => close(), () => { }, new Set(), (id) => {
    if (id !== "chat") return false;
    void apply(modelProfilePatch("chat")).then(() => close(), (error: unknown) => onError(errorDetail(error)));
    return true;
  });
}

/** Persist several global paths as one change, then run the live-apply hook for each. */
export function appliedPatchWriter(onApplied: GlobalSettingApplied): (patch: ConfigPatch) => Promise<CompactConfig> {
  return async (patch) => {
    const config = await writeGlobalConfigValues(patch);
    for (const path of Object.keys(patch) as GlobalConfigPath[]) await onApplied(path, config);
    return config;
  };
}

/** One-line summary of settings.json values that were ignored, or null. */
export function invalidSettingsLine(): string | null {
  const keys = recentIssues()
    .filter((issue) => issue.key.startsWith("config."))
    .map((issue) => issue.key.slice("config.".length));
  if (!keys.length) return null;
  return `⚠ ${keys.length} setting${keys.length === 1 ? "" : "s"} in settings.json ignored or converted: ${keys.join(", ")}. /smart-compact metrics has details.`;
}

interface NestedSettingsComponent extends Component {
  submenuComponent?: Component;
  focused?: boolean;
}

function deepestFocusable(component: Component): Focusable | undefined {
  let current: NestedSettingsComponent | undefined =
    component as NestedSettingsComponent;
  let focusable: Focusable | undefined;
  while (current) {
    if (typeof current.focused === "boolean") {
      focusable = current as Focusable;
    }
    current = current.submenuComponent as NestedSettingsComponent | undefined;
  }
  return focusable;
}

export function createSettingsController(
  root: Component,
  display: Component,
  requestRender: () => void,
): Component & Focusable {
  let focused = false;
  let target: Focusable | undefined;
  const syncFocus = () => {
    const next = focused ? deepestFocusable(root) : undefined;
    if (target !== next) {
      if (target) target.focused = false;
      target = next;
    }
    if (target) target.focused = focused;
  };
  return {
    // Pi gives page and prompt-jump keys to the transcript unless the focused component claims them.
    capturesViewportInput: true,
    get focused() {
      return focused;
    },
    set focused(value: boolean) {
      focused = value;
      syncFocus();
    },
    render(width: number) {
      syncFocus();
      return display.render(width);
    },
    handleInput(data: string) {
      root.handleInput?.(data);
      syncFocus();
      requestRender();
    },
    invalidate: () => display.invalidate(),
  };
}

/** Persist one global path, then run the live-apply hook with the new config. */
export function appliedConfigWriter(onApplied: GlobalSettingApplied): GlobalConfigWriter {
  return async (path, value) => {
    const config = await writeGlobalConfigValue(path, value);
    await onApplied(path, config);
    return config;
  };
}

/** Open the Smart Compact settings list. */
export async function showSmartCompactSettings(
  ctx: ExtensionCommandContext,
  policy: SmartCompactPolicy,
  coordinator: GlobalSettingsCoordinator = new GlobalSettingsCoordinator(),
  onApplied: GlobalSettingApplied = () => { },
): Promise<void> {
  await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
    const list = createSettingsList(
      { policy, ctx, requestRender: () => tui.requestRender(), coordinator, onApplied, writeConfig: appliedConfigWriter(onApplied) },
      () => done(),
      { maxVisible: Math.max(6, Math.min(20, tui.terminal.rows - 16)) },
    );
    list.escLabel = "close";
    const container = new Container();
    container.addChild(new Text(theme.fg("accent", theme.bold("Smart compact settings")), 0, 0));
    const invalid = invalidSettingsLine();
    if (invalid) container.addChild(new Text(theme.fg("warning", invalid), 0, 0));
    container.addChild(new Text("", 0, 0));
    container.addChild(list);
    return createSettingsController(list, container, () => tui.requestRender());
  });
}
