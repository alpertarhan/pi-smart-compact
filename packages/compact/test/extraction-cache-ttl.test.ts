import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { sweepLegacyExtractionCaches } from "../src/utils/cache.ts";
import { smartCompactCacheDir } from "../../shared/src/infra/paths.ts";
import { EXTRACTION_CACHE_PREFIX, SEVEN_DAYS_MS } from "../../shared/src/constants.ts";

// Earlier builds wrote a per-session extraction cache; nothing reads it now.
describe("legacy extraction cache sweep", () => {
  it("removes old cache files and orphaned temp files and leaves other files alone", () => {
    const dir = path.dirname(smartCompactCacheDir());
    fs.mkdirSync(dir, { recursive: true });
    const stamp = Date.now();
    const cache = path.join(dir, EXTRACTION_CACHE_PREFIX + "sweep-" + stamp + ".json");
    const temp = cache + ".tmp.1.ab";
    const other = path.join(dir, "sweep-keep-" + stamp + ".json");
    const fresh = path.join(dir, EXTRACTION_CACHE_PREFIX + "recent-" + stamp + ".json");
    const old = new Date(stamp - SEVEN_DAYS_MS - 1000);
    for (const file of [cache, temp, other]) {
      fs.writeFileSync(file, "{}");
      fs.utimesSync(file, old, old);
    }
    fs.writeFileSync(fresh, "{}");
    fs.writeFileSync(fresh + ".tmp.2.ab", "{}");
    try {
      expect(sweepLegacyExtractionCaches()).toBeGreaterThanOrEqual(2);
      expect(fs.existsSync(cache)).toBe(false);
      expect(fs.existsSync(temp)).toBe(false);
      expect(fs.existsSync(other)).toBe(true);
      expect(fs.existsSync(fresh)).toBe(true);
      expect(fs.existsSync(fresh + ".tmp.2.ab")).toBe(true);
    } finally {
      for (const file of [cache, temp, other, fresh, fresh + ".tmp.2.ab"]) fs.rmSync(file, { force: true });
    }
  });
});
