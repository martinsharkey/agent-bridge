// The shared hash-chain helper (v0.7.0 stage 1, Task 1, issue #31): the lock,
// canonical JSON and entry hashing moved VERBATIM from server/src/mailbox.ts
// (the audit trail's own implementation, mailbox.ts:773-834) so the journal and
// the audit trail share one concurrency and tamper-evidence model. This is a
// move, not a rewrite: mailbox.ts re-imports from here.
//
// Grounding:
// - Node crypto sha256: corpora/vendor/nodejs/crypto.md (createHash("sha256")).
// - Node fs openSync 'wx' flag (exclusive create, the lock): corpora/vendor/
//   nodejs/fs.md (fs.openSync(path, "wx") fails with EEXIST if present).
// - Atomics.wait for a brief sleep on the main thread without a timer storm:
//   corpora/vendor/nodejs/atomics.md (Atomics.wait on a SharedArrayBuffer).
import * as fs from "node:fs";
import * as crypto from "node:crypto";
/** JSON with keys sorted at every level, so a hash does not depend on key order. */
export function canonical(value) {
    if (Array.isArray(value))
        return `[${value.map(canonical).join(",")}]`;
    if (value && typeof value === "object") {
        return `{${Object.keys(value)
            .sort()
            .filter((k) => value[k] !== undefined)
            .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
            .join(",")}}`;
    }
    return JSON.stringify(value);
}
/** sha256 of an entry's canonical JSON (the entry without its own `hash`). */
export function entryHash(entry) {
    return crypto.createHash("sha256").update(canonical(entry)).digest("hex");
}
/** The last complete line of a jsonl file, read from the file's end; null if none. */
export function lastJsonlEntry(file) {
    try {
        const size = fs.statSync(file).size;
        if (size === 0)
            return null;
        const length = Math.min(size, 1024 * 1024);
        const buf = Buffer.alloc(length);
        const fd = fs.openSync(file, "r");
        try {
            fs.readSync(fd, buf, 0, length, size - length);
        }
        finally {
            fs.closeSync(fd);
        }
        const lines = buf.toString("utf8").trimEnd().split("\n");
        return JSON.parse(lines[lines.length - 1]);
    }
    catch {
        return null;
    }
}
/**
 * Run fn holding an exclusive lock file. A lock older than 10 s is presumed
 * abandoned by a crashed writer and broken (mailbox.ts:751-753's model).
 */
export function withLock(lock, fn) {
    const deadline = Date.now() + 5000;
    for (;;) {
        try {
            fs.closeSync(fs.openSync(lock, "wx"));
            break;
        }
        catch {
            try {
                if (Date.now() - fs.statSync(lock).mtimeMs > 10000)
                    fs.unlinkSync(lock);
            }
            catch {
                /* released meanwhile */
            }
            if (Date.now() > deadline)
                throw new Error(`lock ${lock} is held`);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
    }
    try {
        return fn();
    }
    finally {
        try {
            fs.unlinkSync(lock);
        }
        catch {
            /* already gone */
        }
    }
}
