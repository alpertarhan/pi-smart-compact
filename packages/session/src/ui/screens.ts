// The screens the handoff panel is built from.
import { ExtensionEditorComponent } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, Text, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { SmartSettingsList } from "../../../shared/src/ui/settings-list.ts";

export type Screen = Component & {
  focused?: boolean;
  /** Called when the screen leaves the stack (Esc, replacement or close). */
  dispose?: () => void;
  /** Called when the screen is on top again after the one above it closed. */
  reveal?: () => void;
};

export class ScreenStack implements Component, Focusable {
  private readonly screens: Screen[] = [];
  private active = false;

  constructor(
    private readonly header: () => string[],
    private readonly onEmpty: () => void,
    private readonly requestRender: () => void,
  ) { }

  get focused(): boolean {
    return this.active;
  }

  set focused(value: boolean) {
    this.active = value;
    this.syncFocus();
  }

  private syncFocus(): void {
    const top = this.screens.length - 1;
    this.screens.forEach((screen, index) => {
      if (typeof screen.focused === "boolean") screen.focused = this.active && index === top;
    });
  }

  /** True for the bottom screen, whose Esc closes the whole stack. */
  isFirst(screen: Screen): boolean {
    return this.screens.length ? this.screens[0] === screen : true;
  }

  has(screen: Screen): boolean {
    return this.screens.includes(screen);
  }

  push(screen: Screen): void {
    this.screens.push(screen);
    this.syncFocus();
    this.requestRender();
  }

  /** Close `screen` and everything opened from it. */
  pop(screen: Screen | undefined = this.screens.at(-1)): void {
    const index = screen ? this.screens.indexOf(screen) : -1;
    if (index < 0) return;
    for (const closed of this.screens.splice(index).reverse()) closed.dispose?.();
    this.syncFocus();
    if (!this.screens.length) this.onEmpty();
    else this.screens.at(-1)!.reveal?.();
    this.requestRender();
  }

  /** Swap an open screen in place (paging, finished loading). */
  replace(current: Screen, next: Screen): void {
    const index = this.screens.indexOf(current);
    if (index < 0) return;
    current.dispose?.();
    this.screens[index] = next;
    this.syncFocus();
    this.requestRender();
  }

  closeAll(): void {
    this.pop(this.screens[0]);
  }

  render(width: number): string[] {
    return [...this.header(), ...(this.screens.at(-1)?.render(width) ?? [])];
  }

  handleInput(data: string): void {
    this.screens.at(-1)?.handleInput?.(data);
    this.syncFocus();
    this.requestRender();
  }

  invalidate(): void {
    for (const screen of this.screens) screen.invalidate();
  }
}

/** Wrapped context lines above a list; input goes to the list. */
export class Framed implements Component {
  constructor(private readonly lines: () => string[], private readonly body: SmartSettingsList) { }
  render(width: number): string[] {
    const text = this.lines().flatMap((line) => (line ? wrapTextWithAnsi(line, Math.max(1, width)) : [""]));
    return [...text, "", ...this.body.render(width)];
  }
  handleInput(data: string): void {
    this.body.handleInput(data);
  }
  invalidate(): void {
    this.body.invalidate();
  }
}

/**
 * Multi-line field: Pi's own extension editor (the one behind ctx.ui.editor),
 * so Enter submits, the newline key (Shift+Enter / Ctrl+J) adds lines, Esc
 * goes back and Ctrl+G opens the external editor, with Pi's own key hints.
 * Pi's editor clears itself on submit; the field reopens it with the
 * submitted text so going back or a failed save never loses what was typed.
 */
export class TextArea implements Component, Focusable {
  private editor: ExtensionEditorComponent;
  private readonly status = new Text("", 0, 0);
  private busy = false;
  private active = false;

  constructor(
    private readonly open: (prefill: string, submit: (value: string) => void) => ExtensionEditorComponent,
    private readonly submit: (value: string, field: TextArea) => void,
  ) {
    this.editor = this.reopen("");
  }

  private reopen(prefill: string): ExtensionEditorComponent {
    const editor = this.open(prefill, (value) => {
      this.editor = this.reopen(value);
      this.submit(value, this);
    });
    editor.focused = this.active;
    return editor;
  }

  get focused(): boolean {
    return this.active;
  }

  set focused(value: boolean) {
    this.active = value;
    this.editor.focused = value;
  }

  setStatus(text: string, busy = false): void {
    this.status.setText(text);
    this.busy = busy;
  }

  render(width: number): string[] {
    return [...this.editor.render(width), ...this.status.render(width)];
  }

  handleInput(data: string): void {
    if (!this.busy) this.editor.handleInput(data);
  }

  invalidate(): void {
    this.editor.invalidate();
  }
}
