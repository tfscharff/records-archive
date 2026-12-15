// npm run build:service    Runs `sam build` so that it finds this repo's own esbuild.
//
// The template builds the service with esbuild, and `sam build` looks for esbuild on the PATH.
// esbuild is a dev dependency here, so it sits in node_modules/.bin, which is not on the PATH
// of a plain terminal. This puts it there, on Windows, macOS and Linux alike. It also turns
// off the SAM tool's usage reporting unless SAM_CLI_TELEMETRY is already set.
//
// Anything after `--` is passed on to `sam build`, for example
//   npm run build:service -- --use-container

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

const bin = resolve('node_modules', '.bin');
if (!existsSync(join(bin, process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild'))) {
  console.error('esbuild was not found in node_modules/.bin. Run `npm ci` first.');
  process.exit(1);
}

// Windows spells the variable "Path"; keep whichever spelling is there.
const env = { ...process.env };
const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
env[pathKey] = `${bin}${delimiter}${env[pathKey] ?? ''}`;
env.SAM_CLI_TELEMETRY ??= '0';

// `sam` is a .cmd file on Windows, which only a shell can start.
const quote = (arg) => (/^[\w./:=@,+-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`);
const command = ['sam', 'build', ...process.argv.slice(2)].map(quote).join(' ');
const child = spawn(command, { stdio: 'inherit', env, shell: true });
child.on('error', (error) => {
  console.error(`Could not start the SAM command: ${error.message}. Install the AWS SAM CLI first.`);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 1));
