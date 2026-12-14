/**
 * server/src/mesh/gateway-main.ts
 *
 * The entry `agent-bridge mesh start --detach` runs in the background:
 *   node gateway-main.js --workspace <dir>
 * A failure to start is written to the gateway log (nobody is watching stderr).
 */
import * as path from "node:path";
import { fileLogger, runGateway } from "./gateway.js";

const i = process.argv.indexOf("--workspace");
const ws = i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : "";
if (!ws) {
  process.stderr.write("usage: gateway-main --workspace <dir>\n");
  process.exit(64);
}
runGateway(ws).then(
  () => process.exit(0),
  (e: unknown) => {
    fileLogger(ws, true)("error", "gateway.start_failed", { error: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  },
);
