// npm run check:private
//
// Fails if any tracked file, or its path, holds a term that must never appear in this repo:
// the name of a real institution, town or person. The terms themselves are private, so they
// are not kept here. They come from the PRIVATE_TERMS environment variable or from a
// `.private-terms` file (ignored by git), one term per line; lines starting with # are notes.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function readTerms() {
  const sources = [process.env.PRIVATE_TERMS ?? ''];
  const file = join(root, '.private-terms');
  if (existsSync(file)) sources.push(readFileSync(file, 'utf8'));
  const terms = sources
    .join('\n')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.toLowerCase());
  return [...new Set(terms)];
}

const terms = readTerms();
if (terms.length === 0) {
  console.log('Private check: no terms are set, so nothing was looked for. Copy .private-terms.example to .private-terms and list them.');
  process.exit(0);
}

const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const found = [];
for (const path of files) {
  const lowerPath = path.toLowerCase();
  if (terms.some((term) => lowerPath.includes(term))) found.push(`${path}: in the file's name`);
  let text;
  try {
    text = readFileSync(join(root, path), 'utf8');
  } catch {
    continue; // listed by git but deleted in the working folder
  }
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i].toLowerCase();
    if (terms.some((term) => lower.includes(term))) found.push(`${path}:${i + 1}`);
  }
}

// The terms are never printed: this output can end up in a log.
if (found.length > 0) {
  console.error(`Private check failed: ${found.length} place(s) hold a private term.`);
  for (const place of found) console.error(`  ${place}`);
  process.exit(1);
}
console.log(`Private check passed: ${files.length} tracked files, ${terms.length} term(s), none found.`);
