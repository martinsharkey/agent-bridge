import fs from "node:fs";

const stateFile = process.env.AB_FAKE_CODEX_STATE;
if (!stateFile) throw new Error("AB_FAKE_CODEX_STATE is required");

function readState() {
  try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return {}; }
}

function writeState(state) {
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n");
}

const args = process.argv.slice(2);
const state = readState();
if (args[0] !== "mcp") throw new Error("expected mcp command");

if (args[1] === "get") {
  const entry = state[args[2]];
  if (!entry) {
    process.stderr.write("Error: No MCP server named '" + args[2] + "' found.\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(entry));
} else if (args[1] === "remove") {
  delete state[args[2]];
  writeState(state);
  process.stdout.write("Removed MCP server.\n");
} else if (args[1] === "add") {
  const separator = args.indexOf("--");
  if (separator < 0) throw new Error("missing command separator");
  const env = {};
  for (let i = 3; i < separator; i++) {
    if (args[i] === "--env") {
      const [key, ...value] = args[++i].split("=");
      env[key] = value.join("=");
    }
  }
  state[args[2]] = {
    name: args[2],
    enabled: true,
    transport: { type: "stdio", command: args[separator + 1], args: args.slice(separator + 2), env },
  };
  writeState(state);
  process.stdout.write("Added MCP server.\n");
} else {
  throw new Error("unsupported mcp command: " + args[1]);
}
