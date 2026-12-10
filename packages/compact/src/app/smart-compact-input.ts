import { EFFECTIVE_COMPACTION_MODES, type CompactionMode } from "../../../shared/src/types.ts";
import { BUDGET_LIMITS } from "../../../shared/src/constants.ts";
import { modeFromLegacyProfile } from "./mode-policy.ts";

interface SmartCompactInput {
  modelArg?: string;
  mode?: CompactionMode;
  verbose: boolean;
  dryRun: boolean;
  action?:
    | "status"
    | "undo"
    | "metrics"
    | "dashboard"
    | "restore"
    | "loops"
    | "settings"
    | "storage"
    | "trim"
    | "handoff";
  focus?: string;
  focusNote?: string;
  note?: string;
  maxLlmCalls?: number;
  maxLlmInputTokens?: number;
  timeoutMs?: number;
}

type SmartCompactInputResult =
  | { ok: true; value: SmartCompactInput }
  | { ok: false; error: string; level?: "info" | "warning" };

interface Token {
  value: string;
  end: number;
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let value = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let index = 0; index <= input.length; index++) {
    const char = input[index];
    if (index === input.length || (!quote && /\s/.test(char))) {
      if (started) tokens.push({ value, end: index });
      value = "";
      started = false;
      continue;
    }
    started = true;
    if (char === "\\" && index + 1 < input.length) {
      value += input[++index];
      continue;
    }
    if (char === "'" || char === '"') {
      if (!quote) quote = char;
      else if (quote === char) quote = null;
      else value += char;
      continue;
    }
    value += char;
  }
  return tokens;
}

function validateBudgets(
  maxCalls: unknown,
  maxInputTokens: unknown,
  maxLatencyMs: unknown,
):
  | SmartCompactInputResult
  | Pick<SmartCompactInput, "maxLlmCalls" | "maxLlmInputTokens" | "timeoutMs"> {
  const rows = [
    [
      maxCalls,
      BUDGET_LIMITS.CALLS,
      true,
      "--max-calls must be an integer from ",
    ],
    [
      maxInputTokens,
      BUDGET_LIMITS.INPUT_TOKENS,
      true,
      "--max-input-tokens must be an integer from ",
    ],
    [maxLatencyMs, BUDGET_LIMITS.LATENCY_MS, false, "--max-latency must be "],
  ] as const;
  const values: (number | undefined)[] = [];
  for (const [raw, { min, max }, integer, message] of rows) {
    const value = raw == null || raw === "" ? undefined : Number(raw);
    if (
      value !== undefined &&
      !(
        (integer ? Number.isInteger(value) : Number.isFinite(value)) &&
        value >= min &&
        value <= max
      )
    ) {
      return {
        ok: false,
        error:
          message +
          min +
          (integer ? " to " : "–") +
          max +
          (integer ? "" : " ms"),
      };
    }
    values.push(value);
  }
  const [maxLlmCalls, maxLlmInputTokens, timeoutMs] = values;
  return { maxLlmCalls, maxLlmInputTokens, timeoutMs };
}

const MAX_TOOL_FOCUS_CHARS = 500;
const TOOL_FOCUS_CUT_NOTE = "Focus was cut to the first 500 characters.";

const ACTIONS: Record<string, SmartCompactInput["action"]> = {
  status: "status",
  undo: "undo",
  metrics: "metrics",
  dashboard: "dashboard",
  restore: "restore",
  loops: "loops",
  settings: "settings",
  storage: "storage",
  trim: "trim",
  handoff: "handoff",
};

/** Input names: each mode, then the older names (`aggressive`, `slow`) and the `light` profile. */
const MODES: Record<string, CompactionMode | "light"> = {
  auto: "auto",
  ...Object.fromEntries(EFFECTIVE_COMPACTION_MODES.map((mode) => [mode, mode])),
  aggressive: "fast",
  slow: "thorough",
  light: "light",
};

