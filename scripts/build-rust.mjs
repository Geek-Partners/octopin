// Builds the Rust core, and checks first that what it takes from the TypeScript core is current.
//   node scripts/build-rust.mjs          rust/target/release/octopin-core
//   node scripts/build-rust.mjs --check  the same, then its own checks, and the tests and the comparison with the Node core
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const PATH = [process.env.PATH, join(homedir(), '.cargo/bin')].join(delimiter);
const run = (command, args, env = {}) => execFileSync(command, args, { stdio: 'inherit', env: { ...process.env, PATH, ...env } });
const manifest = ['--manifest-path', 'rust/Cargo.toml'];

try {
  execFileSync('cargo', ['--version'], { stdio: 'ignore', env: { ...process.env, PATH } });
} catch {
  throw new Error('The Rust core needs Rust 1.90 or newer: https://rustup.rs');
}
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const own = /^version = "(.+)"$/m.exec(readFileSync('rust/Cargo.toml', 'utf8'))[1];
if (own !== version) throw new Error(`rust/Cargo.toml says version ${own}, and package.json says ${version}. Make them the same.`);
run(process.execPath, ['scripts/gen-rust.mjs', '--check']);
run('cargo', ['build', '--release', '--locked', '-j', '6', ...manifest]);

if (process.argv.includes('--check')) {
  run('cargo', ['fmt', '--check', ...manifest]);
  run('cargo', ['clippy', '--all-targets', '--locked', '-j', '6', ...manifest, '--', '-D', 'warnings']);
  run('cargo', ['test', '--locked', '-j', '6', ...manifest]);
  run('npx', ['vitest', 'run', '--root', '.', 'test/core'], { OCTOPIN_CORE_BIN: 'rust/target/release/octopin-core' });
  if (!existsSync('dist/ui')) run('npm', ['run', 'build:ui']);
  run('npm', ['run', 'build:core']);
  run(process.execPath, ['scripts/compare-cores.mjs', '--shots', '60']);
}
