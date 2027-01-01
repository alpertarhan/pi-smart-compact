import type {
 ContextEventResult,
 ContextWithSystemEvent,
 ExtensionContext,
 SessionBoundaryDraft,
 SessionEntry,
 TurnEndEvent,
 CacheWarmingDecisionEvent,
 CacheWarmingDecisionEventResult,
 ExtensionHandler,
 MessageEndEvent,
 MessageEndEventResult,
 TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
import { contextMessageEntries } from "../infra/ai-messages.ts";
import { extractText } from "../utils/extraction.ts";
import { isUnresolvedSessionId, resolveSessionId } from "../../../shared/src/infra/session-identity.ts";
import { AUTO_TRIM_BREAK_EVEN_REQUESTS } from "../../../shared/src/constants.ts";
import type { CompactConfig, ContextEditKind } from "../../../shared/src/types.ts";
import { compactionDue, contextPressure } from "./background-preparation.ts";
import { fingerprintContext } from "./pending-slot.ts";
import {
 CONTEXT_CONTROL_TYPE,
 contextControlEntry,
 describeTrimSkip,
 inspectContext,
 invalidCheckpoint,
 keptTrimRecord,
 matchesRewind,
 MIN_AUTO_TRIM_SAVING_CHARS,
 pendingKeptTrim,
 toolResultKey,
 type KeptTrim,
 planContextRewind,
 planContextTrim,
 trimBreakEvenRequests,
 trimEntries,
 trimTokens,
} from "./context-operations.ts";
import { createResearchObservation } from "./research-observation.ts";
import { dropsChangedThinking } from "./thinking-binding.ts";
import { anchorFromEntry, lastAnchorBoundary } from "../../../shared/src/app/navigation-data.ts";

export const COMPACTION_BUSY = "Compaction work is already pending or running. Try again after it finishes.";
const MAX_DETOUR_BATCHES = 32;

/** Queued context change; `manual` marks a user/command request, not a tool call. */
interface QueuedChange {
  action: "checkpoint" | "rewind" | "trim";
  callId: string;
  sessionId: string;
  originId: string;
  checkpointId: string;
  text: string;
  signal?: AbortSignal;
  manual?: boolean;
  /** One host-confirmed anchor; bypass timing only, never tool/batch/safety checks. */
  userConfirmed?: boolean;
  /** Previous anchor: seal only the new region before the new anchor's first replay. */
  anchorBoundary?: string | null;
}

/** Explicit result of a user-requested manual trim; no immediate-apply claim. */
export type ManualTrimRequest =
  | { state: "queued"; notice: string }
  | { state: "no-eligible"; notice: string }
  | { state: "paused"; notice: string }
  | { state: "busy"; notice: string }
  | { state: "unavailable"; notice: string };

interface TrimQueueDependencies {
  config: () => CompactConfig;
  /** Clock for prompt-cache lifetime checks. */
  now: () => number;
  /** Tools the host offers right now; a queued agent request needs its own. */
  activeTools: () => string[];
  /** Best-effort cache horizon; unknown never permits a cold trim. */
  cachedPrefix: (branch: SessionEntry[], model: ExtensionContext["model"]) => { since: number; lifetimeMs: number } | null;
  isPaused?: (ctx: ExtensionContext) => boolean;
  canAutoTrim?: (ctx: ExtensionContext) => boolean;
  compactionBusy?: (ctx: ExtensionContext) => boolean;
  canAgentMutate?: (ctx: ExtensionContext) => boolean;
  /** Staging-time signal: fires when turn_end returns context_edit drafts, before the host commits them. */
  onContextChange?: (ctx: ExtensionContext) => void;
  /** Commit-time signal: fires once the staged context_edit entries are confirmed on the branch. */
  onContextEdit?: (ctx: ExtensionContext, kind: ContextEditKind) => void;
  /** Pi is about to send a `cache_warm` refresh (final action `warm`) at `at`. */
  onCacheWarm?: (ctx: ExtensionContext, at: number) => void;
  /** The texts the tool raises at call time; the queue raises the same ones at the turn boundary. */
  toolName: string;
  compactionDueError: string;
  activeCheckpointError: string;
}

/** The turn-end context queue: one pending change, the latest cache refresh and the staged edit, with the handlers that move them. */
export function createTrimQueue(deps: TrimQueueDependencies) {
  const research = createResearchObservation(ctx => deps.config().toolLoading !== "off"
    && deps.activeTools().includes(deps.toolName) && deps.canAgentMutate?.(ctx) !== false && !deps.isPaused?.(ctx));
  let queued: QueuedChange | null = null;
  // Latest refresh Pi decided to send; it keeps the entry alive past the last response.
  let warm: { sessionId: string; at: number } | null = null;
  // The host commits turn_end drafts only after every handler ran (a later
  // handler may replace them), so confirmation waits for the next branch read.
  let staged: ({ sessionId: string; leafId: string } & (
    | { kind: "trim"; targets: Set<string> }
    | { kind: "rewind"; expected: SessionBoundaryDraft[]; prefixLength: number }
  )) | null = null;
  // A short-lived scheduling hint, never authority to rewind a checkpoint.
  let detour: { sessionId: string; checkpointId: string; batches: number } | null = null;
  const releaseDetour = () => { detour = null; };
  const deferPreparation = (ctx: ExtensionContext) => {
    if (!detour && !queued && staged?.kind !== "rewind") return false;
    const sessionId = resolveSessionId(ctx);
    // The background observer may run before or after the queue's turn_end handler.
    if (queued?.sessionId === sessionId && queued.action !== "trim") return true;
    if (staged?.kind === "rewind" && staged.sessionId === sessionId) return true;
    if (!detour || detour.sessionId !== sessionId) return false;
    if (!detour.batches || inspectContext(ctx.sessionManager.getBranch(), sessionId).checkpoint?.id === detour.checkpointId) return true;
    releaseDetour();
    return false;
  };
  const confirmStaged = (ctx: ExtensionContext) => {
    const edit = staged;
    if (!edit) return;
    staged = null;
    if (edit.sessionId !== resolveSessionId(ctx)) return;
    const branch = ctx.sessionManager.getBranch();
    const leaf = branch.findIndex(entry => entry.id === edit.leafId);
    if (leaf < 0) return;
    if (edit.kind === "rewind" && leaf === branch.length - 1) {
      staged = edit;
      return;
    }
    const appended = branch.slice(leaf + 1);
    if (edit.kind === "rewind" ? matchesRewind(edit.expected, appended, branch, edit.prefixLength)
      : appended.some(entry => entry.type === "context_edit" && edit.targets.has(entry.targetId))) {
      if (edit.kind === "rewind") {
        releaseDetour();
        research.rewound(ctx);
      }
      deps.onContextEdit?.(ctx, edit.kind);
    }
  };
  // What the last request carried as markers for the newest compaction.
  let keptTrimSent: { compactionId: string; trims: KeptTrim[] } | null = null;
  const reset = () => { queued = null; warm = null; keptTrimSent = null; releaseDetour(); };
  const clear = () => { reset(); staged = null; research.stop(); };
  // A real response supersedes any earlier refresh; its own timestamp dates the entry again.
  const messageEnd: ExtensionHandler<MessageEndEvent, MessageEndEventResult> = (event, ctx) => {
    if (event.message.role === "user") research.stop();
    if (event.message.role === "assistant" && warm?.sessionId === resolveSessionId(ctx)) warm = null;
  };
  const cacheWarmingDecision: ExtensionHandler<CacheWarmingDecisionEvent, CacheWarmingDecisionEventResult> = (event, ctx) => {
    const sessionId = resolveSessionId(ctx);
    if (event.action !== "warm") return;
    warm = { sessionId, at: deps.now() };
    deps.onCacheWarm?.(ctx, warm.at);
  };
  /** The first request after a compaction already carries the shortened outputs, so the prompt cache is written once. */
  const contextWithSystem: ExtensionHandler<ContextWithSystemEvent, ContextEventResult> = (event, ctx) => {
    const pending = pendingKeptTrim(ctx.sessionManager.getBranch());
    keptTrimSent = null;
    if (!pending) return;
    const planned = new Map(pending.trims.map(item => [item.key, item]));
    const trims: KeptTrim[] = [];
    const messages = event.messages.map(message => {
      const trim = message.role === "toolResult" ? planned.get(toolResultKey(message)) : undefined;
      if (!trim || message.role !== "toolResult" || extractText(message.content) !== trim.text) return message;
      trims.push(trim);
      // Pi stores a string replacement as one text block; send the same bytes.
      return { ...message, content: [{ type: "text" as const, text: trim.marker }] };
    });
    keptTrimSent = { compactionId: pending.compactionId, trims };
    return { messages };
  };
  /** Store exactly what that request carried. Otherwise history would change before the response it produced. */
  const storeKeptTrim = (ctx: ExtensionContext, drafts: readonly SessionBoundaryDraft[]): SessionBoundaryDraft[] => {
    const sent = keptTrimSent;
    keptTrimSent = null;
    const pending = sent && pendingKeptTrim(ctx.sessionManager.getBranch());
    if (!pending || pending.compactionId !== sent.compactionId) return [];
    // An edit another handler made, in this turn or before, wins.
    const open = new Set(pending.trims.map(item => item.id));
    for (const draft of drafts) if (draft.type === "context_edit") open.delete(draft.targetId);
    const trims = sent.trims.filter(item => open.has(item.id));
    if (!trims.length) return [];
    deps.onContextChange?.(ctx);
    return [
      ...trims.map(({ id, marker }) => ({ type: "context_edit" as const, targetId: id, replacement: { content: marker } })),
      contextControlEntry(keptTrimRecord(trims)),
    ];
  };
  const turnEnd: ExtensionHandler<TurnEndEvent, TurnEndEventResult> = (event, ctx) => {
    research.turnEnd(event, ctx);
    const request = queued;
    queued = null;
    const kept = storeKeptTrim(ctx, event.entries);
    if (kept.length) {
      const entries = request ? cancelled(event, "Cleanup from the last compaction takes priority. Try again.").entries : event.entries;
      return { entries: [...entries, ...kept] };
    }
    if (staged?.kind === "rewind") staged = null;
    if (detour) {
      if (event.outcome === "completed") detour.batches++;
      const config = deps.config();
      if (detour.sessionId !== resolveSessionId(ctx) || detour.batches >= MAX_DETOUR_BATCHES || deps.isPaused?.(ctx)
        || !config.autoTrigger || config.autoTriggerStrategy !== "background" || config.toolLoading === "off"
        || !deps.activeTools().includes(deps.toolName) || deps.canAgentMutate?.(ctx) === false) releaseDetour();
    }
    if (event.outcome !== "completed" || request?.signal?.aborted) {
      return request ? cancelled(event, "The turn did not complete.") : undefined;
    }
    const requestTool = request?.anchorBoundary !== undefined ? "smart_navigation" : deps.toolName;
    if (request && !request.manual && (deps.config().toolLoading === "off" || !deps.activeTools().includes(requestTool))) return cancelled(event, "Agent tool access was revoked.");
    if (request?.anchorBoundary !== undefined && !deps.config().contextNavigationEnabled) return cancelled(event, "Navigation was disabled.");
    if (deps.isPaused?.(ctx)) {
      return request ? cancelled(event, "A pending navigation pivot takes priority.") : undefined;
    }
    if (request && !request.manual && deps.canAgentMutate?.(ctx) === false) {
      return cancelled(event, "Agent-requested context changes are disabled by policy.");
    }
    if (request?.action === "checkpoint" && deps.compactionBusy?.(ctx)) return cancelled(event, COMPACTION_BUSY);
    if (request?.action === "trim" && !request.manual && deps.canAutoTrim?.(ctx) === false) {
      return cancelled(event, "Prepared/running compaction or unavailable recovery tools take priority.");
    }
    const settings = deps.config();
    const { cleanup: pressure, compaction: urgentPressure } = contextPressure(request ? ctx : research.pressureContext(ctx), settings);
    const due = compactionDue(ctx, settings);
    if (request && !request.manual && !request.userConfirmed && request.action === "trim") {
      if (!pressure) return cancelled(event, "Context pressure cleared; history left unchanged.");
      if (due) return cancelled(event, deps.compactionDueError);
    }
    let coldCache = false;
    if (!request) {
      const configNow = deps.config();
      const hygiene = configNow.contextHygieneEnabled;
      const enabled = hygiene || (configNow.autoTrigger && configNow.autoTriggerStrategy === "background");
      if (!enabled || deps.canAutoTrim?.(ctx) === false) return;
      // Roomy histories stay unchanged unless the prompt cache is already cold, when the rewrite is free.
      if (!pressure) {
        // Cold bypasses only the pressure gate, never the hygiene off-switch.
        if (hygiene) {
          const prefix = deps.cachedPrefix(ctx.sessionManager.getBranch(), ctx.model);
          const warmAt = warm?.sessionId === resolveSessionId(ctx) ? warm.at : 0;
          coldCache = prefix !== null && deps.now() - Math.max(prefix.since, warmAt) > prefix.lifetimeMs;
        }
        if (!coldCache) return;
      }
    }
    const branch = ctx.sessionManager.getBranch();
    const sessionId = resolveSessionId(ctx);
    const state = inspectContext(branch, sessionId);
    research.validated(state.checkpoint?.id);
    if (detour && state.checkpoint?.id !== detour.checkpointId) releaseDetour();
    if (request?.action === "rewind") {
      if (state.checkpoint?.id !== request.checkpointId) {
        return cancelled(event, state.invalidReason ?? invalidCheckpoint("No matching active checkpoint."));
      }
      if (deps.compactionBusy?.(ctx)) return cancelled(event, COMPACTION_BUSY);
      if (deps.canAutoTrim?.(ctx) === false) return cancelled(event, "Prepared/running compaction or unavailable recovery tools take priority.");
    }
    // Do not compete with another boundary writer or queued user instructions.
    if (event.entries.length || event.context.pendingMessages.length) {
      return request ? cancelled(event, "Another boundary change or queued input takes priority.") : undefined;
    }
    // A manual request expects the user's next prompt between queue and boundary.
    if (request && !request.manual) {
      const origin = branch.findIndex(entry => entry.id === request.originId);
      const after = origin < 0 ? [] : branch.slice(origin + 1);
      // A tool_result hook can strip the anchor details without marking the call failed.
      const missingAnchor = request.anchorBoundary !== undefined && !after.some(entry =>
        entry.type === "message" && entry.message.role === "toolResult" && !entry.message.isError
        && entry.message.toolCallId === request.callId && event.toolResultEntryIds.includes(entry.id)
        && anchorFromEntry(entry)?.targetId === request.originId);
      if (request.sessionId !== sessionId || origin < 0 || missingAnchor
        || !event.toolResults.some(result => result.toolCallId === request.callId && !result.isError)) {
        return cancelled(event, "The originating tool call/session is no longer valid.");
      }
      if (after.some(entry => entry.type === "context_edit" || entry.type === "compaction" || entry.type === "branch_summary"
        || (entry.type === "message" && entry.message.role === "user"),
      )) return cancelled(event, "Context changed while the tool batch was running.");
    }
    if (request?.manual && request.sessionId !== sessionId) {
      return cancelled(event, "The originating session is no longer active.");
    }
    let entries: SessionBoundaryDraft[];
    try {
      if (request?.action === "checkpoint") {
        if (state.checkpoint) throw new Error(deps.activeCheckpointError);
        entries = [contextControlEntry({
          version: 1, action: "checkpoint", checkpoint: {
            id: request.checkpointId, label: request.text, sessionId, originId: branch.at(-1)!.id,
            snapshot: fingerprintContext(contextMessageEntries(branch)),
          }
        })];
        research.begin(sessionId, request.checkpointId, event.turnIndex);
        if (settings.autoTrigger && settings.autoTriggerStrategy === "background") {
          detour = { sessionId, checkpointId: request.checkpointId, batches: 0 };
        }
      } else if (request?.action === "rewind") {
        entries = planContextRewind(branch, sessionId, request.checkpointId, request.text, ctx.model?.api, dropsChangedThinking(ctx.model, ctx.thinkingLevel)).entries;
      } else {
        // A cold prefix makes the rewrite free, so the frontier need not pay it back.
        const plan = planContextTrim(branch, state.checkpoint?.originId, { anchorBoundary: request?.anchorBoundary, readerApi: ctx.model?.api, dropsChangedThinking: dropsChangedThinking(ctx.model, ctx.thinkingLevel), economy: coldCache ? undefined : { provider: ctx.model?.provider, model: ctx.model?.id, api: ctx.model?.api, cost: ctx.model?.cost, breakEvenLimit: AUTO_TRIM_BREAK_EVEN_REQUESTS } });
        if (plan.blockedReason) return request ? cancelled(event, plan.blockedReason) : undefined;
        if (request) {
          const human = request.manual || request.userConfirmed;
          // Agent trims follow the automatic rule: below the compaction gate they must pay back their cache rewrite.
          // Unpriced models (null) keep today's behavior; there is no cost to weigh.
          if (!human && !urgentPressure) {
            const { savedTokens, tailTokens } = trimTokens(branch, plan.entries, ctx.model?.provider, ctx.model?.id, ctx.model?.api);
            const breakEven = trimBreakEvenRequests(ctx.model?.cost, savedTokens, tailTokens);
            if (breakEven !== null && breakEven > AUTO_TRIM_BREAK_EVEN_REQUESTS) {
              const reason = `This trim pays back its prompt-cache rewrite only after ~${Math.ceil(breakEven)} requests (limit ${AUTO_TRIM_BREAK_EVEN_REQUESTS}); history left unchanged.`;
              return cancelled(event, reason, request.anchorBoundary !== undefined ? "Anchor saved; optional cleanup skipped" : undefined);
            }
          }
          entries = trimEntries(plan, human ? "manual" : "agent");
        } else {
          // A due automatic compaction replaces this context; trimming first would only rewrite its cache.
          if (plan.automatic !== "ready" || due) return;
          // A cold prefix makes the rewrite free: commit now instead of holding a mark.
          if (coldCache && !urgentPressure) {
            entries = trimEntries(plan, "cold");
          } else {
            // Otherwise only the compaction gate justifies an uneconomic cache rewrite, not early cleanup pressure.
            if (!urgentPressure) {
              const { savedTokens, tailTokens } = trimTokens(branch, plan.entries, ctx.model?.provider, ctx.model?.id, ctx.model?.api);
              const breakEven = trimBreakEvenRequests(ctx.model?.cost, savedTokens, tailTokens);
              if (breakEven === null || breakEven > AUTO_TRIM_BREAK_EVEN_REQUESTS) return;
            }
            entries = trimEntries(plan, urgentPressure ? "pressure" : "break-even");
          }
        }
      }
    } catch (error) {
      return request ? cancelled(event, error instanceof Error ? error.message : "Context change rejected.") : undefined;
    }
    if (!entries.length) return request ? cancelled(event, "No eligible archived content to trim.") : undefined;
    // A rewind ends its checkpoint even when it found no output to remove: still a unit boundary.
    if (entries.some(entry => entry.type === "context_edit") || request?.action === "rewind") {
      deps.onContextChange?.(ctx);
      const leafId = branch.at(-1)!.id;
      staged = request?.action === "rewind"
        ? { sessionId, leafId, kind: "rewind", expected: structuredClone(entries), prefixLength: state.checkpointIndex }
        : { sessionId, leafId, kind: "trim", targets: new Set(entries.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : [])) };
    }
    return { entries: [...event.entries, ...entries] };
  };
  const requestTrim = (ctx: ExtensionContext, anchor?: { originId: string; callId?: string; signal?: AbortSignal; userConfirmed?: boolean }): ManualTrimRequest => {
      const userConfirmed = anchor?.userConfirmed === true;
      const sessionId = resolveSessionId(ctx);
      if (isUnresolvedSessionId(sessionId)) {
        return { state: "unavailable", notice: "Context control needs an identifiable session." };
      }
      if (deps.isPaused?.(ctx)) {
        return { state: "paused", notice: "A navigation pivot is pending; try again after it finishes." };
      }
      if (queued) {
        return { state: "busy", notice: "Another context change is already queued; it applies at the next turn boundary." };
      }
      if (anchor && deps.canAutoTrim?.(ctx) === false) {
        return { state: "busy", notice: "Cleanup deferred: prepared/running compaction or unavailable recovery tools take priority." };
      }
      if (anchor?.callId && (deps.canAgentMutate?.(ctx) === false || (!userConfirmed && !contextPressure(ctx, deps.config()).cleanup))) {
        return { state: "unavailable", notice: "Cleanup not requested: no context pressure or agent changes are disabled." };
      }
      if (anchor?.callId && !userConfirmed && compactionDue(ctx, deps.config())) {
        return { state: "unavailable", notice: "Cleanup not requested: automatic compaction runs when this turn settles." };
      }
      const branch = ctx.sessionManager.getBranch();
      const origin = anchor ? branch.findIndex(entry => entry.id === anchor.originId) : -1;
      if (anchor && origin < 0) return { state: "unavailable", notice: "Anchor origin is no longer on this branch." };
      const anchorBoundary = anchor ? lastAnchorBoundary(branch, origin + 1) ?? null : undefined;
      const plan = planContextTrim(branch, inspectContext(branch, sessionId).checkpoint?.originId, { anchorBoundary, readerApi: ctx.model?.api, dropsChangedThinking: dropsChangedThinking(ctx.model, ctx.thinkingLevel), economy: { provider: ctx.model?.provider, model: ctx.model?.id, api: ctx.model?.api, cost: ctx.model?.cost, breakEvenLimit: AUTO_TRIM_BREAK_EVEN_REQUESTS } });
      if (!plan.entries.length || (anchor?.callId && !userConfirmed && plan.automatic !== "ready")) {
        return { state: "no-eligible", notice: plan.blockedReason ?? describeTrimSkip(plan, MIN_AUTO_TRIM_SAVING_CHARS) };
      }
      queued = {
        action: "trim", callId: anchor?.callId ?? "", sessionId, originId: anchor?.originId ?? branch.at(-1)?.id ?? "",
        checkpointId: "", text: "", manual: !anchor?.callId, userConfirmed, anchorBoundary, signal: anchor?.signal,
      };
      return {
        state: "queued",
        notice: anchor?.callId
          ? `${userConfirmed ? "User-confirmed anchor" : "Anchor"} cleanup queued for the completed tool batch; prior anchor prefixes and recent turns stay protected. Use status to confirm the committed state.`
          : "Manual trim queued. The first next provider request is not yet trimmed; the change applies at the next completed turn boundary. A pending navigation pivot or newer boundary change cancels it.",
      };
  };
  return {
    get queued() {
      return queued;
    },
    set queued(change: QueuedChange | null) {
      queued = change;
    },
    clear,
    research,
    beforeCompact(ctx: ExtensionContext) {
      confirmStaged(ctx);
      research.checkBoundary(ctx);
      reset();
    },
    settled(ctx: ExtensionContext) {
      releaseDetour();
      if (staged?.kind === "rewind") confirmStaged(ctx);
      research.checkBoundary(ctx);
      research.stop();
    },
    confirmStaged,
    releaseDetour,
    deferPreparation,
    messageEnd,
    cacheWarmingDecision,
    contextWithSystem,
    turnEnd,
    requestTrim
  };
}

function cancelled(event: TurnEndEvent, reason: string, prefix = "Context operation not applied") {
  return {
    entries: [...event.entries, {
      type: "custom_message" as const, customType: CONTEXT_CONTROL_TYPE, display: true,
      content: `${prefix}: ${reason}`,
    }]
  };
}
