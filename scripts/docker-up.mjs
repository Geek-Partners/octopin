// Starts Octopin from a terminal: npm run docker:up
// The container's settings live in src/desktop/container.ts, shared with the desktop app.
import { bringUp } from '../src/desktop/container.ts';
import { busyPort, dockerAt, findBinary, health, sleep, thisHost } from '../src/desktop/host.ts';

const binary = findBinary('docker');
const host = thisHost();
const result = binary
  ? await bringUp({
      docker: dockerAt(binary), host, health, busyPort, sleep,
      onStarting: () => console.log('Starting Octopin...'),
    })
  : { kind: 'docker-missing' };

const messages = {
  ready: () => `Octopin is running: http://localhost:4860\nYour projects are in: ${host.library}`,
  'docker-missing': () => 'Docker is not installed. See README.md for what to install.',
  'docker-not-running': () => 'Docker is not running. Start it (with Colima: colima start) and try again.',
  'docker-denied': () => 'Your user may not use Docker. Run: sudo usermod -aG docker $USER, then log out and in again.',
  'image-missing': () => 'Build the image first: npm run docker:build',
  'port-taken': () => `Another program is using port ${result.port}. Close it and try again.`,
  'start-failed': () => `Octopin did not start. The last lines of its log:\n\n${result.log}`,
};
const ready = result.kind === 'ready';
console[ready ? 'log' : 'error'](messages[result.kind]());
// Not process.exit(): that can cut off the message. Nothing is left open, so Node ends by itself.
process.exitCode = ready ? 0 : 1;
