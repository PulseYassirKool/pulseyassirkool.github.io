import test from 'node:test';
import assert from 'node:assert/strict';
import { handle, hashPassword } from '../src/index.js';
import { SyncCoordinator, snapshotChunkKey, validateSnapshot } from '../src/snapshot.js';

const kvStore = new Map();
const kv = {
  get: async (k, t) => (kvStore.has(k) ? (t === 'json' ? JSON.parse(kvStore.get(k)) : kvStore.get(k)) : null),
  put: async (k, v) => { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
  delete: async (k) => { kvStore.delete(k); },
};
// Durable Object réel + stockage simulé.
const doStore = new Map();
const doState = { storage: {
  get: async (k) => doStore.get(k),
  put: async (k, v) => { doStore.set(k, v); },
  delete: async (k) => { doStore.delete(k); },
  setAlarm: async () => {},
} };
let env;
const coordinator = new SyncCoordinator(doState, null);
const envBase = {
  PULSE_KV: kv, JWT_SECRET: 'x'.repeat(40), LEGACY_SALT: 'SEL::', ALLOWED_ORIGIN: 'https://app.test',
  SYNC_COORDINATOR: { idFromName: () => 'global', get: () => ({ fetch: (u, o) => coordinator.fetch(new Request(u, o)) }) },
};
env = envBase; coordinator.env = env;
const call = (method, path, body, token) => handle(new Request('https://api.test' + path, {
  method, body: body ? JSON.stringify(body) : undefined,
  headers: { Origin: 'https://app.test', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
}), env).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})) }));

let ownerToken; let amToken;
test.before(async () => {
  kvStore.set('accounts', JSON.stringify([
    { username: 'proprio', hash: await hashPassword('Secret-Proprio-1'), role: 'owner', displayName: 'P', amName: null },
    { username: 'omar.beldi', hash: await hashPassword('Omar-Password-2'), role: 'am', displayName: 'Omar Beldi', amName: 'Omar Beldi' },
  ]));
  kvStore.set('config', JSON.stringify({ live: {}, kool: {} }));
  ownerToken = (await call('POST', '/api/login', { username: 'proprio', password: 'Secret-Proprio-1' })).json.token;
  amToken = (await call('POST', '/api/login', { username: 'omar.beldi', password: 'Omar-Password-2' })).json.token;
  // Snapshot v1 : portefeuille Omar = Resto A ; data-nov contient A et B.
  const manifest = {
    version: 'v1', finishedAt: '2026-12-07T00:00:00Z', counts: { 'yassir:data-nov': 2 },
    tabsMeta: { 'yassir:portfolios': ['Omar Beldi', 'Nour Ali'], 'yassir:data-nov': ['Novembre'] },
  };
  doStore.set('activeVersion', 'v1'); doStore.set('manifest', manifest);
  kvStore.set(snapshotChunkKey('v1', 'yassir', 'portfolios', 'Omar Beldi', 0),
    JSON.stringify({ headers: ['Ville', 'Segment', 'Restaurant'], rows: [['Tunis', 'Food', 'Resto A']], done: true }));
  kvStore.set(snapshotChunkKey('v1', 'yassir', 'data-nov', 'Novembre', 0),
    JSON.stringify({
      headers: ['order id', 'order day', 'restaurant name', 'APP'],
      rows: [['1', '2026-11-01', 'Resto A', 'Yassir'], ['2', '2026-11-01', 'Resto B', 'Yassir']],
      done: true,
    }));
});

test('snapshot mode off par défaut -> fallback, site inchangé', async () => {
  const r = await call('GET', '/api/snapshot/data-nov?brand=yassir&tab=Novembre&slice=0', null, ownerToken);
  assert.equal(r.status, 404);
  assert.equal(r.json.fallback, true);
  const st = await call('GET', '/api/snapshot/status', null, ownerToken);
  assert.equal(st.json.snapshotMode, 'off');
  assert.equal(st.json.activeVersion, 'v1');
});

test('trigger + mode réservés au propriétaire', async () => {
  assert.equal((await call('POST', '/api/snapshot/sync', {}, amToken)).status, 403);
  assert.equal((await call('POST', '/api/snapshot/mode', { mode: 'all' }, amToken)).status, 403);
  assert.equal((await call('POST', '/api/snapshot/mode', { mode: 'proprio' }, ownerToken)).status, 200);
  // Mode proprio : AM en fallback, proprio lit le snapshot.
  assert.equal((await call('GET', '/api/snapshot/data-nov?brand=yassir&tab=Novembre&slice=0', null, amToken)).status, 404);
  const own = await call('GET', '/api/snapshot/data-nov?brand=yassir&tab=Novembre&slice=0', null, ownerToken);
  assert.equal(own.status, 200);
  assert.equal(own.json.rows.length, 2);
  assert.equal(own.json.snapshotVersion, 'v1');
});

test('mode all : AM filtré, aucune fuite hors portefeuille', async () => {
  await call('POST', '/api/snapshot/mode', { mode: 'all' }, ownerToken);
  const r = await call('GET', '/api/snapshot/data-nov?brand=yassir&tab=Novembre&slice=0', null, amToken);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.rows.map((x) => x[2]), ['Resto A']);
  const tabs = await call('GET', '/api/snapshot/portfolios?brand=yassir&tabs=1', null, amToken);
  assert.deepEqual(tabs.json.tabs, ['Omar Beldi']);
  assert.equal((await call('GET', '/api/snapshot/data-nov?brand=yassir&tab=Novembre&slice=0')).status, 401);
});

test('snapshot absent -> fallback explicite', async () => {
  doStore.delete('activeVersion'); doStore.delete('manifest');
  const r = await call('GET', '/api/snapshot/data-nov?brand=yassir&tab=Novembre&slice=0', null, ownerToken);
  assert.equal(r.status, 404);
  assert.equal(r.json.fallback, true);
});

test('validation anti-rétrécissement + échec onglet', () => {
  assert.equal(validateSnapshot({ failedTabs: 0, counts: { a: 1000 } }, { counts: { a: 1000 } }).ok, true);
  assert.equal(validateSnapshot({ failedTabs: 0, counts: { a: 500 } }, { counts: { a: 1000 } }).ok, false);
  assert.equal(validateSnapshot({ failedTabs: 1, counts: {} }, null).ok, false);
});
