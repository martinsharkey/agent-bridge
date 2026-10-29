#!/usr/bin/env node
/**
 * CLI for the session-memory MCP server.
 *
 * Usage:
 *   node vrag.mjs --workspace /path/to/workspace store <id> <filepath>
 *   node vrag.mjs --workspace /path/to/workspace query "<text>" [top_k]
 *   node vrag.mjs --workspace /path/to/workspace list
 *   node vrag.mjs --workspace /path/to/workspace delete <id>
 *
 * --workspace defaults to $CLAUDE_PROJECT_DIR, then cwd.
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, 'server.py');

// Parse --workspace flag before the subcommand
const rawArgs = process.argv.slice(2);
let workspace = process.env.CLAUDE_PROJECT_DIR || process.cwd();
let args = rawArgs;
const wsIdx = rawArgs.indexOf('--workspace');
if (wsIdx >= 0) {
  workspace = rawArgs[wsIdx + 1];
  args = [...rawArgs.slice(0, wsIdx), ...rawArgs.slice(wsIdx + 2)];
}

const [command, ...rest] = args;

function usage() {
  console.error(
    'Usage: node vrag.mjs [--workspace <dir>] store <id> <filepath> | query <text> [top_k] | list | delete <id>'
  );
  process.exit(2);
}

let tool;
let values;
if (command === 'store' && rest.length === 2) {
  tool = 'store';
  values = { id: rest[0], text: await readFile(rest[1], 'utf8'), agent: process.env.AGENT_BRIDGE_NAME || 'cli', metadata: { filepath: path.resolve(rest[1]) } };
} else if (command === 'query' && (rest.length === 1 || rest.length === 2)) {
  tool = 'query';
  values = { text: rest[0], top_k: rest[1] === undefined ? 5 : Number(rest[1]) };
  if (!Number.isInteger(values.top_k) || values.top_k < 1) usage();
} else if (command === 'list' && rest.length === 0) {
  tool = 'list';
  values = {};
} else if (command === 'delete' && rest.length === 1) {
  tool = 'delete';
  values = { id: rest[0] };
} else {
  usage();
}

const child = spawn('python3', [server, '--workspace', workspace], { stdio: ['pipe', 'pipe', 'inherit'] });
let output = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (part) => { output += part; });
child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
child.on('close', (code) => {
  if (code !== 0 && code !== null) {
    console.error(`session-memory server exited with status ${code}`);
    process.exitCode = code;
    return;
  }
  const lines = output.split(/\r?\n/).filter(Boolean);
  let response;
  try {
    response = lines.map((line) => JSON.parse(line)).find((message) => message.id === 2);
  } catch (error) {
    console.error(`Invalid MCP response: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  if (!response) {
    console.error(`No MCP tool result received. Output: ${output}`);
    process.exitCode = 1;
    return;
  }
  if (response.error) {
    console.error(JSON.stringify(response.error));
    process.exitCode = 1;
    return;
  }
  const content = response.result?.content?.find((item) => item.type === 'text')?.text;
  if (content !== undefined) {
    try {
      console.log(JSON.stringify(JSON.parse(content)));
    } catch {
      console.log(content);
    }
    return;
  }
  if (Object.hasOwn(response.result ?? {}, 'structuredContent')) {
    console.log(JSON.stringify(response.result.structuredContent.result));
    return;
  }
  console.error(JSON.stringify(response.result));
  process.exitCode = 1;
});

const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'session-memory-cli', version: '1.0.0' } } });
setTimeout(() => {
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: values } });
  child.stdin.end();
}, 100);
