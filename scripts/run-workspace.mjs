import fs from 'node:fs';
import { spawn } from 'node:child_process';

// Resolve exact disk casing on Windows so pnpm never fails to exclude the root
// package or spawns duplicate recursive dev processes when cwd is lowercase `backend`.
const canonicalCwd = fs.realpathSync.native(process.cwd());
const args = process.argv.slice(2);

const child = spawn('pnpm', args, {
  cwd: canonicalCwd,
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: process.env,
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
