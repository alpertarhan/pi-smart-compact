/**
 * Deterministic tool-call indexing, file-operation tracking and error cataloguing.
 */

import type { NestedToolCallRecord } from "@earendil-works/pi-ai";
import type { LlmMessage, StructuredExtraction } from "../../../shared/src/types.ts";
import { NO_OP_RE, LIKELY_ERROR_RE, ERROR_RETRY_WINDOW, ERROR_RESOLVE_WINDOW, TRUNC, ID_PREFIX } from "../../../shared/src/constants.ts";
import { isRecord, isToolCallBlock, isTextBlock } from "../../../shared/src/utils/type-guards.ts";
import {
  classifyToolOperation,
  CODEMODE_TOOL,
  extractShellFileOperations,
  extractToolPath,
  normalizeToolName,
  sameToolOperation,
  toolOperationSignature,
  exitOneIsExpectedNoMatch,
  shellCommandArgument,
} from "../domain/tool-semantics.ts";
import { extractFileRefs } from "./file-ref-detect.ts";
import { summaryEvidenceLine } from "../domain/summary-parse.ts";

/** Reusable tool call index type */
export type ToolCallIndex = Map<
  string,
  { name: string; arguments: Record<string, unknown>; msgIndex: number }
>;

/** Flattened tool-call descriptor (post `multi_tool_use.parallel` expansion). */
export interface FlatToolCall {
  name: string;
  id?: string;
  arguments: Record<string, unknown>;
}

/** Identity contract shared by extraction and pruning for nested parallel calls. */
export function nestedToolCallId(
  wrapperId: string | undefined,
  messageIndex: number,
  toolIndex: number,
  nestedId?: unknown,
): string {
  return typeof nestedId === "string"
    ? nestedId
    : wrapperId
      ? wrapperId + "_" + toolIndex
      : ID_PREFIX.MULTI_TOOL_USE_SYNTHETIC + messageIndex + "_" + toolIndex;
}

/**
 * Flatten a single assistant content block into one or more tool-call descriptors.
 * Transparently expands `multi_tool_use.parallel` wrappers into their nested tool_uses.
 * Returns [] for non-tool-call blocks. Used by file-operation tracking and
 * error-retry detection to avoid re-implementing the parallel-flatten contract.
 */
export function flattenToolCallBlock(b: unknown): FlatToolCall[] {
  if (!isToolCallBlock(b)) return [];
  if (
    b.name === "multi_tool_use.parallel" &&
    Array.isArray(b.arguments?.tool_uses)
  ) {
    return (b.arguments.tool_uses as Record<string, unknown>[]).map((u) => {
      // A malformed nested call is unsupported evidence, never a crash.
      const recipient = typeof u?.recipient_name === "string" ? u.recipient_name : "";
      const params = u?.parameters;
      return {
        name: recipient.replace(/^functions\./, ""),
        id: typeof u?.id === "string" ? u.id : undefined,
        arguments: params !== null && typeof params === "object" ? (params as Record<string, unknown>) : {},
      };
    });
  }
  return [{ name: b.name, id: b.id, arguments: b.arguments }];
}

/**
 * Flatten an LLM message content payload into a plain string.
 *
 * Accepts `string`, `Array<string | TextBlock | ToolCallBlock | ...>`, or
 * any other shape (which collapses to `""`).
 */
export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: unknown) => {
      if (typeof b === "string") return b;
      if (isTextBlock(b)) return b.text;
      return "";
    })
    .join("");
}

type IndexedToolCall = { name: string; arguments: Record<string, unknown>; msgIndex: number };

/** Every call per id in message order, beside the index (which keeps the latest). */
const callsById = new WeakMap<ToolCallIndex, Map<string, IndexedToolCall[]>>();

function setToolCall(idx: ToolCallIndex, id: string, call: IndexedToolCall): void {
  let byId = callsById.get(idx);
  if (!byId) callsById.set(idx, (byId = new Map()));
  const list = byId.get(id);
  if (list) list.push(call);
  else byId.set(id, [call]);
  idx.set(id, call);
}

/** The call a result belongs to: the latest one with its id that precedes the result. */
export function toolCallForResult(idx: ToolCallIndex, id: string, resultIndex: number): IndexedToolCall | undefined {
  const list = callsById.get(idx)?.get(id);
  if (!list) return idx.get(id);
  for (let n = list.length - 1; n >= 0; n--) if (list[n].msgIndex <= resultIndex) return list[n];
  return undefined;
}

