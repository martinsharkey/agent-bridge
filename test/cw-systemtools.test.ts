// Creative-writing bundle, stage 1, part 3 (#79; spec §3.4, tests 10 and 10a):
// `install: "system"` registry entries are never installed by the bridge;
// doctor runs `<command> --version` through an injectable runner, compares
// with the pin's minVersion using the existing compareVersions, and reports
// OK at or above the floor, WARN below it or when the tool is missing (with
// the pin's source URL). systemToolVersion(stdout) takes the first
// major.minor[.patch] on the first line, or null when there is none.
//
// #79 lead review, fix 7: the pins are asserted at their EXACT spec values
// (pandoc 3.12 / GPL-2.0-or-later / https://github.com/jgm/pandoc; python3
// 3.9 / PSF-2.0 / https://www.python.org), the floor is tested exactly
// (3.12 → OK, 3.11.9 → WARN), and the opt-in is tested THROUGH runDoctor so
// that removing the wiring fails. No real pandoc or python3 is ever spawned.
import { fileURLToPath } from "node:url";
import { describe, it, after } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const integ = require(path.join(root, "extension", "integrations.js"));

const made: string[] = [];
function scratch(prefix: string): string {
  const dir = path.join(root, "tmp", `${prefix}-${process.pid}-${Date.now()}-${made.length}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  made.push(dir);
  return dir;
}
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const shipped = () => JSON.parse(fs.readFileSync(path.join(root, "registry", "tools.json"), "utf8")).tools;

describe("cw stage 1 part 3: system registry entries (spec tests 10, 10a)", () => {
  it("the registry pins the system tools at the exact spec values", () => {
    const tools = shipped();
    const pandoc = tools.find((x: any) => x.id === "pandoc");
    const python3 = tools.find((x: any) => x.id === "python3");
    assert.ok(pandoc, "no pandoc entry in registry/tools.json");
    assert.ok(python3, "no python3 entry in registry/tools.json");
    assert.strictEqual(pandoc.install, "system");
    assert.strictEqual(python3.install, "system");
    // Exact spec values (fix 7): a drift in any pin field fails this test.
    assert.strictEqual(pandoc.minVersion, "3.12");
    assert.strictEqual(pandoc.licence, "GPL-2.0-or-later");
    assert.strictEqual(pandoc.source, "https://github.com/jgm/pandoc");
    assert.strictEqual(python3.minVersion, "3.9");
    assert.strictEqual(python3.licence, "PSF-2.0");
    assert.strictEqual(python3.source, "https://www.python.org");
  });

  it("installWorkspaceTools never installs a system tool", async () => {
    const ws = scratch("cw10-ws");
    // The set of system-tool ids comes FROM THE REGISTRY, so this test stays
    // true when the registry changes and names no tool itself. The registry's
    // DEFAULT tools (#95) do install with no profile asking — backlog.md@<version>
    // is a legitimate attempt — so the assertion is that no attempt's spec
    // names a system tool, not that there are zero attempts.
    const systemIds = shipped().filter((t: any) => t.install === "system").map((t: any) => t.id);
    assert.ok(systemIds.length > 0, "no install:\"system\" entries in registry/tools.json: this test cannot prove anything");
    const wsTools = shipped().filter((t: any) => t.install !== "system").map((t: any) => t.id);
    const asksFor = systemIds.concat(wsTools);
    const attempts: string[] = [];
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ workspace_tools: asksFor }));
    const r = await integ.installWorkspaceTools(ws, {
      bundlesRoot: path.join(root, "integrations"),
      npmInstall: async (prefix: string, spec: string) => { attempts.push(spec); return null; },
    } as any);
    // An npm spec's package name: strip an optional @scope/ prefix, then @version.
    const nameOf = (spec: string) => spec.replace(/^@[^/@]+\//, "").split("@")[0];
    const system = attempts.filter((spec) => systemIds.includes(nameOf(spec)));
    assert.strictEqual(system.length, 0, `a system tool was npm-installed: ${system.join(", ")} (registry system ids: ${systemIds.join(", ")})`);
    const installedIds = r.tools.map((t: any) => t.id);
    const leaked = installedIds.filter((id: string) => systemIds.includes(id));
    assert.strictEqual(leaked.length, 0, `a system tool appears in the installed tools list: ${leaked.join(", ")} (registry system ids: ${systemIds.join(", ")})`);
  });

  it("systemToolVersion reads the first major.minor[.patch] on the first line, and null when there is none (test 10a)", async () => {
    const { systemToolVersion } = await import("../server/src/doctor.js");
    assert.strictEqual(systemToolVersion("pandoc 3.1.2\nsome output"), "3.1.2");
    assert.strictEqual(systemToolVersion("pandoc 3.12\nsome output"), "3.12");
    assert.strictEqual(systemToolVersion("Python 3.9.6\nmore lines"), "3.9.6");
    assert.strictEqual(systemToolVersion("no version here\npandoc 3.1.2 on a later line"), null);
    assert.strictEqual(systemToolVersion(""), null);
  });

  it("the floor is exact: pandoc 3.12 is OK and 3.11.9 is WARN, through the shipped pin", async () => {
    const doctor = await import("../server/src/doctor.js");
    const pandoc = shipped().find((t: any) => t.id === "pandoc");
    assert.ok(pandoc, "no pandoc pin");
    const pins = [pandoc];
    // Exactly at the floor (3.12): OK.
    const atFloor = doctor.checkSystemTools(pins, () => "pandoc 3.12");
    assert.strictEqual(atFloor.status, "OK", atFloor.detail);
    assert.match(atFloor.detail, /pandoc 3\.12/);
    // Just below the floor (3.11.9): WARN.
    const below = doctor.checkSystemTools(pins, () => "pandoc 3.11.9");
    assert.strictEqual(below.status, "WARN", below.detail);
    assert.match(below.detail, /below the pinned 3\.12/);
    assert.match(below.fix ?? "", /https:\/\/github\.com\/jgm\/pandoc/, "the WARN does not carry the exact source URL");
    // Missing: WARN with the source URL.
    const missing = doctor.checkSystemTools(pins, () => null);
    assert.strictEqual(missing.status, "WARN", missing.detail);
    assert.match(missing.fix ?? "", /https:\/\/github\.com\/jgm\/pandoc/, "the missing WARN does not carry the exact source URL");
    // python3 floor: 3.9.6 OK, 3.8 WARN.
    const py = [shipped().find((t: any) => t.id === "python3")];
    assert.strictEqual(doctor.checkSystemTools(py, () => "Python 3.9.6").status, "OK");
    const pyBelow = doctor.checkSystemTools(py, () => "Python 3.8.2");
    assert.strictEqual(pyBelow.status, "WARN", pyBelow.detail);
    assert.match(pyBelow.fix ?? "", /https:\/\/www\.python\.org/, "the python WARN does not carry the exact source URL");
  });

  it("runDoctor checks ONLY the system tools the workspace opted into, through the injected runner (no real binary)", async () => {
    const doctor = await import("../server/src/doctor.js");
    // runDoctor refuses a never-initialised workspace (#57: every mailbox
    // check needs the init marker), so the fixtures carry it the way
    // test/doctor.test.ts:34 does: .agent-bridge/init.json with hosts: [].
    const init = (ws: string) => {
      fs.mkdirSync(path.join(ws, ".agent-bridge"), { recursive: true });
      fs.writeFileSync(path.join(ws, ".agent-bridge", "init.json"), JSON.stringify({ hosts: [], via: "init", at: new Date().toISOString() }));
    };
    // A workspace with no profile: NO system-tool check at all (fix 11, spec
    // §3.4 — no OK "no system tools pinned" row), and the injected runner is
    // never called.
    const bare = scratch("cw10-bare");
    init(bare);
    let called = 0;
    const never = () => { called++; return "invented 9.9.9"; };
    const rBare = doctor.runDoctor(bare, { repo: root, workspaceFolders: [bare], runVersion: never });
    const sysBare = rBare.checks.find((c: any) => c.name === "system-tools");
    assert.strictEqual(sysBare, undefined, "a workspace with no system tools got a system-tools check anyway");
    assert.strictEqual(called, 0, "a workspace with no profile ran a --version command");
    // A workspace whose profile lists only pandoc: python3 is never run.
    const ws = scratch("cw10-opt");
    init(ws);
    fs.writeFileSync(path.join(ws, ".workspace-profile.json"), JSON.stringify({ workspace_tools: ["pandoc"] }));
    let sawPython = false;
    const runVersion = (command: string): string | null => {
      if (command === "python3") { sawPython = true; return "Python 3.9.6"; }
      return "pandoc 3.12";
    };
    const r = doctor.runDoctor(ws, { repo: root, workspaceFolders: [ws], runVersion });
    const sys = r.checks.find((c: any) => c.name === "system-tools");
    assert.ok(sys, "no system-tools check in runDoctor's report");
    assert.strictEqual(sys.status, "OK", sys.detail);
    assert.match(sys.detail, /pandoc 3\.12/);
    assert.ok(!sawPython, "python3 was checked although the workspace did not opt in");
    assert.ok(!/python3/.test(sys.detail), "python3 appears in the report although not opted in");
    // The same workspace at a version below the floor: WARN, still through
    // the injected runner.
    const rBelow = doctor.runDoctor(ws, { repo: root, workspaceFolders: [ws], runVersion: () => "pandoc 3.11.9" });
    const sysBelow = rBelow.checks.find((c: any) => c.name === "system-tools");
    assert.strictEqual(sysBelow.status, "WARN", sysBelow.detail);
    assert.match(sysBelow.fix ?? "", /https:\/\/github\.com\/jgm\/pandoc/);
  });

  it("a compareVersions throw is reported as an error, not as below the pin", async () => {
    const doctor = await import("../server/src/doctor.js");
    // A pin whose minVersion cannot be compared (not numeric): the check must
    // say "could not compare", never "below the pinned".
    const pin = { id: "invented-tool", command: "invented-tool", minVersion: "not-a-version", licence: "invented", source: "https://example.invalid/invented" };
    const r = doctor.checkSystemTools([pin], () => "invented-tool 1.2.3");
    assert.strictEqual(r.status, "WARN", r.detail);
    assert.match(r.detail, /could not compare/, `a comparator throw was reported as below the pin: ${r.detail}`);
    assert.ok(!/below the pinned/.test(r.detail), "a comparator throw masqueraded as 'below the pinned'");
  });

  it("source URLs are matched to warnings by exact id, not prefix", async () => {
    const doctor = await import("../server/src/doctor.js");
    // Two invented pins whose ids share a prefix; the LONGER id (tool-ab) is
    // the one that warns, the shorter (tool-a) is OK (fix 7: a startsWith
    // bug would leak the OK pin's source into the fix line and fail this).
    const warnPin = { id: "tool-ab", command: "cmd-ab", minVersion: "2.0", licence: "invented", source: "https://example.invalid/tool-ab" };
    const okPin = { id: "tool-a", command: "cmd-a", minVersion: "1.0", licence: "invented", source: "https://example.invalid/tool-a" };
    const r = doctor.checkSystemTools([okPin, warnPin], (command) => (command === "cmd-a" ? "tool-a 9.9.9" : "tool-ab 1.0"));
    assert.strictEqual(r.status, "WARN", r.detail);
    assert.match(r.fix ?? "", /https:\/\/example\.invalid\/tool-ab/, "the warning's own source URL is missing");
    assert.ok(!/tool-a\b/.test((r.fix ?? "").replace(/tool-ab/g, "")), "an un-warned pin's source leaked into the fix line");
  });
});
