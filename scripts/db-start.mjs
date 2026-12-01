// Starts the local PostgreSQL 17 server in this terminal (Ctrl+C to stop).
// Runs postgres.exe directly (no cmd.exe), so paths with spaces work.
// Override the paths with PG_BIN / PG_DATA if your install is elsewhere.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const bin = process.env.PG_BIN || 'C:\\Program Files\\PostgreSQL\\17\\bin';
const data = process.env.PG_DATA || 'C:\\Program Files\\PostgreSQL\\17\\data';
const exe = path.join(bin, 'postgres.exe');

if (!existsSync(exe)) {
  console.error(`[db:start] postgres.exe not found at: ${exe}`);
  process.exit(1);
}
if (!existsSync(data)) {
  console.error(`[db:start] Data directory not found: ${data}`);
  process.exit(1);
}

// Extra arguments are passed through (e.g. `npm run db:start -- --version`).
const child = spawn(exe, ['-D', data, ...process.argv.slice(2)], { stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 0));
child.on('error', (err) => {
  console.error(`[db:start] Failed to start PostgreSQL: ${err.message}`);
  process.exit(1);
});
