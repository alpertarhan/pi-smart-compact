/**
 * Phase 1: Deterministic extraction — zero LLM calls.
 */

import path from "node:path";
import type {
  LlmMessage,
  ProfileConfig,
  StructuredExtraction,
  OpenLoop,
  MediaAttachment,
} from "../../../shared/src/types.ts";
import {
  NO_OP_RE,
  SHIFT_RE,
  CHOICE_RE,
  LIKELY_ERROR_RE,
  ERROR_RETRY_WINDOW,
  ERROR_RESOLVE_WINDOW,
  TRUNC,
  ID_PREFIX,
  TUNING,
  EXTRACTION_LIMITS,
} from "../../../shared/src/constants.ts";
import { estimateTokens } from "../../../shared/src/utils/tokens.ts";
import { isRecord, isToolCallBlock, isTextBlock } from "../../../shared/src/utils/type-guards.ts";
import { buildPathNeedles, GENERIC_BASENAMES } from "./file-needles.ts";
import { normalizeFactKey } from "../../../shared/src/utils/text.ts";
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
import { findSection, summaryEvidenceLine } from "../domain/summary-parse.ts";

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
 * Returns [] for non-tool-call blocks. Used by extraction, topic segmentation, and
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

/** Text blocks of a model response joined with the separator; other blocks are skipped. */
export function textBlocks(content: readonly { type: string; text?: string }[], separator = "\n"): string {
  return content.filter((c) => c.type === "text").map((c) => c.text ?? "").join(separator);
}

function mediaKind(type: string, mime?: string): MediaAttachment["kind"] {
  const s = (type + " " + (mime ?? "")).toLowerCase();
  if (/image|input_image|image_url/.test(s)) return "image";
  if (/audio/.test(s)) return "audio";
  if (/video/.test(s)) return "video";
  if (/file|document|pdf|attachment/.test(s)) return "file";
  return "unknown";
}

