import test from 'node:test';
import assert from 'node:assert/strict';
import workerDefault, { handle, hashPassword, scheduled } from '../src/index.js';
import { SyncCoordinator, snapshotChunkKey, snapshotSliceMetaKey, hashSnapshotChunk, validateSnapshot, SNAPSHOT_MAX_RETRIES, SNAPSHOT_PLAN } from '../src/snapshot.js';
import { generateKeyPairSync } from 'node:crypto';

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
  setAlarm: async (t) => { alarmTimes.push(t); },
} };
const alarmTimes = [];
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
  // Onglet ignoré (en-têtes invalides) : ne bloque pas, mais
  // l'anti-rétrécissement protège toujours si les données valides chutent.
  assert.equal(validateSnapshot({ failedTabs: 0, skippedTabs: ['kool:details-kool:30-06 dec'], counts: { a: 1000 } }, { counts: { a: 1000 } }).ok, true);
  assert.equal(validateSnapshot({ failedTabs: 0, skippedTabs: ['kool:details-kool:30-06 dec'], counts: { a: 500 } }, { counts: { a: 1000 } }).ok, false);
});

// Régression live 2026-12-07 : building disparaissait sans activeVersion ni
// erreur (1re erreur d'alarme = abandon + lastFailed jamais exposé).
test('alarme : erreur transitoire reprise, pas abandon, statut visible', async () => {
  doStore.delete('building'); doStore.delete('lastFailed');
  kvStore.set('config', JSON.stringify({ live: {}, kool: {} })); // plan sans ID -> 502
  const start = await call('POST', '/api/snapshot/sync', {}, ownerToken);
  assert.equal(start.status, 200);
  const version = start.json.version;
  await coordinator.alarm();
  // Building toujours là, reprise comptée, erreur visible dans le statut.
  assert.ok(doStore.get('building'), 'building abandonné sur 1re erreur');
  assert.equal(doStore.get('building').retries, 1);
  let st = await call('GET', '/api/snapshot/status', null, ownerToken);
  assert.equal(st.json.building.version, version);
  assert.ok(st.json.building.lastError, 'lastError building absent du statut');
  assert.ok(alarmTimes.length > 0, 'alarme de reprise non programmée');

  // Reprise réussie : config réparée + Sheets simulé -> tabs puis tranche KV.
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({
    type: 'service_account', client_email: 'sa@test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  kvStore.set('config', JSON.stringify({
    live: { PORTFOLIOS_SHEET_ID: 'sheet1234567890', PORTFOLIOS_TABS: [{ am: 'Omar Beldi', tab: 'Omar Beldi' }] },
    kool: {},
  }));
  coordinator.fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'tok', expires_in: 3600 });
    if (u.includes('fields=sheets.properties')) return Response.json({ sheets: [{ properties: { sheetId: 1, title: 'Omar Beldi' } }] });
    return Response.json({ values: [['Ville', 'Segment', 'Restaurant'], ['Tunis', 'Food', 'Resto A']] });
  };
  await coordinator.alarm(); // tabs
  assert.deepEqual(doStore.get('building').tabs, ['Omar Beldi']);
  assert.equal(doStore.get('building').retries, 0);
  await coordinator.alarm(); // tranche 0 -> chunk KV
  assert.ok(kvStore.has(snapshotChunkKey(version, 'yassir', 'portfolios', 'Omar Beldi', 0)), 'chunk absent');
  assert.equal(doStore.get('building').counts['yassir:portfolios'], 1);
  coordinator.fetchImpl = null;
});

test('alarme : épuisement des reprises -> failedVersion + lastError au statut', async () => {
  const b = doStore.get('building');
  assert.ok(b, 'building absent avant épuisement');
  kvStore.set('config', JSON.stringify({ live: {}, kool: {} }));
  b.tabs = null; b.retries = SNAPSHOT_MAX_RETRIES;
  doStore.set('building', b);
  await coordinator.alarm();
  assert.equal(doStore.get('building'), undefined);
  const st = await call('GET', '/api/snapshot/status', null, ownerToken);
  assert.equal(st.json.building, null);
  assert.equal(st.json.failedVersion, b.version);
  assert.ok(st.json.lastError, 'lastError absent du statut après échec');
  assert.ok(st.json.lastFailed && st.json.lastFailed.step, 'étape échec absente');
});