export function buildToolCallIndex(msgs: readonly LlmMessage[]): ToolCallIndex {
  const idx: ToolCallIndex = new Map();
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role !== "assistant") continue;
    const blocks = Array.isArray(m.content) ? m.content : [];
    for (const b of blocks) {
      if (!isToolCallBlock(b)) continue;
      if (b.id) {
        setToolCall(idx, b.id, { name: b.name, arguments: b.arguments, msgIndex: i });
      }
      // Flatten multi_tool_use.parallel into synthetic tool-call entries.
      // Prefer the real tool_use id if present (matches downstream toolResult.toolCallId),
      // otherwise fall back to a deterministic synthetic id.
      if (
        b.name === "multi_tool_use.parallel" &&
        Array.isArray(b.arguments?.tool_uses)
      ) {
        const nested = flattenToolCallBlock(b);
        for (let t = 0; t < nested.length; t++) {
          const tool = nested[t];
          const id = nestedToolCallId(b.id, i, t, tool.id);
          setToolCall(idx, id, {
            name: tool.name,
            arguments: tool.arguments,
            msgIndex: i,
          });
        }
      }
    }
  }
  return idx;
}

/** A failed script can have successful children. Pi omits oversized arguments; never infer them from code. */
export function isNestedFileCall(
  child: NestedToolCallRecord,
  parentId: string | undefined,
): child is NestedToolCallRecord & { arguments: { path: string } } {
  return !!parentId && child?.status === "ok" && typeof child.id === "string" &&
    child.id.startsWith(parentId + "/") && child.id.length > parentId.length + 1 &&
    typeof child.arguments?.path === "string" && !!child.arguments.path.trim();
}

export function trackFileOps(
  msgs: LlmMessage[],
  _tcIdx?: ToolCallIndex,
): {
  modified: StructuredExtraction["modifiedFiles"];
  read: string[];
  deleted: string[];
  referenced: string[];
} {
  const tcIdx = _tcIdx ?? buildToolCallIndex(msgs);
  const modMap = new Map<string, { toolCalls: number; lastIdx: number }>();
  const readAt = new Map<string, number>();
  const deletedAt = new Map<string, number>();
  const referencedAt = new Map<string, number>();
  const recordWrite = (file: string, lastIdx: number) => {
    modMap.set(file, { toolCalls: (modMap.get(file)?.toolCalls ?? 0) + 1, lastIdx });
    deletedAt.delete(file);
  };
  const recordRead = (file: string, index: number) => {
    readAt.set(file, index);
    deletedAt.delete(file);
  };

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    for (const ref of extractFileRefs(
      (JSON.stringify(m.content) ?? "").replace(/\\[nrt]/g, " "),
    )) {
      referencedAt.set(ref, i);
    }
    if (m.role !== "toolResult") continue;
    const tc = toolCallForResult(tcIdx, m.toolCallId ?? "", i);
    if (!tc) continue;
    if (Array.isArray(m.nestedCalls?.calls) && normalizeToolName(tc.name) === CODEMODE_TOOL &&
      (!m.toolName || normalizeToolName(m.toolName) === CODEMODE_TOOL)) {
      for (const child of m.nestedCalls.calls) {
        if (!isNestedFileCall(child, m.toolCallId)) continue;
        const args = child.arguments;
        if (child.name === "read") recordRead(args.path, i);
        if (child.name === "write" && typeof args.content === "string") recordWrite(args.path, i);
        if (child.name === "edit") {
          const edits = Array.isArray(args.edits) ? args.edits : [args.edits ?? args];
          if (edits.length && edits.every(edit => isRecord(edit) &&
            typeof edit.oldText === "string" && typeof edit.newText === "string")) recordWrite(args.path, i);
        }
      }
      continue;
    }
    const operation = classifyToolOperation(tc.arguments, tc.name);
    if (operation === "execute") {
      const shell = extractShellFileOperations(tc.arguments);
      // Applied even when the command failed: the first command of a chain
      // usually ran, and a later failure cannot undo it.
      if (shell.unknownWrite) readAt.clear();
      const resultText = extractText(m.content);
      // File tracking stays conservative: any non-zero exit means later
      // commands in the chain may never have run, so the chain's file
      // effects are unknowable. The clean-exit-1 leniency applies only to
      // error cataloging and retry resolution, never here.
      if (
        m.isError ||
        /Command exited with code [1-9]\d*\s*$/i.test(resultText) ||
        hasCommandFailureSignal(resultText)
      )
        continue;
      for (const file of shell.modified) recordWrite(file, i);
      for (const file of shell.deleted) {
        deletedAt.set(file, i);
        modMap.delete(file);
        readAt.delete(file);
      }
      continue;
    }

    if (m.isError) continue;
    const filePath = extractToolPath(tc.arguments);
    if (!filePath) continue;
    if (operation === "mutate") {
      const resultText = extractText(m.content);
      if (!NO_OP_RE.test(resultText)) recordWrite(filePath, i);
    } else if (operation === "delete") {
      deletedAt.set(filePath, i);
      modMap.delete(filePath);
      readAt.delete(filePath);
    } else if (
      operation === "read" ||
      operation === "search" ||
      operation === "list"
    ) {
      recordRead(filePath, i);
    }
  }

  return {
    modified: [...modMap.entries()].map(([p, d]) => ({
      path: p,
      toolCalls: d.toolCalls,
      lastModifiedIndex: d.lastIdx,
    })),
    read: [...readAt.entries()]
      .sort((a, b) => a[1] - b[1])
      .map(([file]) => file),
    deleted: [...deletedAt.entries()]
      .sort((a, b) => a[1] - b[1])
      .map(([file]) => file),
    referenced: [...referencedAt.entries()]
      .sort((a, b) => a[1] - b[1])
      .map(([file]) => file),
  };
}