/** Extract attachment metadata without embedding binary/base64 payloads in summaries. */
export function extractMediaAttachments(msgs: LlmMessage[]): MediaAttachment[] {
  const out: MediaAttachment[] = [];
  for (let i = 0; i < msgs.length; i++) {
    const blocks = Array.isArray(msgs[i].content)
      ? (msgs[i].content as unknown[])
      : [];
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      const rec = b as Record<string, unknown>;
      const type = String(rec.type ?? "");
      if (type === "text" || type === "toolCall" || type === "tool_use")
        continue;
      const mimeType = (rec.mimeType ??
        rec.mime_type ??
        rec.mediaType ??
        rec.media_type) as string | undefined;
      const name = (rec.name ?? rec.filename ?? rec.fileName ?? rec.title) as
        | string
        | undefined;
      const sizeBytes = (rec.sizeBytes ?? rec.size_bytes ?? rec.size) as
        | number
        | undefined;
      const source =
        typeof rec.url === "string"
          ? "url"
          : typeof rec.path === "string"
            ? "path"
            : typeof rec.data === "string" || typeof rec.base64 === "string"
              ? "inline"
              : undefined;
      const kind = mediaKind(type, mimeType);
      if (kind !== "unknown" || source || mimeType || name) {
        out.push({
          index: i,
          kind,
          mimeType,
          name,
          sizeBytes: typeof sizeBytes === "number" ? sizeBytes : undefined,
          source,
        });
      }
    }
  }
  return out;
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
          idx.set(id, {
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
    // A failed script can have successful children. Pi omits oversized arguments; never infer them from code.
    if (Array.isArray(m.nestedCalls?.calls) && normalizeToolName(tc.name) === CODEMODE_TOOL &&
      (!m.toolName || normalizeToolName(m.toolName) === CODEMODE_TOOL)) {
      for (const child of m.nestedCalls.calls) {
        if (child?.status !== "ok" || typeof child.id !== "string" || !child.id.startsWith(m.toolCallId + "/")) continue;
        const args = child.arguments;
        if (!args || typeof args.path !== "string" || !args.path.trim()) continue;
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
 * Shared by fresh extraction and the cached-delta reconciliation so both
 * paths classify identically.
 */
export function resolvesErrorResult(
  result: LlmMessage | undefined,
  retry: FlatToolCall,
  tcIdx: ToolCallIndex,
  resultIndex = Infinity,
): boolean {
  if (!result || result.role !== "toolResult") return false;
  const resultCall = toolCallForResult(tcIdx, result.toolCallId ?? "", resultIndex);
  const matches =
    retry.id == null
      ? Boolean(resultCall && sameToolOperation(retry, resultCall))
      : result.toolCallId === retry.id;
  if (!matches) return false;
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
          if (resolvesErrorResult(msgs[k], retryTool, tcIdx, k)) {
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
 * Same-question decision entries collapse to their latest non-empty
 * answer: input is chronological, the first occurrence keeps its position,
 * and later answers replace earlier ones. Shared by fallback rendering,
 * state merging, and verification so one active decision carries exactly one
 * answer everywhere; a first-wins dedup alone would freeze the OLDEST answer
 * of a re-asked question into the carried state.
 */
export function collapseDecisionsByQuestion<
 T extends { summary: string; userResponse?: string },
>(items: readonly T[]): T[] {
 const order: string[] = [];
 const byQuestion = new Map<string, T>();
 for (const item of items) {
  const key = normalizeFactKey(item.summary);
  if (!key) continue;
  const existing = byQuestion.get(key);
  if (!existing) {
   order.push(key);
   byQuestion.set(key, item);
   continue;
  }
  // Whitespace-only responses are absent, not new answers. A real answer
  // replaces the whole record so the latest ANSWERED entry's provenance
  // (type, index) survives, while the first occurrence keeps its position.
  if (item.userResponse && item.userResponse.trim()) {
   byQuestion.set(key, item);
  }
 }
 return order.map((key) => byQuestion.get(key)!);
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

/** Custom types whose text can quote the session verbatim (incl. user rules). */
const QUOTING_CUSTOM_TYPE_RE = /^(?:smart-compact-|smart-context-|agent_mesh)/;

/** Comparable form of a fact: bullets, headings, whitespace and case never decide equality. */
function factKey(text: string): string {
  return normalizeFactKey(summaryEvidenceLine(text, text.length));
}

/**
 * Carried facts (a previous summary's sections, the saved state) have no
 * provenance, and those carried from before it existed repeat custom messages,
 * e.g. a rule set an extension re-injects after every compaction. The returned
 * test marks a carried fact injected when it is harness text or equals, whole,
 * what mining takes from a custom message in `msgs` (a line, or the bounded
 * text of an implicit decision or loop), unless the user typed it in `msgs`.
 * Custom types that can quote session content (this extension's reports,
 * anchors and bridges; peer relays) never count: they restate user rules.
 */
export function injectedCarriedFacts(
  msgs: LlmMessage[],
): (text: string) => boolean {
  const injected = new Set<string>();
  const typed = new Set<string>();
  for (const message of msgs) {
    if (message?.role !== "user") continue;
    const text = extractText(message.content);
    // A prior summary holds the carried facts themselves: evidence for neither side.
    if (HISTORY_SUMMARY_RE.test(text)) continue;
    let keys = typed;
    if (isInjectedMessage(message, text)) {
      if (!message.customType || QUOTING_CUSTOM_TYPE_RE.test(message.customType))
        continue;
      keys = injected;
    }
    for (const line of text.split(/\n+/))
      keys.add(
        factKey(
          line
            .replace(/^\s*[-*]\s+/, "")
            .trim()
            .slice(0, TRUNC.CONSTRAINT_TEXT),
        ),
      );
    keys.add(factKey(text.slice(0, TRUNC.DECISION_SUMMARY)));
    keys.add(factKey(text.slice(0, TRUNC.OPEN_LOOP_SUMMARY)));
  }
  return (text) => {
    const key = factKey(text);
    return (
      !typed.has(key) && (injected.has(key) || isHarnessInjectedText(text))
    );
  };
}

/**
 * Latest raw human typing of each given fact text: the newest message mining
 * itself would accept (user turn, not a command, not injected, not a carried
 * summary, line not non-live, not this extension's own quoted output) whose
 * normalized line equals the fact, with that message's timestamp when present.
 * Only current messages prove a fresh assertion; origin/index fields carried
 * on cached or merged records are copies and never count as new typing.
 */
export function latestRawAssertions(
  msgs: LlmMessage[],
  texts: readonly string[],
): (text: string) => { index: number; timestamp?: number } | undefined {
  const wanted = new Set(texts.map((text) => factKey(text)));
  const latest = new Map<string, { index: number; timestamp?: number }>();
  for (let i = 0; i < msgs.length; i++) {
    const message = msgs[i];
    if (message?.role !== "user") continue;
    const text = extractText(message.content);
    if (!text || text.length < 10 || text.startsWith("/")) continue;
    if (isInjectedMessage(message, text) || HISTORY_SUMMARY_RE.test(text))
      continue;
    // Same own-output rule as the miner: an unambiguous marker anywhere in
    // the message marks its ambiguous shared phrases as ours too; a
    // standalone user rule with the same words stays a raw assertion.
    const ownOutputMessage = OWN_OUTPUT_CONTEXT_RE.test(text);
    for (const raw of text.split(/\n+/)) {
      const candidate = raw
        .replace(/^\s*[-*]\s+/, "")
        .trim()
        .replace(CONTINUITY_LABEL_RE, "");
      if (isNonLiveConstraintText(candidate)) continue;
      if (ownOutputMessage && OWN_OUTPUT_PHRASE_RE.test(candidate)) continue;
      const key = factKey(candidate.slice(0, TRUNC.CONSTRAINT_TEXT));
      if (!wanted.has(key)) continue;
      latest.set(key, {
        index: i,
        ...(message.timestamp !== undefined ? { timestamp: message.timestamp } : {}),
      });
    }
  }
  return (text) => latest.get(factKey(text));
}

function batchAnswer(answer: unknown): string {
  if (!isRecord(answer) || answer.status !== "answered" || !isRecord(answer.response)) return "";
  const { kind, text, selections, comment } = answer.response;
  if (kind === "freeform" && typeof text === "string") return text;
  if (kind !== "selection" || !Array.isArray(selections) || !selections.length ||
    !selections.every(item => typeof item === "string")) return "";
  return selections.join(", ") + (typeof comment === "string" && comment ? " — " + comment : "");
}

export function extractDecisions(
  msgs: LlmMessage[],
  _tcIdx?: ToolCallIndex,
): StructuredExtraction["decisions"] {
  const tcIdx = _tcIdx ?? buildToolCallIndex(msgs);
  const decisions: StructuredExtraction["decisions"] = [];
  for (const [i, msg] of msgs.entries()) {
    if (msg.role === "user") {
      const txt = extractText(msg.content);
      if (!isInjectedMessage(msg, txt) && !HISTORY_SUMMARY_RE.test(txt) && CHOICE_RE.test(txt)) {
        decisions.push({ index: i, type: "implicit", summary: txt.slice(0, TRUNC.DECISION_SUMMARY) });
      }
      continue;
    }
    if (msg.role !== "toolResult" || msg.isError || !msg.toolCallId || (msg.toolName && msg.toolName !== "ask_user")) continue;
    const call = toolCallForResult(tcIdx, msg.toolCallId, i);
    if (call?.name !== "ask_user") continue;
    const args = call.arguments;
    const details = "details" in msg && isRecord(msg.details) ? msg.details : undefined;
    if (details?.cancelled) continue;
    const record = (question: unknown, answer: string) => {
      if (typeof question !== "string" || !question.trim() || !answer.trim()) return;
      decisions.push({
        index: call.msgIndex, type: "explicit",
        summary: question.trim().slice(0, TRUNC.DECISION_SUMMARY),
        userResponse: answer.slice(0, TRUNC.USER_RESPONSE),
      });
    };
    const questions = args?.questions;
    if (Array.isArray(questions)) {
      const labels = questions.map(q => isRecord(q) && typeof q.question === "string" ? q.question.trim() : "");
      if (!labels.length || labels.some(label => !label)) continue;
      if (details?.kind === "batch") {
        const { answers, questions: asked } = details;
        if (!Array.isArray(answers) || !Array.isArray(asked) || answers.length !== labels.length ||
          asked.length !== labels.length || labels.some((q, n) => asked[n]?.question !== q)) continue;
        labels.forEach((q, n) => record(q, batchAnswer(answers[n])));
      } else {
        // Without per-question evidence a partial batch must not overwrite the whole group's answers.
        const text = extractText(msg.content);
        const heading = typeof args.question === "string" ? args.question.trim() : "";
        const body = heading && text.startsWith(heading + "\n") ? text.slice(heading.length + 1) : text;
        if (body.startsWith("User answered " + labels.length + " of " + labels.length + " questions:")) {
          record(labels.join(" / "), body);
        }
      }
      continue;
    }
    const answer = extractText(msg.content);
    if (answer.trim() !== "User cancelled the question") {
      record(typeof args === "string" ? args : args?.question ?? args?.prompt, answer);
    }
  }
  return decisions;
}

const CONSTRAINT_PATTERNS: Array<{
  re: RegExp;
  cat: StructuredExtraction["constraints"][0]["category"];
  conf: number;
}> = [
  {
    re: /\b(?:must|need|require|has to|important)\b.*\b(?:be|use|have|include|support)\b/i,
    cat: "requirement",
    conf: TUNING.CONFIDENCE_HIGH,
  },
  {
    re: /\b(?:don't|never|avoid|shouldn't|must not|do not|no\s+(?:need|want))\b/i,
    cat: "prohibition",
    conf: TUNING.CONFIDENCE_MEDIUM,
  },
  {
    re: /\b(?:prefer|like|want|would rather|should)\b.*\b(?:use|be|have|with)\b/i,
    cat: "preference",
    conf: TUNING.CONFIDENCE_LOW,
  },
  // Turkish patterns: lookarounds instead of `\b` because JS `\b` is ASCII-only,
  // so a leading ö/ş is not a word boundary.
  {
    re: /(?<![A-Za-z0-9_])(?:yapma|kullanma|sakın|sakınha|asla(?:\s+(?:kullanma|yapma|getirme))?|bunu yapma)(?![A-Za-z0-9_])/iu,
    cat: "prohibition",
    conf: TUNING.CONFIDENCE_MEDIUM,
  },
  {
    re: /(?<![A-Za-z0-9_])(?:kritik|kritikal|önemli|onemli|şart|sart|zorunlu|şart koşul|önemli şart|kesinlikle|kesinlikle şart|böyle olsun|böyle yapın|şöyle olsun|şöyle yapın)(?![A-Za-z0-9_])/iu,
    cat: "requirement",
    conf: TUNING.CONFIDENCE_MEDIUM,
  },
  {
    re: /(?<![A-Za-z0-9_])(?:tercih|isterim|olsun|kullanalım|yapalım|istiyorum)(?![A-Za-z0-9_])/iu,
    cat: "preference",
    conf: TUNING.CONFIDENCE_LOW,
  },
];

function isDiagnosticConstraintText(text: string): boolean {
  const candidate = text.replace(/^\s*[-*]\s+/, "").trim();
  return /^(?:\[[^\]]+\]\s*)?(?:npm\s+(?:error|warn|notice|audit|verbose|info)\b|(?:rg|grep):|command exited\b)/i.test(
    candidate,
  );
}

/**
  * This extension's own gate/notify prose. Operators paste a failed run's error
  * back into the session to ask about it; without this the next run mines
  * "do not bypass verification" as a prohibition and checks the summary against
  * it — each retry adding evidence that makes the next retry fail harder.
  * Split into unambiguous context markers and phrases a genuine user rule can
  * legitimately share: the ambiguous phrase alone is NOT own output.
  */
const OWN_OUTPUT_CONTEXT_RE =
  /(?:verification stopped apply|yield check stopped apply|smart compact failed|conversation unchanged|review \/smart-compact (?:status|metrics)|restart pi with debug=smart-compact|smart compact: )/i;
const OWN_OUTPUT_PHRASE_RE = /do not bypass verification/i;

/** `[x] Did the thing` is a completion record, not a live rule. `[ ]` stays. */
const COMPLETED_CHECKLIST_RE = /^\[[xX✓✔]\]\s*\S/;

/** The floor's own "Topics Covered" line (`**topic** [priority]: ...`) quotes raw segment text, not rules. */
const FLOOR_TOPIC_LINE_RE = /^\*\*.+?\*\* \[(?:critical|high|normal|low)\]: /;

/**
 * Text that must never become a constraint: tool noise, this extension's own
 * output, compaction status lines, and completed checklist items. Constraints
 * are checked against the summary by the verification gate, so a non-rule here
 * costs 20 points and fail-closes the session permanently.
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

/** Ledger labels quoted back by a host summary; repeated passes stack them. */
const CONTINUITY_LABEL_RE =
  /^(?:(?:Constraint|Goal|Decision|Critical|Open loop|Unresolved error|Resolved error):\s*)+/i;

export function mineConstraints(
  msgs: LlmMessage[],
): StructuredExtraction["constraints"] {
  const constraints: StructuredExtraction["constraints"] = [];
  const seen = new Set<string>();
  const firstRecords = new Map<string, StructuredExtraction["constraints"][number]>();
  const isInjectedCarried = injectedCarriedFacts(msgs);
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i]?.role !== "user") continue;
    const text = extractText(msgs[i].content);
    if (text.length < 10 || text.startsWith("/")) continue;
    if (isInjectedMessage(msgs[i], text)) continue;
    // Whole-message provenance: a pasted copy of this extension's warning can
    // wrap across lines, isolating an ambiguous shared phrase on its own line.
    // An unambiguous own-output marker anywhere in the message marks those
    // phrase lines as ours too; a standalone user rule has no markers and
    // stays live.
    const ownOutputMessage = OWN_OUTPUT_CONTEXT_RE.test(text);
    // A prior compaction is represented as one multiline user message. Match
    // individual bullets/lines so an npm error later in that recap cannot turn
    // the entire recap (including notices) into one bogus constraint.
    // A host compaction summary contributes only its Constraints section, as it
    // contributes only its Goal to extractMainGoal: other sections are history.
    const carried = HISTORY_SUMMARY_RE.test(text);
    const source = carried
      ? (findSection(text, "constraints")?.body ?? "")
      : text;
    for (const raw of source.split(/\n+/)) {
      const candidate = raw
        .replace(/^\s*[-*]\s+/, "")
        .trim()
        .replace(CONTINUITY_LABEL_RE, "");
      if (candidate.length < 10 || isNonLiveConstraintText(candidate)) continue;
      if (ownOutputMessage && OWN_OUTPUT_PHRASE_RE.test(candidate)) continue;
      if (
        carried &&
        isInjectedCarried(candidate.slice(0, TRUNC.CONSTRAINT_TEXT))
      )
        continue;
      for (const { re, cat, conf } of CONSTRAINT_PATTERNS) {
        if (!re.test(candidate)) continue;
        const normalized = candidate.toLowerCase().replace(/\s+/g, " ");
        if (!seen.has(normalized)) {
          seen.add(normalized);
          // Only a directly typed human turn sets origin; a carried summary
          // line repeats a rule without proving who typed it.
          const record: StructuredExtraction["constraints"][number] = {
            index: i,
            text: candidate.slice(0, TRUNC.CONSTRAINT_TEXT),
            category: cat,
            confidence: conf,
            ...(carried ? {} : { origin: "human" as const }),
          };
          constraints.push(record);
          firstRecords.set(normalized, record);
        } else if (!carried) {
          // The user just typed a rule this window recorded earlier (a carried
          // copy or a prior typing): the raw typing carries human origin, and
          // its index — a release before the typing must not retire the rule
          // the user has just reasserted.
          const copy = firstRecords.get(normalized);
          if (copy) {
            copy.origin = "human";
            copy.index = i;
          }
        }
        break;
      }
    }
  }
  return constraints;
}

export function segmentTopicsHeuristic(
  msgs: LlmMessage[],
  pc: ProfileConfig,
  maxSegs = 20,
  _tcIdx?: ToolCallIndex,
): StructuredExtraction["topics"] {
  // Generic basenames (index.ts & friends) change on nearly every tool call
  // in a monorepo and shred segmentation into micro-segments. Only a basename
  // specific enough to identify one file is a real shift signal.
  const shiftBasename = (
    filePath: string | null | undefined,
  ): string | null => {
    if (!filePath) return null;
    const base = path.basename(filePath);
    return GENERIC_BASENAMES.has(base.toLowerCase()) ? null : base;
  };
  const topics: StructuredExtraction["topics"] = [];
  let startIdx = 0,
    tokenAcc = 0,
    lastFile: string | null = null,
    errAcc = 0;
  let currentType: StructuredExtraction["topics"][0]["type"] = "exploration";
  let currentPrimaryFile: string | null = null;
  const tcIdx = _tcIdx ?? buildToolCallIndex(msgs);

  for (let i = 0; i < msgs.length; i++) {
    const message = msgs[i];
    const text = extractText(message.content);
    const messageTokens = estimateTokens(text);
    const tools =
      message.role === "assistant"
        ? (Array.isArray(message.content) ? message.content : []).flatMap(
            flattenToolCallBlock,
          )
        : [];
    const nextFile = tools
      .map((tool) => extractToolPath(tool.arguments))
      .find((value): value is string => Boolean(value));
    const nextBasename = shiftBasename(nextFile);
    const closesActiveTool =
      message.role === "toolResult" &&
      (toolCallForResult(tcIdx, message.toolCallId ?? "", i)?.msgIndex ?? -1) >= startIdx;
    const fileShift = Boolean(
      lastFile && nextBasename && nextBasename !== lastFile,
    );
    const userShift =
      message.role === "user" &&
      !isInjectedMessage(message, text) &&
      SHIFT_RE.test(text);
    const sizeShift =
      tokenAcc > 0 && tokenAcc + messageTokens > pc.maxChunkTokens;
    const breakBefore =
      !closesActiveTool &&
      i > startIdx &&
      tokenAcc >= pc.minChunkTokens &&
      (fileShift || userShift || sizeShift) &&
      topics.length < maxSegs - 1;

    if (breakBefore) {
      topics.push({
        startIndex: startIdx,
        endIndex: i - 1,
        primaryFile: currentPrimaryFile,
        type: currentType,
        errorDensity: errAcc,
      });
      startIdx = i;
      tokenAcc = 0;
      lastFile = null;
      errAcc = 0;
      currentType = "exploration";
      currentPrimaryFile = null;
    }

    tokenAcc += messageTokens;
    for (const tool of tools) {
      const filePath = extractToolPath(tool.arguments);
      if (filePath) {
        lastFile = shiftBasename(filePath) ?? lastFile;
        currentPrimaryFile = filePath;
      }
      const operation = classifyToolOperation(tool.arguments, tool.name);
      if (operation === "mutate" || operation === "delete")
        currentType = "implementation";
      else if (
        (operation === "read" ||
          operation === "search" ||
          operation === "list") &&
        currentType === "exploration"
      )
        currentType = "review";
    }
    if (message.role === "toolResult" && message.isError) {
      errAcc++;
      if (currentType !== "implementation") currentType = "debugging";
    } else if (message.role === "toolResult") {
      const tool = toolCallForResult(tcIdx, message.toolCallId ?? "", i);
      if (
        tool &&
        classifyToolOperation(tool.arguments, tool.name) === "execute" &&
        /error|fail/i.test(text)
      ) {
        errAcc++;
        if (currentType !== "implementation") currentType = "debugging";
      }
    }
  }
  if (startIdx < msgs.length) {
    topics.push({
      startIndex: startIdx,
      endIndex: msgs.length - 1,
      primaryFile: currentPrimaryFile,
      type: currentType,
      errorDensity: errAcc,
    });
  }
  return topics;
}

function buildTimeline(
  msgs: LlmMessage[],
  errors: StructuredExtraction["errors"],
): StructuredExtraction["timeline"] {
  const timeline: StructuredExtraction["timeline"] = [];
  const errorIndices = new Set(errors.map((e) => e.index));
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "user") {
      const txt = extractText(m.content);
      // A host compaction summary is carried context, not a user request; the
      // same boundary extractMainGoal applies.
      if (
        !txt.startsWith("/") &&
        !isInjectedMessage(m, txt) &&
        !HISTORY_SUMMARY_RE.test(txt) &&
        !isProgressCheck(txt)
      )
        timeline.push({
          index: i,
          event: "user_request",
          summary: txt.slice(0, TRUNC.TIMELINE_EVENT),
        });
    }
    if (errorIndices.has(i))
      timeline.push({
        index: i,
        event: "error",
        summary:
          errors
            .find((e) => e.index === i)
            ?.message.slice(0, TRUNC.TIMELINE_ERROR) ?? "error",
      });
  }
  // Keep the *most recent* N user requests (slice(-N), not slice(0, N)) —
  // for compaction the latest requests are the valuable ones. Re-sort by
  // index so errors interleave chronologically instead of clumping at the end.
  return timeline.length > 30
    ? [
        ...timeline
          .filter((t) => t.event === "user_request")
          .slice(-TRUNC.TIMELINE_DISPLAY),
        ...timeline.filter((t) => t.event === "error"),
      ].sort((a, b) => a.index - b.index)
    : timeline;
}

export const HISTORY_SUMMARY_RE =
  /^(?:The conversation history before this point was compacted|The following is a summary of a branch that this conversation came back from)[\s\S]*<summary>/i;
/** Bare acknowledgements are not requests; shared with fallback placeholders. */
export const ACK_ONLY_RE =
  /^(?:(?:ok(?:ay)?|tamam|evet|yes|thanks?|teşekkürler|continue|devam(?:\s+et)?|go\s+ahead|proceed)[\s.!]*){1,3}$/iu;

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
  return /^(?:EESV Compact\b|Smart compact (?:skipped|prepared|run finished)\b|Auto-compacting\b)/i.test(
    candidate,
  );
}

