/**
 * Step 4: apply the admission gate and record context-pressure tier
 * (`RecoveredRc` → `TieredRc | null`; `null` for tier="none").
 *
 * "light" / "full" is a telemetry and UI pressure label only; the mode
 * controls downstream strategy. `ActiveTier` proves an admitted run is never "none".
 */

import { notifyUser } from "../../../packages/shared/src/utils/issues.ts";
import type { RecoveredRc, TieredRc, ActiveTier } from "../run-context.ts";
import { advance } from "../run-context.ts";
import { MIN_TOKEN_THRESHOLD } from "../../../packages/shared/src/constants.ts";
import {
 computeToolCharPercentage,
 selectCompactionTier,
} from "../../utils/helpers.ts";
import { effectiveContextWindow, safeContextPercent } from "../../../packages/shared/src/utils/tokens.ts";

export function selectTier(rc: RecoveredRc): TieredRc | null {
 const toolPercent = computeToolCharPercentage(rc.msgs);
 const tier: ActiveTier | "none" = rc.flags.overflowRecovery
  ? "full"
  : rc.flags.force
   ? rc.contextPercent >= 80
    ? "full"
    : "light"
   // Admission gate uses the maxContextTokens-capped window; the light/full
   // label stays on the real window (rc.contextPercent).
   : safeContextPercent(rc.totalTokens, effectiveContextWindow(rc.ctx.model, rc.config)) < rc.config.minContextPercent
    ? "none"
    : selectCompactionTier(rc.contextPercent, rc.totalTokens, MIN_TOKEN_THRESHOLD, 0);

 if (tier === "none") {
  if (!rc.flags.autoTriggered) {
   notifyUser(rc.ctx,
    "Context OK (" +
    Math.round(rc.contextPercent) +
    "%). Nothing to compact yet.",
    "info",
   );
  }
  return null;
 }

 rc.toolPercent = toolPercent;
 Object.assign(rc, { tier });
 return advance<RecoveredRc, TieredRc>(rc, "_tiered");
}
