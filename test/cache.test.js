// cache.test.js — fetchCached: verified hits, unverified offline fallback, containment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchCached, fetchNode, fetchNodes } from '../src/api.js';

const KEY = 'FixtureKey1';
const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });

function harness(t) {
  const root = mkdtempSync(join(tmpdir(), 'fb-cache-test-'));
  const prev = process.env.FIGMA_BRIDGE_CACHE_DIR;
  const prevKey = process.env.FIGMA_API_KEY;
  const prevTtl = process.env.FIGMA_BRIDGE_META_TTL;
  const realFetch = globalThis.fetch;
  process.env.FIGMA_BRIDGE_CACHE_DIR = root;
  // Never depend on the developer's ~/.config/figma/api-key: getToken() reads it eagerly.
  process.env.FIGMA_API_KEY = 'test-token';
  delete process.env.FIGMA_BRIDGE_META_TTL;
  t.after(() => {
    globalThis.fetch = realFetch;
    if (prev === undefined) delete process.env.FIGMA_BRIDGE_CACHE_DIR;
    else process.env.FIGMA_BRIDGE_CACHE_DIR = prev;
    if (prevKey === undefined) delete process.env.FIGMA_API_KEY;
    else process.env.FIGMA_API_KEY = prevKey;
    if (prevTtl === undefined) delete process.env.FIGMA_BRIDGE_META_TTL;
    else process.env.FIGMA_BRIDGE_META_TTL = prevTtl;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

const online = (lastModified, payload) => async (input) => {
  const url = String(input);
  if (url.includes('?depth=1')) return json({ lastModified });
  return json(payload);
};

function stubNodes(t) {
  harness(t);
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/frame.json', import.meta.url), 'utf8'));
  const checks = [];
  const batches = [];
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === `/v1/files/${KEY}`) {
      assert.equal(url.search, '?depth=1');
      checks.push(url);
      return json({ lastModified: fixture.lastModified });
    }
    assert.equal(url.pathname, `/v1/files/${KEY}/nodes`);
    assert.equal(url.searchParams.get('depth'), '2');
    assert.ok(url.href.length <= 7500);
    const ids = url.searchParams.get('ids').split(',');
    batches.push(ids);
    // Return the nodes in reverse order to exercise the caller's ordering.
    const node = fixture.nodes['1:4'];
    const nodes = Object.fromEntries([...ids].reverse().map((id) => [id, { ...node, document: { ...node.document, id } }]));
    return json({ ...fixture, nodes });
  };
  return { checks, batches };
}

test('three cold nodes share one metadata check and one fetch, then hit per-node cache entries', async (t) => {
  const { checks, batches } = stubNodes(t);
  const ids = ['2:3', '1:4', '6:7'];
  const read = (now) => fetchNodes(KEY, ids, 2, { now });
  const cold = await read(1000);
  assert.equal(checks.length, 1);
  assert.deepEqual(batches, [ids]);
  assert.deepEqual(cold.map(({ data }) => Object.keys(data.nodes)), ids.map((id) => [id]));
  assert.ok(cold.every(({ cached }) => !cached));

  const single = await fetchNode(KEY, ids[1], 2, { now: 2100 });
  assert.equal(single.cached, true);
  assert.deepEqual(single.data, cold[1].data);
  assert.ok((await read(3000)).every(({ cached, checkedSecondsAgo }) => cached && checkedSecondsAgo === 2));
  assert.equal(checks.length, 1);
  assert.deepEqual(batches, [ids]);

  assert.ok((await read(601000)).every(({ cached }) => cached));
  assert.equal(checks.length, 2);
  assert.deepEqual(batches, [ids]);

  const mixed = await fetchNodes(KEY, [ids[0], '3:2', ids[0], '4:2'], 2, { now: 602000 });
  assert.deepEqual(mixed.map(({ cached }) => cached), [true, false, true, false]);
  assert.equal(checks.length, 2);
  assert.deepEqual(batches, [ids, ['3:2', '4:2']]);
});

test('batch chunks after 50 misses with only one metadata check', async (t) => {
  const { checks, batches } = stubNodes(t);
  const ids = Array.from({ length: 51 }, (_, i) => `1:${i}`);
  const results = await fetchNodes(KEY, ids, 2, { now: 1000 });
  assert.equal(checks.length, 1);
  assert.deepEqual(batches, [ids.slice(0, 50), ids.slice(50)]);
  assert.deepEqual(results.map(({ data }) => Object.keys(data.nodes)[0]), ids);
});

test('batch also chunks long encoded instance ids', async (t) => {
  const { checks, batches } = stubNodes(t);
  const ids = Array.from({ length: 20 }, (_, i) => `I1:${i}${';2:3'.repeat(60)}`);
  await fetchNodes(KEY, ids, 2, { now: 1000 });
  assert.equal(checks.length, 1);
  assert.equal(batches.length, 2);
  assert.deepEqual(batches.flat(), ids);
});

test('warm cache makes zero fetches until TTL expiry, then only rechecks metadata', async (t) => {
  harness(t);
  const calls = [];
  const path = `/files/${KEY}?depth=2`;
  const metadata = `/v1/files/${KEY}?depth=1`;
  const read = (now) => fetchCached(KEY, 'file-depth2', path, { now });
  const respond = online('T1', { name: 'Doc', document: { children: [] } });
  globalThis.fetch = (input) => {
    calls.push(new URL(input).pathname + new URL(input).search);
    return respond(input);
  };
  const cold = await read(1000);
  assert.equal(cold.cached, false);
  assert.equal(cold.unverified, undefined);
  assert.equal(cold.data.name, 'Doc');
  assert.deepEqual(calls.splice(0), [metadata, `/v1${path}`]);

  const warm = await read(600000);
  assert.equal(warm.cached, true);
  assert.equal(warm.unverified, undefined);
  assert.equal(warm.data.name, 'Doc');
  assert.equal(warm.lastModified, 'T1');
  assert.equal(warm.checkedSecondsAgo, 599);
  assert.deepEqual(calls, []);

  const expired = await read(601000);
  assert.equal(expired.cached, true);
  assert.equal(expired.checkedSecondsAgo, undefined);
  assert.deepEqual(calls.splice(0), [metadata]);
  assert.equal((await read(603000)).checkedSecondsAgo, 2);
  assert.deepEqual(calls, []);
});

test('TTL 0 and fresh always check, while maxAge overrides the environment', async (t) => {
  harness(t);
  const path = `/files/${KEY}?depth=2`;
  const read = (options) => fetchCached(KEY, 'file-depth2', path, { now: 1000, ...options });
  globalThis.fetch = online('T1', { name: 'Doc' });
  await read();
  let checks = 0;
  globalThis.fetch = async (input) => {
    assert.equal(new URL(input).search, '?depth=1');
    checks++;
    return json({ lastModified: 'T1' });
  };
  process.env.FIGMA_BRIDGE_META_TTL = '0';
  await read();
  await read();
  assert.equal(checks, 2);
  assert.equal((await read({ maxAge: 10 })).checkedSecondsAgo, 0);
  assert.equal(checks, 2);
  await read({ maxAge: 10, fresh: true });
  await read({ maxAge: 10, fresh: true });
  assert.equal(checks, 4);
  process.env.FIGMA_BRIDGE_META_TTL = '10';
  await read({ maxAge: 0 });
  assert.equal(checks, 5);
});

test('a changed lastModified invalidates the cache', async (t) => {
  harness(t);
  globalThis.fetch = online('T1', { name: 'Doc', document: { children: [] } });
  await fetchCached(KEY, 'file-depth2', '/files/' + KEY + '?depth=2');
  globalThis.fetch = online('T2', { name: 'Doc v2', document: { children: [] } });
  const fresh = await fetchCached(KEY, 'file-depth2', '/files/' + KEY + '?depth=2', { fresh: true });
  assert.equal(fresh.cached, false);
  assert.equal(fresh.data.name, 'Doc v2');
});

test('a failing metadata check falls back to the cached copy, flagged unverified', async (t) => {
  harness(t);
  globalThis.fetch = online('T1', { name: 'Doc', document: { children: [] } });
  await fetchCached(KEY, 'file-depth2', '/files/' + KEY + '?depth=2', { now: 1000 });

  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('simulated ENETUNREACH'); };
  const fallback = await fetchCached(KEY, 'file-depth2', '/files/' + KEY + '?depth=2', { now: 601000 });
  assert.equal(fallback.cached, true);
  assert.equal(fallback.unverified, true);
  assert.equal(fallback.data.name, 'Doc');
  assert.equal(fallback.lastModified, 'T1');
  assert.equal(calls, 1);
  assert.equal((await fetchCached(KEY, 'file-depth2', '/files/' + KEY + '?depth=2', { now: 601001 })).unverified, true);
  assert.equal(calls, 2, 'failure does not refresh the stored timestamp');
});

