#!/usr/bin/env node
// Local stdio MCP server: four read-only tools around the user's PrusaSlicer install.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod/v4';
import { checkOrientation, SIDES } from './orientation.js';
import { readPresets } from './presets.js';
import { ALLOWED_OVERRIDES, compare, slice } from './slice.js';

const server = new McpServer({ name: 'prusaslicer', version: '0.1.0' });

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

const ESTIMATE_NOTE =
  'The CLI time estimate differs from the PrusaSlicer window by a few minutes: compare variants with each other, not with the GUI number.';

const overridesSchema = z
  .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
  .optional()
  .describe(
    `PrusaSlicer CLI options to change, as {option: value}, e.g. {"perimeters": 3, "fill-density": "15%", "fill-pattern": "grid", "support-material": true}. ` +
      `Only these options are allowed: ${Object.keys(ALLOWED_OVERRIDES).join(', ')}.`,
  );

const presetsSchema = z
  .object({ printer: z.string().optional(), print: z.string().optional(), filament: z.string().optional() })
  .optional()
  .describe('Preset names to use instead of the ones selected in PrusaSlicer (user or system presets). Omit to use the selected ones.');

const pathSchema = z.string().describe('Absolute path to an .stl, .3mf or .obj file.');

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean };

async function respond(fn: () => Promise<unknown>): Promise<Result> {
  try {
    const out = await fn();
    return { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 2) }] };
  } catch (e) {
    return { content: [{ type: 'text', text: `Error: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
  }
}

server.registerTool(
  'read_presets',
  {
    title: 'Read PrusaSlicer presets',
    description:
      'Shows which printer, print and filament presets are selected in PrusaSlicer, and key values (layer height, perimeters, infill, support) ' +
      'from the user print preset file. Reads the saved files: unsaved "(modified)" changes in the PrusaSlicer window are not visible.',
    annotations: readOnly,
  },
  () => respond(readPresets),
);

server.registerTool(
  'check_orientation',
  {
    title: 'Check STL orientation',
    description:
      'Reads an STL (binary or ASCII) and reports its size and, for each of the 6 "which side down" choices, the flat bed contact area and the ' +
      'downward-facing area steeper than 45 degrees, best first. Then lists overhang faces by height above the bed for the best side, or for `down`. ' +
      'These are geometric numbers only, not a support decision: small areas at one height are often short lips or bridges that print fine.',
    inputSchema: { path: pathSchema, down: z.enum(SIDES as [string, ...string[]]).optional().describe('Side to put on the bed, e.g. "y+".') },
    annotations: readOnly,
  },
  ({ path, down }) => respond(() => checkOrientation(path, down as (typeof SIDES)[number] | undefined)),
);

server.registerTool(
  'slice',
  {
    title: 'Slice with PrusaSlicer',
    description:
      "Slices a model with the PrusaSlicer CLI using the user's selected presets (or the given ones) plus optional overrides, and returns print time, " +
      'filament grams, layer count, the presets used and the effective key settings. Takes a few seconds to minutes. Writes only to a temp folder. ' +
      `Uses the saved preset files, not unsaved GUI changes. ${ESTIMATE_NOTE} The CLI does not auto-orient: use rotate-x/rotate-y to change which side is down.`,
    inputSchema: { path: pathSchema, overrides: overridesSchema, presets: presetsSchema },
    annotations: readOnly,
  },
  ({ path, overrides, presets }) => respond(() => slice(path, overrides, presets)),
);

server.registerTool(
  'compare',
  {
    title: 'Compare slicing variants',
    description:
      'Slices the same model once per variant and returns a table of time, grams and the difference from the first variant. ' +
      'Use it for questions like "how long with 3 vs 4 perimeters?". Give a variant with no overrides first as the reference. ' +
      `Uses the saved preset files, not unsaved GUI changes. ${ESTIMATE_NOTE}`,
    inputSchema: {
      path: pathSchema,
      variants: z
        .array(z.object({ name: z.string().describe('Short label, e.g. "base" or "p3_grid15".'), overrides: overridesSchema }))
        .min(1)
        .max(8),
      presets: presetsSchema,
    },
    annotations: readOnly,
  },
  ({ path, variants, presets }) => respond(() => compare(path, variants, presets)),
);

await server.connect(new StdioServerTransport());