const RUN = "run";
const HELP_WORDS = new Set(["help", "-h", "--help", "?"]);
const VERBS = [RUN, ...Object.keys(ACTIONS), "context"];

/**
 * Words whose screen is gone, each answered with one line and no action. They stay
 * in ACTIONS and VERBS until 11.1.0 so they are never "Unknown" and nearestVerb still finds them.
 */
export const MOVED: Record<string, string> = {
  metrics: "metrics moved to /smart-compact status",
  dashboard: "dashboard moved to /smart-compact status",
  loops: "loops moved to /smart-compact status",
  storage: "storage moved to /smart-compact status",
  restore: "restore is now undo",
};

const USAGE = [
  "Smart compact usage:",
  "  run [auto|fast|balanced|thorough] [model] [flags]   compact now",
  "  status   state, open issues, the last runs, storage",
  "  undo     restore a backup",
  "  settings · restore · trim · storage · loops · metrics · dashboard · context",
  "  handoff [dry-run] [-- note]",
  "  flags: verbose · dry-run · --focus=topic · --note=text · --max-calls=N",
  "         --max-input-tokens=N · --max-latency=ms",
  "  a note goes after -- or in --note=text",
].join("\n");

/** The answer to a bare command: the five verbs, one line each. */
export const MENU = [
  "Smart compact",
  "  run [auto|fast|balanced|thorough] [model]   compact now",
  // Pi shows this menu in a notice, which wraps past the terminal width.
  "  status     state, open issues, recent runs, storage",
  "  undo       restore a backup",
  "  settings   mode, models, trigger",
  "  handoff    start a new session from this one",
].join("\n");

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_value, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/** The verb closest to an unknown word, so a typo costs a glance and not a compaction. */
function nearestVerb(word: string): string | undefined {
  let nearest: string | undefined;
  let distance = Infinity;
  for (const verb of VERBS) {
    const candidate = editDistance(word, verb);
    if (candidate < distance) {
      nearest = verb;
      distance = candidate;
    }
  }
  return distance <= Math.max(2, Math.floor(word.length / 3)) ? nearest : undefined;
}

const isMode = (token: string): boolean => Object.hasOwn(MODES, token);
const modeOf = (token: string): CompactionMode => {
  const parsed = MODES[token];
  return parsed === "light" ? modeFromLegacyProfile("light") : parsed;
};
const isModifier = (token: string) =>
  token === "verbose" || token === "debug" || token === "dry-run";

