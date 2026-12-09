import { DynamicBorder, type ExtensionCommandContext, type Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  type Focusable,
  type SettingItem,
  Text,
} from "@earendil-works/pi-tui";
import {
  loadConfig,
  readGlobalConfigValue,
  type GlobalConfigPath,
  type GlobalConfigValue,
  writeGlobalConfigValue,
} from "../../../shared/src/utils/config.ts";
import type { CompactConfig } from "../../../shared/src/types.ts";
import {
  countChangedPaths,
  type GlobalConfigWriter,
  inputEffectiveDescription,
  inputSettingItem,
  MODEL_SETTINGS,
  modelSettingItem,
} from "./settings-complex.ts";
import { type SettingsTab, type SettingsTabBuild, SettingsTabs } from "./settings-tabs.ts";
import {
 CATEGORIES,
 type CategoryEnv,
 type GlobalChoiceGroup,
 type GlobalChoiceSetting,
 type Inactive,
 type Row,
 resetInput,
} from "./settings-categories.ts";
import type { ModelFeasibility } from "../app/model-feasibility.ts";
import { CHANGED_MARK, SmartSettingsList } from "../../../shared/src/ui/settings-list.ts";
import { DEFAULT_CONFIG } from "../../../shared/src/constants.ts";
import { errorDetail, notifyUser, recentIssues } from "../../../shared/src/utils/issues.ts";
import type {
  SmartCompactPolicy,
  SmartCompactPolicyField,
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
    group: GlobalChoiceGroup,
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
        const config = await this.writer(group, id, display);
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
  CATEGORIES.flatMap((category) =>
    category.rows.flatMap((row) =>
      row.kind === "choice" ? [[row.setting.id as string, row.setting] as const] : [],
    ),
  ),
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

function choiceRows(group: GlobalChoiceGroup): GlobalChoiceSetting[] {
  const category = CATEGORIES.find((candidate) => candidate.id === group);
  return (category?.rows ?? []).flatMap((row) => (row.kind === "choice" ? [row.setting] : []));
}

function rowLabel(label: string, changed: boolean): string {
  return label + (changed ? CHANGED_MARK : "");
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

function globalChoiceSettingsItems(
  group: GlobalChoiceGroup,
  config: CompactConfig,
  coordinator?: GlobalSettingsCoordinator,
): SettingItem[] {
  return choiceRows(group).map((setting) => ({
    id: setting.id,
    label: setting.label,
    description: effectiveChoiceDescription(setting, config),
    currentValue:
      coordinator?.display(setting.id) ?? displayFor(setting.id, readGlobalConfigValue(setting.id)),
    values: [defaultDisplay(setting), ...setting.values.map((value) => valueDisplay(setting, value))],
  }));
}

export async function updateGlobalChoiceSetting(
  group: GlobalChoiceGroup,
  id: string,
  display: string,
): Promise<CompactConfig> {
  const setting = choiceRows(group).find((candidate) => candidate.id === id);
  if (!setting) throw new Error(`Unknown global choice setting: ${id}`);
  return writeGlobalConfigValue(setting.id, choiceValue(setting, display));
}

function rowPaths(row: Row): GlobalConfigPath[] {
  switch (row.kind) {
    case "choice":
    case "input":
      return [row.setting.id];
    case "model":
      return [row.id];
    case "submenu":
      return row.paths();
  }
}

function categoryPaths(rows: readonly Row[]): GlobalConfigPath[] {
  return rows.flatMap(rowPaths);
}

function categoryList(group: GlobalChoiceGroup, env: CategoryEnv, done: () => void): SmartSettingsList {
  return buildCategoryList(group, env, done).list;
}

function buildCategoryList(
  group: GlobalChoiceGroup,
  env: CategoryEnv,
  done: () => void,
): SettingsTabBuild {
  const category = CATEGORIES.find((candidate) => candidate.id === group)!;
  const rows = category.rows;
  const items: SettingItem[] = [];
  const inactiveIds = new Set<string>();
  let list: SmartSettingsList;

  const refresh = (config: CompactConfig): void => {
    rows.forEach((row, index) => {
      const item = items[index];
      const reason = "inactive" in row && row.inactive ? row.inactive(config) : undefined;
      if (reason) inactiveIds.add(item.id);
      else inactiveIds.delete(item.id);
      const changed = rowPaths(row).some((id) => readGlobalConfigValue(id) !== undefined);
      switch (row.kind) {
        case "choice":
          item.label = rowLabel(row.setting.label, changed);
          item.description = rowDescription(effectiveChoiceDescription(row.setting, config), reason);
          break;
        case "input":
          item.label = rowLabel(row.setting.label, changed);
          item.description = rowDescription(inputEffectiveDescription(row.setting, config), reason);
          break;
        case "model":
          item.label = rowLabel(MODEL_SETTINGS.find((setting) => setting.id === row.id)!.label, changed);
          break;
        case "submenu":
          item.label = row.label;
          item.description = rowDescription(row.description, reason);
          item.currentValue = countChangedPaths(row.paths());
          break;
      }
    });
    env.requestRender();
  };
  const writeAndRefresh: GlobalConfigWriter = async (id, value) => {
    const config = await env.writeConfig(id, value);
    refresh(config);
    return config;
  };
  const rowEnv: CategoryEnv = { ...env, writeConfig: writeAndRefresh };

  for (const row of rows) {
    switch (row.kind) {
      case "choice":
        items.push(globalChoiceSettingsItems(group, loadConfig(), env.coordinator).find(
          (item) => item.id === row.setting.id,
        )!);
        break;
      case "input":
        items.push(inputSettingItem(row.setting, env.requestRender, env.writeConfig, refresh));
        break;
      case "model":
        items.push(modelSettingItem(row.id, env.ctx, env.requestRender, writeAndRefresh, env.feasibility));
        break;
      case "submenu": {
        const item: SettingItem = {
          id: row.id,
          label: row.label,
          description: row.description,
          currentValue: countChangedPaths(row.paths()),
          submenu: (_current, close) =>
            row.open(rowEnv, () => {
              refresh(loadConfig());
              close();
            }),
        };
        items.push(item);
        break;
      }
    }
  }
  refresh(loadConfig());

  const choiceIds = rows.flatMap((row) => (row.kind === "choice" ? [row.setting.id] : []));
  list = new SmartSettingsList(
    items,
    9,
    (id, display) => {
      env.coordinator.submit(
        group,
        id as GlobalConfigPath,
        display,
        (message) => notifyUser(env.ctx, message, "error"),
        env.onApplied,
      );
    },
    () => {
      unsubscribe();
      done();
    },
    (id) => {
      const row = rows.find((candidate) => rowPaths(candidate)[0] === id && candidate.kind !== "submenu");
      if (!row) return;
      if (row.kind === "choice") {
        const display = defaultDisplay(row.setting);
        list.updateValue(id, display);
        env.coordinator.submit(
          group,
          row.setting.id,
          display,
          (message) => notifyUser(env.ctx, message, "error"),
          env.onApplied,
        );
      } else if (row.kind === "input") {
        const item = items.find((candidate) => candidate.id === id)!;
        void resetInput(env, row.setting, item).then((config) => config && refresh(config));
      } else if (row.kind === "model") {
        const item = items.find((candidate) => candidate.id === id)!;
        void writeAndRefresh(row.id, undefined).then(
          () => {
            item.currentValue = "default";
            env.requestRender();
          },
          (error) => notifyUser(env.ctx, "Setting not reset: " + errorDetail(error), "error"),
        );
      }
    },
    inactiveIds,
  );
  const unsubscribe = env.coordinator.subscribe(choiceIds, (id, state) => {
    list.updateValue(id, state.display);
    refresh(state.config ?? loadConfig());
  });
  return { list, items, dispose: unsubscribe };
}

function effectiveDescription(
  field: SmartCompactPolicyField,
  policy: SmartCompactPolicySnapshot,
): string {
  const scope = "global = use the saved setting.";
  return field === "agentToolAccess"
    ? `${scope} Effective tool state: ${enabled(policy.agentToolEnabled)}`
    : `${scope} Effective value: ${enabled(policy[field])}`;
}

/** Branch agent access shows the same names as the saved setting. */
const AGENT_ACCESS_LABELS = CHOICE_BY_ID.get("agentToolAccess")!.labels!;

function sessionSettingsItems(
  policy: SmartCompactPolicy,
): SettingItem[] {
  const current = policy.snapshot();
  const overrides = policy.branchOverrides();
  return [
    {
      id: "agentToolAccess",
      label: "Agent can compact",
      description: effectiveDescription("agentToolAccess", current),
      currentValue: overrides.agentToolAccess === undefined
        ? "global"
        : AGENT_ACCESS_LABELS[overrides.agentToolAccess],
      values: ["global", ...Object.values(AGENT_ACCESS_LABELS)],
    },
    {
      id: "autoTrigger",
      label: "Automatic compaction",
      description: effectiveDescription("autoTrigger", current),
      currentValue:
        overrides.autoTrigger === undefined
          ? "global"
          : enabled(overrides.autoTrigger),
      values: ["global", "enabled", "disabled"],
    },
    {
      id: "showStatus",
      label: "Footer status",
      description: effectiveDescription("showStatus", current),
      currentValue:
        overrides.showStatus === undefined
          ? "global"
          : enabled(overrides.showStatus),
      values: ["global", "enabled", "disabled"],
    },
  ];
}

function policyField(id: string): SmartCompactPolicyField {
  switch (id) {
    case "agentToolAccess":
    case "autoTrigger":
    case "showStatus":
      return id;
    default:
      throw new Error(`Unknown session setting: ${id}`);
  }
}

function updateSessionSetting(
  policy: SmartCompactPolicy,
  ctx: ExtensionCommandContext,
  id: string,
  value: string,
) {
  const field = policyField(id);
  if (value === "global") return policy.reset(field, ctx);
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

function displayValue(
  field: SmartCompactPolicyField,
  policy: SmartCompactPolicy,
): string {
  const override = policy.branchOverrides()[field];
  if (override === undefined) return "global";
  if (typeof override === "boolean") return enabled(override);
  return AGENT_ACCESS_LABELS[override];
}

const BRANCH_DESCRIPTION = "Overrides for this conversation branch only; saved settings stay unchanged.";

function sessionOverrideCount(policy: SmartCompactPolicy): string {
  const count = Object.values(policy.branchOverrides()).filter((value) => value !== undefined).length;
  return count ? `${count} overridden` : "follows global";
}

function sessionSettingsList(
  policy: SmartCompactPolicy,
  ctx: ExtensionCommandContext,
  done: () => void,
): SmartSettingsList {
  const items = sessionSettingsItems(policy);
  let list: SmartSettingsList;
  const apply = (id: string, value: string) => {
    try {
      const result = updateSessionSetting(policy, ctx, id, value);
      const field = policyField(id);
      const item = items.find((candidate) => candidate.id === id);
      if (item) item.description = effectiveDescription(field, result.policy);
      if (!result.ok) {
        notifyUser(ctx, result.error, "error");
        list.updateValue(id, displayValue(field, policy));
      }
    } catch (error) {
      notifyUser(ctx,
        "Setting not applied: " + errorDetail(error),
        "error",
      );
      list.updateValue(id, displayValue(policyField(id), policy));
    }
  };
  list = new SmartSettingsList(items, 7, apply, done, (id) => {
    list.updateValue(id, "global");
    apply(id, "global");
  });
  return list;
}

export function settingsCategoryItems(
  policy: SmartCompactPolicy,
  ctx: ExtensionCommandContext,
  requestRender: () => void = () => { },
  coordinator: GlobalSettingsCoordinator = new GlobalSettingsCoordinator(),
  onApplied: GlobalSettingApplied = () => { },
  writeConfig: GlobalConfigWriter = writeGlobalConfigValue,
  feasibility?: ModelFeasibility,
): SettingItem[] {
  const env: CategoryEnv = { ctx, requestRender, coordinator, onApplied, writeConfig, ...(feasibility ? { feasibility } : {}) };
  const globalItem = (category: (typeof CATEGORIES)[number]): SettingItem => {
    const item: SettingItem = {
      id: category.id,
      label: category.label,
      description: category.description,
      currentValue: countChangedPaths(categoryPaths(category.rows)),
      submenu: (_current, done) =>
        categoryList(category.id, env, () => {
          item.currentValue = countChangedPaths(categoryPaths(category.rows));
          done();
        }),
    };
    return item;
  };
  const session: SettingItem = {
    id: "session",
    label: "This branch only",
    description: BRANCH_DESCRIPTION,
    currentValue: sessionOverrideCount(policy),
    submenu: (_current, done) =>
      sessionSettingsList(policy, ctx, () => {
        session.currentValue = sessionOverrideCount(policy);
        done();
      }),
  };
  const global = CATEGORIES.map(globalItem);
  return [...global.slice(0, -1), session, global.at(-1)!];
}

const TAB_ORDER = ["compaction", "models", "memory", "navigation", "hygiene", "privacy", "advanced", "branch"] as const;

const TAB_LABELS: Record<(typeof TAB_ORDER)[number], string> = {
  compaction: "Compaction",
  models: "Models",
  memory: "Memory",
  navigation: "Tools",
  hygiene: "Cleanup",
  privacy: "Privacy",
  advanced: "Advanced",
  branch: "Branch",
};

/** One tab per category plus the branch scope; each list is built on first visit. */
export function createSettingsTabs(
  policy: SmartCompactPolicy,
  ctx: ExtensionCommandContext,
  theme: Pick<Theme, "fg" | "bold">,
  onCancel: () => void,
  requestRender: () => void = () => { },
  coordinator: GlobalSettingsCoordinator = new GlobalSettingsCoordinator(),
  onApplied: GlobalSettingApplied = () => { },
  writeConfig: GlobalConfigWriter = writeGlobalConfigValue,
  feasibility?: ModelFeasibility,
): SettingsTabs {
  const env: CategoryEnv = { ctx, requestRender, coordinator, onApplied, writeConfig, ...(feasibility ? { feasibility } : {}) };
  const tabs = TAB_ORDER.map((id): SettingsTab => {
    if (id === "branch") {
      return {
        id,
        label: TAB_LABELS[id],
        subtitle: () => [BRANCH_DESCRIPTION],
        changed: () => Object.values(policy.branchOverrides()).some((value) => value !== undefined),
        // Effective values shown here depend on global changes made in other tabs.
        fresh: true,
        build: (close) => ({ list: sessionSettingsList(policy, ctx, close) }),
      };
    }
    const category = CATEGORIES.find((candidate) => candidate.id === id)!;
    return {
      id,
      label: TAB_LABELS[id],
      subtitle: () => [category.description, "Saved for all projects. • = changed from default."],
      changed: () => categoryPaths(category.rows).some((path) => readGlobalConfigValue(path) !== undefined),
      build: (close) => buildCategoryList(id, env, close),
    };
  });
  return new SettingsTabs(tabs, theme, onCancel);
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

/** Open the unified Smart Compact settings panel. */
export async function showSmartCompactSettings(
  ctx: ExtensionCommandContext,
  policy: SmartCompactPolicy,
  coordinator: GlobalSettingsCoordinator = new GlobalSettingsCoordinator(),
  onApplied: GlobalSettingApplied = () => { },
): Promise<void> {
  const writeConfig = appliedConfigWriter(onApplied);
  await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
    const tabs = createSettingsTabs(
      policy,
      ctx,
      theme,
      done,
      () => tui.requestRender(),
      coordinator,
      onApplied,
      writeConfig,
    );
    tabs.notice = invalidSettingsLine();
    const container = new Container();
    const frame = () => new DynamicBorder((text: string) => theme.fg("accent", text));
    container.addChild(frame());
    container.addChild(new Text(theme.fg("accent", theme.bold("Smart Compact Settings")), 0, 0));
    container.addChild(tabs);
    container.addChild(frame());
    return createSettingsController(tabs, container, () => tui.requestRender());
  });
}
