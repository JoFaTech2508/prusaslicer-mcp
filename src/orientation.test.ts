import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkOrientation } from './orientation.js';

type V = [number, number, number];

/** 12 triangles of an axis-aligned box from the origin, outward normals. */
function box(x: number, y: number, z: number): V[][] {
  const p = (i: number): V => [i & 1 ? x : 0, i & 2 ? y : 0, i & 4 ? z : 0];
  const quads = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
  return quads.flatMap(([a, b, c, d]) => [[p(a), p(b), p(c)], [p(a), p(c), p(d)]]);
}

function binaryStl(tris: V[][]): Buffer {
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach((t, i) => t.flat().forEach((v, k) => buf.writeFloatLE(v, 84 + i * 50 + 12 + k * 4)));
  return buf;
}

function asciiStl(tris: V[][]): string {
  const facets = tris.map((t) =>
    `facet normal 0 0 0\n outer loop\n${t.map((v) => `  vertex ${v.join(' ')}\n`).join('')} endloop\nendfacet\n`);
  return `solid box\n${facets.join('')}endsolid box\n`;
}

test('synthetic 10 x 20 x 30 box, binary and ASCII', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orientation-test-'));
  try {
    const tris = box(10, 20, 30);
    const bin = join(dir, 'box-bin.stl'), asc = join(dir, 'box-ascii.stl');
    await writeFile(bin, binaryStl(tris));
    await writeFile(asc, asciiStl(tris));
    for (const file of [bin, asc]) {
      const r = await checkOrientation(file);
      assert.equal(r.triangles, 12);
      assert.deepEqual(r.sizeMm, { x: 10, y: 20, z: 30 });
      assert.equal(r.ranked.length, 6);
      const zMinus = r.ranked.find((s) => s.side === 'z-');
      assert.equal(zMinus?.bedContactMm2, 200);
      assert.equal(zMinus?.overhangMm2, 0);
      assert.deepEqual(r.overhangsByHeight, []);
    }
    const down = await checkOrientation(bin, 'x-');
    assert.equal(down.shownSide, 'x-');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('missing and garbage files give errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orientation-test-'));
  try {
    const missing = join(dir, 'nope.stl');
    await assert.rejects(checkOrientation(missing), (e: Error) => e.message.startsWith(missing));
    const garbage = join(dir, 'garbage.stl');
    await writeFile(garbage, 'this is not an STL file at all, just some text that is long enough. '.repeat(3));
    await assert.rejects(checkOrientation(garbage), (e: Error) => e.message.startsWith(garbage));
    const empty = join(dir, 'empty.stl');
    await writeFile(empty, '');
    await assert.rejects(checkOrientation(empty), (e: Error) => e.message.startsWith(empty));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('real model from PRUSASLICER_TEST_MODEL', { skip: !process.env.PRUSASLICER_TEST_MODEL }, async () => {
  const r = await checkOrientation(process.env.PRUSASLICER_TEST_MODEL!);
  assert.equal(r.ranked[0].side, 'y+');
  assert.ok(Math.abs(r.ranked[0].bedContactMm2 - 6279) <= 5, `bed contact ${r.ranked[0].bedContactMm2}`);
});
