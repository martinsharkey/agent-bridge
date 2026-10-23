#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const server = path.join(here, 'server.py');
const [command, ...args] = process.argv.slice(2);

function usage() {
  console.error('Usage: node vrag.mjs store <id> <filepath> | query <text> [top_k] | list | delete <id>');
  process.exit(2);
}

let tool;
let values;
if (command === 'store' && args.length === 2) {
  tool = 'store';
  values = { id: args[0], text: await readFile(args[1], 'utf8'), metadata: { filepath: path.resolve(args[1]) } };
} else if (command === 'query' && (args.length === 1 || args.length === 2)) {
  tool = 'query';
  values = { text: args[0], top_k: args[1] === undefined ? 5 : Number(args[1]) };
  if (!Number.isInteger(values.top_k) || values.top_k < 1) usage();
} else if (command === 'list' && args.length === 0) {
  tool = 'list';
  values = {};
} else if (command === 'delete' && args.length === 1) {
  tool = 'delete';
  values = { id: args[0] };
} else {
  usage();
}

const child = spawn('python3', [server], { stdio: ['pipe', 'pipe', 'inherit'] });
let output = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (part) => { output += part; });
child.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
child.on('close', (code) => {
  if (code !== 0 && code !== null) {
    console.error(`vRAG server exited with status ${code}`);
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
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'vrag-cli', version: '1.0.0' } } });
setTimeout(() => {
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: values } });
  child.stdin.end();
}, 100);
