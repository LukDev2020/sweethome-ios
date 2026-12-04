/**
 * Regenerate traces/*.gpx from src/traces.ts (deterministic output).
 *   npm run traces            write the files
 *   npm run traces -- --check exit 1 if a committed file differs
 */
import * as fs from "fs";
import * as path from "path";
import { ROUTES, buildTrace, traceToGpx } from "../src/traces";
import { traceExpectations } from "../src/expected";

const dir = path.join(__dirname, "..", "traces");
const check = process.argv.includes("--check");
let drift = 0;
fs.mkdirSync(dir, { recursive: true });
for (const def of ROUTES) {
  const trace = buildTrace(def);
  const gpx = traceToGpx(trace);
  const file = path.join(dir, def.file);
  const e = traceExpectations(trace);
  const line = `${def.file.padEnd(42)} ${(e.lengthMeters / 1000).toFixed(2)} km  ${(e.durationSeconds / 60).toFixed(1)} min  max ${e.maxSpeed.toFixed(1)} m/s  server band ${e.mode}`;
  if (check) {
    const same = fs.existsSync(file) && fs.readFileSync(file, "utf8") === gpx;
    if (!same) drift++;
    console.log(`${same ? "ok   " : "DRIFT"} ${line}`);
  } else {
    fs.writeFileSync(file, gpx);
    console.log(`wrote ${line}`);
  }
}
if (drift) process.exit(1);
