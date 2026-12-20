/**
 * Step 5: input preparation.
 *
 * Stage: `TieredRc` → `ExtractedRc`.
 *
 * Prunes redundant messages, scrubs them, collects tool evidence once for the
 * block scan, stages the deferred conversation backup and loads the saved
 * continuity (project, branch scope, pins).
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { TieredRc, ExtractedRc, WindowedRc } from "../run-context.ts";
import { advance, markMeasuredPhase } from "../run-context.ts";
import type { PreparedConversationBackup, LlmMessage } from "../../../../shared/src/types.ts";
import { pruneRedundant } from "../../utils/pruning.ts";
import { collectToolEvidence, extractText } from "../../utils/extraction.ts";
import { BLOCK_ENGINE_ID } from "../../../../shared/src/constants.ts";
import { isRecord } from "../../../../shared/src/utils/type-guards.ts";
import { deriveProjectId } from "../../../../shared/src/utils/fingerprint.ts";
import { interruptedResearch } from "../interrupted-research.ts";
import { withoutResearchNotice } from "../../engine/render.ts";
import { getPreviousCompactionContext } from "../../utils/helpers.ts";
import { serializeConversationText, scrubLlmMessages } from "../../infra/ai-messages.ts";
import { prepareConversationBackup } from "../../utils/backups.ts";
import { loadScopedLoopOverrides } from "../../utils/state.ts";
import { boundedBranchLineageIds, branchEntryIds } from "../../../../shared/src/infra/session-identity.ts";

/** Preview and execution both use the same read-only branch snapshot. */
export function loadInputContinuity(
 rc: { cwd: string; branch: unknown[]; sessionId: string },
 fileOps: { modified: ReadonlyArray<{ path: string }>; read: readonly string[] },
) {
 const projectId = deriveProjectId(rc.cwd, { modifiedFiles: fileOps.modified, readFiles: fileOps.read }, rc.sessionId);
 const ancestryIds = boundedBranchLineageIds(rc.branch as Array<{ id?: string; parentId?: string | null; type?: string }>);
 const continuityScope = {
  schemaVersion: 2 as const, projectId, sessionId: rc.sessionId,
  ...(ancestryIds.length ? { branchHeadId: ancestryIds[ancestryIds.length - 1], branchAncestryIds: ancestryIds } : {}),
 };
 const loopOverrides = loadScopedLoopOverrides(continuityScope, ancestryIds) ?? [];
 return { projectId, continuityScope, loopOverrides };
}

/**
 * Deferred conversation backup of the compacted messages. Nothing is
 * serialized until Pi confirms compaction; structured redaction and the text
 * scrubber run before serialization, and redactions are surfaced because a
 * restore brings back the redacted text.
 */
function prepareScrubbedBackup(
 rc: Pick<WindowedRc, "config" | "services" | "notify" | "sessionId" | "branch" | "totalTokens">,
 messages: LlmMessage[],
): PreparedConversationBackup | undefined {
 if (!rc.config.backupEnabled) return undefined;
 const materializeBackup = () => {
  const safeMessages = scrubLlmMessages(
   messages,
   rc.services.scrubber,
  );
  const backupText = serializeConversationText(safeMessages);
  const scrubbed = rc.services.scrubber.scrubText(backupText);
  if (scrubbed.findings.length > 0) {
   rc.notify(
    "Backup written with redactions (" +
    scrubbed.findings.map((f) => f.count + "x " + f.kind).join(", ") +
    ") — restore will lack that data",
    "info",
   );
  }
  return scrubbed.value;
 };
 return prepareConversationBackup(materializeBackup, rc.sessionId, {
  branchLeafId: branchEntryIds(rc.branch as Array<{ id?: string }>).at(-1),
  contextTokens: rc.totalTokens,
 }) ?? undefined;
}

/** Preview and execution must omit the same transient line from both host history and clipped prose. */
export function previousProjection(branch: unknown[]) {
 const previous = (branch as SessionEntry[]).findLast(entry => entry?.type === "compaction");
 const details = previous?.details;
 const ours = isRecord(details) && details.engine === BLOCK_ENGINE_ID;
 const original = ours && typeof previous?.summary === "string" ? previous.summary : "";
 const summary = withoutResearchNotice(original);
 if (summary === original) return { prose: getPreviousCompactionContext(branch) };
 const project = (message: LlmMessage, entryId: string) => {
  if (entryId !== previous?.id || message.role !== "user") return message;
  const text = extractText(message.content);
  // The newline after a final notice belongs to the host's wrapper.
  const clean = text.includes(original) ? text.replace(original, () => summary) : withoutResearchNotice(text);
  return clean === text ? message : { ...message, content: clean };
 };
 return { prose: getPreviousCompactionContext([{ ...previous, summary }]), project };
}

export function prepareInput(rc: TieredRc): ExtractedRc {
 const stepStart = Date.now();

 const selectedMessages = rc.llmMessages;
 const { prose, project } = previousProjection(rc.branch);
 const pruning = pruneRedundant(project ? selectedMessages.map((message, i) => project(message, rc.llmEntryIds[i])) : selectedMessages);
 const currentKeptEntryIds = pruning.keptIndices
  .map((i) => rc.llmEntryIds[i])
  .filter((id): id is string => typeof id === "string");

 if (pruning.prunedCount > 0) {
  rc.notify(
   "Pruning: " +
   pruning.prunedCount +
   " msgs removed (" +
   pruning.reasons.map((r) => r.count + "x " + r.reason).join(", ") +
   ")",
   "info",
  );
 }
 const scrubbedMessages = scrubLlmMessages(
  pruning.messages,
  rc.services.scrubber,
 );
 pruning.messages = scrubbedMessages;
 rc.llmMessages = scrubbedMessages;
 const pruneEnd = Date.now();
 markMeasuredPhase(rc, "prune", stepStart, pruneEnd);

 const preparedBackup = prepareScrubbedBackup(rc, selectedMessages);
 const backupPath = preparedBackup?.path ?? null;
 const prevContext = rc.services.scrubber.scrubText(prose).value;

 // One walk over the pruned, scrubbed messages serves the block scan and the project id.
 const toolEvidence = collectToolEvidence(rc.llmMessages);
 const { projectId, continuityScope, loopOverrides } = loadInputContinuity({
  cwd: rc.ctx.cwd, sessionId: rc.sessionId, branch: rc.branch,
 }, toolEvidence.fileOps);

 Object.assign(rc, {
  pruning,
  currentKeptEntryIds,
  toolEvidence,
  prevContext,
  interruptedResearch: interruptedResearch(rc),
  projectId,
  continuityScope,
  loopOverrides,
  backupPath,
  preparedBackup,
 });
 markMeasuredPhase(rc, "extract", pruneEnd);
 return advance<TieredRc, ExtractedRc>(rc, "extracted");
}
