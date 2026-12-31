// Bundles the core into dist/core/main.js. Only playwright-core stays outside: it finds its own files at run time.
import { build } from 'esbuild';
import { copyFile, rm, writeFile } from 'node:fs/promises';

await rm('dist/core', { recursive: true, force: true });
await build({
  entryPoints: ['src/core/main.ts'],
  outfile: 'dist/core/main.js',
  bundle: true, platform: 'node', format: 'esm', target: 'node24',
  external: ['playwright-core'],
  // Some bundled packages still call require().
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'info',
});
await copyFile('node_modules/@tailwindcss/browser/dist/index.global.js', 'dist/core/tailwind.js');
// Inside the Mac app the repo's package.json is not above it, so it says by itself that it is a module.
await writeFile('dist/core/package.json', '{"type":"module"}\n');
