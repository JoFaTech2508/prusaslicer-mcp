// STL orientation check. For each of the 6 "which side down" choices it
// reports the flat bed contact area and the downward-facing area steeper than 45 deg, then lists
// overhang faces by height for the chosen side. Numbers only, no judgement.
import { readFile } from 'node:fs/promises';

export type Side = 'x-' | 'x+' | 'y-' | 'y+' | 'z-' | 'z+';
export const SIDES: readonly Side[] = ['x-', 'x+', 'y-', 'y+', 'z-', 'z+'];
export interface SideScore { side: Side; bedContactMm2: number; overhangMm2: number }
export interface OrientationResult {
  triangles: number;
  sizeMm: { x: number; y: number; z: number };
  ranked: SideScore[];
  shownSide: Side;
  overhangsByHeight: { heightMm: number; areaMm2: number }[];
}

/** Round like Python's round(x, digits): nearest to the exact binary value, ties to even. */
function pyRound(x: number, digits: number): number {
  const s = x * 2 * 10 ** digits;
  if (Number.isInteger(s) && s % 2 !== 0 && s / (2 * 10 ** digits) === x) {
    const f = Math.floor(s / 2);
    return (f % 2 === 0 ? f : f + 1) / 10 ** digits;
  }
  return Number(x.toFixed(digits));
}

/** Parses a binary or ASCII STL into triangles of 9 coordinates each (3 vertices x, y, z). */
export function parseStl(buf: Buffer): Float64Array[] {
  if (buf.length === 0) throw new Error('file is empty');
  const tris: Float64Array[] = [];
  if (buf.subarray(0, 5).toString('latin1') === 'solid' && buf.subarray(0, 1000).includes('facet')) {
    const v: number[] = [];
    for (const m of buf.toString('latin1').matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) {
      for (const s of [m[1], m[2], m[3]]) {
        const n = Number(s);
        if (Number.isNaN(n) && !/^[+-]?nan$/i.test(s)) throw new Error(`bad vertex value "${s}"`);
        v.push(n);
      }
    }
    for (let i = 0; i + 8 < v.length; i += 9) tris.push(Float64Array.from(v.slice(i, i + 9)));
  } else {
    if (buf.length < 84) throw new Error('not an STL file (too short for a binary STL header)');
    const n = buf.readUInt32LE(80);
    if (buf.length !== 84 + n * 50) {
      throw new Error(`not a valid binary STL (header says ${n} triangles, needs ${84 + n * 50} bytes, file has ${buf.length})`);
    }
    for (let i = 0; i < n; i++) {
      const t = new Float64Array(9);
      for (let k = 0; k < 9; k++) t[k] = buf.readFloatLE(84 + i * 50 + 12 + k * 4);
      tris.push(t);
    }
  }
  if (tris.length === 0) throw new Error('STL contains no triangles');
  return tris;
}

function info(t: Float64Array): { area: number; normal: number[] } {
  const a = [t[3] - t[0], t[4] - t[1], t[5] - t[2]], b = [t[6] - t[0], t[7] - t[1], t[8] - t[2]];
  const c = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const L = Math.sqrt(c[0] * c[0] + c[1] * c[1] + c[2] * c[2]);
  return { area: L / 2, normal: c.map((x) => (L ? x / L : 0)) };
}

export async function checkOrientation(path: string, down?: Side): Promise<OrientationResult> {
  let T: Float64Array[];
  try {
    T = parseStl(await readFile(path));
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    const msg = err.code === 'ENOENT' ? 'file not found' : err.message;
    throw new Error(`${path}: ${msg}`, { cause: e });
  }
  if (down !== undefined && !SIDES.includes(down)) throw new Error(`${path}: invalid side "${down}"`);
  const F = T.map((t) => ({ t, ...info(t) }));
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const t of T) for (let i = 0; i < 9; i++) { lo[i % 3] = Math.min(lo[i % 3], t[i]); hi[i % 3] = Math.max(hi[i % 3], t[i]); }
  const cos45 = Math.cos((45 * Math.PI) / 180);
  const res: { side: Side; base: number; over: number }[] = [];
  for (let ax = 0; ax < 3; ax++) {
    for (const sgn of [-1, 1]) {
      const bed = sgn < 0 ? lo[ax] : hi[ax];
      let base = 0, over = 0;
      for (const { t, area, normal } of F) {
        const d = normal[ax] * sgn;
        const on = [0, 1, 2].every((j) => Math.abs(t[ax + 3 * j] - bed) < 0.05);
        if (d > 0.99 && on) base += area;
        else if (d > cos45) over += area;
      }
      res.push({ side: `${'xyz'[ax]}${sgn < 0 ? '-' : '+'}` as Side, base, over });
    }
  }
  const ranked = [...res].sort((p, q) => (p.over - p.base * 0.1) - (q.over - q.base * 0.1));
  const shownSide = down ?? ranked[0].side;
  const ax = 'xyz'.indexOf(shownSide[0]), sgn = shownSide[1] === '-' ? -1 : 1;
  const bed = sgn < 0 ? lo[ax] : hi[ax];
  const g = new Map<number, number>();
  for (const { t, area, normal } of F) {
    if (normal[ax] * sgn > 0.7) {
      const h = [0, 1, 2].reduce((s, j) => s + Math.abs(t[ax + 3 * j] - bed), 0) / 3;
      if (h > 0.05) {
        const key = pyRound(h, 1);
        g.set(key, (g.get(key) ?? 0) + area);
      }
    }
  }
  return {
    triangles: T.length,
    sizeMm: { x: pyRound(hi[0] - lo[0], 2), y: pyRound(hi[1] - lo[1], 2), z: pyRound(hi[2] - lo[2], 2) },
    ranked: ranked.map((r) => ({ side: r.side, bedContactMm2: pyRound(r.base, 1), overhangMm2: pyRound(r.over, 1) })),
    shownSide,
    overhangsByHeight: [...g.entries()].sort((p, q) => p[0] - q[0]).map(([h, a]) => ({ heightMm: h, areaMm2: pyRound(a, 1) })),
  };
}