// Régression live 2026-12-07 : synchro serveur morte à 324 tranches sur
// kool:details-kool:30-06 dec:0 — onglet du classeur Détails portant les
// en-têtes Data Kool (Annulée?…) au lieu des en-têtes Détails. Le front
// ignore les onglets aux en-têtes invalides ; le snapshot doit faire
// pareil, enregistrer skippedTabs et activer les données valides.
test('alarme : onglet en-têtes invalides ignoré, données valides activées', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({
    type: 'service_account', client_email: 'sa@test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  kvStore.set('config', JSON.stringify({ live: {}, kool: { ORDER_ITEMS_SHEET_ID: 'details123456789' } }));
  doStore.delete('lastFailed');
  doStore.set('activeVersion', 'v-prev');
  doStore.set('manifest', { version: 'v-prev', counts: { 'kool:details-kool': 2 }, tabsMeta: {}, skippedTabs: [] });
  doStore.set('building', {
    version: 'v-skip', startedAt: new Date().toISOString(),
    planIdx: SNAPSHOT_PLAN.length - 1, // kool:details-kool
    tabs: null, tabIdx: 0, slice: 0, counts: {}, failedTabs: 0, skippedTabs: [],
    chunks: 0, tabsMeta: {}, retries: 0, lastError: null, step: null,
  });
  coordinator.fetchImpl = async (url) => {
    const u = decodeURIComponent(String(url));
    if (u.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'tok', expires_in: 3600 });
    if (u.includes('fields=sheets.properties')) {
      return Response.json({ sheets: [
        { properties: { sheetId: 1, title: '30-06 dec' } },
        { properties: { sheetId: 2, title: 'Feuille 1' } },
      ] });
    }
    if (u.includes('30-06 dec')) {
      // En-têtes Data Kool mal placés dans le classeur Détails.
      return Response.json({ values: [
        ['Annulée?', 'Lost Order', 'Raison', 'date', 'N° commande', 'ID Client', 'Restaurant', 'Montant Hors Frais', 'Remise'],
        ['Non', '', '', '2026-12-06', 'X1', 'C1', 'Resto A', 20, 0],
      ] });
    }
    return Response.json({ values: [
      ['Order_id', 'date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit price'],
      ['X1', '2026-12-06', 'Resto A', 'Pizza', 'Pizza Tonno', 1, 23.5],
      ['X2', '2026-12-06', 'Resto A', 'Pizza', 'Pizza Polo', 2, 20],
    ] });
  };
  await coordinator.alarm(); // tabs
  await coordinator.alarm(); // onglet invalide -> ignoré, pas d'échec
  assert.equal(doStore.get('building').failedTabs, 0, 'onglet invalide compté en échec');
  assert.deepEqual(doStore.get('building').skippedTabs, ['kool:details-kool:30-06 dec']);
  await coordinator.alarm(); // onglet valide -> chunk
  await coordinator.alarm(); // finish -> bascule
  coordinator.fetchImpl = null;
  assert.equal(doStore.get('building'), undefined);
  assert.equal(doStore.get('activeVersion'), 'v-skip', 'version valide non activée');
  const manifest = doStore.get('manifest');
  assert.deepEqual(manifest.skippedTabs, ['kool:details-kool:30-06 dec']);
  assert.equal(manifest.counts['kool:details-kool'], 2);
  assert.deepEqual(manifest.tabsMeta['kool:details-kool'], ['Feuille 1'], 'onglet invalide encore dans tabsMeta');
  assert.ok(kvStore.has(snapshotChunkKey('v-skip', 'kool', 'details-kool', 'Feuille 1', 0)), 'chunk valide absent');
  assert.ok(!kvStore.has(snapshotChunkKey('v-skip', 'kool', 'details-kool', '30-06 dec', 0)), 'chunk invalide écrit');
  const st = await call('GET', '/api/snapshot/status', null, ownerToken);
  assert.deepEqual(st.json.skippedTabs, ['kool:details-kool:30-06 dec'], 'skippedTabs absent du statut');
  assert.equal(st.json.activeVersion, 'v-skip');
});


