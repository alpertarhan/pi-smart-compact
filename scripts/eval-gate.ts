import { statSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const suites = [
  "./packages/compact/test/block-regressions.test.ts",
  "./test/removed-names.test.ts",
  "./packages/compact/test/damage.test.ts",
  "./packages/compact/test/damage-window.test.ts",
  "./packages/compact/test/dashboard-insights.test.ts",
  "./packages/compact/test/metrics.test.ts",
  "./packages/compact/test/pipeline-cancellation.test.ts",
  "./packages/compact/test/engine-runtime-shape.test.ts",
  "./packages/compact/test/block-synthetic.test.ts",
  "./packages/compact/test/continuity-context.test.ts",
  "./packages/compact/test/block-engine.test.ts",
  "./packages/compact/test/block-ops.test.ts",
  "./packages/compact/test/block-render.test.ts",
  "./packages/compact/test/block-reducer.test.ts",
  "./packages/compact/test/block-scan.test.ts",
  "./test/context-tools.test.ts",
  "./packages/compact/test/compaction-commit-store.test.ts",
  "./packages/compact/test/mode-policy.test.ts",
  "./packages/compact/test/provider-evaluation.test.ts",
  "./packages/compact/test/provider-routing.test.ts",
  "./test/resolve-models.test.ts",
  "./packages/compact/test/services.test.ts",
  "./packages/compact/test/pending-slot.test.ts",
  "./packages/compact/test/session-run-lock.test.ts",
  "./packages/compact/test/pin-carry.test.ts",
  "./packages/compact/test/native-continuity-bridge.test.ts",
  "./packages/compact/test/state.test.ts",
  "./packages/compact/test/stage-machine.test.ts",
  "./packages/compact/test/summary-parse.test.ts",
  "./packages/compact/test/telemetry.test.ts",
  "./packages/compact/test/pinned.test.ts",
  "./packages/compact/test/tool-semantics.test.ts",
  "./packages/compact/test/window-boundary.test.ts",
];

for (const suite of suites) {
  if (!statSync(resolve(root, suite), { throwIfNoEntry: false })?.isFile()) {
    console.error("eval-gate: missing suite " + suite);
    process.exit(1);
  }
}

const child = Bun.spawn(["bun", "test", ...suites], {
  cwd: root,
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
const exitCode = await child.exited;
if (exitCode !== 0) process.exit(exitCode);
console.log("Block adversarial release gate passed (" + suites.length + " suites)");
