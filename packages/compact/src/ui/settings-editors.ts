import {
  Container,
  type Focusable,
  Input,
  type SelectItem,
  SelectList,
  Text,
} from "@earendil-works/pi-tui";
import type {
  GlobalConfigValue,
} from "../../../shared/src/utils/config.ts";
import { isSelectKey } from "./overlays.ts";
import { errorDetail } from "../../../shared/src/utils/issues.ts";

import type { InputSetting } from "./settings-complex.ts";

export class InputSettingEditor extends Container implements Focusable {
  private readonly input = new Input();
  private readonly status = new Text("", 0, 0);
  private saving = false;
  private pending: Promise<void> = Promise.resolve();

  get focused(): boolean {
    return this.input.focused;
  }

  set focused(value: boolean) {
    this.input.focused = value;
  }

  constructor(
    setting: InputSetting,
    initial: string,
    private readonly requestRender: () => void,
    private readonly save: (value: GlobalConfigValue) => Promise<void>,
    private readonly done: () => void,
  ) {
    super();
    this.addChild(new Text(setting.label, 0, 0));
    this.addChild(new Text(setting.description, 0, 0));
    this.addChild(new Text(`Allowed: ${setting.placeholder}`, 0, 0));
    this.addChild(new Text("", 0, 0));
    this.input.setValue(initial);
    this.input.handleInput("\x1b[F");
    this.input.onSubmit = (value) => {
      if (this.saving) return;
      let parsed: GlobalConfigValue;
      try {
        parsed = setting.parse(value);
      } catch (error) {
        this.status.setText(errorDetail(error));
        this.requestRender();
        return;
      }
      this.saving = true;
      this.status.setText("Saving…");
      this.requestRender();
      this.pending = this.save(parsed)
        .then(() => this.done())
        .catch((error) => {
          this.saving = false;
          this.status.setText(
            errorDetail(error),
          );
          this.requestRender();
        });
    };
    this.input.onEscape = () => {
      if (!this.saving) this.done();
    };
    this.addChild(this.input);
    this.addChild(new Text("", 0, 0));
    this.addChild(this.status);
    this.addChild(new Text("Enter save · Esc cancel", 0, 0));
  }

  handleInput(data: string): void {
    this.input.handleInput(data);
    this.requestRender();
  }

  settled(): Promise<void> {
    return this.pending;
  }
}

export interface ModelChoice extends SelectItem {
  settingValue: string;
  /** Visible but not selectable, with the reason. */
  blocked?: string;
}

export class ModelSettingEditor extends Container implements Focusable {
  private readonly search = new Input();
  private readonly list: SelectList;
  private readonly status = new Text("", 0, 0);
  private saving = false;
  private pending: Promise<void> = Promise.resolve();

  get focused(): boolean {
    return this.search.focused;
  }

  set focused(value: boolean) {
    this.search.focused = value;
  }

  constructor(
    models: ModelChoice[],
    selectedValue: string,
    private readonly requestRender: () => void,
    save: (value: string) => Promise<void>,
    done: () => void,
  ) {
    super();
    this.addChild(new Text("Type to search models", 0, 0));
    this.addChild(this.search);
    this.addChild(new Text("", 0, 0));
    this.list = new SelectList(models, 10, {
      selectedPrefix: (text) => text,
      selectedText: (text) => text,
      description: (text) => text,
      scrollInfo: (text) => text,
      noMatch: (text) => text,
    });
    const selectedIndex = models.findIndex(
      (item) => item.settingValue === selectedValue,
    );
    this.list.setSelectedIndex(Math.max(0, selectedIndex));
    this.list.onSelect = (item) => {
      if (this.saving) return;
      this.saving = true;
      this.status.setText("Saving…");
      this.requestRender();
      const selected = models.find((candidate) => candidate.value === item.value);
      if (!selected || selected.blocked) {
        this.saving = false;
        this.status.setText(selected?.blocked ? selected.label + " cannot be used: " + selected.blocked : "");
        this.requestRender();
        return;
      }
      this.pending = save(selected.settingValue)
        .then(done)
        .catch((error) => {
          this.saving = false;
          this.status.setText(
            errorDetail(error),
          );
          this.requestRender();
        });
    };
    this.list.onCancel = () => {
      if (!this.saving) done();
    };
    this.addChild(this.list);
    this.addChild(this.status);
    this.addChild(new Text("Type to filter · Enter select · Esc cancel", 0, 0));
  }

  handleInput(data: string): void {
    if (isSelectKey(data)) {
      this.list.handleInput(data);
    } else {
      this.search.handleInput(data);
      this.list.setFilter(this.search.getValue());
    }
    this.requestRender();
  }

  settled(): Promise<void> {
    return this.pending;
  }
}
