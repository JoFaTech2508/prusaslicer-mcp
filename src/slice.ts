// Slices a model with the PrusaSlicer CLI into a temp folder and reads the estimate from the G-code.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { configDir, findCli, sliceTimeoutMs, tempRoot } from './config.js';
import { KINDS, type PresetKind, presetSource, SAVED_FILES_NOTE, selectedPresets } from './presets.js';

const run = promisify(execFile);

export type OverrideValue = string | number | boolean;
export type Overrides = Record<string, OverrideValue>;

type Rule = 'int' | 'number' | 'percent' | 'bool' | string[];

const FILL_PATTERNS = [
  'rectilinear', 'alignedrectilinear', 'grid', 'triangles', 'stars', 'cubic', 'line', 'concentric', 'honeycomb',
  '3dhoneycomb', 'gyroid', 'hilbertcurve', 'archimedeanchords', 'octagramspiral', 'adaptivecubic', 'supportcubic',
  'lightning', 'zigzag',
];

/** The only CLI options a caller may set. Anything else is refused. */
export const ALLOWED_OVERRIDES: Record<string, Rule> = {
  'perimeters': 'int',
  'top-solid-layers': 'int',
  'bottom-solid-layers': 'int',
  'fill-density': 'percent',
  'fill-pattern': FILL_PATTERNS,
  'layer-height': 'number',
  'first-layer-height': 'number',
  'support-material': 'bool',
  'support-material-auto': 'bool',
  'support-material-threshold': 'int',
  'brim-width': 'number',
  'seam-position': ['random', 'nearest', 'aligned', 'rear'],
  'ironing': 'bool',
  'filament-max-volumetric-speed': 'number',
  'infill-speed': 'number',
  'perimeter-speed': 'number',
  'external-perimeter-speed': 'number',
  'rotate': 'number',
  'rotate-x': 'number',
  'rotate-y': 'number',
  'scale': 'percent',
};

/** Accepts "perimeters", "--perimeters" or "fill_density"; returns the dashed CLI name. */
function normalizeKey(key: string): string {
  return key.trim().replace(/^-+/, '').replace(/_/g, '-').toLowerCase();
}

/** Turns overrides into CLI arguments, or throws if any option or value is not allowed. */
export function overrideArgs(overrides: Overrides = {}): string[] {
  const args: string[] = [];
  for (const [rawKey, value] of Object.entries(overrides)) {
    const key = normalizeKey(rawKey);
    const rule = ALLOWED_OVERRIDES[key];
    if (!rule) {
      throw new Error(`Override "${rawKey}" is not allowed. Allowed: ${Object.keys(ALLOWED_OVERRIDES).join(', ')}.`);
    }
    const v = String(value).trim();
    const bad = () => new Error(`Bad value "${v}" for ${key}.`);
    if (rule === 'bool') {
      if (!['true', 'false', '1', '0'].includes(v)) throw bad();
      args.push(v === 'true' || v === '1' ? `--${key}` : `--no-${key}`);
      continue;
    }
    const ok = Array.isArray(rule)
      ? rule.includes(v)
      : rule === 'int' ? /^\d{1,4}$/.test(v)
      : rule === 'number' ? /^-?\d{1,4}(\.\d{1,4})?$/.test(v)
      : /^\d{1,4}(\.\d{1,4})?%?$/.test(v);
    if (!ok) throw bad();
    args.push(`--${key}`, v);
  }
  return args;
}

export type PresetChoice = Partial<Record<PresetKind, string>>;

export interface SliceResult {
  time: string;
  timeSeconds: number;
  grams: number;
  layers: number;
  presets: Record<PresetKind, string>;
  overrides: Overrides;
  effective: Record<string, string>;
  note: string;
}

const EFFECTIVE_KEYS = [
  'layer_height', 'first_layer_height', 'perimeters', 'top_solid_layers', 'bottom_solid_layers', 'fill_density',
  'fill_pattern', 'support_material', 'support_material_auto', 'brim_width', 'filament_max_volumetric_speed',
];

/** "1d 2h 44m 5s" -> seconds. */
export function parseDuration(s: string): number {
  const unit: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 };
  let total = 0;
  for (const m of s.matchAll(/(\d+)([dhms])/g)) total += Number(m[1]) * unit[m[2]];
  return total;
}

