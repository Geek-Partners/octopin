// Puts the app that `npm run dist:mac` made into /Applications and opens it: npm run install:mac
// The new app replaces the running core by itself when it opens.
import { execFileSync } from 'node:child_process';
import { existsSync, renameSync, rmSync } from 'node:fs';

const built = 'release/mac-arm64/Octopin.app';
const place = '/Applications/Octopin.app';
const label = `gui/${process.getuid()}/partners.geek.octopin`;
const sh = (command, ...args) => execFileSync(command, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).toString();
const tries = (command, ...args) => {
  try {
    return sh(command, ...args);
  } catch {
    return '';
  }
};

if (!existsSync(built)) throw new Error('Build it first: npm run dist:mac');
// Copied beside the old one first, so a failed copy leaves the old one in place.
rmSync(`${place}.new`, { recursive: true, force: true });
sh('/usr/bin/ditto', built, `${place}.new`);

// The window is the program without arguments; the Node core is the same program with the core's path after it.
const windows = () => sh('/bin/ps', '-axo', 'pid=,command=').split('\n')
  .filter((line) => line.endsWith('/Octopin.app/Contents/MacOS/Octopin')).map((line) => parseInt(line, 10));
for (const pid of windows()) process.kill(pid, 'SIGTERM');
for (let i = 0; i < 40 && windows().length > 0; i++) await new Promise((done) => setTimeout(done, 250));
if (windows().length > 0) throw new Error('Octopin is still open. Quit it and try again.');
// The core is stopped, since its files change.
tries('/bin/launchctl', 'bootout', label);
for (let i = 0; i < 40 && tries('/bin/launchctl', 'print', label); i++) await new Promise((done) => setTimeout(done, 250));

rmSync(place, { recursive: true, force: true });
renameSync(`${place}.new`, place);
sh('/usr/bin/open', '-a', place);
console.log(`Octopin is in ${place} and open.`);
