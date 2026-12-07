import { readerUsage } from "./context-usage.ts";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { MIN_TOKEN_THRESHOLD } from "../../../shared/src/constants.ts";
import {
  buildMetricsReport,
} from "../ui/metrics-report.ts";
import { formatCompactErrorForUi } from "../ui/error-format.ts";
import { loadConfig } from "../../../shared/src/utils/config.ts";
import { errorDetail, formatRecentIssues, recordIssue } from "../../../shared/src/utils/issues.ts";
import { effectiveContextWindow, safeContextPercent } from "../../../shared/src/utils/tokens.ts";
import { resolveSessionId } from "../../../shared/src/infra/session-identity.ts";
import { resolveModels } from "./model-routing.ts";
import type { PendingSlot } from "./pending-slot.ts";
import { runSmartCompact } from "./run-smart-compact.ts";
import {
 expandedRow,
 firstTextContent,
 metaLine,
 rawFallbackRow,
 safeArg,
 statusLabel,
 summarizeLine,
 tryRow,
} from "../../../shared/src/ui/tool-rows.ts";
import type { SessionRunLock } from "../../../shared/src/app/session-run-lock.ts";
import { parseSmartCompactTool } from "./smart-compact-input.ts";
import type { SmartCompactPolicy } from "./smart-compact-policy.ts";

const DRY_RUN_COOLDOWN_MS = 5 * 60_000;

interface SmartCompactToolDependencies {
  pendingRef: PendingSlot;
  runLock: SessionRunLock;
  onNativeApplyError: (runId: string) => boolean;
  policy: SmartCompactPolicy;
}

