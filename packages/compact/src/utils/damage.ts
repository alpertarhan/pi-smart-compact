/**
 * Post-compaction regression signal detection.
 * Monitors agent behavior after compaction to detect quality issues.
 */

import type { LlmMessage, SmartCompactDetails } from "../../../shared/src/types.ts";
import { isToolCallBlock } from "../../../shared/src/utils/type-guards.ts";
import { extractText, isNestedFileCall } from "./extraction.ts";
import {
  classifyToolOperation,
  CODEMODE_TOOL,
  extractToolPath,
  normalizeToolName,
} from "../domain/tool-semantics.ts";
import { errorDetail, recordIssue } from "../../../shared/src/utils/issues.ts";
import { isSharedProjectId } from "../../../shared/src/utils/fingerprint.ts";
import { damageReportsFile, remediationHintsFile } from "../../../shared/src/infra/paths.ts";
import fs from "node:fs";
import path from "node:path";
import {
  appendLineLockedAsync,
  writeJsonSync,
  readJsonSync,
  acquireLockSync,
  ensureDir,
} from "../../../shared/src/infra/fs.ts";
import { RUNTIME_LOG_MAX_BYTES, SEVEN_DAYS_MS, TRUNC } from "../../../shared/src/constants.ts";
import { extractCheckKeywords } from "../domain/keywords.ts";

interface RegressionSignal {
  type: "re-read" | "re-question" | "contradiction" | "user-complaint";
  severity: "low" | "medium" | "high";
  detail: string;
}

interface DamageReport {
  signals: RegressionSignal[];
  damageScore: number; // 0 = no damage, 100 = severe damage
  summary: string;
  /** Distinct file paths the agent re-read after compaction — fed forward as
   *  remediation hints so the next compaction preserves them. */
  reReadFiles: string[];
}

// User complaint patterns indicating compaction may have lost important info
const COMPLAINT_PATTERNS = [
  /(?:I already (?:told|said|mentioned|explained) you|(?:we|I) (?:already|just) (?:discussed|went over|covered) this|you forgot|you lost|nerede kaldı|hatırlamıyor|unuttun)/i,
  /(?:that'?s? not (?:what I|right)|that'?s? wrong|yanlış|hayır değil|no that'|that doesn'?t match)/i,
];

/**
 * Detect regression signals in messages AFTER compaction.
 * Called with the post-compaction messages (typically 5-20 messages).
 *
 * @param postMessages Messages after compaction was applied
 * @param details The compaction details (contains the files/decisions that were compacted)
 */
