const suites = [
  "test/block-regressions.test.ts",
  "test/removed-names.test.ts",
  "test/damage.test.ts",
  "test/dashboard-insights.test.ts",
  "test/pipeline-cancellation.test.ts",
  "test/engine-runtime-shape.test.ts",
  "test/block-synthetic.test.ts",
  "test/continuity-context.test.ts",
  "test/block-engine.test.ts",
  "test/block-ops.test.ts",
  "test/block-render.test.ts",
  "test/block-reducer.test.ts",
  "test/block-scan.test.ts",
  "test/context-tools.test.ts",
  "test/compaction-commit-store.test.ts",
  "test/mode-policy.test.ts",
  "test/provider-evaluation.test.ts",
  "test/provider-routing.test.ts",
  "test/resolve-models.test.ts",
  "test/services.test.ts",
  "test/pending-slot.test.ts",
  "test/session-run-lock.test.ts",
  "test/pin-carry.test.ts",
  "test/native-continuity-bridge.test.ts",
  "test/state.test.ts",
  "test/stage-machine.test.ts",
  "test/summary-parse.test.ts",
  "test/telemetry.test.ts",
  "test/pinned.test.ts",
  "test/tool-semantics.test.ts",
  "test/window-boundary.test.ts",
];

const child = Bun.spawn(["bun", "test", ...suites], {
  cwd: import.meta.dir + "/..",
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
const exitCode = await child.exited;
if (exitCode !== 0) process.exit(exitCode);
console.log("Block adversarial release gate passed (" + suites.length + " suites)");