test('a failing request with no cache keeps the original error', async (t) => {
  harness(t);
  globalThis.fetch = async () => { throw new Error('simulated ENETUNREACH'); };
  await assert.rejects(() => fetchCached(KEY, 'file-depth2', '/files/' + KEY + '?depth=2'), /ENETUNREACH/);
});

test('cache paths can never escape the cache root', async (t) => {
  const root = harness(t);
  globalThis.fetch = online('T1', { name: 'Doc', document: { children: [] } });
  await assert.rejects(() => fetchCached('..', 'x', '/files/x'), /outside/);
  await assert.rejects(() => fetchCached('../../tmp/evil', 'x', '/files/x'), /outside/);
  await assert.rejects(() => fetchCached('/tmp/evil', 'x', '/files/x'), /outside/);
  assert.equal(root, process.env.FIGMA_BRIDGE_CACHE_DIR);
});

test('an API error surfaces status and body slice, never the token', async (t) => {
  harness(t); // sets FIGMA_API_KEY = 'test-token'
  globalThis.fetch = async () => new Response(JSON.stringify({ err: 'Invalid token' }), { status: 403 });
  await assert.rejects(
    () => fetchCached('KeyE', 'file-depth2', '/files/KeyE?depth=2'),
    (e) => {
      assert.match(e.message, /Figma API 403/);
      assert.ok(e.message.includes('Invalid token'), 'the response body should be quoted (200-char slice)');
      assert.ok(!e.message.includes('test-token'), 'the API token must never appear in the error message');
      return true;
    },
  );
});

test('a missing node id is reported, not cached, and does not fail its batch', async (t) => {
  harness(t);
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/frame.json', import.meta.url), 'utf8'));
  let batches = 0;
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    if (url.pathname === `/v1/files/${KEY}`) return json({ lastModified: fixture.lastModified });
    batches++;
    return json({ ...fixture, nodes: { '1:4': fixture.nodes['1:4'], '9:9': null } });
  };

  const [found, missing] = await fetchNodes(KEY, ['1:4', '9:9'], 2, { now: 1000 });
  assert.equal(found.cached, false);
  assert.equal(missing.notFound, true);
  const again = await fetchNodes(KEY, ['1:4', '9:9'], 2, { now: 2000 });
  assert.equal(again[0].cached, true);
  assert.equal(again[1].notFound, true, 'the missing id is fetched again, never served from cache');
  assert.equal(batches, 2);
});
