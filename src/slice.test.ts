import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configDir } from './config.js';
import { parseIni } from './presets.js';
import { compare, overrideArgs, parseDuration, parseGcode, slice } from './slice.js';

const MODEL = process.env.PRUSASLICER_TEST_MODEL;

test('overrideArgs turns allowed options into an argument array', () => {
  assert.deepEqual(overrideArgs({ perimeters: 3, '--fill-density': '15%', fill_pattern: 'grid' }), [
    '--perimeters', '3', '--fill-density', '15%', '--fill-pattern', 'grid',
  ]);
  assert.deepEqual(overrideArgs({ 'support-material': true, ironing: false }), ['--support-material', '--no-ironing']);
});

test('overrideArgs refuses options off the allow list and bad values', () => {
  assert.throws(() => overrideArgs({ 'post-process': 'touch /tmp/x' }), /not allowed/);
  assert.throws(() => overrideArgs({ 'export-gcode': true }), /not allowed/);
  assert.throws(() => overrideArgs({ perimeters: '3; touch /tmp/x' }), /Bad value/);
  assert.throws(() => overrideArgs({ perimeters: '--post-process' }), /Bad value/);
  assert.throws(() => overrideArgs({ 'fill-pattern': 'spiral' }), /Bad value/);
  assert.throws(() => overrideArgs({ 'support-material': 'yes' }), /Bad value/);
});

test('parseDuration and parseGcode read PrusaSlicer comments', () => {
  assert.equal(parseDuration('2h 44m 5s'), 9845);
  assert.equal(parseDuration('1d 0h 1m 0s'), 86460);
  const g = [';LAYER_CHANGE', 'G1 X1', ';LAYER_CHANGE', '; total filament used [g] = 39.92',
    '; estimated printing time (normal mode) = 2h 44m 5s', '; perimeters = 3'].join('\n');
  assert.deepEqual(parseGcode(g), { time: '2h 44m 5s', timeSeconds: 9845, grams: 39.92, layers: 2, effective: { perimeters: '3' } });
  assert.throws(() => parseGcode('nothing'), /no time/);
});

test('parseIni reads sections and keys', () => {
  const ini = parseIni('top = 1\n[presets]\nprint = 0.20mm QUALITY @MK3\nfilament = \n# comment\n');
  assert.equal(ini.get('')!.top, '1');
  assert.deepEqual(ini.get('presets'), { print: '0.20mm QUALITY @MK3', filament: '' });
});

test('slice on a missing file gives a clear error', async () => {
  await assert.rejects(slice(join(tmpdir(), 'does-not-exist-prusaslicer-mcp.stl')), /file not found/);
  await assert.rejects(slice(join(tmpdir(), 'notes.txt')), /only \.stl/);
});

test('slice with an unknown preset is refused before PrusaSlicer runs', { skip: !MODEL }, async () => {
  await assert.rejects(slice(MODEL!, {}, { print: 'No such preset' }), /Unknown print preset/);
});

test('slice refuses a forbidden override and runs nothing', { skip: !MODEL }, async () => {
  const marker = join(tmpdir(), `prusaslicer-mcp-marker-${process.pid}`);
  await assert.rejects(slice(MODEL!, { 'post-process': `touch ${marker}` }), /not allowed/);
  assert.equal(existsSync(marker), false);
});

test('compare slices variants and leaves the PrusaSlicer config untouched', { skip: !MODEL, timeout: 600_000 }, async () => {
  const ini = join(configDir(), 'PrusaSlicer.ini');
  const before = statSync(ini).mtimeMs;
  const r = await compare(MODEL!, [
    { name: 'base' },
    { name: 'p3_grid15', overrides: { perimeters: 3, 'fill-density': '15%', 'fill-pattern': 'grid' } },
  ]);
  assert.equal(r.rows.length, 2);
  for (const row of r.rows) {
    assert.ok(row.timeSeconds > 0 && row.grams > 0 && row.layers > 0);
  }
  assert.match(r.table, /\| p3_grid15 \|/);
  assert.match(r.note, /saved on disk/);
  // Optional exact check: PRUSASLICER_EXPECT="9845,8647" (seconds for base and p3_grid15), within 60 s.
  const expect = process.env.PRUSASLICER_EXPECT?.split(',').map(Number);
  if (expect) r.rows.forEach((row, i) => assert.ok(Math.abs(row.timeSeconds - expect[i]) <= 60, `${row.name}: ${row.time}`));
  assert.equal(statSync(ini).mtimeMs, before);
});
