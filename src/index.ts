import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCompact } from "../packages/compact/src/index.ts";
import { claimSurface } from "../packages/shared/src/infra/co-install.ts";

export { findModelById, resolveModels } from "../packages/compact/src/index.ts";

export default function smartCompactExtension(pi: ExtensionAPI): void {
  if (claimSurface(pi, "compact")) registerCompact(pi);
}