function isBenignSearchResult(
  tc: { arguments: Record<string, unknown> },
  result: string,
): boolean {
  const command = shellCommandArgument(tc.arguments) ?? "";
  if (/[;\n]|\|\|/.test(command)) return false;
  const segments = command
    .split("&&")
    .map((segment) => segment.trim())
    .filter(Boolean);
  const searchOnly =
    segments.length > 0 &&
    segments.every((segment) => /^(?:rg|grep)\b/.test(segment));
  if (!searchOnly || /(?:^|\n)(?:rg|grep):/m.test(result)) return false;
  const exit = result.match(/Command exited with code (\d+)\s*$/i)?.[1];
  // An exit 1 needs the same semantic proof as the general exemption: a
  // redirected search (grep ... <missing-file) exits 1 in the shell, and an
  // &&-predecessor search may have been short-circuited.
  return exit === undefined || (exit === "1" && exitOneIsExpectedNoMatch(command));
}

/**
 * pi marks any non-zero exit as `isError` on the tool result. A trailing
 * exit 1 is accepted as non-fatal ONLY with positive command semantics
 * (`exitOneIsExpectedNoMatch`: the terminal pipeline is a no-match search or
 * condition, reached without a short-circuit that could hide an earlier
 * failure) AND an output body with no failure signal (error patterns, N>0
 * fail counts, error TS*, npm error/fatal:/Traceback). Unknown commands and
 * scripts stay failures: quiet stdout alone proves nothing.
 */
export function isCleanCommandExitOne(text: string, command?: string): boolean {
  const exit = text.match(/Command exited with code (\d+)\s*$/i)?.[1];
  if (exit !== "1") return false;
  if (command === undefined) return false;
  const body = text.replace(/Command exited with code \d+\s*$/i, "");
  // Positive evidence a counting terminal actually ran: its zero count must
  // be the body's LAST non-empty line — an earlier zero proves nothing.
  const bodyLines = body.split("\n").filter((line) => line.trim().length > 0);
  const terminalCountZero = bodyLines[bodyLines.length - 1]?.trim() === "0";
  if (!exitOneIsExpectedNoMatch(command, { terminalCountZero })) return false;
  // Zero counts are clean (jest "0 failed", rspec "0 failures") — strip them
  // before the strong-word test so they cannot force a failure.
  const words = body.replace(/\b0\s+(?:fail|failed|failures?|failing)\b/gi, "");
  return !(
    LIKELY_ERROR_RE.test(body) ||
    /\berror TS\d+\b/.test(body) ||
    /(?:^|\s)[1-9]\d*\s+(?:fail|failed|failures?|failing)\b/i.test(body) ||
    // Go test prints a bare case-sensitive FAIL line; TAP prints "not ok N".
    /^FAIL\b/m.test(body) ||
    /--- FAIL:/.test(body) ||
    /\bnot ok \d+/.test(body) ||
    // Strong failure words anywhere (bare "fail" excluded: "0 fail" is clean).
    /\b(?:failed|failures?|failing|fatal|panic|exception)\b/i.test(words) ||
    /^(?:npm\s+error|fatal:|traceback\b)/im.test(body)
  );
}