export function detectDamage(
  postMessages: LlmMessage[],
  details: SmartCompactDetails,
): DamageReport {
  const signals: RegressionSignal[] = [];
  const reReadFiles = new Set<string>();
  const seenPages = new Set<string>();
  const repeated = new Set<string>();
  const pendingScripts = new Set<string>();
  const compactedFiles = new Set(
    [...details.modifiedFiles, ...details.readFiles].map(f => f.toLowerCase()),
  );

  function recordRead(file: string, args: Record<string, unknown>) {
    const key = file.toLowerCase();
    if (!compactedFiles.has(key)) return;
    reReadFiles.add(file);
    // Paging through a file is normal continuation. Score only a repeated page, once per file.
    const offset = typeof args.offset === "number" ? args.offset : "";
    const limit = typeof args.limit === "number" ? args.limit : "";
    const page = key + "\0" + offset + ":" + limit;
    if (seenPages.has(page) && !repeated.has(key)) {
      repeated.add(key);
      signals.push({
        type: "re-read",
        severity: "medium",
        detail: "Agent repeatedly re-read compacted file: " + file,
      });
    }
    seenPages.add(page);
  }

  for (const msg of postMessages) {
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (!isToolCallBlock(b)) continue;
        if (normalizeToolName(b.name) === CODEMODE_TOOL) {
          if (typeof b.id === "string" && b.id.trim()) pendingScripts.add(b.id);
          continue;
        }
        if (b.id) pendingScripts.delete(b.id);
        const operation = classifyToolOperation(b.arguments, b.name);
        if (operation === "read" || operation === "search" || operation === "list") {
          const file = extractToolPath(b.arguments);
          if (file) recordRead(file, b.arguments);
        }
      }
    }

    if (msg.role === "toolResult" && msg.toolCallId && pendingScripts.delete(msg.toolCallId) &&
        (!msg.toolName || normalizeToolName(msg.toolName) === CODEMODE_TOOL) && Array.isArray(msg.nestedCalls?.calls)) {
      const seenChildren = new Set<string>();
      for (const child of msg.nestedCalls.calls) {
        if (!isNestedFileCall(child, msg.toolCallId) || child.name !== "read" || seenChildren.has(child.id)) continue;
        seenChildren.add(child.id);
        recordRead(child.arguments.path, child.arguments);
      }
    }

    if (msg.role === "user") {
      const text = extractText(msg.content).toLowerCase();
      for (const pattern of COMPLAINT_PATTERNS) {
        if (pattern.test(text)) {
          signals.push({
            type: "user-complaint",
            severity: "high",
            detail:
              'User complaint after compaction: "' +
              text.slice(0, TRUNC.TOPIC_LABEL) +
              '"',
          });
          break;
        }
      }

      // Check if user re-asks about compacted topics
      for (const t of details.topics) {
        // Salient tokens (proper nouns / identifiers) are high-precision, so a
        // single match is enough signal — the old "≥2 long words" guard was for
        // the noisier positional keyword extraction.
        const topicWords = extractCheckKeywords(t, 3);
        if (
          topicWords.length > 0 &&
          topicWords.some((w) => text.includes(w.toLowerCase()))
        ) {
          signals.push({
            type: "re-question",
            severity: "low",
            detail:
              "User mentions compacted topic: " + t.slice(0, TRUNC.SNIPPET),
          });
        }
      }
    }
  }

  const dedupedSignals = Array.from(
    new Map(
      signals.map((signal) => [signal.type + ":" + signal.detail, signal]),
    ).values(),
  );

  // Low-severity topic mentions are observational, not damage by themselves.
  let damageScore = 0;
  for (const s of dedupedSignals) {
    if (s.severity === "high") damageScore += 25;
    else if (s.severity === "medium") damageScore += 10;
  }
  damageScore = Math.min(100, damageScore);

  // Build summary
  const parts: string[] = [];
  const reReads = dedupedSignals.filter((s) => s.type === "re-read").length;
  const complaints = dedupedSignals.filter(
    (s) => s.type === "user-complaint",
  ).length;
  const reQuestions = dedupedSignals.filter(
    (s) => s.type === "re-question",
  ).length;
  if (reReads) parts.push(reReads + " re-read(s)");
  if (complaints) parts.push(complaints + " user complaint(s)");
  if (reQuestions) parts.push(reQuestions + " re-question(s)");

  return {
    signals: dedupedSignals,
    damageScore,
    summary: parts.length
      ? "Damage score: " + damageScore + "/100 — " + parts.join(", ")
      : "No regression signals detected (score: 0)",
    reReadFiles: [...reReadFiles],
  };
}

/** The newest damage reports (the last RUNTIME_LOG_MAX_BYTES of the log); a line that does not parse is skipped. */
export function readDamageReports(): { runId: string; damageScore: number }[] {
  try {
    const file = damageReportsFile();
    const size = fs.statSync(file).size;
    const length = Math.min(size, RUNTIME_LOG_MAX_BYTES);
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(file, "r");
    let read: number;
    try { read = fs.readSync(fd, buf, 0, length, size - length); } finally { fs.closeSync(fd); }
    let text = buf.subarray(0, read).toString("utf8");
    // Started inside a line: drop the partial first one.
    if (size > length) text = text.slice(text.indexOf("\n") + 1);
    const rows: { runId: string; damageScore: number }[] = [];
    for (const line of text.split("\n")) {
      try {
        const row = JSON.parse(line) as { runId?: unknown; damageScore?: unknown };
        if (typeof row.runId === "string" && typeof row.damageScore === "number") rows.push({ runId: row.runId, damageScore: row.damageScore });
      } catch { /* bad line */ }
    }
    return rows;
  } catch {
    return [];
  }
}

