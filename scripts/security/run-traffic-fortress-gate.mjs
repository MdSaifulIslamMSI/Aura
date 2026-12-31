import { spawnSync } from 'node:child_process';

const bunCommand = process.versions.bun
  ? process.execPath
  : (process.platform === 'win32' ? 'bun.exe' : 'bun');
const commands = [
  [bunCommand, ['run', 'security:traffic:matrix:strict']],
  [bunCommand, ['run', 'security:traffic:rate-limits:strict']],
  [bunCommand, ['run', 'security:traffic:proof:strict']],
  [bunCommand, ['run', 'security:maturity:strict']],
];

let failed = false;
for (const [command, args] of commands) {
  const printable = [command, ...args].join(' ');
  console.log(`[traffic-fortress-gate] running ${printable}`);
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.error) {
    failed = true;
    console.error(`[traffic-fortress-gate] spawn failed: ${result.error.message}`);
    break;
  }
  if (result.status !== 0) {
    failed = true;
    console.error(`[traffic-fortress-gate] failed: ${printable}`);
    break;
  }
}

if (failed) process.exit(1);
console.log('[traffic-fortress-gate] passed');
