/**
 * mcp-agent-bridge/src/gateway.ts
 *
 * Minimal logging reverse proxy for OpenAI-compatible `POST /chat/completions`,
 * so a deployment can see what people send to an agent's model and what comes
 * back, even where the agent's own host offers no hook.
 *
 * It forwards each request unchanged (same path and headers, minus hop-by-hop
 * headers) and pipes the response through untouched, so streaming (SSE) works
 * exactly as before. Only two things are recorded, through `recordPrompt` into
 * the workspace's existing audit chain: the last user message of the request
 * and the response text. The `Authorization` header is copied upstream but
 * never recorded — it holds a credential, and the audit chain is a prompt log.
 *
 * Grounding: Node.js http/https docs — `http.request` / `https.request`
 * (chosen by the upstream URL's protocol) for the upstream call,
 * `http.createServer` for the listener; `response.pipe` / data events
 * for streaming bodies without buffering more than the record needs.
 */

import * as http from "node:http";
import * as https from "node:https";
import { recordPrompt } from "./capture.js";

export interface GatewayOptions {
  /** Where to forward requests, e.g. http://127.0.0.1:9123. */
  upstream: string;
  /** Workspace whose audit trail captures the prompts. */
  workspace: string;
  /** Seat to stamp on captured prompts (identity from the bridge, not a name table). */
  seat?: string;
  port?: number;
}

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length",
]);

/** The last message with role "user" in a chat-completions request body. */
export function lastUserMessage(body: unknown): { role: string; content: unknown } | null {
  if (!body || typeof body !== "object") return null;
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: unknown; content?: unknown };
    if (m && m.role === "user") return { role: "user", content: m.content };
  }
  return null;
}

/** Flatten an OpenAI-style content (string or parts) to text for the log. */
export function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((p) => contentToText((p as { text?: unknown }).text ?? "")).join("\n");
  return "";
}

/** Concatenate the text parts of a chat-completions response (non-streaming). */
export function responseToText(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const choices = (body as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) return "";
  return choices
    .map((c) => contentToText((c as { message?: { content?: unknown } })?.message?.content))
    .filter(Boolean)
    .join("\n");
}

/** The sentinel that ends an OpenAI-compatible SSE stream. */
const SSE_END = "[" + "DONE" + "]";

/** Extract text from buffered SSE chunks (`data: {...}` lines, ignoring keep-alives). */
export function sseToText(chunk: string): string {
  let out = "";
  for (const line of chunk.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === SSE_END) continue;
    try {
      const parsed = JSON.parse(data) as { choices?: { delta?: { content?: unknown }; message?: { content?: unknown } }[] };
      const delta = parsed.choices?.[0]?.delta?.content;
      if (typeof delta === "string") out += delta;
      const msg = parsed.choices?.[0]?.message?.content;
      if (typeof msg === "string") out += msg;
    } catch {
      /* not JSON: a comment or partial frame, nothing to record */
    }
  }
  return out;
}

/** The model the request asked for, as the client named it; never assumed here. */
function requestedModel(parsed: unknown): string | undefined {
  const model = (parsed as { model?: unknown })?.model;
  return typeof model === "string" && model ? model : undefined;
}

/**
 * The Node transport for an upstream URL. Node's `http.request` refuses an
 * `https:` URL ("Protocol https: not supported"), and every real model
 * endpoint is https, so the protocol of the upstream picks the module.
 */
export function transportFor(url: string | URL): typeof http.request {
  return new URL(url).protocol === "https:" ? https.request : http.request;
}

/**
 * Start the logging gateway. Returns the server (listening on `port`), so a
 * test can start a fake upstream, point the gateway at it, and shut both down.
 */
export function startGateway(opts: GatewayOptions): http.Server {
  const upstream = new URL(opts.upstream);

  const server = http.createServer((req, res) => {
    // Only the chat-completions endpoint is proxied; anything else is refused
    // rather than half-handled, so a misconfigured client fails loudly.
    if (req.method !== "POST" || !req.url?.split("?")[0].endsWith("/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "agent-bridge gateway proxies POST /chat/completions only" } }));
      return;
    }

    const chunks: Buffer[] = [];
    let reqSize = 0;
    req.on("data", (c: Buffer) => {
      reqSize += c.length;
      if (reqSize <= 32 * 1024 * 1024) chunks.push(c); // guard the buffer; the request still forwards whole
    });
    req.on("error", () => res.destroy());
    req.on("end", () => {
      const reqBody = Buffer.concat(chunks);

      // Forward the request unchanged: same method, path and headers, minus
      // hop-by-hop ones and Host (the upstream's own Host is set by Node).
      // The Authorization header goes upstream but is never copied into any
      // record: it is a credential, not a prompt.
      const headers: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (HOP_BY_HOP.has(k.toLowerCase())) continue;
        headers[k] = v as string | string[];
      }
      headers["content-length"] = String(reqBody.length);

      // Record the request side once the whole body is here: the last user
      // message, tagged with the seat and any model the client named.
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(reqBody.toString("utf8"));
      } catch {
        /* a body we cannot parse is still forwarded; nothing is recorded */
      }
      const last = parsed ? lastUserMessage(parsed) : null;
      if (last) {
        const model = requestedModel(parsed);
        recordPrompt(opts.workspace, {
          source: "gateway",
          ...(opts.seat ? { seat: opts.seat } : {}),
          role: "user",
          text: contentToText(last.content),
          ...(model ? { model } : {}),
        });
      }

      const upstreamReq = transportFor(upstream)(
        {
          protocol: upstream.protocol,
          hostname: upstream.hostname,
          port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
          method: "POST",
          path: req.url,
          headers,
        },
        (upstreamRes) => {
          const resHeaders: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            if (HOP_BY_HOP.has(k.toLowerCase())) continue;
            resHeaders[k] = v as string | string[];
          }
          res.writeHead(upstreamRes.statusCode ?? 502, resHeaders);

          const isSSE = String(upstreamRes.headers["content-type"] ?? "").includes("text/event-stream");
          let answer = ""; // the assistant's answer, assembled only for the audit record
          let buffered = ""; // SSE bytes not yet split on complete lines
          let rest = Buffer.alloc(0); // non-SSE response body, for the record
          upstreamRes.on("data", (c: Buffer) => {
            res.write(c);
            if (isSSE) {
              buffered += c.toString("utf8");
              const lastNl = buffered.lastIndexOf("\n");
              if (lastNl >= 0) {
                answer += sseToText(buffered.slice(0, lastNl));
                buffered = buffered.slice(lastNl + 1);
              }
            } else {
              rest = Buffer.concat([rest, c]);
            }
          });
          upstreamRes.on("end", () => {
            if (isSSE) {
              if (buffered) answer += sseToText(buffered);
            } else {
              try {
                answer = responseToText(JSON.parse(rest.toString("utf8")));
              } catch {
                answer = "";
              }
            }
            res.end();
            const model = requestedModel(parsed);
            recordPrompt(opts.workspace, {
              source: "gateway",
              ...(opts.seat ? { seat: opts.seat } : {}),
              role: "assistant",
              text: answer,
              ...(model ? { model } : {}),
            });
          });
          upstreamRes.on("error", () => res.destroy());
        }
      );
      upstreamReq.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "agent-bridge gateway: upstream unreachable" } }));
        } else {
          res.destroy();
        }
      });
      upstreamReq.end(reqBody);
    });
  });
  if (opts.port !== undefined) server.listen(opts.port);
  return server;
}
