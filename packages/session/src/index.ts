import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bindIssueHost } from "../../shared/src/utils/issues.ts";
import { type NavigationController, registerNavigation } from "./app/register-navigation.ts";

export { registerAnchorCache } from "./app/anchor-cache.ts";
export { type CompactStateReader, openHandoff, prepareHandoff, runHandoff } from "./app/session-handoff.ts";
export type { HandoffRecall } from "../../shared/src/app/navigation-types.ts";
export type { NavigationController, NavigationSignal } from "./app/register-navigation.ts";
export { showHandoffPanel } from "./ui/handoff-overlay.ts";
export { showAnchorList } from "./ui/anchor-list.ts";
export { showNavigationPanel } from "./ui/navigation-overlay.ts";

/** Registers the smart_navigation tool and the session-navigation commands. */
export function registerSession(pi: ExtensionAPI, deps: Parameters<typeof registerNavigation>[1]): NavigationController {
  bindIssueHost(pi.events);
  return registerNavigation(pi, deps);
}