export function hasCommandFailureSignal(text: string, command?: string): boolean {
  const exit = text.match(/Command exited with code ([1-9]\d*)\s*$/i)?.[1];
  if (exit !== undefined && exit !== "1") return true;
  if (exit === "1") return !isCleanCommandExitOne(text, command);
  const firstLine =
    text
      .split(/\r?\n/)
      .find((line) => line.trim())
      ?.trim() ?? "";
  return (
    LIKELY_ERROR_RE.test(firstLine) ||
    /^(?:npm\s+error|fatal:|traceback\b)/i.test(firstLine)
  );
}

/**
 * Preserve the actionable part of a long command failure instead of blindly
 * returning its prefix. The tail is retained as well because shells commonly
 * report their non-zero exit status there.
 */
export function commandFailureEvidence(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const match =
    /(?:command not found|no such file|permission denied|syntax error|cannot find|module not found|compilation error|build failed|test failed|^FAIL\b|ERROR:|FATAL\b|Traceback\b|(?:failed|failure)\b)/im.exec(
      text,
    );
  const evidenceBudget = Math.max(1, Math.floor(maxChars * 0.7));
  const tailBudget = Math.max(0, maxChars - evidenceBudget);
  const anchor = match?.index ?? Math.max(0, text.length - evidenceBudget);
  const start = Math.max(0, anchor - Math.floor(evidenceBudget / 4));
  const evidence = text.slice(start, start + evidenceBudget);
  const tail = tailBudget > 0 ? text.slice(-tailBudget) : "";
  return evidence + (tail && !evidence.endsWith(tail) ? "\n...\n" + tail : "");
}

export function isTransientToolDiagnostic(text: string): boolean {
  const candidate = text.trim();
  return (
    /\bBrave Search API error\s*\(429\)/i.test(candidate) ||
    (/\bnpm error code ENOLOCK\b/i.test(candidate) &&
      /(?:audit|existing lockfile|loadVirtual)/i.test(candidate)) ||
    /^Found \d+ occurrences? of edits\[\d+\](?!\w)/i.test(candidate) ||
    (/^Unknown JSON field:/i.test(candidate) &&
      /Available fields:/i.test(candidate)) ||
    // This extension's own failure output is not session work to carry.
    OWN_OUTPUT_CONTEXT_RE.test(candidate)
  );
}

/**
 * A retry's result resolves the original error only under the same failure
 * classification that flagged it. pi sets `isError` on every non-zero exit,
 * so for command-executing retries a clean-output exit 1 (a trailing
 * no-match grep after successful commands) is a resolution, not a failure;
 * any other `isError` result (a failed write, a provider error) never
 * resolves. Non-`isError` command results still need a failure-free body.
 * Shared by error cataloguing and retry reconciliation so both classify identically.
 */
function resolvesErrorResult(
  result: LlmMessage | undefined,
  retry: FlatToolCall,
  tcIdx: ToolCallIndex,
  retryIndex: number,
  resultIndex: number,
): boolean {
  if (!result || result.role !== "toolResult") return false;
  const resultCall = toolCallForResult(tcIdx, result.toolCallId ?? "", resultIndex);
  if (retry.id != null && result.toolCallId !== retry.id) return false;
  if (resultCall?.msgIndex !== retryIndex || !sameToolOperation(retry, resultCall)) return false;
  const text = extractText(result.content);
  const execute = classifyToolOperation(retry.arguments, retry.name) === "execute";
  const command = shellCommandArgument(retry.arguments);
  if (result.isError && !(execute && isCleanCommandExitOne(text, command))) return false;
  return !(execute && hasCommandFailureSignal(text, command));
}

