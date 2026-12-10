import { isRecord } from "../../../shared/src/utils/type-guards.ts";

/**
 * Whether Pi asks Anthropic to drop thinking blocks whose prefix changed, as seen
 * in the outgoing requests. Signed thinking is bound to the history before it, so
 * an edit there used to mean a rejected request; with drop_block the API drops the
 * block instead. Pi sends it for some models and thinking levels only, so the last
 * request seen for each pair decides (#350).
 */
const dropped = new Set<string>();

export type ReaderModel = { provider: string; id: string; api: string };

function keyOf(model: ReaderModel | undefined, thinkingLevel: string | undefined): string | undefined {
 return model ? model.provider + "/" + model.id + "@" + (thinkingLevel ?? "") : undefined;
}

/** Record what one outgoing request carries; another binding for the same pair replaces it. */
export function observeThinkingBinding(payload: unknown, ctx: { model?: ReaderModel; thinkingLevel?: string }): void {
 const key = keyOf(ctx.model, ctx.thinkingLevel);
 if (!key || ctx.model?.api !== "anthropic-messages") return;
 const binding = isRecord(payload) && isRecord(payload.thinking) && isRecord(payload.thinking.block_binding)
  ? payload.thinking.block_binding.prefix_mismatch_behavior
  : undefined;
 if (binding === "drop_block") dropped.add(key);
 else dropped.delete(key);
}

/** True when the last request for this model and thinking level carried drop_block. */
export function dropsChangedThinking(model: ReaderModel | undefined, thinkingLevel: string | undefined): boolean {
 const key = keyOf(model, thinkingLevel);
 return Boolean(key && model?.api === "anthropic-messages" && dropped.has(key));
}

export function resetThinkingBindingForTests(): void {
 dropped.clear();
}
