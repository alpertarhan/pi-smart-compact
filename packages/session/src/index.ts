import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bindIssueHost } from "../../shared/src/utils/issues.ts";
import { type NavigationController, registerNavigation } from "./app/register-navigation.ts";

export { registerAnchorCache } from "./app/anchor-cache.ts";
export { type CompactStateReader, type HandoffRecall, openHandoff, prepareHandoff, runHandoff } from "./app/session-handoff.ts";
export type { NavigationController } from "./app/register-navigation.ts";
export { showHandoffPanel } from "./ui/handoff-overlay.ts";
export { showNavigationPanel } from "./ui/navigation-overlay.ts";

/** Registers the smart_navigation tool and the session-navigation commands. */
export function registerSession(pi: ExtensionAPI, deps: Parameters<typeof registerNavigation>[1]): NavigationController {
  bindIssueHost(pi.events);
  return registerNavigation(pi, deps);
}
