// Native-queue stand-in for CLI acceptance tests only; never starts a model.
import fs from "node:fs";
import path from "node:path";
if (path.basename(process.argv[1] ?? "") === "queue") {
  fs.appendFileSync(process.env.TEST_CODEX_QUEUE_LOG, JSON.stringify({
    args: ["queue", ...process.argv.slice(2)], cwd: process.cwd(),
  }) + "\n");
  if (process.env.TEST_CODEX_QUEUE_MODE === "hang") await new Promise(() => { setInterval(() => {}, 1000); });
  if (process.env.TEST_CODEX_QUEUE_MODE === "fail") {
    console.error("synthetic queue failure");
    process.exit(1);
  }
  console.log("Queued synthetic message.");
  process.exit(0);
}
