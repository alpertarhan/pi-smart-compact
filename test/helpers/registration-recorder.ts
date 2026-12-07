import { createEventBus } from "@earendil-works/pi-coding-agent";

const label = (arg: unknown): string =>
  typeof arg === "string" ? arg
    : arg && typeof arg === "object" && typeof (arg as { name?: unknown }).name === "string" ? (arg as { name: string }).name
    : arg && typeof arg === "object" && typeof (arg as { id?: unknown }).id === "string" ? (arg as { id: string }).id
    : typeof arg;

export type RecordingHost = { pi: any; calls: string[] };

/** A host stub that records every registration-style call except pi.events; extensions on one bus share it. */
export function recordingHost(bus = createEventBus()): RecordingHost {
  const calls: string[] = [];
  const make = (path: string): any => new Proxy(function () {}, {
    get: (_target, key) => {
      if (key === "then") return undefined;
      if (key === "bind") return Function.prototype.bind;
      if (path === "pi" && key === "events") return bus;
      return make(path + "." + String(key));
    },
    apply: (_target, _self, args) => {
      if (/\.get[A-Z]/.test(path)) return /getActiveTools|getCommands|getAllTools/.test(path) ? [] : undefined;
      calls.push(path + "(" + args.map(label).join(",") + ")");
      return undefined;
    },
  });
  return { pi: make("pi"), calls };
}

export { createEventBus };
