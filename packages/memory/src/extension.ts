/**
 * Standalone pi-smart-memory entry: smart_recall, smart_save_memory and the Hindsight
 * receipt tracking, without the compact application. An earlier-loaded extension that
 * already owns the memory surface keeps it and this one registers nothing.
 *
 * No compact hooks exist for memory (registerMemory takes none). Session handoff recall
 * (handoffRecall) is a compact feature and is not wired here. Issues have no owner:
 * bindIssueHost emits, nobody claims, and shared/utils/issues handles them locally.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { claimSurface } from "../../shared/src/infra/co-install.ts";
import { registerMemory } from "./index.ts";

export default function smartMemoryExtension(pi: ExtensionAPI): void {
  if (!claimSurface(pi, "memory")) return;
  registerMemory(pi);
}