export function catalogErrors(
  msgs: LlmMessage[],
  _tcIdx?: ToolCallIndex,
): StructuredExtraction["errors"] {
  const tcIdx = _tcIdx ?? buildToolCallIndex(msgs);
  const errors: StructuredExtraction["errors"] = [];

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role !== "toolResult") continue;
    const tc = toolCallForResult(tcIdx, m.toolCallId ?? "", i);

    const text = extractText(m.content);
    if (
      (tc && isBenignSearchResult(tc, text)) ||
      isTransientToolDiagnostic(text)
    )
      continue;

    if (m.isError) {
      // pi marks any non-zero exit as isError; a clean-output exit 1 is shell
      // control flow, not a session failure (see isCleanCommandExitOne).
      if (
        tc &&
        classifyToolOperation(tc.arguments, tc.name) === "execute" &&
        isCleanCommandExitOne(text, shellCommandArgument(tc.arguments))
      )
        continue;
      errors.push({
        index: i,
        tool: tc?.name ?? "unknown",
        message: text.slice(0, TRUNC.ERROR_DETAIL),
        retryAttempted: false,
        resolved: false,
        operationSignature: tc
          ? freeFormErrorKey(tc.name, tc.arguments, text) ?? toolOperationSignature(tc.name, tc.arguments)
          : undefined,
      });
      continue;
    }

    // Error-pattern scan for command-executing tools (bash/hypa_shell/...).
    // Gated by argument shape, not by tool name, so it auto-covers shell-like
    // tools this code has never seen. Explicit m.isError is handled above.
    if (tc && classifyToolOperation(tc.arguments, tc.name) === "execute") {
      if (hasCommandFailureSignal(text, shellCommandArgument(tc.arguments))) {
        errors.push({
          index: i,
          tool: tc.name,
          message: commandFailureEvidence(text, TRUNC.MESSAGE),
          retryAttempted: false,
          resolved: false,
          operationSignature: toolOperationSignature(tc.name, tc.arguments),
        });
      }
    }
  }

  for (const err of errors) {
    const failedCall = toolCallForResult(tcIdx, msgs[err.index]?.toolCallId ?? "", err.index);
    if (!failedCall) continue;
    if (err.operationSignature?.startsWith("free\0")) {
      // The next success of the same tool decides every open error of that
      // tool, whatever its class: a corrected script has different arguments,
      // and a failing result in between is its own entry and does not stop the walk.
      const name = normalizeToolName(failedCall.name);
      for (let k = err.index + 1; k < msgs.length; k++) {
        const later = msgs[k];
        if (later.role !== "toolResult" || later.isError) continue;
        const laterCall = toolCallForResult(tcIdx, later.toolCallId ?? "", k);
        if (!laterCall || normalizeToolName(laterCall.name) !== name) continue;
        err.resolved = true;
        err.resolvedAt = k;
        err.retryAttempted = true;
        break;
      }
      continue;
    }
    for (
      let j = err.index + 1;
      j < Math.min(msgs.length, err.index + ERROR_RETRY_WINDOW);
      j++
    ) {
      if (msgs[j]?.role !== "assistant") continue;
      const blocks: unknown[] = Array.isArray(msgs[j]?.content)
        ? (msgs[j].content as unknown[])
        : [];
      // Every same-operation retry in this message counts, not just the first.
      const retryTools = blocks
        .flatMap((block) => flattenToolCallBlock(block))
        .filter((candidate) => sameToolOperation(failedCall, candidate));
      if (!retryTools.length) continue;
      err.retryAttempted = true;
      for (const retryTool of retryTools) {
        for (
          let k = j + 1;
          k < Math.min(msgs.length, j + ERROR_RESOLVE_WINDOW);
          k++
        ) {
          if (resolvesErrorResult(msgs[k], retryTool, tcIdx, j, k)) {
            err.resolved = true;
            err.resolvedAt = k;
            break;
          }
        }
        if (err.resolved) break;
      }
      if (err.resolved) break;
    }
  }
  return errors;
}

/**
 * The class of a tool-level error: the first `Error` or `Exception` name in the
 * result text, else `error`. Free-form tools (codemode, scripts) are keyed by
 * the full argument JSON, so a corrected retry is a different operation and its
 * success never resolves the first failure. Those errors are keyed by tool and
 * class instead: repeated failures of one class are one problem, and the next
 * success of the tool closes it.
 */
const ERROR_CLASS_RE = /\b[A-Z][A-Za-z]*(?:Error|Exception)\b/;
function freeFormErrorKey(
  toolName: string,
  args: Record<string, unknown>,
  resultText: string,
): string | null {
 if (classifyToolOperation(args, toolName) !== "unknown") return null;
 return "free\0" + normalizeToolName(toolName) + "\0" + (ERROR_CLASS_RE.exec(resultText)?.[0] ?? "error");
}

