import test from 'node:test';
import assert from 'node:assert/strict';
import workerDefault, { handle, hashPassword, scheduled } from '../src/index.js';
import { SyncCoordinator, snapshotChunkKey, snapshotSliceMetaKey, hashSnapshotChunk, validateSnapshot, SNAPSHOT_MAX_RETRIES, SNAPSHOT_PLAN, saveAggMatchedDelta, loadAggMatched, deleteAggMatched, DO_STORAGE_VALUE_MAX_BYTES, snapshotFailureSummary } from '../src/snapshot.js';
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

// Régression 2026-12-10 : alias Wok Time → Wok N Roll seulement côté front,
// le filtre portefeuille serveur jetait les commandes Wok Time de l'AM
// (Kool Omar AM 17 300/14 345 contre proprio 17 314/14 355, W49 +12/+8).
test('mode all : alias Wok Time gardé pour l’AM propriétaire de Wok N Roll (data + détails)', async () => {
  const manifest = {
    version: 'v2', finishedAt: '2026-12-10T00:00:00Z', counts: {},
    tabsMeta: { 'kool:portfolios': ['Omar Beldi'], 'kool:data-kool': ['Data'], 'kool:details-kool': ['Détails'] },
  };
  doStore.set('activeVersion', 'v2'); doStore.set('manifest', manifest);
  kvStore.set(snapshotChunkKey('v2', 'kool', 'portfolios', 'Omar Beldi', 0),
    JSON.stringify({ headers: ['Ville', 'Segment', 'Restaurant'], rows: [['Aouina', 'Food', 'Wok N Roll']], done: true }));
  kvStore.set(snapshotChunkKey('v2', 'kool', 'data-kool', 'Data', 0),
    JSON.stringify({
      headers: ['Annulée?', 'Date', 'N° commande', 'Restaurant', 'Montant Hors Frais', 'Remise'],
      rows: [
        ['', '30/11/2026', 'K1', 'Wok Time', '20', '0'],
        ['', '01/12/2026', 'K2', '  wok   time ', '20', '0'],
        ['', '01/12/2026', 'K3', 'Wok N Roll', '20', '0'],
        ['', '01/12/2026', 'K4', 'Resto Autre', '20', '0'],
        ['', '01/12/2026', 'K5', 'Wok Time Express', '20', '0'],
      ],
      done: true,
    }));
  kvStore.set(snapshotChunkKey('v2', 'kool', 'details-kool', 'Détails', 0),
    JSON.stringify({
      headers: ['Order_id', 'date', 'Restaurant', 'Category', 'Article'],
      rows: [['K1', '30/11/2026', 'Wok Time', 'Food', 'Nouilles'], ['K4', '01/12/2026', 'Resto Autre', 'Food', 'Pizza']],
      done: true,
    }));
  const r = await call('GET', '/api/snapshot/data-kool?brand=kool&tab=Data&slice=0', null, amToken);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.rows.map((x) => x[2]), ['K1', 'K2', 'K3'], 'Wok Time doit passer, hors portefeuille non');
  const d = await call('GET', '/api/snapshot/details-kool?brand=kool&tab=Détails&slice=0', null, amToken);
  assert.equal(d.status, 200);
  assert.deepEqual(d.json.rows.map((x) => x[0]), ['K1'], 'détails Wok Time gardés, autres non');
  // Restaurer v1 pour les tests suivants.
  doStore.set('activeVersion', 'v1');
  doStore.set('manifest', {
    version: 'v1', finishedAt: '2026-12-07T00:00:00Z', counts: { 'yassir:data-nov': 2 },
    tabsMeta: { 'yassir:portfolios': ['Omar Beldi', 'Nour Ali'], 'yassir:data-nov': ['Novembre'] },
  });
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
    planIdx: SNAPSHOT_PLAN.findIndex((x) => x.brand === 'kool' && x.source === 'details-kool'),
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
  doStore.get('building').planIdx = SNAPSHOT_PLAN.length; // sauter data-kool (après détails)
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
    planIdx: SNAPSHOT_PLAN.findIndex((x) => x.brand === 'kool' && x.source === 'details-kool'), tabs: ['Feuille 1'], tabIdx: 0, slice: 0,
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
  doStore.get('building').planIdx = SNAPSHOT_PLAN.length; // sauter data-kool (après détails)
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

// Agrégats globaux quotidiens : période Global AM (bug 2026-12-08,
// période 01–03/12 affichait le total Tout, CA/offres portefeuille).
test('globalAggDaily : Yassir + Kool par jour opérationnel, CA/offres/food/market', async () => {
  const { emptyAggCtx, aggIngestContext, aggIngestKoolDetails, aggIngestData, aggTotalsFromDaily } =
    await import('../src/snapshot.js');
  const ctx = emptyAggCtx();
  aggIngestContext(ctx, 'yassir', 'commissions', ['Restaurant', 'Commission', 'APP'],
    [['Resto A', '0,20', 'Yassir'], ['Resto K', '0,25', 'Kool']]);
  aggIngestContext(ctx, 'kool', 'commissions', ['Restaurant', 'Commission', 'APP'],
    [['Resto A', '0,20', 'Yassir'], ['Resto K', '0,25', 'Kool']]);
  aggIngestContext(ctx, 'kool', 'offres',
    ['Area', 'Restaurant', 'Responsable AM', 'C%', 'Tag', 'Participation de C %', "Détails de l'offre", 'Start Date', 'End Date', 'APP'],
    [['Tunis', 'Resto K', 'Omar', '0,20', 'Discount', '0,10', '20% toute la carte', '2026-12-01', '2026-12-31', 'Kool']]);
  const daily = {};
  const yHeaders = ['order day', 'order time', 'order id', 'restaurant name', 'services', 'status',
    'item total', 'Total Food', 'coupon admin', 'coupon restaurant', 'coupon discount',
    'Discount Amount', 'Discount Type', 'Discount Type Provider', 'Food Category', 'amount to restaurant'];
  aggIngestData(daily, ctx, 'yassir', yHeaders, [
    // 01/12 00:30 -> jour opérationnel 30/11, offre Percentage restaurant, CA 20% x 100
    ['2026-12-01', '00:30', 'YAF-1', 'Resto A', 'Food', 'Delivered', 100, 80, 0, 0, 0, 20, 'Percentage', 'restaurant', '', 64],
    // 02/12 Market livrée, CA 5% x 200, pas d'offre
    ['2026-12-02', '12:00', 'YAF-2', 'MG Market X', 'Market', 'Delivered', 200, 200, 0, 0, 0, 0, '', '', '', 190],
    // 02/12 annulée : reçue seulement, CA reçues compté
    ['2026-12-02', '13:00', 'YAF-3', 'Resto A', 'Food', 'Cancelled', 50, 50, 0, 0, 0, 0, '', '', '', 40],
    // 05/12 hors période 01-03/12
    ['2026-12-05', '12:00', 'YAF-4', 'Resto A', 'Food', 'Delivered', 100, 100, 0, 0, 0, 0, '', '', 'Super Promo', 80],
  ], null);
  assert.equal(daily.yassir['2026-11-30'].received, 1);
  assert.equal(daily.yassir['2026-11-30'].offres, 1);
  assert.equal(daily.yassir['2026-11-30'].caDelivered, 16); // 20% x (80+0)
  assert.equal(daily.yassir['2026-12-02'].marketDelivered, 1);
  assert.equal(daily.yassir['2026-12-02'].received, 2);
  assert.equal(daily.yassir['2026-12-02'].caDelivered, 10); // Market 5%
  const period = ['2026-12-01', '2026-12-02', '2026-12-03']
    .reduce((a, d) => a + (daily.yassir[d] ? daily.yassir[d].received : 0), 0);
  assert.equal(period, 2, 'période 01-03/12 != total Tout');
  assert.equal(aggTotalsFromDaily(daily).yassir.received, 4);

  // Kool : détails matchés Bogof + règle toute la carte, CA = taux x (J+L)
  aggIngestContext(ctx, 'kool', 'bogof',
    ['Area', 'Restaurant', 'Responsable AM', 'C%', 'C% Globale', 'Article', 'Prix article', '2ème Article', 'Participation 2ème article'],
    [['Tunis', 'Resto B', 'Omar', '20', '', 'Pizza', '20', '20', '5']]);
  const matched = new Map();
  aggIngestKoolDetails(ctx,
    ['Order_id', 'date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit price', 'Discount Price', 'Original Price', 'Type'],
    [['K-2', '2026-12-02', 'Resto B', 'Buy 1 Get 1 Free', 'Pizza', 1, 0, 0, 20, '']],
    matched);
  assert.ok(matched.has('k-2'), 'commande Bogof non matchée');
  const kHeaders = ['Annulée?', 'Lost Order', 'Raison', 'date', 'N commande', 'ID Client', 'Restaurant',
    'Exclusivity', 'Livreur', 'Montant Hors Frais De Livraison', 'Frais Livraison', 'Remise'];
  aggIngestData(daily, ctx, 'kool', kHeaders, [
    ['Non', '', '', '2026-12-02 12:00:00', 'K-1', 'c1', 'Resto K', '', '', 80, 5, 20], // toute la carte, CA 25% x 100
    ['Non', '', '', '2026-12-02 13:00:00', 'K-2', 'c2', 'Resto B', '', '', 20, 5, 0], // Bogof, sans taux CA 0
    ['Oui', '', '', '2026-12-02 14:00:00', 'K-3', 'c3', 'Resto K', '', '', 40, 5, 0], // annulée
  ], matched);
  assert.equal(daily.kool['2026-12-02'].received, 3);
  assert.equal(daily.kool['2026-12-02'].delivered, 2);
  assert.equal(daily.kool['2026-12-02'].offres, 2);
  assert.equal(daily.kool['2026-12-02'].caDelivered, 25);
  assert.equal(daily.kool['2026-12-02'].gmvDelivered, 120); // (80+20)+(20+0)
});

// Régressions écarts live 09/12 (période 01-03/12 vs proprio Global) :
// doublons inter-onglets, fenêtre active, matching Kool par restaurant
// de commande.
test('globalAggDaily régressions : doublon dernière ligne gagne, fenêtre active, Kool article resto commande', async () => {
  const { emptyAggCtx, aggIngestContext, aggIngestKoolDetails, aggIngestData } =
    await import('../src/snapshot.js');
  const ctx = emptyAggCtx();
  aggIngestContext(ctx, 'yassir', 'commissions', ['Restaurant', 'Commission', 'APP'],
    [['Resto A', '0,20', 'Yassir']]);
  const daily = {};
  const yHeaders = ['order day', 'order time', 'order id', 'restaurant name', 'services', 'status',
    'item total', 'item total', 'Total Food', 'coupon admin', 'coupon restaurant', 'coupon discount',
    'Discount Amount', 'Discount Type', 'Discount Type Provider', 'Food Category', 'amount to restaurant'];
  // Même commande dans deux onglets : la dernière ligne écrase (front).
  aggIngestData(daily, ctx, 'yassir', yHeaders, [
    ['2026-12-02', '12:00', 'YAF-DUP', 'Resto A', 'Food', 'Cancelled', 40, 50, 50, 0, 0, 0, 0, '', '', '', 40],
    ['2026-09-15', '12:00', 'YAF-OLD', 'Resto A', 'Food', 'Delivered', 999, 999, 999, 0, 0, 0, 0, '', '', '', 0],
  ], null);
  aggIngestData(daily, ctx, 'yassir', yHeaders, [
    ['2026-12-02', '12:05', 'YAF-DUP', 'Resto A', 'Food', 'Delivered', 40, 50.14, 50, 0, 0, 0, 0, '', '', '', 40],
  ], null);
  assert.equal(daily.yassir['2026-12-02'].received, 1, 'doublon compté double');
  assert.equal(daily.yassir['2026-12-02'].delivered, 1);
  assert.equal(daily.yassir['2026-12-02'].gmvDelivered, 50.14, 'GMV colonne item total brute');
  assert.equal(daily.yassir['2026-09-15'], undefined, 'hors fenêtre active compté');

  // Kool article : règle du restaurant de commande, ligne détail sous un
  // nom de branche différent (ancien matching détail seul = perdu).
  aggIngestContext(ctx, 'kool', 'offres',
    ['Area', 'Restaurant', 'Responsable AM', 'C%', 'Tag', 'Participation de C %', "Détails de l'offre", 'Start Date', 'End Date', 'APP'],
    [['Tunis', 'Resto Café', 'Omar', '0,20', 'Article', '0,10', 'Pizza Polo', '2026-12-01', '2026-12-03', 'Kool'],
     ['Tunis', 'Resto Café', 'Omar', '0,20', 'Article', '0,10', 'Burger', '2026-11-01', '2026-11-30', 'Kool']]);
  const matched = new Map();
  aggIngestKoolDetails(ctx,
    ['Order_id', 'date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit price', 'Discount Price', 'Original Price', 'Type'],
    [['K-A', '2026-12-02', 'Resto Cafe - Branche', 'Food', 'Pizza Polo', 1, 10, 8, 10, ''],
     ['K-B', '2026-12-02', 'Resto Cafe - Branche', 'Food', 'Burger', 1, 10, 8, 10, '']],
    matched);
  const kHeaders = ['Annulée?', 'Lost Order', 'Raison', 'date', 'N commande', 'ID Client', 'Restaurant',
    'Exclusivity', 'Livreur', 'Montant Hors Frais De Livraison', 'Frais Livraison', 'Remise'];
  aggIngestData(daily, ctx, 'kool', kHeaders, [
    ['Non', '', '', '2026-12-02 12:00:00', 'K-A', 'c1', 'Resto Café', '', '', 8, 5, 2],
    ['Non', '', '', '2026-12-02 13:00:00', 'K-B', 'c2', 'Resto Café', '', '', 8, 5, 2],
  ], matched);
  assert.equal(daily.kool['2026-12-02'].received, 2);
  assert.equal(daily.kool['2026-12-02'].offres, 1, 'article resto commande perdu ou règle expirée comptée');
  assert.equal(daily.kool['2026-12-02'].offresRestos.length, 1);
});

// Régression live 2026-12-09 : SQLITE_TOOBIG à kool:details-kool:Feuille 2:14
// (candidats offre persistés en une seule valeur DO > 2 Mo).
test('aggMatched gros volume : delta chunké, aucune valeur DO trop grosse', async () => {
  const store = new Map();
  const storage = {
    get: async (k) => store.get(k),
    put: async (k, v) => {
      assert.ok(JSON.stringify(v).length <= DO_STORAGE_VALUE_MAX_BYTES, `valeur ${k} trop grosse`);
      store.set(k, v);
    },
    delete: async (k) => { store.delete(k); },
  };
  const matched = new Map();
  matched._dirty = new Set();
  for (let i = 0; i < 60000; i++) {
    const oid = `order-${i}`;
    matched.set(oid, [{ kind: 'article', restoLow: 'restaurant avec un nom assez long ' + (i % 500), restoNorm: 'restaurant avec un nom assez long', startDate: '2026-11-01', endDate: '2026-12-31' }]);
    matched._dirty.add(oid);
  }
  await saveAggMatchedDelta(storage, 'v-big', matched);
  assert.equal(matched._dirty.size, 0);
  const meta = store.get('aggMatchedKool');
  assert.ok(meta.chunks.length > 4, 'pas chunké');
  const loaded = await loadAggMatched(storage, 'v-big');
  assert.equal(loaded.size, 60000);
  assert.equal(loaded.get('order-59999')[0].kind, 'article');
  // Delta suivant : seule la commande modifiée est réécrite, relecture fusionne.
  loaded.get('order-1').push({ kind: 'bogof', restoLow: 'resto', restoNorm: 'resto', startDate: '', endDate: '' });
  loaded._dirty = new Set(['order-1']);
  await saveAggMatchedDelta(storage, 'v-big', loaded);
  const reloaded = await loadAggMatched(storage, 'v-big');
  assert.equal(reloaded.size, 60000);
  assert.equal(reloaded.get('order-1').length, 2);
  await deleteAggMatched(storage);
  assert.equal(store.size, 0);
  // lastFailed résumé : pas d'état complet persisté.
  const summary = snapshotFailureSummary({ version: 'v', step: 'kool:details-kool:Feuille 2:14', aggCtx: { big: 'x'.repeat(3000000) }, globalAggDaily: {}, sliceMeta: {} }, 'SQLITE_TOOBIG');
  assert.ok(JSON.stringify(summary).length < 10000);
  assert.equal(summary.step, 'kool:details-kool:Feuille 2:14');
});