export function parseGcode(gcode: string) {
  const time = /^; estimated printing time \(normal mode\) = (.+)$/m.exec(gcode)?.[1]?.trim();
  const grams = /^; total filament used \[g\] = ([\d.]+)/m.exec(gcode)?.[1];
  if (!time || !grams) throw new Error('The G-code has no time or filament estimate.');
  const effective: Record<string, string> = {};
  for (const k of EFFECTIVE_KEYS) {
    const m = new RegExp(`^; ${k} = (.*)$`, 'm').exec(gcode);
    if (m) effective[k] = m[1];
  }
  return {
    time,
    timeSeconds: parseDuration(time),
    grams: Number(grams),
    layers: gcode.match(/^;LAYER_CHANGE$/gm)?.length ?? 0,
    effective,
  };
}

async function checkModel(path: string): Promise<string> {
  const full = resolve(path);
  const ext = extname(full).toLowerCase();
  if (!['.stl', '.3mf', '.obj'].includes(ext)) throw new Error(`${full}: only .stl, .3mf and .obj files can be sliced.`);
  let st;
  try {
    st = await stat(full);
  } catch {
    throw new Error(`${full}: file not found.`);
  }
  if (!st.isFile()) throw new Error(`${full}: not a file.`);
  return full;
}

async function resolvePresets(choice: PresetChoice = {}): Promise<Record<PresetKind, string>> {
  const selected = await selectedPresets();
  const out = { ...selected };
  for (const k of KINDS) {
    out[k] = choice[k] ?? selected[k];
    await presetSource(k, out[k]);
  }
  return out;
}

export async function slice(path: string, overrides: Overrides = {}, presets?: PresetChoice): Promise<SliceResult> {
  const model = await checkModel(path);
  const extra = overrideArgs(overrides);
  const used = await resolvePresets(presets);
  const cli = findCli();
  const dir = await mkdtemp(join(tempRoot(), 'prusaslicer-mcp-'));
  const out = join(dir, 'out.gcode');
  const args = [
    '--datadir', configDir(),
    '--printer-profile', used.printer,
    '--print-profile', used.print,
    '--material-profile', used.filament,
    '--export-gcode', ...extra,
    '-o', out, model,
  ];
  try {
    let log = '';
    try {
      const r = await run(cli, args, { timeout: sliceTimeoutMs(), maxBuffer: 32 * 1024 * 1024 });
      log = r.stdout + r.stderr;
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; killed?: boolean; code?: unknown; signal?: string };
      if (err.killed) throw new Error(`Slicing timed out after ${sliceTimeoutMs() / 1000} s. Set PRUSASLICER_TIMEOUT_S for a longer limit.`);
      const tail = `${err.stdout ?? ''}${err.stderr ?? ''}`.trim().split('\n').slice(-5).join('\n');
      throw new Error(`PrusaSlicer failed (${err.signal ?? err.code}).${tail ? `\n${tail}` : ''}`);
    }
    let gcode: string;
    try {
      gcode = await readFile(out, 'utf8');
    } catch {
      throw new Error(`PrusaSlicer wrote no G-code.\n${log.trim().split('\n').slice(-5).join('\n')}`);
    }
    return { ...parseGcode(gcode), presets: used, overrides, note: SAVED_FILES_NOTE };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface Variant {
  name: string;
  overrides?: Overrides;
}

/** Slices one variant after another (PrusaSlicer already uses all cores) and builds a table. */
export async function compare(path: string, variants: Variant[], presets?: PresetChoice) {
  for (const v of variants) overrideArgs(v.overrides); // refuse bad input before any slicing
  const rows: (Pick<SliceResult, 'time' | 'timeSeconds' | 'grams' | 'layers'> & { name: string; overrides: Overrides; vsFirst: string })[] = [];
  let used: Record<PresetKind, string> | undefined;
  for (const v of variants) {
    const r = await slice(path, v.overrides ?? {}, presets);
    used = r.presets;
    const d = rows.length ? r.timeSeconds - rows[0].timeSeconds : 0;
    const vsFirst = rows.length ? `${d < 0 ? '-' : '+'}${Math.round(Math.abs(d) / 60)} min, ${(r.grams - rows[0].grams).toFixed(2)} g` : 'reference';
    rows.push({ name: v.name, overrides: v.overrides ?? {}, time: r.time, timeSeconds: r.timeSeconds, grams: r.grams, layers: r.layers, vsFirst });
  }
  const table = [
    '| variant | overrides | time | grams | vs first |',
    '|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.name} | ${Object.entries(r.overrides).map(([k, v]) => `${k}=${v}`).join(' ') || '(none)'} | ${r.time} | ${r.grams} | ${r.vsFirst} |`),
  ].join('\n');
  return { presets: used, rows, table, note: SAVED_FILES_NOTE };
}