/**
 * Text injected by the harness as a `user` message after `convertToLlm`:
 * process/memory status events, this extension's own continuity bridge/ledger, and
 * agent-mesh envelopes. None of it is human-authored, so it must never be
 * mined as goal, constraint, decision, or recent user request.
 */
const HARNESS_INJECTED_RE =
  /^(?:<(?:process_event|memory_status)\b|Native compaction continuity bridge\b|## Continuity Ledger\b|\[agent-mesh\]|(?:\*\*)?agent-mesh (?:message|reply|question)\b)/;

export function isHarnessInjectedText(text: string): boolean {
  return HARNESS_INJECTED_RE.test(text.trim());
}

/**
 * Not human input: a Pi custom message (agent_mesh, i-have-adhd-rules,
 * smart-compact-rewind, ...) by its recovered customType; messages without
 * provenance (older entries, plain user turns) fall back to the text patterns.
 */
export function isInjectedMessage(
  message: LlmMessage,
  text = extractText(message.content),
): boolean {
  return message.customType !== undefined || isHarnessInjectedText(text);
}

function isDiagnosticConstraintText(text: string): boolean {
  const candidate = text.replace(/^\s*[-*]\s+/, "").trim();
  return /^(?:\[[^\]]+\]\s*)?(?:npm\s+(?:error|warn|notice|audit|verbose|info)\b|(?:rg|grep):|command exited\b)/i.test(
    candidate,
  );
}

/**
  * This extension's own gate/notify prose. Operators paste a failed run's error
  * back into the session to ask about it; it must not be read as a rule.
  */
const OWN_OUTPUT_CONTEXT_RE =
  /(?:\b(?:\w+ check|\w+tion) stopped apply|smart compact failed|conversation unchanged|review \/smart-compact (?:status|metrics)|restart pi with debug=smart-compact|smart compact: )/i;

/** `[x] Did the thing` is a completion record, not a live rule. `[ ]` stays. */
const COMPLETED_CHECKLIST_RE = /^\[[xX✓✔]\]\s*\S/;

/** The floor's own "Topics Covered" line (`**topic** [priority]: ...`) quotes raw segment text, not rules. */
const FLOOR_TOPIC_LINE_RE = /^\*\*.+?\*\* \[(?:critical|high|normal|low)\]: /;

/**
 * Text that must never become a constraint: tool noise, this extension's own
 * output, compaction status lines, and completed checklist items.
 */
export function isNonLiveConstraintText(text: string): boolean {
  const candidate = text.replace(/^\s*[-*]\s+/, "").trim();
  return (
    isDiagnosticConstraintText(candidate) ||
    isCompactionStatusText(candidate) ||
    isProgressCheck(candidate) ||
    OWN_OUTPUT_CONTEXT_RE.test(candidate) ||
    COMPLETED_CHECKLIST_RE.test(candidate) ||
    FLOOR_TOPIC_LINE_RE.test(candidate)
  );
}

export const HISTORY_SUMMARY_RE =
  /^\s*(?:The conversation history before this point was compacted|The following is a summary of a branch that this conversation came back from)[\s\S]*<summary>/i;

/** Match the whole turn: a blocker or instruction after a question is still live. */
export function isProgressCheck(text: string): boolean {
  const turn = text.trim();
  return /^(?:what are (?:you|we) waiting for|where did we leave off)[?!.]*$/i.test(turn)
    || /^(?:ne(?:yi)? bekliyor(?:sun(?:uz)?|uz)|nerede kald[ıi]k|son durum (?:ne|nedir))(?: (?:[şs]imdi|benden|anlamad[ıi]m)){0,3}[?!.]*$/iu.test(turn);
}

/** Machine status from an earlier compaction is context, not an active user goal. */
export function isCompactionStatusText(text: string): boolean {
  const candidate = summaryEvidenceLine(text, TRUNC.MESSAGE)
    .replace(/^["'`]+/, "")
    .trim();
  return /^(?:EESV Compact\b|Smart compact (?:\(|(?:skipped|prepared|run finished)\b)|Auto-compacting\b)/i.test(
    candidate,
  );
}

/** The index and result offsets are valid only for the same pruned, scrubbed messages. */
export function collectToolEvidence(messages: LlmMessage[], tcIdx = buildToolCallIndex(messages)) {
  return { messages, tcIdx, fileOps: trackFileOps(messages, tcIdx), errors: catalogErrors(messages, tcIdx) };
}
export type ToolEvidence = ReturnType<typeof collectToolEvidence>;
