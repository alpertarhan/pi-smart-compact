import { buildPrivacySafeTelemetry, formatPrivacySafeTelemetry } from "../packages/compact/src/domain/telemetry.ts";
import { readMetricsLog } from "../packages/compact/src/utils/cache.ts";

const report = buildPrivacySafeTelemetry(readMetricsLog(10_000));
console.log(process.argv.includes("--json")
  ? JSON.stringify(report, null, 2)
  : formatPrivacySafeTelemetry(report));
