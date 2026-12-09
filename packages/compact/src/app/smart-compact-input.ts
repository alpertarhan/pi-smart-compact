import { EFFECTIVE_COMPACTION_MODES, type CompactionMode } from "../../../shared/src/types.ts";
import { BUDGET_LIMITS } from "../../../shared/src/constants.ts";
import { modeFromLegacyProfile } from "./mode-policy.ts";

interface SmartCompactInput {
  modelArg?: string;
  mode?: CompactionMode;
  verbose: boolean;
  dryRun: boolean;
  action?:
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
  | { ok: false; error: string };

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

  for (const [index, token] of tokens.entries()) {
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
    if (token.value.startsWith("--"))
      return { ok: false, error: "Unknown option: " + token.value };
    positional.push(token.value);
    if (index === tokens.length - 1) break;
  }

  const budgets = validateBudgets(maxCalls, maxInputTokens, maxLatency);
  if ("ok" in budgets) return budgets;

  let modelArg: string | undefined;
  let mode: CompactionMode | undefined;
  let verbose = false;
  let dryRun = false;
  let action: SmartCompactInput["action"];
  let cursor = 0;
  while (cursor < positional.length) {
    const token = positional[cursor];
    const lower = token.toLowerCase();
    if (lower === "verbose" || lower === "debug") verbose = true;
    else if (lower === "dry-run") dryRun = true;
    else if (!action && Object.hasOwn(ACTIONS, lower)) action = ACTIONS[lower];
    else if (!modelArg && isModelToken(token)) modelArg = token;
    else if (!mode && Object.hasOwn(MODES, lower)) {
      const parsed = MODES[lower];
      mode = parsed === "light" ? modeFromLegacyProfile("light") : parsed;
    } else break;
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
