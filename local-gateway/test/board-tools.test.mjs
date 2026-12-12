import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createDshTools } from '../dist/dsh/tools.js';

test('ST7789 exports the same MOSS workflow definitions as the desktop registry', async () => {
  const file = new URL('../st7789/gateway/dsh_tools.json', import.meta.url);
  const { definitions } = createDshTools({}, () => false).registry.snapshot();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), definitions);
});
