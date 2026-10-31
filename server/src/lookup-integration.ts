/**
 * v0.6.6: `lookup_integration`, extracted from index.ts so it is unit-testable.
 *
 * The owner's "one copy per workspace" ruling (2026-10-30): the tool reads the
 * bundles that ship with the extension (the repo's integrations/ folder —
 * `npm run setup` copies it into extension/integrations/), never anything
 * under the home folder. The vendor must be one of the shipped slugs and the
 * version a plain `major.minor` (or `major.minor.patch`) string — no `..`, no
 * separators — so no path traversal is possible. Version selection uses a
 * semantic version sort, so 0.153 ranks above 0.99 (the review's finding:
 * a string sort ranked "0.99" above "0.153").
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface LookupResult {
  vendor: string;
  version: string;
  content: string;
}

/** The shipped vendor slugs (the folders under integrations/). */
export function shippedVendors(root: string): string[] {
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    return [];
  }
}

/** Semantic comparison of dotted version strings: 0.153 > 0.99 > 0.9. */
export function cmpSemver(a: string, b: string): number {
  const num = (v: string) => v.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const x = num(a);
  const y = num(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Read a vendor's integration README from the shipped root.
 * Throws on an unknown vendor, an invalid version, or a missing README.
 */
export function lookupIntegration(root: string, vendor: string, version?: string): LookupResult {
  const vendors = shippedVendors(root);
  if (!vendors.includes(vendor)) {
    throw new Error(`No integration found for vendor '${vendor}'. Available: ${vendors.join(", ") || "(none shipped)"}`);
  }
  const vendorDir = path.join(root, vendor);
  let versions: string[] = [];
  try {
    versions = fs.readdirSync(vendorDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    throw new Error(`No version folders found under integrations/${vendor}/`);
  }
  if (!versions.length) {
    throw new Error(`No version folders found under integrations/${vendor}/`);
  }
  // A version, when given, must be a plain dotted number: no traversal, no separators.
  let resolved = version;
  if (!resolved) {
    versions.sort(cmpSemver);
    resolved = versions[versions.length - 1];
  } else {
    if (!/^\d+(\.\d+)*$/.test(resolved)) {
      throw new Error(`Invalid version '${resolved}': expected major.minor (e.g. '3.83')`);
    }
    if (!versions.includes(resolved)) {
      throw new Error(`Integration doc not found: integrations/${vendor}/${resolved}/README.md. Check the integrations/ folder for available versions: ${versions.join(", ")}`);
    }
  }
  const readmePath = path.join(vendorDir, resolved, "README.md");
  if (!fs.existsSync(readmePath)) {
    throw new Error(`Integration doc not found: integrations/${vendor}/${resolved}/README.md. Check the integrations/ folder for available versions.`);
  }
  return { vendor, version: resolved, content: fs.readFileSync(readmePath, "utf8") };
}
