/**
 * Helpers: boundary guards, tool-share measure, tiers.
 */

import type { SessionMessageEntry } from "../../../shared/src/types.ts";
import { TRUNC } from "../../../shared/src/constants.ts";
import { flattenToolCallBlock } from "./extraction.ts";
import { extractToolPath } from "../domain/tool-semantics.ts";
import { isRecord } from "../../../shared/src/utils/type-guards.ts";
import { reportIssue } from "../../../shared/src/utils/issues.ts";

/** The last compaction on the branch is the previous context. */
export function getPreviousCompactionContext(branch: unknown[]): string {
  interface BranchEntry {
    type: string;
    summary?: string;
    details?: { topics?: string[]; engine?: string; method?: string };
  }
  const last = branch.findLast((e): e is BranchEntry => (e as BranchEntry)?.type === "compaction");
  if (!last) return "";
  const topics = Array.isArray(last.details?.topics) ? last.details.topics : [];
  const previousSummary =
    typeof last.summary === "string"
      ? last.summary.slice(0, TRUNC.PREVIOUS_SUMMARY)
      : "";
  return [
    "[IMPORTANT: Previous compaction exists (" +
      (last.details?.engine ?? last.details?.method ?? "unknown") +
      "). Already summarized topics: " +
      (topics.join(", ") || "unknown") +
      ". Build upon this, don't drop still-relevant facts.]",
    previousSummary ? "Previous summary:\n" + previousSummary : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

type SmartBoundaryKind = "topical";

/** Return soft boundary candidates in application order. */
export function smartKeepBoundaryCandidates(
  msgs: SessionMessageEntry[],
  keepFromIndex: number,
): Array<{ kind: SmartBoundaryKind; keepFrom: number }> {
  const candidates: Array<{ kind: SmartBoundaryKind; keepFrom: number }> = [];

  if (keepFromIndex <= 0 || keepFromIndex >= msgs.length) return candidates;

  const touchedFiles = (msg: unknown): Set<string> => {
    const m = msg as Record<string, unknown>;
    const blocks = Array.isArray(m?.content) ? m.content : [];
    const files = new Set<string>();
    for (const b of blocks) {
      for (const tc of flattenToolCallBlock(b)) {
        const fp = extractToolPath(tc.arguments);
        if (fp) files.add(fp.split("/").pop() ?? fp);
      }
    }
    return files;
  };
  const lastFiles = touchedFiles(msgs[keepFromIndex - 1].message);
  if (lastFiles.size > 0) {
    const keptFiles = touchedFiles(msgs[keepFromIndex].message);
    if ([...lastFiles].some((f) => keptFiles.has(f))) {
      candidates.push({ kind: "topical", keepFrom: keepFromIndex - 1 });
    }
  }
  return candidates;
}

/**
 * Recursively collect tool call IDs from assistant message blocks.
 * Handles top-level toolCall blocks and nested multi_tool_use.parallel wrappers.
 */
function collectToolCallIds(
  blocks: unknown[],
  msgIndex: number,
  out: Map<string, number>,
): void {
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== "toolCall") continue;
    if (typeof block.id === "string") out.set(block.id, msgIndex);
    // Flatten nested tool calls inside multi_tool_use.parallel.
    const args = block.arguments;
    if (
      block.name !== "multi_tool_use.parallel" ||
      !isRecord(args) ||
      !Array.isArray(args.tool_uses)
    )
      continue;
    for (const nested of args.tool_uses) {
      if (isRecord(nested) && typeof nested.id === "string")
        out.set(nested.id, msgIndex);
    }
  }
}

/**
 * Tool-call boundary guard: never split a toolCall / toolResult pair across the compaction boundary.
 *
 * If a kept message is a toolResult whose corresponding toolCall would be compacted,
 * pull keepFrom back to include the assistant message containing that toolCall.
 * This prevents "tool_call_id is not found" API errors after compaction.
 *
 * Also handles multi_tool_use.parallel wrappers where the actual tool call IDs are nested
 * inside arguments.tool_uses rather than on the wrapper block itself.
 */
type ToolCallBoundaryIndex = ReadonlyMap<string, number>;

export function buildToolCallBoundaryIndex(
  msgs: SessionMessageEntry[],
): ToolCallBoundaryIndex {
  const map = new Map<string, number>();
  for (let i = 0; i < msgs.length; i++) {
    const message = msgs[i].message;
    if (message.role !== "assistant") continue;
    const blocks = Array.isArray(message.content) ? message.content : [];
    collectToolCallIds(blocks, i, map);
  }
  return map;
}

