import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { extensionLinks, standaloneTools } from "../../shared/src/app/extensions.ts";
import { claimSurface } from "../../shared/src/infra/co-install.ts";
import { describeMemoryBackendReadiness, mnemopiTarget, registerMemory, resolveHindsightTarget } from "./index.ts";

export default function smartMemoryExtension(pi: ExtensionAPI): void {
  if (!claimSurface(pi, "memory")) return;
  const links = extensionLinks(pi);
  const recall = registerMemory(pi);
  standaloneTools(pi, links, ["smart_recall", "smart_save_memory"]);
  links.memory = {
    readiness: describeMemoryBackendReadiness,
    recall,
    destination(config, projectId) {
      if (config.memoryBackend === "mnemopi") return projectId ? { dbPath: mnemopiTarget(config, projectId).dbPath } : {};
      const target = resolveHindsightTarget(config);
      return target.enabled && target.ok ? { baseUrl: target.target.baseUrl, bankId: target.target.bankId } : {};
    },
  };
}