/** Raw, message-pure goal evidence: which real user turn (if any) is the
 * latest substantive direction, and what the nearest host compaction boundary
 * carried as its Goal section. Pure on messages so it never enters the
 * cached extraction; state/carrier resolution happens per run. */
export interface RawGoalEvidence {
  direction: string | null;
  directionSource: "user-turn" | "carried";
  hostSummaryGoal: string | null;
}

function hostSummaryGoalOf(text: string): string | null {
  const carried = summaryEvidenceLine(
    (findSection(text, "goal")?.body ?? "").replace(/\s*<\/summary>\s*$/, ""),
    TRUNC.MESSAGE,
  );
  return carried && !isCompactionStatusText(carried) && !isProgressCheck(carried) ? carried : null;
}

export function extractGoalEvidence(msgs: LlmMessage[]): RawGoalEvidence {
  // Walk backward exactly like extractMainGoal: the latest substantive real
  // user request is the direction; commands and bare acknowledgements never
  // supersede it; a host compaction message contributes only its canonical
  // Goal section and forms a boundary to older raw history. After a fresh
  // user turn is found, the scan continues only to the FIRST host boundary to
  // capture its carried Goal — never to arbitrary older raw messages.
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.role !== "user") continue;
    const text = extractText(m.content).trim();
    if (!text || isInjectedMessage(m, text)) continue;
    if (HISTORY_SUMMARY_RE.test(text)) {
      const carried = hostSummaryGoalOf(text);
      // The boundary is authoritative even when its Goal section is unusable;
      // exactly like extractMainGoal, an invalid carried goal stops the scan.
      return {
        direction: carried,
        directionSource: "carried",
        hostSummaryGoal: carried,
      };
    }
    if (text.startsWith("/") || ACK_ONLY_RE.test(text) || isProgressCheck(text)) continue;
    const direction = summaryEvidenceLine(text, TRUNC.MESSAGE) || null;
    if (!direction) {
      // Keep legacy extractMainGoal semantics: the FIRST substantive turn
      // ends the scan even when it yields no evidence line (e.g. a turn of
      // only control characters sanitizes to empty), so an evidence-less
      // turn can never resurrect an older request or host Goal as the
      // "latest direction".
      return { direction: null, directionSource: "carried", hostSummaryGoal: null };
    }
    let hostSummaryGoal: string | null = null;
    for (let j = i - 1; j >= 0; j--) {
      const older = msgs[j];
      if (older?.role !== "user") continue;
      const olderText = extractText(older.content).trim();
      if (!olderText || isInjectedMessage(older, olderText)) continue;
      if (HISTORY_SUMMARY_RE.test(olderText)) {
        hostSummaryGoal = hostSummaryGoalOf(olderText);
        break;
      }
    }
    return { direction, directionSource: "user-turn", hostSummaryGoal };
  }
  return { direction: null, directionSource: "carried", hostSummaryGoal: null };
}

