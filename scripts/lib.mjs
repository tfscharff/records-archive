// Shared by the build, the local server and the accessibility check.

import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

/** Bundles the page into dist/web. */
export async function buildWeb() {
  await rm('dist/web', { recursive: true, force: true });
  await mkdir('dist/web', { recursive: true });
  await build({
    entryPoints: ['src/web/app.ts', 'src/web/admin.ts'],
    outdir: 'dist/web',
    bundle: true,
    format: 'esm',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
  });
  for (const file of ['index.html', 'admin.html', 'styles.css']) {
    await cp(`src/web/${file}`, `dist/web/${file}`);
  }
}

/** Bundles the local server and returns its module. */
export async function loadDevServer() {
  await build({
    entryPoints: ['src/dev/server.ts'],
    outfile: 'dist/dev/server.mjs',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    logLevel: 'warning',
  });
  return import(`${pathToFileURL(resolve('dist/dev/server.mjs')).href}?t=${Date.now()}`);
}
