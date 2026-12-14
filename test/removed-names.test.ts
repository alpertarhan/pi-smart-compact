import { expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const removed = /Topic split|repairing summaries|SMART_COMPACT_ENGINE|blockEngineEnabled|runOldEngine|runEesvEngine|verification|Verification|verifyModel|verifySummary|verifyAndPatch|VerifiedRc|llmPatched|allowLlmPatch|repairSummaryDeterministically|shouldExplore|EXPLORER|\bexplore\b|qualityFloorUsed|deterministicPatchCount|qualityBasis|extractionCache|minChunkTokens|maxChunkTokens|MAX_EXPLORATION|ASSEMBLY_PROMPT|zeroCallEnabled|Previously tracked goal|\b_(?:prepared|windowed|recovered|tiered|extracted|synthesized|verified|stated)\b/;
const migrations = new Set(["packages/shared/src/utils/config-validate.ts", "packages/compact/test/config-loading.test.ts"]);

it("keeps the retired pipeline out of the extension, tests and tooling", () => {
  const hits: string[] = [];
  for (const dir of ["packages/compact", "packages/shared", "packages/session", "src", "test", "scripts", "bench"]) {
    const visit = (folder: string) => {
      for (const entry of readdirSync(path.join(root, folder), { withFileTypes: true })) {
        const file = path.posix.join(folder, entry.name);
        if (entry.isDirectory() && !["dist", "node_modules"].includes(entry.name)) visit(file);
        if (!entry.isFile() || !entry.name.endsWith(".ts") || file === "test/removed-names.test.ts") continue;
        const lines = readFileSync(path.join(root, file), "utf8").split("\n");
        lines.forEach((line, index) => {
          if (!removed.test(line)) return;
          if (migrations.has(file) && /^\s*\["(?:verificationModel|zeroCallEnabled|minChunkTokens|maxChunkTokens)",/.test(line)) return;
          if (file === "packages/shared/src/utils/config-validate.ts" && /^\s*(?:min|max)ChunkTokens: \{/.test(line)) return;
          hits.push(file + ":" + (index + 1));
        });
      }
    };
    visit(dir);
  }
  expect(hits).toEqual([]);
});
