// node-store.js — user-selected node snapshots, independent of the response cache.
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assertDepth, assertFileKey, assertNodeId, resolveInside } from './url.js';

function statIfPresent(path) {
  try {
    return lstatSync(path);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

function readJson(path) {
  const stat = statIfPresent(path);
  if (!stat) return;
  if (!stat.isFile()) throw new Error(`refusing non-regular store file: ${path}`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeAtomic(path, text) {
  const tmp = join(dirname(path), `.snapshot-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, text + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } catch (e) {
    if (e.code !== 'EEXIST') rmSync(tmp, { force: true });
    throw e;
  }
}

const prettyJson = (data) => JSON.stringify(data, null, 2);

export function openNodeStore(root, fileKey, depth) {
  if (typeof root !== 'string' || !root.trim()) throw new Error('--store needs a directory');
  const dir = resolveInside(resolve(root), assertFileKey(fileKey), 'store');
  depth = assertDepth(depth);
  const indexPath = join(dir, 'index.json');

  function checkDir() {
    const stat = statIfPresent(dir);
    if (stat && !stat.isDirectory()) throw new Error(`refusing non-directory or symlinked store path: ${dir}`);
  }

  function stem(nodeId) {
    const safeId = assertNodeId(nodeId).replace(/[:;]/g, '-');
    if (!safeId || /[^A-Za-z0-9-]/.test(safeId)) throw new Error(`invalid store nodeId: ${nodeId}`);
    return `${safeId}.depth${depth}`;
  }

  checkDir();
  return {
    read(nodeId) {
      const path = join(dir, `${stem(nodeId)}.json`);
      const snapshot = readJson(path);
      if (snapshot === undefined) return;
      if (snapshot?.fileKey !== fileKey || snapshot.nodeId !== nodeId || snapshot.depth !== depth
          || typeof snapshot.savedAt !== 'string' || !snapshot.savedAt
          || !Object.hasOwn(snapshot.data?.nodes ?? {}, nodeId) || !snapshot.data.nodes[nodeId]) {
        throw new Error(`store snapshot does not match ${fileKey}/${nodeId}@${depth}: ${path}`);
      }
      return snapshot;
    },
    save(nodeId, { lastModified, savedAt, data }, markdown) {
      const base = stem(nodeId);
      const file = `${base}.json`;
      const key = `${nodeId}@${depth}`;
      checkDir();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const index = readJson(indexPath) ?? {};
      // Separator replacement is not one-to-one; never overwrite another indexed node.
      if (Object.entries(index).some(([id, entry]) => id !== key && entry.file.toLowerCase() === file.toLowerCase())) {
        throw new Error(`store filename collision for ${key}: ${file}`);
      }
      index[key] = { name: data.nodes[nodeId].document.name, depth, lastModified, savedAt, file };
      writeAtomic(join(dir, `${base}.md`), markdown);
      writeAtomic(join(dir, file), prettyJson({ fileKey, nodeId, depth, lastModified, savedAt, data }));
      writeAtomic(indexPath, prettyJson(index));
    },
  };
}
