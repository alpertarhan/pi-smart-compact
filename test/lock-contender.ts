// Child of the session-run-lock contention test: waits for a shared instant, tries one acquire, prints the result.
import { createSessionRunLock } from "../packages/shared/src/app/session-run-lock.ts";

const [leaseDir, sessionId, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt)) { /* spin so every contender hits acquire together */ }
const lock = createSessionRunLock(2, { leaseDir, staleMs: 60_000 });
const ok = lock.acquire(sessionId!);
if (ok) await new Promise((resolve) => setTimeout(resolve, 100));
console.log(ok ? "acquired" : "busy");
if (ok) lock.release(sessionId!);
