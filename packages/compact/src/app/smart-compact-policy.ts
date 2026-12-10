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

export type SmartCompactPolicyField = keyof DesiredSmartCompactPolicy;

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
  /** The footer line's warning about a manual-only or disabled state; undefined when all is well or hidden. */
  footerNote(): string | undefined;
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

/** The policy's words for the footer line, after the mode they qualify. */
function statusText(policy: SmartCompactPolicySnapshot): string | undefined {
  if (!policy.agentToolEnabled && policy.agentToolAccess !== "disabled" && loadConfig().toolLoading === "lazy") {
    return "on-demand tools" + (policy.autoTrigger ? "" : " · auto off");
  }
  if (policy.agentToolEnabled && policy.autoTrigger) return undefined;
  if (!policy.agentToolEnabled && !policy.autoTrigger) {
    return "manual only";
  }
  if (!policy.agentToolEnabled) {
    return policy.agentToolAccess === "enabled"
      ? "agent unavailable · auto on"
      : "agent hidden · auto on";
  }
  return "auto off";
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
    footerNote: () => desired().showStatus ? statusText(snapshot()) : undefined,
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