/**
 * Save a damage report to the metrics log for future analysis.
 *
 * The append is fire-and-forget async: the caller is the post-compaction
 * persist step, and the locked append path must never block the main thread on a
 * contended lock. Failures are logged, not thrown.
 */
export function logDamageReport(
  sessionId: string,
  report: DamageReport,
  details: SmartCompactDetails,
  projectId?: string,
): void {
  if (!details.runId?.trim() || (projectId && isSharedProjectId(projectId))) return;
  const entry = {
    ts: new Date().toISOString(),
    runId: details.runId,
    sessionId,
    projectId,
    method: details.engine ?? details.method,
    profile: details.profile,
    mode: details.mode,
    version: details.version,
    damageScore: report.damageScore,
    signals: report.signals.length,
    summary: report.summary,
  };
  // Append and retention share one lock so an atomic trim cannot replace a
  // line that landed after the trim snapshot was read.
  void appendLineLockedAsync(
    damageReportsFile(),
    JSON.stringify(entry),
    RUNTIME_LOG_MAX_BYTES,
  ).catch((e) => {
    recordIssue({ key: "damage.log", message: "Damage report could not be written (" + errorDetail(e) + "). Compaction is unaffected.", error: e });
  });
}

const REMEDIATION_TTL_MS = SEVEN_DAYS_MS;

/**
 * Persist the files the agent re-read after a compaction so the NEXT
 * compaction treats them as must-preserve (remediation). Overwrites with the
 * latest set; a TTL bounds how long stale hints linger.
 */
interface RemediationHintsFile {
  files?: unknown;
  updatedAt?: number;
}

/** Hints older than the TTL are ignored. */
function hintsFresh(writtenAt: unknown): boolean {
  return typeof writtenAt !== "number" || Date.now() - writtenAt <= REMEDIATION_TTL_MS;
}

function readRemediationFile(projectId: string): RemediationHintsFile {
  if (isSharedProjectId(projectId)) return {};
  return readJsonSync<RemediationHintsFile>(remediationHintsFile(projectId)) ?? {};
}

/** Each update is a locked read-modify-write of the hints file. The lock never waits (see
 * acquireLockSync): under contention this update is dropped and recorded as an
 * issue, which best-effort hints can afford. `update` returns null to skip. */
function writeRemediationFile(
  projectId: string,
  update: (current: RemediationHintsFile) => Partial<RemediationHintsFile> | null,
  what: string,
): void {
  if (isSharedProjectId(projectId)) return;
  const file = remediationHintsFile(projectId);
  try {
    ensureDir(path.dirname(file));
    const release = acquireLockSync(file);
    try {
      const current = readRemediationFile(projectId);
      const patch = update(current);
      if (patch) writeJsonSync(file, { ...current, ...patch });
    } finally {
      release();
    }
  } catch (e) {
    recordIssue({ key: "damage.hints", message: what + " could not be saved (" + errorDetail(e) + "). The next compaction may not use them.", error: e });
  }
}

export function writeRemediationHints(
  projectId: string,
  files: string[],
): void {
  if (!files.length) return;
  const cleaned = [
    ...new Set(files.map((f) => (f ?? "").trim()).filter((f) => f.length > 0)),
  ];
  if (!cleaned.length) return;
  writeRemediationFile(projectId, () => ({ files: cleaned, updatedAt: Date.now() }), "Re-read file hints");
}

/**
 * Read remediation hints for a project. Returns [] when absent, malformed,
 * or older than the TTL.
 */
export function readRemediationHints(projectId: string): string[] {
  const data = readRemediationFile(projectId);
  if (!Array.isArray(data.files) || !hintsFresh(data.updatedAt)) return [];
  return data.files.filter((f): f is string => typeof f === "string");
}
