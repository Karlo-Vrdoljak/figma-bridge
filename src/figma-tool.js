// figma-tool.js — the single pi tool this package exposes.
//
// One tool with a `mode` enum rather than three tools: the project's whole pitch is that tool
// schemas are a permanent context tax, so the surface stays as small as possible while keeping
// progressive disclosure (screens -> node -> images) inside the call.
//
// The pi ExtensionAPI is not imported here — it arrives as an argument at registration time —
// so this module stays unit-testable and the package still works as a plain CLI.
import { resolve } from 'node:path';
import { Type } from 'typebox';
import { IMAGE_FORMATS } from './api.js';
import { truncateForTool } from './truncate.js';
import { assertDepth } from './url.js';

export const MODES = ['screens', 'node', 'changed', 'images', 'variables'];
export const FIELD_PRESETS = ['all', 'layout+text', 'content', 'visuals', 'layout'];
export { IMAGE_FORMATS };

export const DESCRIPTION = [
  'Read Figma design data without MCP or the Figma desktop app.',
  'mode=screens lists pages and frames (smallest output), mode=node returns node subtrees',
  'as compact text, mode=changed diffs the file against your last call (added/removed/modified),',
  'mode=images renders and downloads node images, mode=variables exports design tokens as CSS',
  'custom properties (Enterprise plans only).',
  'Uses the Figma REST API with FIGMA_API_KEY or ~/.config/figma/api-key; responses are cached',
  'per file with a 10-minute freshness window by default. Output is truncated at 50KB/2000 lines.',
].join(' ');

export function createFigmaTool({ getScreens, getNode, getImages, getChanged, getVariables, truncate = truncateForTool }) {
  return {
    name: 'figma',
    label: 'Figma',
    description: DESCRIPTION,
    promptSnippet: 'Read Figma designs: list screens, fetch node subtrees, or download rendered images',
    promptGuidelines: [
      'Use figma with mode=screens first to see a file\'s pages and frames cheaply, then batch the specific nodes you need at the same depth in mode=node.',
      'Use figma with mode=changed when you have looked at this file before — the diff is far cheaper than re-reading it.',
      'Use figma with mode=images only for nodes you will actually use, and pass outDir to keep assets inside the project.',
    ],
    parameters: Type.Object({
      mode: Type.Union(MODES.map((mode) => Type.Literal(mode)), {
        description: 'screens = page/frame outline; node = simplified subtrees; changed = diff against your last call; images = download rendered images; variables = design tokens as CSS custom properties (Enterprise)',
      }),
      ref: Type.String({ description: 'Figma file key or a full Figma URL' }),
      nodeId: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], {
        description: 'mode=node: one id, comma-separated ids or an array of ids; defaults to the URL\'s node-id',
      })),
      depth: Type.Optional(Type.Number({ description: 'Tree depth, 1-3 (default 2)' })),
      maxAge: Type.Optional(Type.Number({ minimum: 0, description: 'screens/node/changed: metadata TTL in seconds (0 always checks)' })),
      fresh: Type.Optional(Type.Boolean({ description: 'screens/node/changed: force a metadata check; with a node store, refetch and update the snapshots' })),
      store: Type.Optional(Type.String({ minLength: 1, description: 'mode=node: snapshot directory (relative to session cwd); defaults to FIGMA_BRIDGE_STORE' })),
      fields: Type.Optional(Type.Union(FIELD_PRESETS.map((preset) => Type.Literal(preset)), {
        description: 'Field preset for mode=node (default all); narrower presets save tokens',
      })),
      nodeIds: Type.Optional(Type.Array(Type.String(), {
        description: 'mode=images: node ids to render (defaults to the ref\'s node-id)',
      })),
      variableMode: Type.Optional(Type.String({
        description: "mode=variables: export this collection mode (e.g. 'Dark'); default is each collection's default mode",
      })),
      outDir: Type.Optional(Type.String({ description: 'mode=images: output directory (default ./figma-assets)' })),
      format: Type.Optional(Type.Union(IMAGE_FORMATS.map((format) => Type.Literal(format)), {
        description: 'mode=images: file format (default png)',
      })),
      scale: Type.Optional(Type.Number({ description: 'mode=images: raster scale (default 2)' })),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const cwd = ctx?.cwd || process.cwd();
      const depth = params.depth === undefined ? 2 : assertDepth(params.depth);
      const cacheOptions = {
        depth,
        ...(params.maxAge === undefined ? {} : { maxAge: params.maxAge }),
        ...(params.fresh === undefined ? {} : { fresh: params.fresh }),
      };

      if (params.mode === 'images') {
        const outDir = resolve(cwd, params.outDir || './figma-assets');
        const saved = await getImages(params.ref, params.nodeIds, outDir, {
          format: params.format || 'png',
          scale: params.scale ?? 2,
        });
        const text = saved.length
          ? saved.map((file) => `saved ${file}`).join('\n')
          : 'no images returned for those node ids';
        return { content: [{ type: 'text', text }], details: { mode: params.mode, ref: params.ref, saved } };
      }

      if (params.mode === 'changed') {
        const text = await getChanged(params.ref, cacheOptions);
        const t = truncate(text);
        return {
          content: [{ type: 'text', text: t.text }],
          details: { mode: params.mode, ref: params.ref, ...(t.fullOutputPath ? { fullOutputPath: t.fullOutputPath } : {}) },
        };
      }

      if (params.mode === 'variables') {
        const text = await getVariables(params.ref, { mode: params.variableMode });
        const t = truncate(text);
        return {
          content: [{ type: 'text', text: t.text }],
          details: { mode: params.mode, ref: params.ref, ...(t.fullOutputPath ? { fullOutputPath: t.fullOutputPath } : {}) },
        };
      }

      const figure = params.mode === 'screens'
        ? await getScreens(params.ref, cacheOptions)
        : await getNode(params.ref, params.nodeId, {
          ...cacheOptions,
          fields: params.fields || 'all',
          ...(params.store === undefined ? {} : { store: params.store.trim() ? resolve(cwd, params.store) : params.store }),
        });

      const { text, truncation, fullOutputPath } = truncate(figure);
      return {
        content: [{ type: 'text', text }],
        details: {
          mode: params.mode,
          ref: params.ref,
          ...(fullOutputPath
            ? { truncated: true, fullOutputPath }
            : { truncated: Boolean(truncation?.truncated), bytes: Buffer.byteLength(figure) }),
        },
      };
    },
  };
}
