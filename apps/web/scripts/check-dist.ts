/**
 * Checks the build output before a deploy (security step 5): nothing private or debug-only in dist/, and with
 * --production, a real Turnstile site key instead of Cloudflare's test key (set VITE_TURNSTILE_SITE_KEY for the build).
 *
 *   pnpm --filter @alfred/web build && pnpm --filter @alfred/web check-dist [--production]
 */
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";

const { values: cli } = parseArgs({ options: { production: { type: "boolean", default: false }, dir: { type: "string", default: "dist" } } });
const TEST_SITE_KEY = "1x00000000000000000000AA";
const FORBIDDEN: [RegExp, string][] = [
  [/\.map$/, "source map"],
  [/(^|\/)\.env/, "env file"],
  [/(^|\/)\.dev\.vars/, "local secrets file"],
  [/(^|\/)\.wrangler\//, "Wrangler state"],
  [/(^|\/)\.cache\//, "local cache"],
];

async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)])))).flat();
}

const problems: string[] = [];
const all = await files(cli.dir!);
for (const file of all) {
  const path = relative(cli.dir!, file);
  for (const [pattern, what] of FORBIDDEN) if (pattern.test(path)) problems.push(`${what}: ${path}`);
}
if (cli.production) {
  for (const file of all.filter((f) => f.endsWith(".js"))) {
    if ((await readFile(file, "utf8")).includes(TEST_SITE_KEY)) problems.push(`Turnstile test site key in ${relative(cli.dir!, file)}: build with VITE_TURNSTILE_SITE_KEY set`);
  }
}
if (!all.some((f) => f.endsWith("_headers"))) problems.push("_headers missing: security headers would not be served");

console.log(problems.length ? `check-dist failed:\n- ${problems.join("\n- ")}` : `check-dist: ${all.length} files, nothing private${cli.production ? ", real Turnstile key" : ""}.`);
process.exit(problems.length ? 1 : 0);