export function registerSmartCompactTool(
  pi: ExtensionAPI,
  dependencies: SmartCompactToolDependencies,
): void {
  const { pendingRef, runLock, onNativeApplyError, policy } = dependencies;
  const lastDryRunAt = new Map<string, number>();
  pi.registerTool({
    name: "smart_compact",
    label: "Smart Compact",
    description:
      "Prepares and stages a verified summary for the next /compact (configured staging TTL; never applies mid-turn). Call only when actual context usage is high; tool=XX% is tool-output share, not fullness.",
    parameters: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          description: "fast, balanced, thorough or auto (default).",
        },
        verbose: {
          type: "boolean",
          description: "Detailed output.",
        },
        dry_run: {
          type: "boolean",
          description: "Do not stage.",
        },
        report: {
          type: "boolean",
          description: "Return metrics only.",
        },
        focus: {
          type: "string",
          description: "Topic/path to preserve more.",
        },
      },
    },
    renderCall(args, theme) {
      const label = theme.fg("toolTitle", "smart_compact ");
      const flags = [
        safeArg(args.mode, 20),
        args.dry_run === true ? "dry-run" : "",
        args.report === true ? "report" : "",
      ].filter(Boolean).join(" ");
      return new Text(label + theme.fg("muted", flags || "auto"), 0, 0);
    },
    renderResult(result, { expanded }, theme, context) {
      return tryRow(theme, () => renderCompactRow(result, expanded, theme, context), result, expanded);
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (!policy.isAgentToolEnabled()) {
        return textResult(
          "smart_compact is hidden from the agent for this session. The user can still run /smart-compact manually.",
        );
      }
      if (loadConfig().toolLoading === "off") {
        throw new Error("smart_compact is disabled in Pi settings.");
      }
      const parsedInput = parseSmartCompactTool(params);
      if (!parsedInput.ok) {
        return textResult("Invalid smart_compact input: " + parsedInput.error);
      }
      const {
        mode,
        verbose,
        dryRun,
        action,
        focus,
        focusNote,
      } = parsedInput.value;
      if (action === "metrics") {
        // A failed run tells the agent to review metrics; the findings live in recent issues.
        const report = formatRecentIssues() + "\n\n" + buildMetricsReport();
        return textResult(report, { display: { kind: "metrics" } });
      }

      const config = loadConfig();
      const resolvedMode = mode ?? config.mode;
      const sessionId = resolveSessionId(ctx);
      if (pendingRef.peek(sessionId)) {
        return textResult(
          "A smart summary is already staged; context is unchanged. Run /compact before the configured staging TTL expires to apply it. No LLM calls were made.",
        );
      }

      const totalTokens = readerUsage(ctx)?.tokens;
      // Unknown usage (none measured since the last compaction, or not a valid count) is not
      // a small context; contextPressure() applies the same rule.
      if (typeof totalTokens !== "number" || !Number.isFinite(totalTokens) || totalTokens < 0) {
        return textResult("Context usage is not measured yet; it is known after the next reply. Nothing to do now.", {
          display: { state: "skipped", reason: "usage-unknown" },
        });
      }
      const window = effectiveContextWindow(ctx.model, config);
      const contextPercent = safeContextPercent(totalTokens, window);
      const percent = Math.round(contextPercent);
      if (!totalTokens || totalTokens < MIN_TOKEN_THRESHOLD) {
        // Context fullness is the user's business: the agent gets the outcome, the numbers go to the human renderer.
        return textResult("Compaction is not needed yet. Nothing to do.", {
          display: { state: "skipped", reason: "too-small", tokens: totalTokens, percent },
        });
      }
      if (contextPercent < config.minContextPercent) {
        return textResult(
          "Compaction is not available from the agent yet. If the user asks for it, they can run /smart-compact.",
          { display: { state: "skipped", reason: "below-threshold", tokens: totalTokens, percent, threshold: config.minContextPercent, window: window ?? null } },
        );
      }

      const current = ctx.model as Model<Api> | undefined;
      const { segModel, sumModel, verifyModel } = resolveModels(
        ctx,
        current,
        config,
      );
      if (!sumModel) return textResult("Error: Could not resolve model.");

      const startedAt = Date.now();
      if (dryRun) {
        // A dry run costs real model calls and stages nothing, so an agent could repeat it without end.
        if (startedAt - (lastDryRunAt.get(sessionId) ?? -Infinity) < DRY_RUN_COOLDOWN_MS) {
          return textResult("A dry run was done recently in this session. Nothing to do now.");
        }
        lastDryRunAt.set(sessionId, startedAt);
        for (const [id, at] of lastDryRunAt) if (startedAt - at >= DRY_RUN_COOLDOWN_MS) lastDryRunAt.delete(id);
      }

      try {
        const outcome = await runSmartCompact({
          ctx,
          summaryModel: sumModel,
          segModel: segModel ?? sumModel,
          verifyModel: verifyModel ?? sumModel,
          mode: resolvedMode,
          verbose,
          dryRun,
          pendingRef,
          isRunning: runLock,
          onNativeApplyError,
          autoTriggered: true,
          skipCompact: true,
          abortSignal: signal,
          focus,
        });
        if (outcome.kind === "staged" || outcome.kind === "apply-requested") {
          const staged = outcome.pending;
          return {
            content: [
              {
                type: "text" as const,
                text:
                  ("Smart summary prepared (" +
                    resolvedMode +
                    " → " +
                    (staged.details.mode ?? staged.details.profile) +
                    "). Tokens: ") +
                  (staged.tokensBefore ?? 0).toLocaleString() +
                  " — staged, not applied, for " +
                  config.pendingTtlMs / 60_000 +
                  " min. Context is unchanged. Run /compact within that time to apply it; expiry discards the candidate." +
                  (focusNote ? " " + focusNote : ""),
              },
            ],
            // Explicit display discriminant: staged is NEVER applied — the
            // renderer must not guess from the shared details shape.
            details: {
              ...staged.details,
              display: {
                state: "staged",
                method: staged.details.method,
                mode: staged.details.mode ?? staged.details.profile ?? resolvedMode,
                tokens: staged.tokensBefore ?? 0,
                ttlMinutes: config.pendingTtlMs / 60_000,
              },
            },
          };
        }
        if (outcome.kind === "dry-run") {
          const seconds = ((Date.now() - startedAt) / 1_000).toFixed(1);
          return {
            content: [
              {
                type: "text" as const,
                text:
                  "Dry run finished (" +
                  resolvedMode +
                  ", " +
                  seconds +
                  "s). Pipeline ran successfully; no summary was staged." +
                  (focusNote ? " " + focusNote : ""),
              },
            ],
            details: {
              ...outcome.details,
              display: { state: "dry-run", mode: resolvedMode, seconds: Number(seconds) },
            },
          };
        }
        if (outcome.kind === "cancelled") {
          return textResult(
            "Smart compact cancelled by " +
            outcome.source +
            "; no summary was staged.",
            { display: { state: "cancelled", source: outcome.source } },
          );
        }
        return textResult(
          "Smart compact skipped: " +
          outcome.reason.replace(/-/g, " ") +
          ". No summary was staged.",
          { display: { state: "skipped" } },
        );
      } catch (error) {
        recordIssue({ key: "tool.smart-compact", message: "smart_compact failed: " + errorDetail(error) + ".", error });
        throw new Error(formatCompactErrorForUi(error));
      }
    },
  });
}

