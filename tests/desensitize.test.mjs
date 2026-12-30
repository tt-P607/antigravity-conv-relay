import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function walkFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(full));
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

test('repository contains zero hardcoded user home paths or live secret tokens', () => {
  const forbiddenPatterns = [
    /[A-Za-z]:\\Users\\(?!demo\b|alice\b|user\b|<user>)[A-Za-z0-9._-]+/i,
    /\/Users\/(?!demo\b|alice\b|user\b|<user>)[A-Za-z0-9._-]+/,
    /sk-[a-zA-Z0-9]{20,}/,
    /Bearer\s+[0-9a-f]{40,}/i,
    /conv-relay-pair:v1:[A-Za-z0-9_-]{20,}/,
    /x-antigravity-csrf-token\s*:\s*[0-9a-f-]{16,}/i,
  ];

  const selfFile = path.resolve(__dirname, 'desensitize.test.mjs');
  for (const file of walkFiles(repoRoot)) {
    if (path.resolve(file) === selfFile) continue;
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(repoRoot, file);
    for (const pat of forbiddenPatterns) {
      assert.equal(pat.test(text), false, `Potential personal path or secret (${pat}) found in ${rel}`);
    }
  }
});

test('all plugin JSON manifests parse cleanly', () => {
  for (const rel of [
    'package.json',
    'examples/network.example.json',
    'plugin/plugin.json',
    'plugin/mcp_config.json',
    'plugin/hooks.json',
    'plugin/sidecars/dispatcher/sidecar.json',
  ]) {
    const raw = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.doesNotThrow(() => JSON.parse(raw), `Invalid JSON in ${rel}`);
  }
});