export function extractMainGoal(msgs: LlmMessage[]): string | null {
  return extractGoalEvidence(msgs).direction;
}

const FOLLOWUP_COMPLETION_RE =
  /\b(?:done|completed?|finished|implemented|fixed|resolved|updated|added|removed|shipped|tamamland[ıi]|tamamlad[ıi]m|bitti|[çc][öo]z[üu]ld[üu])\b/iu;
const NEGATED_COMPLETION_RE =
  /\b(?:not|isn['’]?t|wasn['’]?t|hen[üu]z|de[ğg]il)\b.{0,20}\b(?:done|complete|finished|fixed|resolved|bitti)\b/iu;
const FOLLOWUP_TOKEN_STOP: Readonly<Record<string, true>> = {
  next: true,
  step: true,
  thing: true,
  todo: true,
  action: true,
  item: true,
  follow: true,
  still: true,
  need: true,
  have: true,
  gotta: true,
  eklenecek: true,
  duzeltilecek: true,
  düzeltilecek: true,
  gerekiyor: true,
  yapalim: true,
  yapalım: true,
  kaldi: true,
  kaldı: true,
};

/** Extract open loops — unresolved tasks from the conversation */
export function extractOpenLoops(
  msgs: LlmMessage[],
  extraction: StructuredExtraction,
): OpenLoop[] {
  const loops: OpenLoop[] = [];
  let loopId = 0;

  // ── 1. Unresolved errors → bugfix loops ──
  // File-attribution heuristic delegated to `utils/file-needles.ts` so the
  // path-suffix logic can be unit-tested in isolation. Briefly: a bare
  // basename ("index.ts") is too generic to attach — we require a
  // containing directory in the error message.
  //
  // Pre-compute needles once per modified file. Otherwise we'd rebuild the
  // same needles array N (errors) × M (files) times — cheap per call, but
  // pathological for sessions with dozens of unresolved errors and many
  // touched files. With pre-computation the inner loop is a pure substring
  // scan over a fixed-size array.
  const fileNeedles = extraction.modifiedFiles.map((f) => ({
    path: f.path,
    needles: buildPathNeedles(f.path),
  }));
  for (const err of extraction.errors.filter((e) => !e.resolved)) {
    const errLower = err.message.toLowerCase();
    const errFiles = fileNeedles
      .filter(({ needles }) => needles.some((n) => errLower.includes(n)))
      .map(({ path }) => path);
    loops.push({
      id: ID_PREFIX.OPEN_LOOP + ++loopId,
      type: "bugfix",
      priority: err.retryAttempted ? "high" : "normal",
      status: "open",
      summary: err.message.slice(0, TRUNC.OPEN_LOOP_SUMMARY),
      files: errFiles,
      sourceIndex: err.index,
    });
  }

  // ── 2. User "next step" / follow-up patterns → follow-up loops ──
  // Proximity alone conflates unrelated work: a genuine new task phrased
  // within 5 messages of an error loop was silently dropped. Require content
  // kinship as well before treating a nearby loop as a duplicate.
  const isNearbyDuplicate = (
    existing: { sourceIndex?: number | null; summary: string },
    text: string,
    index: number,
  ): boolean => {
    if (Math.abs((existing.sourceIndex ?? 0) - index) >= 5) return false;
    const existingKey = normalizeFactKey(existing.summary);
    const textKey = normalizeFactKey(text);
    return (
      existingKey === textKey ||
      existingKey.includes(textKey) ||
      textKey.includes(existingKey)
    );
  };
  // Follow-ups first, then blocked items, so loop ids keep that order. The
  // follow-up cues match English and Turkish, ASCII-only and diacritic
  // spellings, because users mix them. "depends on" rather than bare "depend":
  // "dependency" is routine package talk, not a blocker.
  const scans = [
    [
      /(?:next\s+(?:step|thing)|todo|action item|follow\s*up|still (?:need|have) to|gotta|yapalim|yapalım|yapmamiz|yapmamız|gerekiyor|eklenecek|düzeltilecek|duzeltilecek|bitmedi|kaldi|kaldı)/iu,
      "follow-up",
      "normal",
    ],
    [/\bblocked\b|waiting for|\bdepends?\s+on\b|ba[ğg]l[iı]|bekliyor|engell/i, "blocked", "high"],
  ] as const;
  for (const [re, type, priority] of scans) {
    for (let idx = 0; idx < msgs.length; idx++) {
      const msg = msgs[idx];
      if (msg.role !== "user") continue;
      const txt = extractText(msg.content);
      if (
        txt.length < 10 ||
        txt.startsWith("/") ||
        isInjectedMessage(msg, txt) ||
        isProgressCheck(txt) ||
        // A prior summary's open work is carried by the continuity state.
        HISTORY_SUMMARY_RE.test(txt)
      )
        continue;
      if (!re.test(txt) || loops.some((l) => isNearbyDuplicate(l, txt, idx)))
        continue;
      loops.push({
        id: ID_PREFIX.OPEN_LOOP + ++loopId,
        type,
        priority,
        status: "open",
        summary: txt.slice(0, TRUNC.OPEN_LOOP_SUMMARY),
        files: [],
        sourceIndex: idx,
      });
    }
  }

  // A follow-up is closed only by later, task-specific completion evidence in
  // the same user turn. Generic "done" text cannot retire an unrelated loop.
  for (const loop of loops) {
    if (loop.type !== "follow-up" || loop.sourceIndex == null) continue;
    const taskTokens = (
      loop.summary.toLowerCase().match(/[\p{L}\p{N}_-]{4,}/gu) ?? []
    ).filter((token) => !FOLLOWUP_TOKEN_STOP[token]);
    if (!taskTokens.length) continue;
    const end = Math.min(msgs.length, loop.sourceIndex + 50);
    for (let index = loop.sourceIndex + 1; index < end; index++) {
      const message = msgs[index];
      if (message?.role === "user") {
        // Ack-only nudges ("devam et", "ok", "go ahead") continue the same
        // request rather than supersede it; scanning past them retires loops
        // whose completion lands one user turn later. Injected messages (peer
        // requests, process events) are no new user request either.
        const turn = extractText(message.content);
        if (
          turn.length < 10 ||
          ACK_ONLY_RE.test(turn) ||
          isProgressCheck(turn) ||
          isInjectedMessage(message, turn)
        )
          continue;
        break;
      }
      if (message?.role !== "assistant") continue;
      const response = extractText(message.content);
      const normalized = response.toLowerCase();
      if (
        !FOLLOWUP_COMPLETION_RE.test(response) ||
        NEGATED_COMPLETION_RE.test(response)
      )
        continue;
      if (taskTokens.some((token) => normalized.includes(token))) {
        loop.status = "resolved";
        break;
      }
    }
  }

  return loops;
}

