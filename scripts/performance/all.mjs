import { runCommand } from './command.mjs';

const commands = [
  ['bun', ['run', 'perf:smoke']],
  ['bun', ['run', 'perf:load']],
  ['bun', ['run', 'perf:lighthouse']],
  ['bun', ['run', 'perf:budget']],
];

for (const [command, args] of commands) {
  const result = runCommand(command, args, { stdio: 'inherit', env: process.env });
  if (result.error) {
    console.error(result.error.message);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}
