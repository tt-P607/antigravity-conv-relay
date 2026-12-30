#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const sourceDir = path.join(repoRoot, 'plugin');

function parseArgs(argv) {
  const opts = { target: path.join(os.homedir(), '.gemini', 'config', 'plugins', 'conv-relay'), dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--target' && argv[i + 1]) {
      opts.target = path.resolve(argv[++i]);
    } else if (argv[i] === '--dry-run') {
      opts.dryRun = true;
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: node scripts/install.mjs [--target <path>] [--dry-run]');
      process.exit(0);
    }
  }
  return opts;
}

function collectFiles(dir, base = dir) {
  const files = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      files.push(...collectFiles(full, base));
    } else if (ent.isFile()) {
      files.push(path.relative(base, full));
    }
  }
  return files;
}

const { target, dryRun } = parseArgs(process.argv.slice(2));
if (!fs.existsSync(path.join(sourceDir, 'plugin.json'))) {
  console.error('Error: plugin/plugin.json not found in repository.');
  process.exit(1);
}

const files = collectFiles(sourceDir);
if (dryRun) {
  console.log(`[dry-run] Would install ${files.length} files to: ${target}`);
  for (const f of files) console.log(`  ${f}`);
  process.exit(0);
}

fs.mkdirSync(target, { recursive: true });
for (const rel of files) {
  const src = path.join(sourceDir, rel);
  const dst = path.join(target, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

console.log(`Installed Conversation Relay (${files.length} files) to:\n  ${target}`);
console.log('\nNext step: Open Antigravity App -> Plugins > Installed -> Conversation Relay (toggle off/on if updating an already-installed copy).');