/** The index and result offsets are valid only for the same pruned, scrubbed messages. */
export function collectToolEvidence(messages: LlmMessage[], tcIdx = buildToolCallIndex(messages)) {
  return { messages, tcIdx, fileOps: trackFileOps(messages, tcIdx), errors: catalogErrors(messages, tcIdx) };
}
export type ToolEvidence = ReturnType<typeof collectToolEvidence>;

export function extractStructured(
  msgs: LlmMessage[],
  pc: ProfileConfig,
  precomputedTcIdx?: ToolCallIndex,
): StructuredExtraction {
  return extractWindow(msgs, pc, precomputedTcIdx).extraction;
}

export function extractWindow(msgs: LlmMessage[], pc: ProfileConfig, precomputedTcIdx?: ToolCallIndex) {
  const toolEvidence = collectToolEvidence(msgs, precomputedTcIdx);
  const { tcIdx, fileOps: tracked, errors: allErrors } = toolEvidence;
  const allDecisions = extractDecisions(msgs, tcIdx);
  const allConstraints = mineConstraints(msgs);
  const topics = segmentTopicsHeuristic(msgs, pc, 20, tcIdx);
  const allTimeline = buildTimeline(msgs, allErrors);
  const allMediaAttachments = extractMediaAttachments(msgs);
  const recent = <T>(items: T[], max: number): T[] =>
    items.length > max ? items.slice(-max) : items;
  const modifiedFiles = recent(
    tracked.modified
      .slice()
      .sort((a, b) => a.lastModifiedIndex - b.lastModifiedIndex),
    EXTRACTION_LIMITS.MODIFIED_FILES,
  );
  const readFiles = recent(tracked.read, EXTRACTION_LIMITS.READ_FILES);
  const deletedFiles = recent(tracked.deleted, EXTRACTION_LIMITS.DELETED_FILES);
  const errors = recent(allErrors, EXTRACTION_LIMITS.ERRORS);
  const decisions = recent(allDecisions, EXTRACTION_LIMITS.DECISIONS);
  const constraints = recent(allConstraints, EXTRACTION_LIMITS.CONSTRAINTS);
  const boundedTopics = recent(topics, EXTRACTION_LIMITS.TOPICS);
  const timeline = recent(allTimeline, EXTRACTION_LIMITS.TIMELINE);
  const mediaAttachments = recent(
    allMediaAttachments,
    EXTRACTION_LIMITS.MEDIA_ATTACHMENTS,
  );
  const allReferencedFiles = tracked.referenced;
  const referencedFiles = recent(
    allReferencedFiles,
    EXTRACTION_LIMITS.REFERENCED_FILES,
  );
  const overflow = {
    modifiedFiles: tracked.modified.length - modifiedFiles.length,
    referencedFiles: allReferencedFiles.length - referencedFiles.length,
    readFiles: tracked.read.length - readFiles.length,
    deletedFiles: tracked.deleted.length - deletedFiles.length,
    errors: allErrors.length - errors.length,
    decisions: allDecisions.length - decisions.length,
    constraints: allConstraints.length - constraints.length,
    topics: topics.length - boundedTopics.length,
    timeline: allTimeline.length - timeline.length,
    mediaAttachments: allMediaAttachments.length - mediaAttachments.length,
  };
  const evidenceOverflow = Object.fromEntries(
    Object.entries(overflow).filter(([, count]) => count > 0),
  );
  const mainGoal = extractMainGoal(msgs);
  const lastUserMessages = allTimeline
    .filter((item) => item.event === "user_request")
    .slice(-5)
    .map((item) => extractText(msgs[item.index].content));
  const lastErrors = errors.filter((e) => !e.resolved).slice(-3).map((e) => e.message);
  const extraction: StructuredExtraction = {
    modifiedFiles,
    readFiles,
    deletedFiles,
    referencedFiles,
    errors,
    decisions,
    constraints,
    topics: boundedTopics,
    timeline,
    mediaAttachments,
    mainGoal,
    lastUserMessages,
    lastErrors,
    messageCount: msgs.length,
    ...(Object.keys(evidenceOverflow).length ? { evidenceOverflow } : {}),
  };
  return { extraction, toolEvidence };
}
