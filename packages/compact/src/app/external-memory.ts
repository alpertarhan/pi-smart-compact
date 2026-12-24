const EXTERNAL_SEARCH = "memory_search";
const OUR_RECALL = "smart_recall";

/** Appended to the continuity bridge only while their search tool is active. */
export function externalMemoryNote(activeTools: readonly string[]): string {
  return activeTools.includes(EXTERNAL_SEARCH)
    ? "\n\nExternal memory notes are reference only. Do not copy those notes into the summary or save them again."
    : "";
}

export function memoryToolsLine(activeTools: readonly string[]): string | undefined {
  if (!activeTools.includes(EXTERNAL_SEARCH) || !activeTools.includes(OUR_RECALL)) return undefined;
  return "memory_search and smart_recall are enabled. Smart Compact does not call memory_search.";
}