export function parseSmartCompactCommand(
  args: string,
  isModelToken: (token: string) => boolean,
): SmartCompactInputResult {
  const tokens = tokenize(args);
  const positional: string[] = [];
  let explicitNote: string | undefined;
  let focus: string | undefined;
  let maxCalls: string | undefined;
  let maxInputTokens: string | undefined;
  let maxLatency: string | undefined;

  for (const token of tokens) {
    if (token.value === "--") {
      explicitNote = args.slice(token.end).trim() || undefined;
      break;
    }
    if (token.value.startsWith("--note=")) {
      explicitNote = token.value.slice(7).trim() || undefined;
      continue;
    }
    if (token.value.startsWith("--focus=")) {
      focus = token.value.slice(8).trim() || undefined;
      continue;
    }
    if (token.value.startsWith("--max-calls=")) {
      maxCalls = token.value.slice(12);
      continue;
    }
    if (token.value.startsWith("--max-input-tokens=")) {
      maxInputTokens = token.value.slice(19);
      continue;
    }
    if (token.value.startsWith("--max-latency=")) {
      maxLatency = token.value.slice(14);
      continue;
    }
    if (token.value === "--help") return { ok: false, error: USAGE, level: "info" };
    if (token.value.startsWith("--"))
      return { ok: false, error: "Unknown option: " + token.value };
    positional.push(token.value);
  }

  const budgets = validateBudgets(maxCalls, maxInputTokens, maxLatency);
  if ("ok" in budgets) return budgets;

  const [first, ...rest] = positional;
  const lowerFirst = first?.toLowerCase();
  if (lowerFirst && HELP_WORDS.has(lowerFirst))
    return { ok: false, error: USAGE, level: "info" };

  // The first word names the intent: run, a mode, a model or a modifier ask for a compaction,
  // an action word opens its screen. Anything else is a typo, never a run.
  const compaction =
    lowerFirst === RUN ||
    (first !== undefined &&
      (isModelToken(first) || isModifier(lowerFirst) || isMode(lowerFirst)));
  // The list that suggests a verb is the list that accepts one.
  if (lowerFirst && !compaction && !VERBS.includes(lowerFirst)) {
    const nearest = nearestVerb(lowerFirst);
    return {
      ok: false,
      level: "warning",
      error:
        'Unknown: "' + first + '".' +
        (nearest ? " Nearest: " + nearest + "." : "") +
        "\n" +
        USAGE,
    };
  }

  let modelArg: string | undefined;
  let mode: CompactionMode | undefined;
  let verbose = false;
  let dryRun = false;
  let action: SmartCompactInput["action"];

  if (compaction) {
    // After the request only controls follow. Free text is a note after -- or in --note=.
    for (const token of lowerFirst === RUN ? rest : positional) {
      const lower = token.toLowerCase();
      if (lower === "verbose" || lower === "debug") verbose = true;
      else if (lower === "dry-run") dryRun = true;
      else if (!modelArg && isModelToken(token)) modelArg = token;
      else if (!mode && isMode(lower)) mode = modeOf(lower);
      else
        return {
          ok: false,
          error:
            'Unexpected word after ' +
            (lowerFirst === RUN ? RUN : first) +
            ': "' +
            token +
            '". A note goes after -- or in --note=text.',
        };
    }
    return {
      ok: true,
      value: {
        modelArg,
        mode,
        verbose,
        dryRun,
        action,
        focus,
        note: explicitNote,
        ...budgets,
      },
    };
  }

  // The other verbs keep today's reading: leading controls are taken, the rest is the note.
  let cursor = 0;
  if (lowerFirst && Object.hasOwn(ACTIONS, lowerFirst)) {
    action = ACTIONS[lowerFirst];
    cursor = 1;
  }
  while (cursor < positional.length) {
    const token = positional[cursor];
    const lower = token.toLowerCase();
    if (lower === "verbose" || lower === "debug") verbose = true;
    else if (lower === "dry-run") dryRun = true;
    else if (!modelArg && isModelToken(token)) modelArg = token;
    else if (!mode && isMode(lower)) mode = modeOf(lower);
    else break;
    cursor++;
  }

  const note =
    explicitNote ?? (positional.slice(cursor).join(" ").trim() || undefined);
  return {
    ok: true,
    value: { modelArg, mode, verbose, dryRun, action, focus, note, ...budgets },
  };
}

export function parseSmartCompactTool(
  params: Record<string, unknown>,
): SmartCompactInputResult {
  let mode: CompactionMode | undefined;
  if (params.mode != null) {
    const raw = String(params.mode).toLowerCase();
    const parsed = Object.hasOwn(MODES, raw) ? MODES[raw] : undefined;
    if (!parsed || parsed === "light")
      return {
        ok: false,
        error: "mode must be auto, fast, balanced, or thorough",
      };
    mode = parsed;
  }
  return {
    ok: true,
    value: {
      mode,
      verbose: params.verbose === true,
      dryRun: params.dry_run === true,
      // shortcut: stale callers of the dropped dashboard flag get the read-only report, not a compaction; drop in 12.0.
      action: params.report === true || params.dashboard === true ? "metrics" : undefined,
      focus:
        typeof params.focus === "string"
          ? params.focus.trim().slice(0, MAX_TOOL_FOCUS_CHARS) || undefined
          : undefined,
      focusNote:
        typeof params.focus === "string" && params.focus.trim().length > MAX_TOOL_FOCUS_CHARS
          ? TOOL_FOCUS_CUT_NOTE
          : undefined,
    },
  };
}
