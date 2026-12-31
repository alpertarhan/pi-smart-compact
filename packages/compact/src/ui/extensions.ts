import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type SettingItem, truncateToWidth } from "@earendil-works/pi-tui";
import type { SmartExtensions } from "../../../shared/src/app/extensions.ts";
import { SmartSettingsList } from "../../../shared/src/ui/settings-list.ts";
import { TextPanel } from "../../../shared/src/ui/text-panel.ts";
import { globalConfigSnapshot, loadConfig, type GlobalConfigPath } from "../../../shared/src/utils/config.ts";
import { errorDetail } from "../../../shared/src/utils/issues.ts";

type Category = "context" | "memory";
interface Entry {
 id: "session" | "memory";
 label: string;
 category: Category;
 value: string;
 /** Why it is not simply ready, or what it does; shown under the row and in text. */
 detail: string;
 guide?: string;
}

const NAMES = { session: "Session", memory: "Memory" } as const;
const WHAT = {
 session: "anchors, search and handoff",
 memory: "saved notes in Hindsight or Mnemopi",
} as const;

const SETTINGS = {
 session: ["contextNavigationEnabled", "contextRecallEnabled", "contextPivotEnabled", "contextCacheRetention"],
 memory: ["memoryBackend", "mnemopiDataDir", "hindsightBaseUrl", "hindsightBankId", "hindsightApiKeyEnv", "hindsightTimeoutMs"],
} as const satisfies Record<Entry["id"], readonly GlobalConfigPath[]>;

export function savedAddons(extensions: SmartExtensions): string[] {
 const absent = (["session", "memory"] as const).filter(id => !extensions[id]);
 if (!absent.length) return [];
 const saved = globalConfigSnapshot();
 return absent.filter(id => SETTINGS[id].some(key => saved(key) !== undefined)).map(id => NAMES[id]);
}

function missing(id: Entry["id"], saved: string[]): Pick<Entry, "value" | "detail" | "guide"> {
 const command = "pi install npm:pi-smart-" + id;
 const setup = saved.includes(NAMES[id]) ? "Saved " + NAMES[id] + " settings will be reused. " : "";
 const guide = [
  NAMES[id] + " is not loaded in this Pi session (" + WHAT[id] + ").",
  setup + "To add it: " + command + ", then /reload.",
  "Already installed? Enable it in Pi's package settings, then /reload.",
  "Update Smart Compact first if you use 10.9 or an earlier bundled Smart Compact 11 release candidate. Mixing versions can register tools twice.",
  "This screen never installs anything or uses the network.",
 ].join("\n");
 return { value: "not loaded", detail: setup + command + ", then /reload. Enter shows the steps.", guide };
}

async function entries(extensions: SmartExtensions) {
 const config = loadConfig();
 const saved = savedAddons(extensions);
 const session: Entry = { id: "session", label: NAMES.session, category: "context", ...(!extensions.session
  ? missing("session", saved)
  : config.contextNavigationEnabled
   ? { value: "loaded", detail: "Use /smart-session for anchors or /smart-session handoff to start a new session." }
   : { value: "off in settings", detail: "Enable Session navigation in Context settings." }) };
 const memory: Entry = { id: "memory", label: NAMES.memory, category: "memory", ...(extensions.memory
  ? await memoryState(extensions.memory, config)
  : missing("memory", saved)) };
 return { rows: [session, memory], tools: "Agent tools: " + config.toolLoading };
}

async function memoryState(memory: NonNullable<SmartExtensions["memory"]>, config: ReturnType<typeof loadConfig>): Promise<Pick<Entry, "value" | "detail">> {
 if (config.memoryConfigError) return { value: "needs setup", detail: config.memoryConfigError };
 try {
  const state = await memory.readiness(config);
  return state.ready
   ? { value: "ready", detail: "Backend " + state.backend + ": configuration looks complete. The connection is not tested here." }
   : { value: "needs setup", detail: "Backend " + state.backend + ": " + state.reason };
 } catch (error) {
  return { value: "needs setup", detail: "Memory readiness could not be read: " + errorDetail(error) };
 }
}

/** Plain report for /smart-compact extensions without a TUI. */
export async function formatExtensions(extensions: SmartExtensions): Promise<string> {
 const { rows, tools } = await entries(extensions);
 return ["Smart Compact extensions", tools, ...rows.flatMap((row) => [
  "",
  row.label + " · " + row.value,
  row.guide ?? row.detail,
 ])].join("\n");
}

/** The add-on page: Enter opens a loaded package's settings through `settings`, or explains how to add a missing one. */
export async function showExtensions(
 ctx: ExtensionCommandContext,
 extensions: SmartExtensions,
 settings: (category: Category) => Promise<void>,
 esc: "back" | "close",
): Promise<void> {
 let selected = "session";
 for (;;) {
  const { rows, tools } = await entries(extensions);
  const choice = await ctx.ui.custom<Category | undefined>((tui, theme, _keys, done) => {
   let guide: TextPanel | undefined;
   const items: SettingItem[] = rows.map(row => ({
    id: row.id, label: row.label, currentValue: row.value,
    description: row.guide ? row.detail : row.detail + (row.id === "session" ? " Enter opens Context settings." : " Enter opens Memory settings."),
   }));
   const list = new SmartSettingsList(items, items.length, () => {}, () => done(undefined), undefined, undefined, (id) => {
    const row = rows.find((candidate) => candidate.id === id)!;
    selected = id;
    if (row.guide) {
     const lines = row.guide.split("\n");
     guide = new TextPanel(() => lines, () => { guide = undefined; tui.requestRender(); });
    } else done(row.category);
    return true;
   }, esc);
   list.selectItem(selected);
   return {
    capturesViewportInput: true,
    render(width: number) {
     list.setMaxVisible(items.length, Math.max(4, tui.terminal.rows - 6));
     return [
      truncateToWidth(theme.fg("accent", theme.bold("Smart Compact extensions")), width),
      truncateToWidth(theme.fg("dim", tools), width),
      ...(guide ? guide.render(width, tui.terminal.rows - 2) : list.render(width)),
     ];
    },
    handleInput(input: string) { (guide ?? list).handleInput(input); tui.requestRender(); },
    invalidate() { list.invalidate(); },
   };
  });
  if (!choice) return;
  await settings(choice);
 }
}
