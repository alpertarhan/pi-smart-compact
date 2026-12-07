import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Names the host reports, or none while it cannot answer: Pi's runtime throws until it is bound, which is the whole of factory time. */
function known(read: () => readonly string[]): ReadonlySet<string> {
  try {
    return new Set(read());
  } catch {
    return new Set();
  }
}

/**
 * Runs `register` with a pi that skips a tool or command another package already registered, so two
 * installs (this package and a standalone smart_* package) end up with one implementation per name.
 * The filter only lasts for the synchronous factory; later registrations pass straight through.
 */
export function guardCoInstall(pi: ExtensionAPI, register: (guarded: ExtensionAPI) => void): void {
  let factory = true;
  const guarded = new Proxy(pi, {
    get(target, key) {
      if (factory && key === "registerTool") {
        return (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => {
          if (!known(() => target.getActiveTools()).has(tool.name)) target.registerTool(tool);
        };
      }
      if (factory && key === "registerCommand") {
        return (name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
          if (!known(() => target.getCommands().map(command => command.name)).has(name)) target.registerCommand(name, options);
        };
      }
      return Reflect.get(target, key);
    },
  });
  try {
    register(guarded);
  } finally {
    factory = false;
  }
}
