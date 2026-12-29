// Forces appendFileSync to fail for one file. chmod cannot do this for root
// (containers), so the failure is injected instead. Returns the undo.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

export function failAppends(target: string): () => void {
  const real = fs.appendFileSync;
  fs.appendFileSync = ((file: any, ...rest: any[]) => {
    if (file === target) throw Object.assign(new Error(`EACCES: permission denied, open '${target}'`), { code: "EACCES" });
    return (real as any)(file, ...rest);
  }) as typeof fs.appendFileSync;
  syncBuiltinESMExports();
  return () => { fs.appendFileSync = real; syncBuiltinESMExports(); };
}
