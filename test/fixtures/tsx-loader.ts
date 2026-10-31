// The node flags that load tsx in a spawned TypeScript child (#63). The runner
// (`npx tsx --test`) starts each test file with tsx's preflight and loader as
// absolute paths in execArgv, wherever npx installed tsx; a bare `--import tsx`
// in the child resolves only if a parent folder of the clone holds a tsx
// install, so a clean clone fails. Reuse the parent's paths, and fall back to
// the bare form only when there are none (a plain `node --import tsx` run).
const TSX_PATH = /[\\/]tsx[\\/]dist[\\/]/;

export function tsxLoaderArgs(execArgv: readonly string[] = process.execArgv): string[] {
  const out: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const a = execArgv[i];
    if ((a === "--import" || a === "--require") && TSX_PATH.test(execArgv[i + 1] ?? "")) out.push(a, execArgv[++i]);
    else if (/^--(import|require)=/.test(a) && TSX_PATH.test(a)) out.push(a);
  }
  return out.length ? out : ["--import", "tsx"];
}