// Incrémental horaire : tranche grosse source inchangée (hash identique)
// réutilise le chunk KV de l'ancienne version, zéro écriture ; le
// manifeste pointe dessus et la lecture suit la référence.
test('incrémental : chunk inchangé réutilisé, lecture via ancienne version', async () => {
  const prevChunkRaw = kvStore.get(snapshotChunkKey('v-skip', 'kool', 'details-kool', 'Feuille 1', 0));
  assert.ok(prevChunkRaw, 'chunk précédent absent');
  const hash = hashSnapshotChunk(prevChunkRaw);
  doStore.set('activeVersion', 'v-skip');
  doStore.set('manifest', {
    version: 'v-skip', counts: { 'kool:details-kool': 2 }, tabsMeta: { 'kool:details-kool': ['Feuille 1'] },
    skippedTabs: [], sliceMeta: {}, // manifeste pré-incrémental : bootstrap par hash du chunk KV
  });
  doStore.delete('kvWriteDay');
  doStore.set('building', {
    version: 'v-incr', startedAt: new Date().toISOString(), trigger: 'cron',
    planIdx: SNAPSHOT_PLAN.length - 1, tabs: ['Feuille 1'], tabIdx: 0, slice: 0,
    counts: {}, failedTabs: 0, skippedTabs: [], chunks: 0,
    tabsMeta: { 'kool:details-kool': ['Feuille 1'] }, sliceMeta: {}, reusedChunks: 0, kvWrites: 0,
    retries: 0, lastError: null, step: null,
  });
  coordinator.fetchImpl = async (url) => {
    const u = decodeURIComponent(String(url));
    if (u.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'tok', expires_in: 3600 });
    return Response.json({ values: [
      ['Order_id', 'date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit price'],
      ['X1', '2026-12-06', 'Resto A', 'Pizza', 'Pizza Tonno', 1, 23.5],
      ['X2', '2026-12-06', 'Resto A', 'Pizza', 'Pizza Polo', 2, 20],
    ] });
  };
  await coordinator.alarm(); // tranche inchangée -> réutilisée
  assert.equal(doStore.get('building').reusedChunks, 1, 'chunk non réutilisé');
  assert.equal(doStore.get('building').kvWrites, 0, 'écriture KV malgré réutilisation');
  assert.ok(!kvStore.has(snapshotChunkKey('v-incr', 'kool', 'details-kool', 'Feuille 1', 0)), 'chunk réécrit');
  await coordinator.alarm(); // finish -> bascule
  coordinator.fetchImpl = null;
  assert.equal(doStore.get('activeVersion'), 'v-incr');
  const manifest = doStore.get('manifest');
  assert.equal(manifest.reusedChunks, 1);
  assert.equal(manifest.sliceMeta[snapshotSliceMetaKey('kool', 'details-kool', 'Feuille 1', 0)].v, 'v-skip');
  const st = await call('GET', '/api/snapshot/status', null, ownerToken);
  assert.equal(st.json.reusedChunks, 1);
  // Lecture : suit la référence vers le chunk v-skip.
  const r = await call('GET', '/api/snapshot/details-kool?brand=kool&tab=Feuille%201&slice=0', null, ownerToken);
  assert.equal(r.status, 200);
  assert.equal(r.json.rows.length, 2);
  assert.equal(r.json.snapshotVersion, 'v-incr');
});

// Petites feuilles : réécrites à chaque run même si inchangées
// (portefeuilles/commissions/offres visibles vite après changement proprio).
test('incrémental : petite feuille toujours réécrite', async () => {
  kvStore.set('config', JSON.stringify({
    live: { PORTFOLIOS_SHEET_ID: 'sheet1234567890', PORTFOLIOS_TABS: [{ am: 'Omar Beldi', tab: 'Omar Beldi' }] },
    kool: {},
  }));
  doStore.set('building', {
    version: 'v-small', startedAt: new Date().toISOString(), trigger: 'cron',
    planIdx: 0, tabs: ['Omar Beldi'], tabIdx: 0, slice: 0,
    counts: {}, failedTabs: 0, skippedTabs: [], chunks: 0, tabsMeta: {},
    sliceMeta: {}, reusedChunks: 0, kvWrites: 0, retries: 0, lastError: null, step: null,
  });
  coordinator.fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'tok', expires_in: 3600 });
    return Response.json({ values: [['Ville', 'Segment', 'Restaurant'], ['Tunis', 'Food', 'Resto A']] });
  };
  await coordinator.alarm();
  coordinator.fetchImpl = null;
  assert.equal(doStore.get('building').reusedChunks, 0);
  assert.equal(doStore.get('building').kvWrites, 1);
  assert.ok(kvStore.has(snapshotChunkKey('v-small', 'yassir', 'portfolios', 'Omar Beldi', 0)));
  doStore.delete('building');
});

// Cron horaire : scheduled() démarre, 2e cron saute si building,
// garde budget écritures KV, lastCron visible au statut.
test('cron horaire : démarrage, skip building, skip budget, lastCron', async () => {
  doStore.delete('building'); doStore.delete('kvWriteDay'); doStore.delete('lastCron');
  await scheduled({}, env, { waitUntil: () => {} });
  assert.ok(doStore.get('building'), 'cron sans building');
  assert.equal(doStore.get('building').trigger, 'cron');
  assert.equal(doStore.get('lastCron').result, 'started');
  await workerDefault.scheduled({}, env, { waitUntil: () => {} });
  assert.equal(doStore.get('lastCron').result, 'skipped-building');
  doStore.delete('building');
  doStore.set('kvWriteDay', { day: new Date().toISOString().slice(0, 10), count: 899 });
  await scheduled({}, env, { waitUntil: () => {} });
  assert.equal(doStore.get('building'), undefined, 'cron démarré malgré budget');
  assert.equal(doStore.get('lastCron').result, 'skipped-budget');
  const st = await call('GET', '/api/snapshot/status', null, ownerToken);
  assert.equal(st.json.lastCron.result, 'skipped-budget');
  doStore.delete('kvWriteDay');
});
