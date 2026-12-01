// helpers.js — high-level operations shared by the CLI subcommands and nodejs mode.
import {
  simplifyRawFigmaObject,
  allExtractors,
  layoutAndText,
  contentOnly,
  visualsOnly,
  layoutOnly,
} from 'figma-developer-mcp';
import { fetchFileTree, fetchNodes, fetchVariables, downloadImages, fileCacheDir } from './api.js';
import { formatDesign, formatScreens, cacheNote } from './format.js';
import { parseFigmaUrl, assertNodeId, assertDepth } from './url.js';
import { openNodeStore } from './node-store.js';
import { formatVariables } from './variables.js';
import {
  collectNodes,
  loadSnapshot,
  saveSnapshot,
  diffSnapshots,
  formatChanged,
  formatBaseline,
} from './changed.js';

const FIELD_PRESETS = {
  all: allExtractors,
  'layout+text': layoutAndText,
  content: contentOnly,
  visuals: visualsOnly,
  layout: layoutOnly,
};

function resolveExtractors(fields = 'all') {
  const preset = FIELD_PRESETS[fields];
  if (!preset) {
    throw new Error(`unknown --fields '${fields}', valid: ${Object.keys(FIELD_PRESETS).join(', ')}`);
  }
  return preset;
}

// Progressive step 1: list pages and top-level frames of a file.
// `ref` accepts a fileKey or a full Figma URL.
export async function getScreens(ref, { depth = 2, ...options } = {}) {
  const { fileKey } = parseFigmaUrl(ref);
  const result = await fetchFileTree(fileKey, assertDepth(depth), options);
  const note = cacheNote(result);
  return formatScreens(result.data) + (note ? `\n(${note})` : '');
}

// Progressive step 2: simplified subtrees in the requested order.
// `ref` accepts a fileKey or URL; nodeId falls back to the URL's node-id.
export async function getNode(ref, nodeId, {
  depth = 2, fields = 'all', store = process.env.FIGMA_BRIDGE_STORE || undefined, ...options
} = {}) {
  const parsed = parseFigmaUrl(ref);
  const requested = Array.isArray(nodeId) ? nodeId : nodeId ? [nodeId] : [];
  const ids = requested.length
    ? requested.flatMap((id) => String(id).split(',').map((part) => assertNodeId(part.trim())))
    : parsed.nodeId ? [parsed.nodeId] : [];
  if (!ids.length) throw new Error('nodeId required (pass one or use a URL containing node-id)');
  // Resolve extractors before touching the network: an unknown --fields must fail fast.
  const extractors = resolveExtractors(fields);
  const d = assertDepth(depth);
  const snapshots = store === undefined ? null : openNodeStore(store, parsed.fileKey, d);
  const results = new Map();
  const missing = new Set();
  for (const id of new Set(ids)) {
    const snapshot = options.fresh ? undefined : snapshots?.read(id);
    if (snapshot) results.set(id, snapshot);
    else missing.add(id);
  }
  if (missing.size) {
    const fetchIds = [...missing];
    const fetched = await fetchNodes(parsed.fileKey, fetchIds, d, { ...options, bypassCache: Boolean(snapshots && options.fresh) });
    for (const [i, result] of fetched.entries()) results.set(fetchIds[i], result);
  }
  const outputs = [];
  for (const id of ids) {
    const { data, notFound, ...meta } = results.get(id);
    if (notFound) {
      outputs.push(`Node ${id} not found in ${parsed.fileKey} (deleted, or no access).`);
      continue;
    }
    const design = await simplifyRawFigmaObject(data, extractors, { maxDepth: depth });
    if (snapshots && missing.delete(id)) {
      const lastModified = data.lastModified ?? meta.lastModified ?? null;
      const savedAt = new Date(options.now ?? Date.now()).toISOString();
      const full = fields === 'all' ? design : await simplifyRawFigmaObject(data, allExtractors, { maxDepth: depth });
      snapshots.save(id, { lastModified, savedAt, data }, formatDesign(full, { meta: { lastModified } }));
    }
    outputs.push(formatDesign(design, { meta }));
  }
  return outputs.join('\n\n');
}

// Incremental step: what changed in this file since the last `changed` call.
// One depth-N fetch, then a local snapshot diff — only the delta reaches the agent.
export async function getChanged(ref, { depth = 2, ...options } = {}) {
  const { fileKey } = parseFigmaUrl(ref);
  const d = assertDepth(depth);
  // A diff against a TTL-cached tree would record "no changes" without asking Figma,
  // so `changed` always checks unless the caller passes an explicit max age.
  const { data, ...cache } = await fetchFileTree(fileKey, d, { ...options, fresh: options.fresh ?? options.maxAge == null });
  const note = cacheNote(cache);
  const nodes = collectNodes(data);
  const dir = fileCacheDir(fileKey);
  const kind = `tree-d${d}`;
  const prev = loadSnapshot(dir, kind);
  const meta = { lastModified: cache.lastModified, fetchedAt: new Date().toISOString(), depth: d, nodeCount: nodes.size };
  saveSnapshot(dir, kind, { meta, nodes: Object.fromEntries(nodes) });
  const output = prev
    ? formatChanged({ fileKey, depth: d, diff: diffSnapshots(new Map(Object.entries(prev.nodes)), nodes), prevMeta: prev.meta, meta })
    : formatBaseline({ fileKey, depth: d, meta });
  return output + (note ? `\n(${note})` : '');
}

// Design tokens: local variables rendered as CSS custom properties.
// The endpoint is Enterprise-gated; a 403 is translated into an actionable message.
export async function getVariables(ref, { mode } = {}) {
  const { fileKey } = parseFigmaUrl(ref);
  let payload;
  try {
    payload = await fetchVariables(fileKey);
  } catch (e) {
    if (/\b403\b/.test(e.message)) {
      throw new Error(
        `variables are gated by Figma — an Enterprise plan, or an OAuth token carrying the variables scope `
        + `(Figma API 403 for ${fileKey}). Raw error: ${e.message}`,
      );
    }
    throw e;
  }
  if (payload.error || !payload.meta) {
    throw new Error('variables endpoint returned an error: ' + JSON.stringify(payload.error ?? payload).slice(0, 200));
  }
  return formatVariables(payload.meta, { mode });
}

// Download rendered images of nodes to a directory.
// ids may be omitted when `ref` is a URL containing node-id.
export async function getImages(ref, nodeIds, outDir = './figma-assets', opts = {}) {
  const parsed = parseFigmaUrl(ref);
  let ids = nodeIds;
  if (ids == null || (Array.isArray(ids) && !ids.length)) {
    if (!parsed.nodeId) throw new Error('node ids required (pass them or use a URL containing node-id)');
    ids = [parsed.nodeId];
  }
  if (!Array.isArray(ids)) ids = String(ids).split(',');
  ids = ids.map((id) => assertNodeId(String(id).trim()));
  return downloadImages(parsed.fileKey, ids, outDir, opts);
}
