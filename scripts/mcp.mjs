// Starts the MCP server (scripts/mcp.ts) on any Node.js from 20. Node.js before 22.18 can't run
// TypeScript, and an MCP client starts whichever `node` comes first on its PATH: so the server is
// bundled into plain JavaScript first (esbuild, in a fraction of a second) and run from there.

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const repo = join(import.meta.dirname, '..');
const out = join(repo, 'node_modules/.cache/localframe-mcp/index.mjs');
await build({
  entryPoints: [join(repo, 'scripts/mcp.ts')],
  outfile: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  external: ['playwright-core'],
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: 'error',
});
process.env.LOCALFRAME_REPO = repo;
await import(pathToFileURL(out).href);
