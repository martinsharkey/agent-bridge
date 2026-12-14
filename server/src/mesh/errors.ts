/**
 * The error type the mesh shows callers. Kept apart from protocol.ts so the light
 * modules the CLI and doctor load (client.ts, config.ts) pull in no network or
 * validation dependency.
 */
export type RpcCode = "forbidden" | "unknown_op" | "bad_request" | "busy" | "failed" | "timeout" | "closed";

/** An error the caller is allowed to see. Anything else a handler throws becomes a generic "failed". */
export class MeshError extends Error {
  constructor(public readonly code: RpcCode, message: string) {
    super(message);
    this.name = "MeshError";
  }
}
