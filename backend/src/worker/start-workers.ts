import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHealthServer } from '../health.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const workers = [
  { name: 'ENGINE', script: path.join(__dirname, 'worker.js') },
  { name: 'DB_WORKER', script: path.join(__dirname, 'db-worker.js') },
  { name: 'PAPER', script: path.join(__dirname, 'paper-execution.js') },
];

const children: ChildProcess[] = [];
let shuttingDown = false;

function stopChildren(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;

  for (const child of children) {
    if (!child.killed && child.exitCode === null) {
      child.kill(signal);
    }
  }
}

for (const worker of workers) {
  const child = spawn(process.execPath, [worker.script], {
    stdio: 'inherit',
    env: { ...process.env, CEX_HEALTH_SERVER: '0' },
  });

  children.push(child);

  child.on('exit', (code, signal) => {
    if (shuttingDown) {
      const allExited = children.every(
        (item) => item.exitCode !== null || item.signalCode !== null,
      );
      if (allExited) {
        process.exit(code ?? 0);
      }
      return;
    }

    console.error(
      `[WORKERS] ${worker.name} exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
    );
    stopChildren('SIGTERM');
    process.exit(code && code !== 0 ? code : 1);
  });
}

startHealthServer();

process.on('SIGTERM', () => stopChildren('SIGTERM'));
process.on('SIGINT', () => stopChildren('SIGINT'));
