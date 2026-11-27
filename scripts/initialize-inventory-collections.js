#!/usr/bin/env node
/**
 * Runner wrapper for initialize-inventory-collections
 */
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const targetScript = path.resolve(__dirname, '../src/scripts/initialize-inventory-collections.ts');

const child = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['tsx', targetScript], {
  stdio: 'inherit',
});

child.on('exit', (code) => {
  process.exit(code || 0);
});
