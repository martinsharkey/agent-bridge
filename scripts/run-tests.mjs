// Runs every test/*.test.ts with tsx's test runner. Finds the files itself so it
// works the same under Windows' cmd (which does not expand wildcards) and macOS shells.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";

const files = readdirSync("test").filter((n) => n.endsWith(".test.ts")).sort().map((n) => `test/${n}`);
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const r = spawnSync(npx, ["--yes", "tsx", "--test", ...files], { stdio: "inherit", shell: process.platform === "win32" });
process.exit(r.status ?? 1);
