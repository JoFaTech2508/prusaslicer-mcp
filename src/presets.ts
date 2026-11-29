// Reads the user's saved PrusaSlicer presets. Read only.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from './config.js';

export type PresetKind = 'printer' | 'print' | 'filament';
export const KINDS: readonly PresetKind[] = ['printer', 'print', 'filament'];

export const SAVED_FILES_NOTE =
  'Uses the presets as saved on disk. Unsaved changes in the PrusaSlicer window (a preset shown as "(modified)") are not included.';

const KEY_PRINT_VALUES = [
  'inherits', 'layer_height', 'first_layer_height', 'perimeters', 'top_solid_layers', 'bottom_solid_layers',
  'fill_density', 'fill_pattern', 'support_material', 'support_material_auto', 'brim_width', 'seam_position',
  'elefant_foot_compensation', 'external_perimeter_speed', 'perimeter_speed', 'infill_speed',
];

type Ini = Map<string, Record<string, string>>;

/** Minimal INI parser. Keys before any section go under "". */
export function parseIni(text: string): Ini {
  const out: Ini = new Map([['', {}]]);
  let cur = out.get('')!;
  for (const line of text.split(/\r?\n/)) {
    const sec = /^\[(.+)\]\s*$/.exec(line);
    if (sec) {
      cur = {};
      out.set(sec[1], cur);
      continue;
    }
    const kv = /^([^#;=][^=]*?)\s*=\s?(.*)$/.exec(line);
    if (kv) cur[kv[1].trim()] = kv[2];
  }
  return out;
}

async function readIni(path: string): Promise<Ini> {
  return parseIni(await readFile(path, 'utf8'));
}

export async function selectedPresets(): Promise<Record<PresetKind, string>> {
  const iniPath = join(configDir(), 'PrusaSlicer.ini');
  const p = (await readIni(iniPath)).get('presets');
  if (!p) throw new Error(`No [presets] section in ${iniPath}`);
  return { printer: p.printer ?? '', print: p.print ?? '', filament: p.filament ?? '' };
}

/** Names of the user's own presets of one kind (files in print/, filament/, printer/). */
export async function userPresetNames(kind: PresetKind): Promise<string[]> {
  try {
    const files = await readdir(join(configDir(), kind));
    return files.filter((f) => f.endsWith('.ini')).map((f) => f.slice(0, -4)).sort();
  } catch {
    return [];
  }
}

let systemCache: Record<PresetKind, Set<string>> | undefined;

/** Names of the system presets in vendor/*.ini, skipping abstract "*...*" ones. */
async function systemPresetNames(): Promise<Record<PresetKind, Set<string>>> {
  if (systemCache) return systemCache;
  const res: Record<PresetKind, Set<string>> = { printer: new Set(), print: new Set(), filament: new Set() };
  const dir = join(configDir(), 'vendor');
  let files: string[] = [];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith('.ini'));
  } catch {
    // No vendor folder: only user presets are known.
  }
  for (const f of files) {
    const text = await readFile(join(dir, f), 'utf8');
    for (const m of text.matchAll(/^\[(printer|print|filament):([^*\]][^\]]*)\]\s*$/gm)) {
      res[m[1] as PresetKind].add(m[2]);
    }
  }
  return (systemCache = res);
}

/**
 * Checks that a preset name exists, as a user file or a system preset.
 * The CLI crashes without a message on an unknown name, so this must run first.
 */
export async function presetSource(kind: PresetKind, name: string): Promise<'user' | 'system'> {
  if ((await userPresetNames(kind)).includes(name)) return 'user';
  if ((await systemPresetNames())[kind].has(name)) return 'system';
  throw new Error(`Unknown ${kind} preset "${name}". Use read_presets to see the user's presets.`);
}

export async function readPresets() {
  const selected = await selectedPresets();
  const source = {
    printer: await presetSource('printer', selected.printer),
    print: await presetSource('print', selected.print),
    filament: await presetSource('filament', selected.filament),
  };
  let printValues: Record<string, string> | undefined;
  if (source.print === 'user') {
    const ini = await readIni(join(configDir(), 'print', `${selected.print}.ini`));
    const all = ini.get('') ?? {};
    printValues = Object.fromEntries(KEY_PRINT_VALUES.filter((k) => k in all).map((k) => [k, all[k]]));
  }
  return {
    selected,
    source,
    printPresetValues: printValues ?? 'The print preset is a system preset with no user file. Slice to see its effective values.',
    userPresets: {
      printer: await userPresetNames('printer'),
      print: await userPresetNames('print'),
      filament: await userPresetNames('filament'),
    },
    note: SAVED_FILES_NOTE,
  };
}