export function guardToolCallBoundary(
  msgs: SessionMessageEntry[],
  keepFrom: number,
  tcMap: ToolCallBoundaryIndex = buildToolCallBoundaryIndex(msgs),
): number {
  if (keepFrom <= 0 || keepFrom >= msgs.length) return keepFrom;
  let adjusted = keepFrom;
  let changed = true;
  // Bound the transitive walk. Each iteration MUST shrink `adjusted` (we
  // only set `changed = true` when `tcIdx < adjusted`), so in practice this
  // converges in at most `keepFrom` steps. The explicit cap defends against
  // a corrupted session where a toolCall index would point past itself,
  // which would otherwise spin until process termination.
  const MAX_ITER = msgs.length + 1;
  let iter = 0;
  while (changed) {
    if (++iter > MAX_ITER) {
      // Should be unreachable; log loudly so a real upstream regression
      // surfaces in the metrics rather than as a silent hang.
      reportIssue({
        key: "bug.tool-boundary",
        severity: "error",
        message:
          "Internal error: tool-call boundary search did not converge (limit " +
          MAX_ITER +
          "). The compaction cut may split a tool pair. Please report this with /smart-compact status output.",
      });
      break;
    }
    changed = false;
    for (let i = adjusted; i < msgs.length; i++) {
      const message = msgs[i].message;
      if (message.role !== "toolResult") continue;
      const tcId =
        typeof message.toolCallId === "string" ? message.toolCallId : undefined;
      if (!tcId) continue;
      const tcIdx = tcMap.get(tcId);
      if (tcIdx !== undefined && tcIdx < adjusted) {
        adjusted = tcIdx;
        changed = true;
        break;
      }
    }
  }

  return Math.max(0, Math.min(adjusted, msgs.length));
}

/**
 * Prefer summarizing a complete tool exchange when pulling its call backward
 * would exceed the retention target. Returns msgs.length when no later kept
 * message exists; callers can then retain the pair or reject the plan.
 */
export function advancePastToolCallBoundary(
  msgs: SessionMessageEntry[],
  keepFrom: number,
  tcMap: ToolCallBoundaryIndex = buildToolCallBoundaryIndex(msgs),
): number {
  if (keepFrom <= 0 || keepFrom >= msgs.length) return keepFrom;
  let adjusted = keepFrom;
  for (let iter = 0; iter <= msgs.length; iter++) {
    let next = adjusted;
    for (let i = adjusted; i < msgs.length; i++) {
      const message = msgs[i].message;
      if (message.role !== "toolResult") continue;
      const tcIdx =
        typeof message.toolCallId === "string"
          ? tcMap.get(message.toolCallId)
          : undefined;
      if (
        (i === adjusted && tcIdx === undefined) ||
        (tcIdx !== undefined && tcIdx < adjusted)
      ) {
        next = i + 1;
        break;
      }
    }
    if (next === adjusted) return adjusted;
    adjusted = next;
    if (adjusted >= msgs.length) return msgs.length;
  }
  return msgs.length;
}

/**
 * Minimal structural shape of a branch entry we care about for tool-share
 * accounting. Defined locally so we don't drag the full SessionEntry type
 * (which carries fields irrelevant to char counting) into a hot-path helper.
 */
interface BranchEntryLike {
  message?: {
    role?: string;
    content?: unknown;
  };
}

/**
 * Compute tool-output character percentage from branch entries.
 */
export function computeToolCharPercentage(
  branchEntries: readonly unknown[],
): number {
  let totalChars = 0;
  let toolChars = 0;
  for (const raw of branchEntries) {
    const m = (raw as BranchEntryLike | null | undefined)?.message;
    if (!m) continue;
    let mc = 0;
    if (typeof m.content === "string") {
      mc = m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!part || typeof part !== "object") continue;
        const block = part as Record<string, unknown>;
        if (block.type === "text" && typeof block.text === "string")
          mc += block.text.length;
      }
    }
    totalChars += mc;
    if (m.role === "toolResult") toolChars += mc;
  }
  return totalChars > 0 ? Math.round((toolChars / totalChars) * 100) : 0;
}

/** Admission result plus context-pressure label; modes own execution depth. */
export type CompactionTier = "none" | "light" | "full";

export function selectCompactionTier(
  contextPercent: number,
  totalTokens: number,
  minThreshold: number,
  minContextPercent: number = 60,
): CompactionTier {
  if (totalTokens < minThreshold) return "none";
  // Guard: don't compact if context is below threshold — tool=97% doesn't mean context is full
  if (contextPercent < minContextPercent) return "none";
  if (contextPercent < 80) return "light";
  return "full";
}
