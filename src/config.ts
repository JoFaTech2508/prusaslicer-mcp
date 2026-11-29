// All platform paths live here, so Windows or Linux support can be added in one place later.
import { accessSync, constants, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const MAC_CLI_PATHS = [
  '/Applications/Original Prusa Drivers/PrusaSlicer.app/Contents/MacOS/PrusaSlicer',
  '/Applications/PrusaSlicer.app/Contents/MacOS/PrusaSlicer',
];

function isExecutable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** PRUSASLICER_PATH wins when set, then the two standard macOS app locations. */
export function findCli(): string {
  const candidates = [process.env.PRUSASLICER_PATH, ...MAC_CLI_PATHS].filter((p): p is string => !!p);
  const found = candidates.find(isExecutable);
  if (!found) {
    throw new Error(`PrusaSlicer CLI not found. Tried: ${candidates.join(', ')}. Set PRUSASLICER_PATH to the PrusaSlicer binary.`);
  }
  return found;
}

/** The PrusaSlicer config folder. Read only: nothing in this server writes to it. */
export function configDir(): string {
  return process.env.PRUSASLICER_DATADIR || join(homedir(), 'Library', 'Application Support', 'PrusaSlicer');
}

/** Parent folder for per-slice temp folders. Never next to the user's model. */
export function tempRoot(): string {
  return tmpdir();
}

/** Time limit for one slice. Default 10 minutes, override with PRUSASLICER_TIMEOUT_S. */
export function sliceTimeoutMs(): number {
  const s = Number(process.env.PRUSASLICER_TIMEOUT_S);
  return (Number.isFinite(s) && s > 0 ? s : 600) * 1000;
}
