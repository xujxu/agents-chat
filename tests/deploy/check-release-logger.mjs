// Usage: node check-release-logger.mjs <release dir>
// Starts the same pino worker + pino-roll file transport the app uses, loaded only from the
// release's node_modules, and fails unless a log line reaches the file. Catches transport
// dependencies that Next.js file tracing leaves out of the standalone bundle.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const release = path.resolve(process.argv[2] ?? '.');
const req = createRequire(path.join(release, 'server.js'));
const pino = req('pino');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-logger-'));
let error = '';

const transport = pino.transport({
  targets: [
    { target: req.resolve('pino-roll'), options: { file: path.join(dir, 'app.log'), mkdir: true, size: '10m' } },
    { target: req.resolve('pino/file'), options: { destination: path.join(dir, 'mirror.log') } },
  ],
});
transport.on('error', (err) => { error ||= err?.message ?? String(err); });
pino(transport).info('release logger probe');
transport.end();

// The worker never emits 'close' here; pino flushes it in its own (earlier) exit handler.
process.on('exit', () => {
  const written = fs.readdirSync(dir).filter((f) => f.startsWith('app'))
    .some((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('release logger probe'));
  fs.rmSync(dir, { recursive: true, force: true });
  if (written && !error) {
    console.log('release logger OK');
  } else {
    console.error(`release logger check failed: ${error || 'no pino-roll log file was written'}`);
    process.exitCode = 1;
  }
});
