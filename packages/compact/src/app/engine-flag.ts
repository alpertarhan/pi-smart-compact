/** Internal switch for the block engine (11.0.0-rc.2): not a setting, and read here only. */
export function blockEngineEnabled(): boolean {
 return process.env.SMART_COMPACT_ENGINE === "block";
}
