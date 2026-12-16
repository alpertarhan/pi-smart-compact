import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { CompactConfig } from "../../../shared/src/types.ts";
import { loadConfig } from "../../../shared/src/utils/config.ts";
import { errorDetail, reportIssue } from "../../../shared/src/utils/issues.ts";
import * as log from "../../../shared/src/utils/logger.ts";

const SMART_COMPACT_TOOL_NAME = "smart_compact";
const SMART_COMPACT_POLICY_ENTRY = "smart-compact-policy";
const POLICY_VERSION = 3;

type AgentToolAccess = CompactConfig["agentToolAccess"];

export interface SmartCompactPolicySnapshot {
  agentToolAccess: AgentToolAccess;
  /** Effective host state after allowlists and other tool controls are applied. */
  agentToolEnabled: boolean;
  autoTrigger: boolean;
  showStatus: boolean;
}

export interface DesiredSmartCompactPolicy {
  agentToolAccess: AgentToolAccess;
  autoTrigger: boolean;
  showStatus: boolean;
}

interface PersistedSmartCompactPolicy {
  version: typeof POLICY_VERSION;
  overrides: Partial<DesiredSmartCompactPolicy>;
}

type SmartCompactPolicyField = keyof DesiredSmartCompactPolicy;

type SmartCompactPolicyUpdate =
  | { ok: true; policy: SmartCompactPolicySnapshot }
  | { ok: false; policy: SmartCompactPolicySnapshot; error: string };

export interface SmartCompactPolicy {
  snapshot(): SmartCompactPolicySnapshot;
  branchOverrides(): Readonly<Partial<DesiredSmartCompactPolicy>>;
  isAgentToolEnabled(): boolean;
  isAutoTriggerEnabled(): boolean;
  restore(ctx: ExtensionContext): void;
  update(
    patch: Partial<DesiredSmartCompactPolicy>,
    ctx: ExtensionContext,
  ): SmartCompactPolicyUpdate;
  reset(
    field: SmartCompactPolicyField,
    ctx: ExtensionContext,
  ): SmartCompactPolicyUpdate;
}

function persistedPolicy(value: unknown): Partial<DesiredSmartCompactPolicy> | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.version === POLICY_VERSION &&
    typeof candidate.overrides === "object" &&
    candidate.overrides !== null &&
    !Array.isArray(candidate.overrides)
  ) {
    const values = candidate.overrides as Record<string, unknown>;
    const overrides: Partial<DesiredSmartCompactPolicy> = {};
    if (values.agentToolAccess !== undefined) {
      if (
        values.agentToolAccess !== "inherit" &&
        values.agentToolAccess !== "enabled" &&
        values.agentToolAccess !== "disabled"
      ) {
        return null;
      }
      overrides.agentToolAccess = values.agentToolAccess;
    }
    if (values.autoTrigger !== undefined) {
      if (typeof values.autoTrigger !== "boolean") return null;
      overrides.autoTrigger = values.autoTrigger;
    }
    if (values.showStatus !== undefined) {
      if (typeof values.showStatus !== "boolean") return null;
      overrides.showStatus = values.showStatus;
    }
    return overrides;
  }
  return null;
}

function configDefaults(): DesiredSmartCompactPolicy {
  const config = loadConfig();
  return {
    agentToolAccess: config.agentToolAccess,
    autoTrigger: config.autoTrigger,
    showStatus: config.showStatus !== false,
  };
}

/** Whether the agent can compact, and why not when it cannot. */
export type AgentToolState =
  | { state: "available" }
  | { state: "on-demand"; reason: string }
  | { state: "hidden"; reason: string };

/**
 * The one source the status report names for the agent's compaction tool: the policy snapshot
 * and the tool loading mode, the two the footer note once read.
 */
export function agentToolState(
  snapshot: Pick<SmartCompactPolicySnapshot, "agentToolAccess" | "agentToolEnabled">,
  toolLoading: CompactConfig["toolLoading"],
  reachable = true,
): AgentToolState {
  if (snapshot.agentToolEnabled) return { state: "available" };
  if (snapshot.agentToolAccess === "disabled") {
    return { state: "hidden", reason: "Agent can compact is off in Settings" };
  }
  if (toolLoading === "lazy") return reachable
    ? { state: "on-demand", reason: "the loader offers it when a compaction is due" }
    : { state: "hidden", reason: "Pi's /tools excludes smart_compact or smart_tools" };
  if (toolLoading === "off") return { state: "hidden", reason: "Agent tools are off" };
  return { state: "hidden", reason: "Pi's /tools does not include smart_compact" };
}

export function createSmartCompactPolicy(
  pi: ExtensionAPI,
  syncTools: () => void,
  refreshFooter: (ctx: ExtensionContext) => void = () => {},
): SmartCompactPolicy {
  let overrides: Partial<DesiredSmartCompactPolicy> = {};

  const desired = (): DesiredSmartCompactPolicy => ({
    ...configDefaults(),
    ...overrides,
  });

  const effectiveToolState = (): boolean =>
    pi.getActiveTools().includes(SMART_COMPACT_TOOL_NAME);

  const snapshot = (): SmartCompactPolicySnapshot => ({
    ...desired(),
    agentToolEnabled: effectiveToolState(),
  });

  const apply = (ctx: ExtensionContext): SmartCompactPolicySnapshot => {
    syncTools();
    const effective = snapshot();
    refreshFooter(ctx);
    return effective;
  };


  const persist = (
    next: Partial<DesiredSmartCompactPolicy>,
    ctx: ExtensionContext,
  ): SmartCompactPolicyUpdate => {
    const previous = overrides;
    overrides = next;
    try {
      const effective = apply(ctx);
      pi.appendEntry<PersistedSmartCompactPolicy>(
        SMART_COMPACT_POLICY_ENTRY,
        { version: POLICY_VERSION, overrides: { ...overrides } },
      );
      return { ok: true, policy: effective };
    } catch (error) {
      log.debugError("Smart Compact policy update failed", error);
      overrides = previous;
      try {
        syncTools();
      } catch (rollbackError) {
        reportIssue({
          key: "policy.rollback",
          severity: "error",
          message: "Rolling back a failed setting change also failed (" + errorDetail(rollbackError) + "). Tool visibility may not match the setting. Use /tools to check, then restart Pi.",
          error: rollbackError,
        }, ctx);
      }
      const rolledBack = snapshot();
      refreshFooter(ctx);
      return {
        ok: false,
        policy: rolledBack,
        error:
          "Smart Compact settings could not be saved; the previous policy was restored.",
      };
    }
  };

  return {
    snapshot,
    branchOverrides: () => ({ ...overrides }),
    isAgentToolEnabled: effectiveToolState,
    isAutoTriggerEnabled: () => desired().autoTrigger,
    restore(ctx) {
      overrides = {};
      for (const entry of ctx.sessionManager.getBranch()) {
        if (
          entry.type === "custom" &&
          entry.customType === SMART_COMPACT_POLICY_ENTRY
        ) {
          const restored = persistedPolicy(entry.data);
          if (restored) overrides = restored;
        }
      }
      apply(ctx);
    },
    update(patch, ctx) {
      return persist({ ...overrides, ...patch }, ctx);
    },
    reset(field, ctx) {
      const next = { ...overrides };
      delete next[field];
      return persist(next, ctx);
    },
  };
}