function textResult(
  text: string,
  details: unknown = undefined,
): {
  content: Array<{ type: "text"; text: string }>;
  details: unknown;
} {
  return { content: [{ type: "text", text }], details };
}

interface RenderableResult {
  content?: ReadonlyArray<{ type: string; text?: string }>;
  details?: unknown;
}

interface RenderContext {
  isError: boolean;
}

/** Honest states only: staged is never green — only an actually applied
 * compaction would be, and this tool never applies. */
function renderCompactRow(
  result: RenderableResult,
  expanded: boolean,
  theme: Theme,
  context: RenderContext,
): Text {
  if (context.isError) {
    const head = theme.fg("error", "smart_compact failed:");
    return expanded
      ? expandedRow(theme, result, [head])
      : new Text(head + " " + summarizeLine(firstTextContent(result.content), 140), 0, 0);
  }
  const display = (result.details as { display?: Record<string, unknown> } | undefined)?.display;
  if (!display) return rawFallbackRow(theme, result, expanded);
  const lines: string[] = [];
  if (display.state === "staged") {
    lines.push(
      statusLabel(theme, "pending") + " " +
      theme.fg("muted", "staged — NOT applied; run /compact within " + (Number(display.ttlMinutes) || 0) + " min"),
    );
    lines.push(
      metaLine(theme, "summary", String(display.mode ?? "") +
        " · " + (Number(display.tokens) || 0).toLocaleString() + " tokens"),
    );
  } else if (display.state === "dry-run") {
    lines.push(statusLabel(theme, "info") + " " + theme.fg("muted", "dry run — nothing staged"));
    if (display.seconds) lines.push(metaLine(theme, "pipeline", display.seconds + "s"));
  } else if (display.state === "cancelled") {
    lines.push(statusLabel(theme, "cancelled") + " " + theme.fg("muted", "by " + String(display.source ?? "host")));
  } else if (display.state === "skipped" && (display.reason === "too-small" || display.reason === "below-threshold")) {
    // Fullness numbers are for the human only; the agent's text stays plain.
    const tokens = (Number(display.tokens) || 0).toLocaleString();
    const window = Number(display.window) || 0;
    // Without a known window there is no share to show, only the token count.
    const size = window > 0 ? display.percent + "% (" + tokens + " of " + window.toLocaleString() + " tokens)" : tokens + " tokens (window unknown)";
    const fact = display.reason === "too-small"
      ? "context is small (" + tokens + " tokens)"
      : "context at " + size + ", agent threshold " + display.threshold + "%";
    lines.push(statusLabel(theme, "skipped") + " " + theme.fg("muted", "not needed: " + fact));
  } else if (display.state === "skipped") {
    lines.push(statusLabel(theme, "skipped") + " " + theme.fg("dim", summarizeLine(firstTextContent(result.content), 140)));
  } else if (display.kind === "metrics") {
    lines.push(statusLabel(theme, "info") + " " + theme.fg("muted", "metrics report"));
  } else {
    return rawFallbackRow(theme, result, expanded);
  }
  return expanded ? expandedRow(theme, result, lines) : new Text(lines.join("\n"), 0, 0);
}
