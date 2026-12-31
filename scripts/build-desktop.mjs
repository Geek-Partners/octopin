// Bundles the desktop app into dist/desktop. Electron loads CommonJS here: a sandboxed preload cannot be a module.
import { build } from 'esbuild';

const common = {
  bundle: true, platform: 'node', format: 'cjs', target: 'node24',
  external: ['electron'], outExtension: { '.js': '.cjs' }, logLevel: 'info',
};
await build({ ...common, entryPoints: ['src/desktop/main.ts', 'src/desktop/preload.ts'], outdir: 'dist/desktop' });
