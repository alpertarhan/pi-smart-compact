import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

export function registerSessionTool<T extends TSchema, D>(
  pi: ExtensionAPI, directActions: readonly string[], tool: ToolDefinition<T, D>,
): void {
  pi.registerTool(tool);
  let modelOnly = false;
  // Effective settings are available after binding. In "only", Pi hides declarations of script-callable tools.
  pi.on("session_start", () => {
    const only = pi.getSettings?.()?.codemode?.mode === "only";
    if (only === modelOnly) return;
    pi.registerTool({ ...tool, exposure: only ? "model-only" : "direct" });
    modelOnly = only;
  });

  // Only the outer result carries persistent details, turn-end identity and the termination flag.
  pi.on("tool_call", event => {
    if (event.parentToolCallId === undefined || event.toolName !== tool.name || !("action" in event.input)) return;
    const action = event.input.action;
    if (typeof action !== "string" || !directActions.includes(action)) return;
    return { block: true, reason: `Call ${tool.name} action=${action} directly, outside codemode. Pi needs a top-level result. If the SDK hides this tool, set codemode.mode to "only" in Pi settings, not just on the factory.` };
  });
}
