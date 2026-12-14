import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type SettingItem, truncateToWidth } from "@earendil-works/pi-tui";
import { SmartSettingsList } from "../../../shared/src/ui/settings-list.ts";
import { TextPanel } from "../../../shared/src/ui/text-panel.ts";
import { sanitizeVisible } from "../../../shared/src/ui/tool-rows.ts";
import { errorDetail } from "../../../shared/src/utils/issues.ts";
import { OPEN_ISSUES, type LoopChange, type StatusData, type StatusSection } from "../app/status-data.ts";

function sectionItems(sections: StatusSection[]): SettingItem[] {
 return sections.flatMap(({ title, rows }) => {
  if (title === "Recent issues" && !rows.length) return [{ id: title, label: title, currentValue: "none" }];
  return rows.map((row, index) => ({
   id: title + ":" + index,
   label: title === "Last runs" ? "Last run " + row.label
    : title === "Recent issues" ? "Recent issue " + (index + 1)
    : rows.length > 1 && index === 0 ? title + " · " + row.label : row.label,
   currentValue: row.value,
  }));
 });
}

export async function showStatusList(ctx: ExtensionCommandContext, data: StatusData, esc = "close"): Promise<void> {
 let pending: AbortController | undefined;
 try {
  await ctx.ui.custom<void>((tui, theme, _keys, done) => {
   let issues = false;
   let list: SmartSettingsList;
   let viewer: TextPanel | undefined;
   let title = "";

   function back() {
    pending?.abort();
    pending = undefined;
    viewer = undefined;
   }

   function view(heading: string, body: string) {
    title = heading;
    const lines = sanitizeVisible(body).split("\n");
    viewer = new TextPanel(() => lines, back);
   }

   async function report(storage: boolean) {
    const controller = new AbortController();
    pending = controller;
    title = storage ? "Storage" : "Metrics";
    try {
     if (storage) {
      const { rows, text } = await data.storage(controller.signal);
      if (!controller.signal.aborted) view("Storage", rows.map(row => row.label + ": " + row.value).join("\n") + "\n\n" + text);
     } else {
      const text = await data.metrics();
      if (!controller.signal.aborted) view("Metrics", text);
     }
    } catch (error) {
     if (!controller.signal.aborted) view(title, "Report unavailable: " + errorDetail(error));
    } finally {
     if (pending === controller) {
      pending = undefined;
      tui.requestRender();
     }
    }
   }

   function change(kind: LoopChange) {
    const id = list.selectedId();
    if (!issues || !id) return;
    if (!data.loops.change(id, kind)) return ctx.ui.notify("The open issue could not be saved; see recent issues.", "error");
    build(true, id);
   }

   function build(showIssues: boolean, selected?: string) {
    issues = showIssues;
    const loops = data.loops.rows();
    const count = loops.filter(row => !row.dismissed).length;
    const items: SettingItem[] = issues ? loops.map(row => ({
     id: row.id, label: row.label, currentValue: row.value, description: row.description,
    })) : [
     ...sectionItems(data.before),
     { id: "i", label: OPEN_ISSUES, currentValue: loops.length ? count + " open · " + (loops.length - count) + " dismissed" : "none" },
     ...sectionItems(data.after),
     { id: "m", label: "Metrics", currentValue: "Runs and diagnostics" },
     { id: "s", label: "Storage", currentValue: "Scan session files" },
    ];
    const open = (id: string) => {
     const row = items.find(item => item.id === id);
     if (!row) return true;
     if (!issues && id === "i" && loops.length) build(true);
     else if (!issues && (id === "m" || id === "s")) void report(id === "s");
     else view(row.label, [row.currentValue, row.description].filter(Boolean).join("\n"));
     return true;
    };
    const dismissed = new Set(loops.filter(row => row.dismissed).map(row => row.id));
    list = new SmartSettingsList(items, 8, () => {}, () => issues ? build(false, "i") : done(),
     () => change("priority"), dismissed, open);
    if (selected) list.selectItem(selected);
    list.hint = issues
     ? id => "↑↓ move · Enter view · p pin · d " + (id && dismissed.has(id) ? "reopen" : "dismiss") + " · r priority · Esc back"
     : "↑↓ move · Enter view · " + (loops.length ? "i issues · " : "") + "m metrics · s storage · Esc " + esc;
   }

   build(false);
   return {
    capturesViewportInput: true,
    render(width: number) {
     const rows = tui.terminal.rows;
     const heading = (text: string) => truncateToWidth(theme.fg("accent", theme.bold(text)), width);
     if (viewer) return [heading(title), ...viewer.render(width, rows)];
     if (pending) return [
      heading(title),
      truncateToWidth(title === "Storage" ? "  Scanning session files…" : "  Loading metrics…", width),
      truncateToWidth(theme.fg("dim", "  Esc cancel"), width),
     ];
     list.setMaxVisible(Math.max(4, Math.min(20, rows - 16)), Math.max(5, rows - 5));
     return [heading(issues ? OPEN_ISSUES : "Smart compact status"), ...list.render(width)];
    },
    invalidate() { list.invalidate(); },
    handleInput(input: string) {
     if (viewer) viewer.handleInput(input);
     else if (pending) {
      if (_keys.matches(input, "tui.select.cancel")) back();
     } else if (!issues && (input === "i" || input === "m" || input === "s")) {
      list.selectItem(input);
      if (input === "i") {
       if (data.loops.rows().length) build(true);
      } else void report(input === "s");
     } else if (issues && input === "p") change("pin");
     else if (issues && input === "d") change("dismiss");
     else list.handleInput(input);
     tui.requestRender();
    },
   };
  });
 } finally {
  pending?.abort();
 }
}
