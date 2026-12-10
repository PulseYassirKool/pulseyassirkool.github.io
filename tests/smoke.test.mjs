// Test d'intégration : vrai HTML + vrai code de l'application (jsdom) + vraie API (worker) branchée en mémoire.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { generateKeyPairSync } from 'node:crypto';
import { handle, hashPassword } from '../worker/src/index.js';
import { clearGoogleTokenCache } from '../worker/src/google-sheets.js';

const seed = existsSync('private/seed.json') ? JSON.parse(readFileSync('private/seed.json', 'utf8')) : { live: { PORTFOLIOS_SHEET_ID: 'SHEET_TEST_ID_000000000000000000000000000' }, kool: {}, commissions: { 'test resto': 20 }, portfolios: {} };
// Identifiants de classeurs simulés (format valide, jamais les vrais IDs) :
// le front ne les connaît plus (il appelle /api/sheets/:source), mais le
// Worker les lit dans la KV `config` — la config de test est donc complète
// et ne dépend plus de private/seed.json (absent en CI).
const UNIQUE = 'UNIQUE00000000000000000000000001';
const OCT = 'OCT000000000000000000000000000001';
const NOV = 'NOV000000000000000000000000000001';
const DATA_KOOL = 'KOOL0000000000000000000000000001';
const DETAILS = 'DET000000000000000000000000000001';
const koolCfg = {
  DATA_SHEET_ID: DATA_KOOL, DATA_GID: '0',
  COMMISSION_SHEET_ID: UNIQUE, COMMISSION_TAB: 'Commissions', COMMISSION_ALT_TABS: ['Commissions'], COMMISSION_GID: '9',
  PORTFOLIOS_SHEET_ID: UNIQUE, PORTFOLIOS_GID: '1',
  OFFRE_PARTICIPATION_SHEET_ID: UNIQUE, OFFRE_PARTICIPATION_GID: '10',
  ORDER_ITEMS_SHEET_ID: DETAILS, ORDER_ITEMS_GID: '0',
  BUDGET_SHEET_ID: UNIQUE, BUDGET_GID: '11',
  HISTORICAL_2025_SHEET_ID: UNIQUE, HISTORICAL_2025_GID: '14'
};
const testConfigBase = {
  live: {
    PORTFOLIOS_SHEET_ID: UNIQUE,
    PORTFOLIOS_TABS: [
      { tab: 'Omar Beldi', altTabs: [], gid: '1', am: 'Omar Beldi' },
      { tab: 'Nour Ali', altTabs: [], gid: '2', am: 'Nour Ali' }
    ],
    COMMISSIONS_SHEET_ID: UNIQUE, COMMISSIONS_TAB: 'Commissions', COMMISSIONS_GID: '9',
    BUDGET_SHEET_ID: UNIQUE, BUDGET_GID: '11', BUDGET_TAB: 'Budget',
    RESTO_STATUS_SHEET_ID: UNIQUE, RESTO_STATUS_GID: '12',
    OFFRE_PARTICIPATION_SHEET_ID: UNIQUE, OFFRE_PARTICIPATION_GID: '10',
    HISTORICAL_2025_SHEET_ID: UNIQUE, HISTORICAL_2025_GID: '13',
    HISTORICAL_MONTHS: [
      { label: 'Octobre (Google Sheets)', sheetId: OCT, gid: '0', tab: 'Data exp' },
      { label: 'Novembre (Google Sheets)', sheetId: NOV, gid: '0', tab: 'Data exp' }
    ]
  },
  kool: koolCfg
};
// En-têtes cibles (111 colonnes) lus depuis le code source : le test Yassir
// construit un vrai fichier Data exp avec ces en-têtes exacts (eval du littéral
// du dépôt, jamais de private/seed.json).
const TARGET_HEADERS_TEST = eval(readFileSync('src/js/03-constants.js', 'utf8').match(/var TARGET_HEADERS = (\[[\s\S]*?\n      \]);/)[1]);
// Une ligne Data exp Yassir (seules les colonnes utilisées par la participation
// sont remplies ; le moteur aligne le reste sur TARGET_HEADERS).
const yassirRow = (date, oid, resto, itemTot, dAmt, dType, fCat) => {
  const r = new Array(TARGET_HEADERS_TEST.length).fill('');
  r[TARGET_HEADERS_TEST.indexOf('order day')] = date;
  r[TARGET_HEADERS_TEST.indexOf('order id')] = oid;
  r[TARGET_HEADERS_TEST.indexOf('restaurant name')] = resto;
  r[TARGET_HEADERS_TEST.indexOf('services')] = 'Food';
  r[TARGET_HEADERS_TEST.indexOf('status')] = 'Delivered';
  r[TARGET_HEADERS_TEST.indexOf('item total')] = itemTot;
  r[TARGET_HEADERS_TEST.indexOf('Total Food')] = itemTot;
  r[TARGET_HEADERS_TEST.indexOf('Discount Amount')] = dAmt;
  r[TARGET_HEADERS_TEST.indexOf('Discount Type')] = dType;
  r[TARGET_HEADERS_TEST.indexOf('Food Category')] = fCat;
  return r;
};
const store = new Map();
const kvMeta = new Map(); // clé -> { metadata, expirationTtl } (options du put)
const kv = {
  get: async (k, t) => (store.has(k) ? (t === 'json' ? JSON.parse(store.get(k)) : store.get(k)) : null),
  put: async (k, v, opts) => {
    store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
    if (opts) kvMeta.set(k, { metadata: opts.metadata, expirationTtl: opts.expirationTtl });
  },
  delete: async (k) => { store.delete(k); kvMeta.delete(k); },
  list: async ({ prefix = '', limit = 1000, cursor } = {}) => {
    const names = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
    let start = 0;
    if (cursor) { const i = names.indexOf(cursor); start = i === -1 ? names.length : i + 1; }
    const page = names.slice(start, start + limit);
    const done = start + page.length >= names.length;
    return {
      keys: page.map((name) => ({ name, metadata: kvMeta.get(name) ? kvMeta.get(name).metadata : undefined })),
      list_complete: done,
      cursor: done ? null : page[page.length - 1]
    };
  }
};
// Journal d'activité (I4 : une clé KV par événement) : vider le journal et
// le relire via le contrat HTTP GET /api/activity (compte proprio — la
// connexion proprio n'est jamais journalisée, donc la lecture ne pollue pas).
const clearJournal = () => {
  for (const k of [...store.keys()]) if (k.startsWith('activity:') || k === 'activity_log') store.delete(k);
  for (const k of [...kvMeta.keys()]) if (k.startsWith('activity:')) kvMeta.delete(k);
};
const journalEntries = async () => {
  const loginR = await handle(new Request('https://api.test/api/login', { method: 'POST', body: JSON.stringify({ username: 'proprio', password: 'Proprio-Test-123' }), headers: { Origin: 'http://localhost' } }), env);
  const token = (await loginR.json()).token;
  const r = await handle(new Request('https://api.test/api/activity', { headers: { Origin: 'http://localhost', Authorization: 'Bearer ' + token } }), env);
  return (await r.json()).entries || [];
};
// Compte de service simulé (clé RSA générée pour le test) : le Worker signe
// son JWT avec elle pour lire Google Sheets — ici, Google est simulé.
const { privateKey: testServiceKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const testServiceAccount = {
  type: 'service_account', project_id: 'projet-factures-483821',
  client_email: 'yassir-pulse@projet-factures-483821.iam.gserviceaccount.com',
  private_key: testServiceKey.export({ type: 'pkcs8', format: 'pem' })
};
const env = { PULSE_KV: kv, JWT_SECRET: 'j'.repeat(48), LEGACY_SALT: 's', ALLOWED_ORIGIN: 'http://localhost', GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify(testServiceAccount) };
store.set('accounts', JSON.stringify([
  { username: 'proprio', hash: await hashPassword('Proprio-Test-123'), role: 'owner', displayName: 'Propriétaire Admin', amName: null, protected: true },
  { username: 'omar.beldi', hash: await hashPassword('Omar-Test-12345'), role: 'am', displayName: 'Omar Beldi', amName: 'Omar Beldi', protected: true },
  { username: 'ahmed.marrouki', hash: await hashPassword('Ahmed-Test-12345'), role: 'viewer_all', displayName: 'Ahmed Marrouki', amName: null, protected: true }
]));
store.set('config', JSON.stringify(testConfigBase));
store.set('defaults', JSON.stringify({ commissions: seed.commissions, portfolios: seed.portfolios }));

const html = readFileSync('index.html', 'utf8').replace(/<script type="module"[^>]*><\/script>/, '').replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '');
const bundle = readFileSync('dist-test/app.js', 'utf8');
const sheetCalls = [];
const errors = [];

// ---- Google Sheets simulé (G3 suite) ----
// Le front n'appelle plus Google directement : c'est le Worker qui lit les
// feuilles (GET /api/sheets/:source) via le compte de service. Dans ce test,
// le fetch global (Node) est simulé : jeton OAuth + métadonnées + valeurs,
// avec les données des fixtures CSV du fichier (converties en lignes).
// buildGoogleMockData(overrides) reconstruit les classeurs simulés ;
// setGoogleMockTabs(id, tabs) ajoute/remplace les onglets d'un classeur ;
// googleFailTabs simule un onglet illisible (403 sur les valeurs).
const csvToRows = (csv) => {
  const rows = [];
  let row = [], cur = '', inQ = false;
  const s = String(csv || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') {
      if (inQ && s[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (ch === ',' && !inQ) { row.push(cur); cur = ''; }
    else if ((ch === '\n' || (ch === '\r' && s[i + 1] === '\n')) && !inQ) {
      if (ch === '\r') i++;
      row.push(cur); rows.push(row); row = []; cur = '';
    } else if (ch !== '\r' || inQ) { cur += ch; }
  }
  row.push(cur);
  if (row.some((c) => String(c).trim() !== '')) rows.push(row);
  return rows;
};
let googleSheetsData = null;
const googleFailTabs = new Set();
// googleFailAllValues simule des feuilles toutes illisibles (403 sur les
// valeurs) : réplique l'ancien environnement de test où la lecture Google
// directe échouait, pour les tests qui prérèglent des données en
// localStorage et ne doivent pas les voir écrasées par la synchro auto.
let googleFailAllValues = false;
// googleFailValues429Count simule un quota Google dépassé : les N prochains
// appels valeurs renvoient 429, puis les suivants réussissent. Compteur
// remis à zéro à chaque boot ; googleValuesCalls429 compte les 429 émis.
let googleFailValues429Count = 0;
let googleValuesCalls429 = 0;
function buildGoogleMockData(overrides) {
  const ov = overrides || {};
  // Portefeuilles : un onglet par AM (données CSV « port » groupées par AM).
  const portTabs = {};
  const portRows = csvToRows(ov.port || koolCsvPort);
  const portHdr = portRows[0] || [];
  const idxAmPort = portHdr.findIndex((h) => String(h).trim().toLowerCase() === 'am');
  const byAm = {};
  for (let r = 1; r < portRows.length; r++) {
    const am = idxAmPort !== -1 ? String(portRows[r][idxAmPort] || '').trim() : '';
    if (!am) continue;
    if (!byAm[am]) byAm[am] = [portHdr];
    byAm[am].push(portRows[r]);
  }
  for (const am of Object.keys(byAm)) portTabs[am] = byAm[am];
  googleSheetsData = {
    [UNIQUE]: {
      ...portTabs,
      Commissions: csvToRows(ov.comm || koolCsvComm),
      'Offre Participation': csvToRows(ov.offre || koolCsvOffre),
      Budget: [
        ['AM', 'Budget', 'APP'],
        ['Omar Beldi', '100000', 'Yassir'],
        ['Eya Majdoub', '50000', 'Yassir'],
        ['Omar Beldi', '80000', 'Kool'],
        ['Global', '200000', 'Yassir']
      ],
      Statuts: [
        ['id', 'Restaurant Name', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9', 'c10', 'Status'],
        ['1', 'Resto Yassir A', '', '', '', '', '', '', '', '', 'Active'],
        ['2', 'Resto Yassir B', '', '', '', '', '', '', '', '', 'Inactive'],
        ['3', 'Resto Alpha', '', '', '', '', '', '', '', '', 'Active']
      ],
      '2025 Yassir': [
        ['', 'W 45', 'W 46', 'W 47'],
        ['Requested', 100, 110, 120],
        ['Delivered Orders', 5, 6, 7],
        ['GMV (Total Food VF)', 100, 120, 140],
        ['CA YASSIR', 10, 12, 14]
      ],
      // 2025 Kool : pas de données par défaut (les tests existants supposent
      // « aucune donnée Kool 2025 ») ; seul un override explicite en fournit.
      '2025 Kool': ov.hist2025 ? csvToRows(ov.hist2025) : [['', 'W 45', 'W 46', 'W 47']],
      // Bogof Kool : en-têtes seuls par défaut (aucune règle) ; un override
      // explicite fournit les règles des tests Bogof.
      Bogof: ov.bogof ? csvToRows(ov.bogof) : [['Area', 'Restaurant', 'Responsable AM', 'C%', 'C% Globale', 'Article', 'Prix article', '2ème Article (prix)', 'Participation 2ème article', 'Spécificité', "Détails de l'offre", 'Start Date', 'End Date', 'Période']]
    },
    [OCT]: { 'Data exp': [TARGET_HEADERS_TEST.slice(), yassirRow('16/10/2026', 'YAF-1', 'Resto Yassir A', 100, 0, '', '')] },
    [NOV]: { 'Data exp': [TARGET_HEADERS_TEST.slice(), yassirRow('16/11/2026', 'YAF-2', 'Resto Yassir A', 60, 0, '', '')] },
    [DATA_KOOL]: { Data: csvToRows(ov.data || koolCsvData) },
    [DETAILS]: { Articles: csvToRows(ov.items || koolCsvItems) }
  };
  return googleSheetsData;
}
function setGoogleMockData(overrides) { return buildGoogleMockData(overrides); }
function setGoogleMockTabs(spreadsheetId, tabs) {
  if (!googleSheetsData) buildGoogleMockData(null);
  googleSheetsData[spreadsheetId] = { ...(googleSheetsData[spreadsheetId] || {}), ...tabs };
}
let googleMockInstalled = false;
function installGoogleMock() {
  if (!googleSheetsData) buildGoogleMockData(null);
  if (googleMockInstalled) return;
  googleMockInstalled = true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'ya29.test-token', expires_in: 3600, token_type: 'Bearer' }) };
    }
    if (u.includes('sheets.googleapis.com/v4/spreadsheets/')) {
      const m = u.match(/spreadsheets\/([A-Za-z0-9_-]+)(?:\/values\/([^?]+))?/);
      if (!m) throw new Error('URL Google inattendue : ' + u);
      const id = m[1];
      const tabs = googleSheetsData[id] || {};
      if (!m[2]) {
        const titles = Object.keys(tabs);
        return { ok: true, status: 200, json: async () => ({ sheets: titles.map((t, i) => ({ properties: { sheetId: i, title: t } })) }) };
      }
      const range = decodeURIComponent(m[2]);
      const rm = range.match(/^'((?:[^']|'')+)'!A(\d+):ZZ(\d+)$/);
      if (!rm) throw new Error('Plage inattendue : ' + range);
      const title = rm[1].replace(/''/g, "'");
      if (googleFailValues429Count > 0) {
        googleFailValues429Count--;
        googleValuesCalls429++;
        return { ok: false, status: 429, json: async () => ({ error: { code: 429, message: 'Quota exceeded' } }) };
      }
      if (googleFailAllValues || googleFailTabs.has(title)) {
        return { ok: false, status: 403, json: async () => ({ error: { code: 403, message: 'Forbidden' } }) };
      }
      const rows = tabs[title] || [];
      const slice = rows.slice(Number(rm[2]) - 1, Number(rm[3]));
      return { ok: true, status: 200, json: async () => ({ range, majorDimension: 'ROWS', values: slice }) };
    }
    return realFetch(u, opts);
  };
}
// Le cache feuilles du Worker (KV, sans expiration dans ce test) doit être
// vidé entre deux boots, sinon un test lirait les données du précédent.
const clearSheetCache = () => {
  for (const k of [...store.keys()]) if (k.startsWith('sheetcache:')) store.delete(k);
  clearGoogleTokenCache();
};


// IndexedDB factice en mémoire (jsdom n'en a pas) : l'application stocke
// l'archive Data et les détails Kool en IndexedDB — sans elle, ces écritures
// sont silencieusement ignorées en test et la persistance n'est pas testable.
// Un faux par fenêtre (aucune fuite entre deux boots) ; l'API couverte est
// exactement celle utilisée par 09-indexeddb.js (open/version, transaction,
// put/get/delete, onupgradeneeded/onsuccess/oncomplete asynchrones).
function makeFakeIndexedDB() {
  const dbs = new Map(); // nom -> { version, stores: Map<nom, Map<clé, valeur>> }
  const fakeDb = (db) => ({
    objectStoreNames: { contains: (n) => db.stores.has(n) },
    createObjectStore(n) { if (!db.stores.has(n)) db.stores.set(n, new Map()); return { name: n }; },
    transaction(storeNames, mode) {
      const tx = {
        oncomplete: null, onerror: null, error: null,
        objectStore(n) {
          if (!db.stores.has(n)) db.stores.set(n, new Map());
          const store = db.stores.get(n);
          const makeReq = (result) => {
            const r = { result: undefined, error: null, onsuccess: null, onerror: null };
            setTimeout(() => { r.result = result; if (r.onsuccess) r.onsuccess({ target: r }); }, 0);
            return r;
          };
          return {
            put: (value, key) => {
              store.set(key, value);
              const r = makeReq(key);
              setTimeout(() => { if (tx.oncomplete) tx.oncomplete({ target: tx }); }, 0);
              return r;
            },
            get: (key) => makeReq(store.has(key) ? store.get(key) : undefined),
            delete: (key) => {
              store.delete(key);
              const r = makeReq(undefined);
              setTimeout(() => { if (tx.oncomplete) tx.oncomplete({ target: tx }); }, 0);
              return r;
            }
          };
        }
      };
      return tx;
    },
    close() {}
  });
  return {
    open(name, version) {
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      setTimeout(() => {
        const v = version || 1;
        let db = dbs.get(name);
        if (!db) {
          db = { version: v, stores: new Map() };
          dbs.set(name, db);
          const dbObj = fakeDb(db);
          req.result = dbObj;
          if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: dbObj }, oldVersion: 0, newVersion: v });
          if (req.onsuccess) req.onsuccess({ target: req });
        } else if (v > db.version) {
          const oldVersion = db.version;
          db.version = v;
          const dbObj = fakeDb(db);
          req.result = dbObj;
          if (req.onupgradeneeded) req.onupgradeneeded({ target: { result: dbObj }, oldVersion, newVersion: v });
          if (req.onsuccess) req.onsuccess({ target: req });
        } else {
          req.result = fakeDb(db);
          if (req.onsuccess) req.onsuccess({ target: req });
        }
      }, 0);
      return req;
    }
  };
}

function boot() {
  clearSheetCache();
  googleFailTabs.clear();
  googleFailAllValues = false;
  googleFailValues429Count = 0;
  googleValuesCalls429 = 0;
  buildGoogleMockData(null);
  installGoogleMock();
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.indexedDB = makeFakeIndexedDB();
  w.__PULSE_API__ = 'https://api.test';
  w.__sheetApiCalls = [];
  w.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.test')) {
      if (u.includes('/api/sheets/')) w.__sheetApiCalls.push(u);
      const r = await handle(new Request(u, { method: opts.method || 'GET', body: opts.body, headers: { Origin: 'http://localhost', ...(opts.headers || {}) } }), env);
      return { ok: r.ok, status: r.status, json: () => r.json(), text: () => r.text() };
    }
    sheetCalls.push(u);
    return { ok: false, status: 404, text: async () => '', json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
  };
  w.addEventListener('error', (e) => errors.push(e.message));
  w.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  w.eval(bundle);
  return w;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Attend une condition durable (plutôt qu'un délai fixe) : la synchro par
// tranches (intervalle 1,5 s) rend les délais fixes fragiles — la donnée
// n'est pas forcément là après 600/1200 ms.
const waitFor = async (fn, timeoutMs = 20000, stepMs = 200) => {
  const start = Date.now();
  for (;;) {
    if (fn()) return;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor : condition jamais atteinte après ' + timeoutMs + ' ms');
    await wait(stepMs);
  }
};
const login = async (w, user, pwd) => {
  w.document.getElementById('loginUsername').value = user;
  w.document.getElementById('loginPassword').value = pwd;
  w.yassirHandleLogin({ preventDefault() {} });
  await wait(1200);
};

test('chargement sans erreur, écran de connexion visible', () => {
  const w = boot();
  assert.equal(w.document.getElementById('loginScreen').classList.contains('hidden'), false);
  assert.equal(w.document.getElementById('appWrapper').classList.contains('hidden'), true);
  assert.deepEqual(errors, []);
});

test('mauvais mot de passe : erreur affichée, application toujours verrouillée', async () => {
  const w = boot();
  await login(w, 'omar.beldi', 'mauvais-mot-de-passe');
  assert.equal(w.document.getElementById('loginErrorBox').classList.contains('hidden'), false);
  assert.equal(w.document.getElementById('appWrapper').classList.contains('hidden'), true);
});

test('connexion AM : app déverrouillée, rôle venant du serveur, synchro via /api/sheets (aucun appel Google direct)', async () => {
  const w = boot();
  await login(w, 'omar.beldi', 'Omar-Test-12345');
  assert.equal(w.document.getElementById('appWrapper').classList.contains('hidden'), false);
  assert.equal(w.document.getElementById('headerUserBadge').textContent, 'Omar Beldi');
  // La synchro automatique (à la connexion) lit les feuilles via le Worker :
  // des appels /api/sheets/:source ont eu lieu, et le front n'a jamais
  // appelé docs.google.com directement (ni CSV, ni gviz, ni XLSX).
  await wait(800);
  assert.ok(w.__sheetApiCalls.some((u) => u.includes('/api/sheets/portfolios')), 'aucun appel /api/sheets/portfolios : ' + JSON.stringify(w.__sheetApiCalls));
  assert.ok(w.__sheetApiCalls.some((u) => u.includes('/api/sheets/commissions')), 'aucun appel /api/sheets/commissions');
  assert.ok(!sheetCalls.some((u) => u.includes('docs.google.com')), 'le front appelle encore Google directement : ' + JSON.stringify(sheetCalls));
  assert.ok(!w.__sheetApiCalls.some((u) => u.includes('fresh=1')), 'la synchro automatique ne doit jamais passer fresh=1');
  assert.equal(w.sessionStorage.getItem('pulse_token_v1').split('.').length, 3);
  assert.equal(w.localStorage.getItem('pulse_token_v1'), null); // pas de "se souvenir de moi" coché
});

test('faux jeton dans le stockage : aucune connexion (ancienne faille « nom d\'utilisateur dans localStorage »)', async () => {
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  const w = dom.window;
  w.localStorage.setItem('yassir_vf_remember_v9', JSON.stringify({ username: 'proprio', role: 'owner' }));
  w.localStorage.setItem('pulse_token_v1', 'a.b.c');
  w.__PULSE_API__ = 'https://api.test';
  w.fetch = async (u, o = {}) => { const r = await handle(new Request(u, { method: o.method || 'GET', headers: { Origin: 'http://localhost', ...(o.headers || {}) } }), env); return { ok: r.ok, status: r.status, json: () => r.json() }; };
  w.eval(bundle);
  await wait(800);
  assert.equal(w.document.getElementById('appWrapper').classList.contains('hidden'), true);
  assert.equal(w.localStorage.getItem('yassir_vf_remember_v9'), null); // ancienne clé purgée
});

test('propriétaire : liste des comptes via API, sans hash', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  w.yassirOpenAccessModal();
  await wait(800);
  const rows = w.document.querySelectorAll('#accountsTableBody tr');
  assert.ok(rows.length >= 2);
  assert.equal(w.document.getElementById('accessManagerModal').classList.contains('hidden'), false);
  assert.equal(w.document.getElementById('accountsTableBody').innerHTML.includes('pbkdf2$'), false, 'hash exposé dans la liste des comptes');
  // Étiquette exacte (audit 2026-11-27, item 8) : PBKDF2, pas SHA-256.
  assert.ok(w.document.getElementById('accountsTableBody').textContent.includes('PBKDF2'), 'étiquette PBKDF2 absente');
  assert.ok(!w.document.getElementById('accountsTableBody').textContent.includes('SHA-256'), 'ancienne étiquette SHA-256 toujours présente');
});

// ---- Régression Kool : bascule de marque, moteur (ex-crash stat) et Top des ventes ----
// Données simulées (semaine 16-22 nov 2026) servies à la place des feuilles Google Kool.
const csvEsc = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const toCsv = (rows) => rows.map((r) => r.map(csvEsc).join(',')).join('\n');
const koolCsvData = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '16/11/2026', '1001', '', 'Resto Alpha', '', '', '25.50', '3', '0'],
  ['', '', '', '17/11/2026', '1002', '', 'Resto Alpha', '', '', '40.00', '6', '5'],
  ['', '', '', '17/11/2026', '1003', '', 'Resto Beta', '', '', '18.00', '2', '0'],
  ['oui', '', 'Client absent', '18/11/2026', '1004', '', 'Resto Alpha', '', '', '22.00', '3', '0'],
  // 1005 : livrée le 18/11 mais SANS ligne dans la feuille « détails articles » (cas réel : couverture incomplète).
  ['', '', '', '18/11/2026', '1005', '', 'Resto Alpha', '', '', '10.00', '2', '0']
]);
const koolCsvItems = toCsv([
  ['Order ID', 'Date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit Price', 'Discount Price', 'Original Price', 'Type'],
  ['1001', '16/11/2026', 'Resto Alpha', 'Pizza', 'Pizza Margherita', 2, 12, 0, 12, 'Food'],
  ['1001', '16/11/2026', 'Resto Alpha', 'Boisson', 'Coca Cola', 1, 3, 0, 3, 'Food'],
  ['1001', '16/11/2026', 'Resto Alpha', 'Extra', 'Sauce Fromage', 1, 2, 0, 2, 'Extra'],
  ['1002', '17/11/2026', 'Resto Alpha', 'Burger', 'Burger Classic', 1, 15, 0, 15, 'Food'],
  ['1003', '17/11/2026', 'Resto Beta', 'Tacos', 'Tacos Poulet', 3, 9, 0, 9, 'Food']
]);
const koolCsvComm = toCsv([['Restaurant', 'Commission'], ['Resto Alpha', '20'], ['Resto Beta', '15']]);
const koolCsvPort = toCsv([['Restaurant', 'Ville', 'AM'], ['Resto Alpha', 'Tunis', 'Omar Beldi'], ['Resto Beta', 'Ariana', 'Nour Ali']]);
const koolCsvOffre = toCsv([['Restaurant', 'Participation', 'Tag', 'Période'], ['Resto Alpha', '10', 'Toute la carte', '01/11/2026 - 30/11/2026']]);
// Onglet « 2025 Kool » du classeur fusionné (format horizontal W 07..W 47).
const koolCsvHist2025Kool = toCsv([
  ['', 'W 45', 'W 46', 'W 47'],
  ['Requested', 100, 110, 120],
  ['Delivered Orders', 5, 6, 7],
  ['GMV (Total Food VF)', 100, 120, 140],
  ['CA KOOL', 10, 12, 14]
]);

// Variantes pour le test Participation : le Burger de la commande 1002 est remisé
// (12 au lieu de 15) et Resto Alpha a en plus une règle article « Super Promo » à 10 %.
// Resto Beta n'a AUCUNE règle : sa commande 1003 est remisée (3 TND) pour tester la
// règle comptable Kool (2026-11-26, Kool uniquement) : une remise Kool sans règle
// n'est PAS comptable — Beta ne doit apparaître ni en vue carte, ni en vue article.
// Resto Gamma a une règle à participation VIDE (= 0 %) : 100 % restaurant.
// Resto Delta a une règle à 30 % : plafonnement (30 % × brut 52 = 15.60 > remise 2).
const koolCsvDataPart = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '16/11/2026', '1001', '', 'Resto Alpha', '', '', '25.50', '3', '0'],
  ['', '', '', '17/11/2026', '1002', '', 'Resto Alpha', '', '', '40.00', '6', '5'],
  ['', '', '', '17/11/2026', '1003', '', 'Resto Beta', '', '', '18.00', '2', '3'],
  ['oui', '', 'Client absent', '18/11/2026', '1004', '', 'Resto Alpha', '', '', '22.00', '3', '0'],
  ['', '', '', '18/11/2026', '1005', '', 'Resto Alpha', '', '', '10.00', '2', '0'],
  // 1006 (Resto Gamma, règle « Toute la carte » à participation VIDE → 0 %) et 1007
  // (Resto Delta, règle à 30 % → plafonnement : 30 % × brut 52 = 15.60 > remise 2).
  ['', '', '', '17/11/2026', '1006', '', 'Resto Gamma', '', '', '20.00', '2', '4'],
  ['', '', '', '17/11/2026', '1007', '', 'Resto Delta', '', '', '50.00', '2', '2']
]);
const koolCsvItemsPart = toCsv([
  ['Order ID', 'Date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit Price', 'Discount Price', 'Original Price', 'Type'],
  ['1001', '16/11/2026', 'Resto Alpha', 'Pizza', 'Pizza Margherita', 2, 12, 0, 12, 'Food'],
  ['1001', '16/11/2026', 'Resto Alpha', 'Boisson', 'Coca Cola', 1, 3, 0, 3, 'Food'],
  ['1001', '16/11/2026', 'Resto Alpha', 'Extra', 'Sauce Fromage', 1, 2, 0, 2, 'Extra'],
  // Le Burger est dans la catégorie « Super Promo » : c'est la correspondance EXACTE
  // (audit 2026-11-27, item 5a) qui le rattache à la règle article « Super Promo » —
  // l'ancien repli sur la première règle est supprimé.
  ['1002', '17/11/2026', 'Resto Alpha', 'Super Promo', 'Burger Classic', 1, 15, 12, 15, 'Food'],
  ['1003', '17/11/2026', 'Resto Beta', 'Tacos', 'Tacos Poulet', 3, 9, 8, 9, 'Food']
]);
const koolCsvOffrePart = toCsv([
  // Colonne C% (taux de l'offre) : la remise d'offre D = C% × brut ; la colonne
  // Remise (L) de Data Kool = coupons, exclue (décision définitive 2026-11-30).
  ['Restaurant', 'C%', 'Participation', 'Tag', 'Période'],
  ['Resto Alpha', '20', '10', 'Toute la carte', '01/11/2026 - 30/11/2026'],
  ['Resto Alpha', '20', '10', 'Super Promo', '01/11/2026 - 30/11/2026'],
  ['Resto Gamma', '20', '', 'Toute la carte', '01/11/2026 - 30/11/2026'],
  ['Resto Delta', '10', '30', 'Toute la carte', '01/11/2026 - 30/11/2026']
]);

function bootKool(overrides) {
  clearSheetCache();
  googleFailTabs.clear();
  googleFailAllValues = false;
  googleFailValues429Count = 0;
  googleValuesCalls429 = 0;
  // Les overrides alimentent le mock Google (le Worker lit les feuilles) :
  // plus aucun CSV servi directement au front.
  buildGoogleMockData(overrides || null);
  installGoogleMock();
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.indexedDB = makeFakeIndexedDB();
  w.__PULSE_API__ = 'https://api.test';
  w.__sheetApiCalls = [];
  w.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.test')) {
      if (u.includes('/api/sheets/')) w.__sheetApiCalls.push(u);
      const r = await handle(new Request(u, { method: opts.method || 'GET', body: opts.body, headers: { Origin: 'http://localhost', ...(opts.headers || {}) } }), env);
      return { ok: r.ok, status: r.status, json: () => r.json(), text: () => r.text() };
    }
    sheetCalls.push(u);
    return { ok: false, status: 404, text: async () => '', json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
  };
  w.addEventListener('error', (e) => errors.push(e.message));
  w.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  w.eval(bundle);
  // jsdom n'a pas de canvas : le vrai Chart.js enregistre une instance cassée (canvas null)
  // puis plante au 2e graphique (« Canvas is already in use »). Faux neutre : les valeurs
  // des KPI et des cartes sont déjà dans le DOM, seuls les graphiques sont neutralisés.
  // On enregistre quand même les configurations pour vérifier les couleurs des séries.
  w.__chartConfigs = [];
  w.Chart = class { constructor(ctx, cfg) { w.__chartConfigs.push(cfg); } destroy() {} };
  return w;
}

test('Kool : bascule de marque (favicon K jaune), moteur sans crash et Top des ventes', async () => {
  const w = bootKool();
  await login(w, 'proprio', 'Proprio-Test-123');
  assert.equal(w.document.getElementById('appWrapper').classList.contains('hidden'), false);

  await w.yassirSyncKoolSheets(true);
  assert.ok(w.koolOrderItemsByOrderId.size > 0, 'aucun détail article Kool indexé');
  assert.ok(w.koolOrderItemsRawCount > 0, '0 ligne de détail article');

  w.yassirSwitchBrand('kool');
  await wait(600);
  assert.ok(w.document.title.startsWith('Kool Pulse'), 'titre non basculé sur Kool : ' + w.document.title);
  const fav = w.document.getElementById('appFavicon');
  assert.ok(fav, 'lien favicon #appFavicon absent');
  const favHref = String(fav.getAttribute('href') || fav.href || '');
  assert.ok(favHref.startsWith('data:image/svg+xml'), 'favicon Kool non appliqué');
  assert.ok(favHref.includes('FFD100'), 'favicon Kool non jaune');

  w.yassirApplyDatePreset('ALL');
  await wait(600);
  w.yassirSwitchTab('resto_analytics');
  await wait(600);
  const firstKey = [...w.document.querySelectorAll('#selectRestoAnalytics option')].map((o) => o.value).filter(Boolean)[0];
  assert.ok(firstKey, 'aucun restaurant proposé en analyse');
  w.yassirOnSelectRestoAnalytics(firstKey);
  await wait(400);
  const badge = w.document.getElementById('restoItemsCountBadge').textContent;
  assert.notEqual(badge, '0 article(s)', 'Top des ventes vide pour ' + firstKey);
  const topHtml = w.document.getElementById('restoTopItemsTableBody').innerHTML;
  assert.ok(topHtml.includes('Pizza Margherita') || topHtml.includes('Tacos Poulet'), 'aucun article attendu dans le Top');

  // Synthèse Kool : GMV = J+L partout (décision proprio 2026-12-07), CA HT > 0.
  // Livrées : 1001 (25.50+0), 1002 (40+5 remise), 1003 (18+0), 1005 (10+0).
  // GMV Brut = GMV (Total Food VF) = 98.5 (J+L) ; GMV Net = 93.5 (J). CA KOOL = taux × (J+L) unifié 2026-12-07 : 18.8.
  w.yassirSwitchTab('synth_global');
  await wait(600);
  const kpi = {};
  w.document.querySelectorAll('#synthGlobalKpisBody tr').forEach((tr) => {
    const tds = tr.querySelectorAll('td');
    if (tds.length >= 2) kpi[tds[0].textContent.trim()] = tds[1].textContent.trim();
  });
  assert.equal(kpi['GMV Brut (Item total)'], '98.5', 'GMV Brut Kool (J+L) : ' + JSON.stringify(kpi));
  assert.equal(kpi['GMV (Total Food VF)'], '98.5', 'GMV Kool (J+L) : ' + JSON.stringify(kpi));
  assert.equal(kpi['GMV Net (Total Food)'], '93.5', 'GMV Net Kool (J) : ' + JSON.stringify(kpi));
  assert.equal(kpi['CA KOOL'], '18.8', 'CA KOOL : ' + JSON.stringify(kpi));
  const numTxt = (s) => Number(String(s).replace(/[^0-9-]/g, ''));
  assert.equal(numTxt(w.document.getElementById('execGmvBrutVal').textContent), 99, 'carte GMV Brut');
  assert.equal(numTxt(w.document.getElementById('execGmvAfterVal').textContent), 99, 'carte GMV After (J+L Kool)');
  assert.equal(numTxt(w.document.getElementById('execCardCaVal').textContent), 16, 'carte CA HT (ex 0)');

  // Promo.Order Kool (ex 0) : seule la commande 1002 a une remise > 0, sur 4 livrées.
  assert.equal(kpi['Promo Order'], '1', 'Promo Order Kool (remise > 0) : ' + JSON.stringify(kpi));
  assert.equal(w.document.getElementById('execCardPromoVal').textContent, '1(25%)', 'carte Promo.Order : ' + w.document.getElementById('execCardPromoVal').textContent);

  // Couleurs des graphiques en mode Kool : jaune/noir, pas violet/rose (Yassir).
  const chartWithLabels = (labels) => w.__chartConfigs.find((c) => c && c.data && Array.isArray(c.data.datasets) && labels.every((lb, i) => c.data.datasets[i] && c.data.datasets[i].label === lb));
  const aovCfg = chartWithLabels(['AOV Before %', 'AOV After %']);
  assert.ok(aovCfg, 'graphique AOV non créé');
  assert.equal(aovCfg.data.datasets[0].backgroundColor, '#FFD100', 'AOV Before % doit être jaune en mode Kool');
  assert.equal(aovCfg.data.datasets[1].backgroundColor, '#111111', 'AOV After % doit être noir en mode Kool');
  const yoyCfgs = w.__chartConfigs.filter((c) => c && c.data && Array.isArray(c.data.datasets) && c.data.datasets.length === 2 && c.data.datasets[0].label === '2025' && c.data.datasets[1].label === '2026');
  assert.ok(yoyCfgs.length >= 2, 'graphiques YoY (Delivered + GMV) non créés : ' + yoyCfgs.length);
  yoyCfgs.forEach((c) => {
    assert.equal(c.data.datasets[0].borderColor, '#FFD100', 'YoY 2025 doit être jaune en mode Kool');
    assert.equal(c.data.datasets[1].borderColor, '#111111', 'YoY 2026 doit être noir en mode Kool');
  });

  // Top AVEC filtre de date : 16/11 uniquement → commande 1001 (3 articles, pas de Burger).
  w.document.getElementById('filterDateStart').value = '2026-11-16';
  w.document.getElementById('filterDateEnd').value = '2026-11-16';
  w.yassirOnDateRangeChange();
  await wait(600);
  w.yassirSwitchTab('resto_analytics');
  await wait(600);
  w.yassirOnSelectRestoAnalytics('resto alpha');
  await wait(400);
  assert.equal(w.document.getElementById('restoItemsCountBadge').textContent, '3 article(s)', 'Top filtré 16/11');
  const top16Html = w.document.getElementById('restoTopItemsTableBody').innerHTML;
  assert.ok(top16Html.includes('Pizza Margherita'), 'Pizza Margherita attendue le 16/11');
  assert.ok(!top16Html.includes('Burger Classic'), 'Burger Classic (17/11) ne doit pas apparaître le 16/11');

  // Top sur une période NON couverte par les détails articles (18/11 : 1005 livrée, sans article) :
  // message explicite avec la fin de couverture (17/11/2026), pas le message générique.
  w.document.getElementById('filterDateStart').value = '2026-11-18';
  w.document.getElementById('filterDateEnd').value = '2026-11-18';
  w.yassirOnDateRangeChange();
  await wait(600);
  w.yassirOnSelectRestoAnalytics('resto alpha');
  await wait(400);
  assert.equal(w.document.getElementById('restoItemsCountBadge').textContent, '0 article(s)', 'Top 18/11 doit être vide');
  const top18Html = w.document.getElementById('restoTopItemsTableBody').innerHTML;
  assert.ok(top18Html.includes('17/11/2026'), 'message de couverture attendu (fin au 17/11/2026) : ' + top18Html.slice(0, 200));
  assert.ok(!top18Html.includes('Aucun article trouvé pour ce restaurant.'), 'le message générique ne doit pas apparaître quand c’est un manque de couverture');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Régression GMV Kool 2026-11-28 : GMV global à −2,6e16 ----
// Cause : des valeurs date/heure dans une colonne montant (Remise) étaient
// lues comme des montants par purgerNombre — « 10/31/2026 00:35:56 » (format
// US de l'export Kool) valait 1,03e13, « 20261031003556 » valait 2,03e13 —
// et une seule ligne empoisonnait la somme GMV globale. Le CA (basé sur J)
// et le GMV par AM (lignes « Non attribué » exclues) restaient corrects.
// Correctif : garde anti-date étendue (format US) + plafond 1 000 000 TND
// dans purgerNombre (04-state.js). La ligne décalée (ORDER ID = heure,
// restaurant vide, capture du 2026-11-28) ne doit pas non plus exploser le GMV.
const koolCsvDataGmv = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '16/11/2026', '2001', '', 'Resto Alpha', '', '', '25.50', '3', '0'],
  ['', '', '', '17/11/2026', '2002', '', 'Resto Alpha', '', '', '40.00', '6', '10/31/2026 00:35:56'],
  ['', '', '', '17/11/2026', '2003', '', 'Resto Beta', '', '', '18.00', '2', '20261031003556'],
  ['', '', '', '2026-10-31', '00:35:56', 'iSwi-1465', '', 'Resto X', '', 'Livreur', '20.00', '5.00', '3.00']
]);

test('Kool : GMV global correct avec des dates dans la colonne Remise (bug −2,6e16)', async () => {
  const w = bootKool({ data: koolCsvDataGmv });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  // Carte GMV de la vue Food VF (celle de la capture utilisateur) : 2001
  // (25.50+0), 2002 (40+0, remise US ignorée), 2003 (18+0, remise compacte
  // ignorée), 2004 décalée (0+5) → 88,50 TND. Avant correctif : ≈ 3,06e13.
  assert.equal(w.document.getElementById('kpiGmvLivrees').textContent, '88,50 TND', 'carte GMV Food VF : ' + w.document.getElementById('kpiGmvLivrees').textContent);
  // Synthèse Globale : GMV Kool = J+L = 88,5 (Net J = 83,5).
  w.yassirSwitchTab('synth_global');
  await wait(600);
  const kpi = {};
  w.document.querySelectorAll('#synthGlobalKpisBody tr').forEach((tr) => {
    const tds = tr.querySelectorAll('td');
    if (tds.length >= 2) kpi[tds[0].textContent.trim()] = tds[1].textContent.trim();
  });
  assert.equal(kpi['GMV Brut (Item total)'], '88.5', 'GMV Brut Kool (dates en Remise) : ' + JSON.stringify(kpi));
  assert.equal(kpi['GMV (Total Food VF)'], '88.5', 'GMV Kool (J+L) : ' + JSON.stringify(kpi));
  assert.equal(kpi['GMV Net (Total Food)'], '83.5', 'GMV Net Kool (J) : ' + JSON.stringify(kpi));
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Kool : tranches — un 429 quota (Google) est attendu puis réessayé, les détails se chargent', async () => {
  // Diagnostic 2026-11-28 : details-kool échouait en 502 à chaque synchro
  // Kool — le 429 quota était invisible (Worker -> 502), le front
  // réessayait après 2 s/5 s (même fenêtre de 60 s) et la source tombait
  // à 0. Désormais le Worker renvoie 429, le front attend la fin de la
  // fenêtre puis réessaie : les détails finissent par se charger.
  // Compteur à 3 : avant le correctif, les 2 reprises courtes (2 s/5 s)
  // s'épuisent sur les 3 429 et la source vaut [] ; après, les reprises
  // quota (4 max) passent et les lignes arrivent.
  const w = bootKool();
  await login(w, 'proprio', 'Proprio-Test-123');
  // Synchro manuelle complète d'abord (file des tranches libre ensuite :
  // après le login, la marque active est Yassir, donc pas de synchro auto
  // Kool en arrière-plan qui consommerait les 429 du test).
  await w.yassirSyncKoolSheets(true);
  assert.ok(w.koolOrderItemsByOrderId.size > 0, 'aucun détail article Kool indexé');
  // Fenêtre de quota ramenée à 50 ms pour le test (crochet de test).
  w.__PULSE_SLICE_QUOTA_WAIT_MS__ = 50;
  try {
    // Les 3 prochains appels valeurs Google renvoient 429, puis ça passe.
    googleFailValues429Count = 3;
    googleValuesCalls429 = 0;
    const rows = await w.yassirLireFeuilleViaApiTranches('details-kool', { brand: 'kool' });
    assert.equal(googleValuesCalls429, 3, 'les 3 appels 429 attendus n\'ont pas eu lieu');
    assert.ok(Array.isArray(rows) && rows.length > 1, 'détails vides après reprise 429');
    assert.deepEqual(rows[0].slice(0, 3), ['Order ID', 'Date', 'Restaurant']);
    assert.equal(rows.length - 1, 5, '5 lignes de détail attendues (fixture Articles)');
    assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
  } finally {
    w.__PULSE_SLICE_QUOTA_WAIT_MS__ = undefined;
    googleFailValues429Count = 0;
  }
});

test('Kool : tranches — un premier onglet vide ne doit pas vider les détails (refHeaders)', async () => {
  // Diagnostic 2026-11-28 : après le correctif quota, la synchro Kool ne
  // renvoie plus d'erreur Worker (ni 502 ni 429) mais les détails restent
  // à 0. Cause : le premier onglet renvoyé par ?tabs=1 est vide ; sa
  // tranche 0 répond skipped:false + headers:[] (empty:true) et le front
  // en fait les en-têtes de référence (refHeaders=[]) — ensuite
  // yassirAlignerLignesSurEnTetes aligne TOUTES les lignes des autres
  // onglets sur [] et les vide ; l'indexation les ignore (order id et
  // article vides) → 0 ligne, sans aucune erreur.
  const w = bootKool();
  // Détails réels : plusieurs onglets, le premier vide (ex. « Feuille 1 »).
  const itemsRows = csvToRows(koolCsvItems);
  const moreRows = [
    ['Order ID', 'Date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit Price', 'Discount Price', 'Original Price', 'Type'],
    ['2001', '20/11/2026', 'Resto Alpha', 'Pizza', 'Pizza 4 Fromages', 1, 14, 0, 14, 'Food'],
    ['2002', '21/11/2026', 'Resto Beta', 'Burger', 'Burger Poulet', 2, 10, 0, 10, 'Food']
  ];
  googleSheetsData[DETAILS] = {
    'Feuille 1': [],
    'Articles': itemsRows,
    'Feuille 3': moreRows
  };
  await login(w, 'proprio', 'Proprio-Test-123');
  const rows = await w.yassirLireFeuilleViaApiTranches('details-kool', { brand: 'kool' });
  assert.ok(Array.isArray(rows) && rows.length > 1, 'détails vides avec un premier onglet vide : ' + JSON.stringify(rows && rows.slice(0, 3)));
  const dataRows = rows.slice(1);
  assert.ok(dataRows.some((r) => String(r[0] || '').trim() === '1001'), 'ligne 1001 (Articles) absente après alignement : ' + JSON.stringify(dataRows.slice(0, 3)));
  assert.ok(dataRows.some((r) => String(r[0] || '').trim() === '2001'), 'ligne 2001 (Feuille 3) absente après alignement');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('page de connexion : carte compacte, sélecteur Kool (un seul Kool + point noir), bascule de marque', () => {
  const w = boot();
  const card = w.document.getElementById('loginCard');
  assert.ok(card.className.includes('max-w-[330px]'), 'carte de connexion non compacte : ' + card.className);
  const btnK = w.document.getElementById('loginBrandBtnKool');
  assert.equal(btnK.textContent.trim(), 'Kool', 'sélecteur Kool : texte inattendu');
  assert.equal(btnK.querySelectorAll('img').length, 0, 'sélecteur Kool : logo image encore présent');
  const dot = btnK.querySelector('span');
  assert.ok(dot && dot.className.includes('bg-[#111111]'), 'sélecteur Kool : point noir absent');
  // Bascule de marque depuis la page de connexion (sans session).
  w.yassirSwitchBrand('kool');
  assert.ok(w.document.title.startsWith('Kool Pulse'), 'titre non basculé sur Kool : ' + w.document.title);
  assert.equal(w.document.getElementById('loginLogoContainerKool').classList.contains('hidden'), false);
  assert.equal(w.document.getElementById('loginLogoContainerYassir').classList.contains('hidden'), true);
  w.yassirSwitchBrand('yassir');
  assert.ok(w.document.title.startsWith('Yassir Pulse'), 'titre non revenu sur Yassir : ' + w.document.title);
  assert.equal(w.document.getElementById('loginLogoContainerYassir').classList.contains('hidden'), false);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('sidebar : Synthèse dans Weekly & Growth, Sync Kool réservé au proprio, section Synchronisation', async () => {
  // Propriétaire : tout visible.
  const w = bootKool();
  await login(w, 'proprio', 'Proprio-Test-123');
  const synthBtn = w.document.getElementById('tabBtnSynthGlobal');
  assert.equal(synthBtn.closest('.lmd-nav-group').getAttribute('data-group'), 'weekly_growth', 'Synthèse pas dans Weekly & Growth');
  assert.equal(w.document.querySelector('[data-group="analytics"] #tabBtnSynthGlobal'), null, 'Synthèse encore dans Operation & Analytics');
  const syncSec = w.document.getElementById('syncSection');
  assert.ok(syncSec, 'section Synchronisation absente');
  assert.equal(syncSec.classList.contains('hidden'), false, 'section Synchronisation masquée pour le proprio');
  assert.ok(w.document.getElementById('syncYassirBlock'), 'bloc Yassir absent');
  assert.ok(w.document.getElementById('syncKoolBlock'), 'bloc Kool absent');
  assert.ok(w.document.getElementById('btnSyncYassirAll').closest('#syncYassirBlock'), 'Sync Yassir pas dans le bloc Yassir');
  assert.equal(w.document.getElementById('btnSyncYassirAll').classList.contains('hidden'), false, 'Sync Yassir masqué pour le proprio');
  ['btnSyncSheetsNow', 'btnSyncBudgetNow', 'btnSyncHistoricalSheets', 'btnSyncRestoStatusSidebar', 'btnSyncOffrePartSidebar', 'btnSync2025Sidebar'].forEach(function (id) {
    assert.equal(w.document.getElementById(id), null, 'ancien bouton ' + id + ' encore présent');
  });
  assert.ok(w.document.getElementById('btnSyncKoolSheetsNow').closest('#syncKoolBlock'), 'Sync Kool pas dans le bloc Kool');
  assert.equal(w.document.getElementById('btnSyncKoolSheetsNow').classList.contains('hidden'), false, 'Sync Kool masqué pour le proprio');
  // Onglet Synthèse accessible depuis son nouvel emplacement.
  w.yassirSwitchTab('synth_global');
  assert.ok(w.document.getElementById('activeSectionTitle').textContent.startsWith('Synthèse Food'), 'titre Synthèse non affiché : ' + w.document.getElementById('activeSectionTitle').textContent);

  // AM : Sync Kool et section Synchronisation masqués, synchro manuelle bloquée.
  const wAm = bootKool();
  await login(wAm, 'omar.beldi', 'Omar-Test-12345');
  assert.equal(wAm.document.getElementById('syncSection').classList.contains('hidden'), true, 'section Synchronisation visible pour un AM');
  assert.equal(wAm.document.getElementById('btnSyncYassirAll').classList.contains('hidden'), true, 'Sync Yassir visible pour un AM');
  assert.equal(wAm.document.getElementById('btnSyncKoolSheetsNow').classList.contains('hidden'), true, 'Sync Kool visible pour un AM');
  const labelBefore = wAm.document.getElementById('labelSyncKoolSheets').textContent;
  wAm.yassirSyncKoolSheets(true);
  assert.equal(wAm.document.getElementById('labelSyncKoolSheets').textContent, labelBefore, 'synchro manuelle Kool lancée par un AM');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Sync Yassir unique : les 6 synchros enchaînées en ordre, progression puis statut final', async () => {
  const w = bootKool();
  await login(w, 'proprio', 'Proprio-Test-123');
  // On remplace les 6 synchros par des doublures qui enregistrent l'ordre d'appel.
  const calls = [];
  const stub = (name) => () => { calls.push(name); return Promise.resolve(); };
  w.yassirSyncAllFromGoogleSheets = stub('portefeuilles');
  w.yassirSyncHistoricalSheets = stub('historique');
  w.yassirSyncBudgetSheet = stub('budget');
  w.yassirSyncRestoStatusSheet = stub('statut');
  w.yassirSyncOffreParticipationSheet = stub('offres');
  w.yassirSync2025Sheet = stub('2025');
  const label = w.document.getElementById('labelSyncYassirAll');
  w.yassirSyncYassirAll();
  // Deuxième appel pendant l'exécution : ignoré (garde anti double-clic).
  w.yassirSyncYassirAll();
  assert.ok(label.textContent.indexOf('(1/6)') !== -1, 'pas de progression 1/6 : ' + label.textContent);
  await wait(300);
  assert.deepEqual(calls, ['portefeuilles', 'historique', 'budget', 'statut', 'offres', '2025'], 'ordre des 6 synchros incorrect');
  assert.ok(/^Yassir OK \(\d{2}:\d{2}\)$/.test(label.textContent), 'statut final inattendu : ' + label.textContent);
  assert.equal(w.document.getElementById('iconSyncYassirAll').classList.contains('fa-spin'), false, 'icône toujours en rotation après la fin');

  // Échec d'une étape : statut partiel, les autres étapes continuent.
  calls.length = 0;
  w.yassirSyncBudgetSheet = () => { calls.push('budget'); return Promise.reject(new Error('feuille inaccessible')); };
  w.yassirSyncYassirAll();
  await wait(300);
  assert.deepEqual(calls, ['portefeuilles', 'historique', 'budget', 'statut', 'offres', '2025'], 'une étape en échec a interrompu la chaîne');
  assert.equal(label.textContent, 'Yassir partiel (5/6)', 'statut partiel inattendu : ' + label.textContent);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Kool : section Participation (toute la carte / par article) et colonne Promo Admin masquée', async () => {
  const w = bootKool({ data: koolCsvDataPart, items: koolCsvItemsPart, offre: koolCsvOffrePart });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);

  // Demande 2 — tableau Offres en mode Kool : pas de colonne « Promo Admin ».
  w.yassirSwitchTab('offres');
  await wait(600);
  const headTxt = w.document.getElementById('previewTableHead').textContent;
  assert.equal(headTxt.includes('Promo Admin'), false, 'colonne Promo Admin encore affichée en mode Kool : ' + headTxt);
  assert.equal(headTxt.includes('Promo Restaurant'), true, 'colonne Promo Restaurant absente en mode Kool');
  assert.equal(headTxt.includes('Bogof'), true, 'colonne Bogof absente en mode Kool : ' + headTxt);
  assert.equal(w.document.querySelectorAll('#previewTableBody tr td').length, 24, 'trois lignes Offres Kool (Alpha, Gamma, Delta) × 8 cellules (sans Promo Admin, avec Bogof)');
  assert.ok(w.document.getElementById('previewTableBody').textContent.includes('Resto Gamma'), 'Resto Gamma (règle à 0 %) absent du tableau Offres');
  assert.deepEqual([...w.yassirGetOffresVisibleHeaders()], ['Portefeuille AM', 'Area', 'Nom du restaurant', 'Total Offres', 'Discount Article', 'Promo Restaurant', 'Bogof']);
  // En mode Yassir, la colonne Promo Admin est toujours là et « Bogof » est masquée.
  w.yassirSwitchBrand('yassir');
  assert.deepEqual([...w.yassirGetOffresVisibleHeaders()], ['Portefeuille AM', 'Area', 'Nom du restaurant', 'Total Offres', 'Discount Article', 'Promo Admin', 'Promo Restaurant']);
  w.yassirSwitchBrand('kool');
  await wait(600);

  // Demande 1 — section Participation, vue « Toute la carte » (par défaut).
  // Règle définitive 2026-11-30 (coupons Kool) : la colonne Remise (L) de Data
  // Kool = des COUPONS, exclue de l'Offre et de la Participation. La remise
  // d'offre D = règle C% × brut (item total J+L) ; plateforme = partPct % du
  // BRUT, restaurant = D − plateforme (plafonné à D).
  // 1001 (Alpha, C% 20, brut 25.50, D 5.10) : plateforme 2.55, resto 2.55.
  // 1002 (Alpha, C% 20, brut 45, D 9.00) : plateforme 4.50, resto 4.50.
  // 1003 (Beta, sans règle, D 3) : IGNORÉE — remise Kool sans règle non comptable (règle Kool 2026-11-26 ; Yassir garde le repli 100 % plateforme).
  // 1005 (Alpha, C% 20, brut 10, D 2.00) : plateforme 1.00, resto 1.00.
  // 1006 (Gamma, C% 20, partPct 0 %, brut 24, D 4.80) : plateforme 0, resto 4.80.
  // 1007 (Delta, C% 10, partPct 30 %, brut 52, D 5.20) : plateforme plafonnée à 5.20, resto 0.
  // Totaux : 5 offres / 26.10 / resto 12.85 / plateforme 13.25.
  w.yassirSwitchTab('participation');
  await wait(600);
  assert.equal(w.document.getElementById('activeSectionTitle').textContent, 'Participation des Offres');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '5', 'Total Offres (carte)');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '26.10 TND', 'Remise totale (carte)');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '12.85 TND', 'Participation restaurant (carte)');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '13.25 TND', 'Participation plateforme (carte)');
  const bodyTxt = w.document.getElementById('partTableBody').textContent;
  assert.ok(bodyTxt.includes('Resto Alpha'), 'Resto Alpha absent du tableau Participation');
  assert.ok(!bodyTxt.includes('Resto Beta'), 'Resto Beta (remise sans règle) ne doit plus apparaître dans le tableau Participation');
  assert.ok(bodyTxt.includes('Resto Gamma'), 'Resto Gamma (règle à 0 %) doit apparaître à 100 % restaurant');
  assert.ok(bodyTxt.includes('Resto Delta'), 'Resto Delta (plafonnement) absent du tableau Participation');
  assert.ok(w.document.getElementById('partTableFoot').textContent.includes('12.85'), 'total Participation restaurant absent du pied de tableau');
  // KPI budget « Participation Offres » (coût restaurant) : 11.35.
  // Règle définitive 2026-11-30 : D = C% × brut (L = coupons, exclue).
  // Correctif 2026-11-29 (double comptage budget) : la remise d'offre de 1002
  // (D = 9.00) inclut la remise article du Burger (3) — la branche carte du
  // budget ne s'applique qu'au résiduel (9.00 − 3 = 6.00 → resto 1.50) :
  // 1001 = 2.55 + 1002 = 1.50 (carte) + 1.50 (article) + 1005 = 1.00 +
  // 1006 (Gamma, 0 %, D 4.80) = 4.80 + 1007 = 0 → 11.35.
  assert.equal(w.yassirCalculerCoutParticipationOffresLivrees(w.yassirGetDeliveredRecords()), 11.35, 'KPI Participation Offres (coût restaurant)');
  // Règle budget 2026-11-29 : le budget déduit la part PLATEFORME.
  // 1001 : 2.55 ; 1002 : carte résiduel plateforme 4.50 + article plateforme
  // 1.50 = 6.00 ; 1005 : 1.00 ; 1006 (0 %) : 0 ; 1007 (30 %, D 5.20) :
  // plateforme 5.20. Total 14.75.
  assert.equal(w.yassirCalculerCoutPlateformeOffresLivrees(w.yassirGetDeliveredRecords()), 14.75, 'KPI budget Participation Offres (coût plateforme)');

  // Vue « Par article » : 1002 a un article remisé (Burger 15 → 12, discount 3.00,
  // plateforme 10 % × 15 = 1.50, resto 3.00 − 1.50 = 1.50) ; 1003 (Resto Beta, sans règle) a des
  // Tacos remisés (9 → 8 × 3 = 3.00) → IGNORÉS (remise sans règle non comptable). Totaux : 1 / 3.00 / 1.50 / 1.50.
  w.yassirSetParticipationView('article');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '1', 'Total Offres (article)');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '3.00 TND', 'Discount article');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '1.50 TND', 'Participation restaurant (article)');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '1.50 TND', 'Participation plateforme (article)');
  assert.ok(w.document.getElementById('partTableBody').textContent.includes('Resto Alpha'), 'Resto Alpha absent en vue article');
  assert.ok(!w.document.getElementById('partTableBody').textContent.includes('Resto Beta'), 'Resto Beta ne doit plus apparaître en vue article (remise sans règle)');

  // Remises non attribuées (audit 2026-11-27, item 5a) : 1003 (Resto Beta, sans règle)
  // a 3 Tacos remisés (9 → 8 × 3 = 3.00 TND) — visibles dans le bandeau, jamais
  // rattachés à une règle, jamais dans les parts resto/plateforme.
  const unattrBanner = w.document.getElementById('partUnattributedBanner');
  assert.equal(unattrBanner.classList.contains('hidden'), false, 'bandeau « non attribué » masqué en vue article');
  assert.ok(unattrBanner.textContent.includes('3.00 TND'), 'montant non attribué incorrect : ' + unattrBanner.textContent);
  assert.ok(unattrBanner.textContent.includes('3 article'), 'nombre d’articles non attribués incorrect : ' + unattrBanner.textContent);
  // En vue « Toute la carte », le bandeau est masqué (les non attribués ne sont suivis qu'en vue article).
  w.yassirSetParticipationView('carte');
  assert.equal(w.document.getElementById('partUnattributedBanner').classList.contains('hidden'), true, 'bandeau « non attribué » visible en vue carte');

  // Filtre de date : 16/11 uniquement → seule 1001, comptée (règle Alpha,
  // C% 20, brut 25.50, D 5.10) : la colonne Remise (L) = coupons Kool, pas
  // l'offre (règle définitive 2026-11-30 : D = C% × brut, jamais L).
  w.yassirSetParticipationView('carte');
  w.document.getElementById('filterDateStart').value = '2026-11-16';
  w.document.getElementById('filterDateEnd').value = '2026-11-16';
  w.yassirOnDateRangeChange();
  await wait(600);
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '1', 'Total Offres 16/11 (carte) — 1001 comptée malgré remise 0');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '5.10 TND', 'Remise 16/11 (carte)');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '2.55 TND', 'Participation restaurant 16/11 (carte)');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '2.55 TND', 'Participation plateforme 16/11 (carte)');
  // Même jour en vue article : détails couverts mais aucune offre article → message neutre, pas de couverture.
  w.yassirSetParticipationView('article');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '0', 'Total Offres 16/11 (article)');
  const note16 = w.document.getElementById('partNoteBanner').textContent;
  assert.ok(note16.includes('Aucune participation sur articles pour cette période'), 'message neutre attendu le 16/11 : ' + note16);
  assert.ok(!note16.includes('17/11/2026'), 'pas de message de couverture le 16/11');

  // 18/11 : commande 1005 livrée sans détail article → message de couverture (fin au 17/11).
  // La vue « Toute la carte » compte 1005 (règle Alpha, C% 20, brut 10,
  // D 2.00) : la colonne Remise (L) = coupons Kool, pas l'offre (règle
  // définitive 2026-11-30 : D = C% × brut, jamais L).
  w.document.getElementById('filterDateStart').value = '2026-11-18';
  w.document.getElementById('filterDateEnd').value = '2026-11-18';
  w.yassirOnDateRangeChange();
  await wait(600);
  w.yassirSetParticipationView('carte');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '1', 'Total Offres 18/11 (carte) — 1005 comptée malgré remise 0');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '1.00 TND', 'Participation restaurant 18/11 (carte)');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '1.00 TND', 'Participation plateforme 18/11 (carte)');
  w.yassirSetParticipationView('article');
  const note18 = w.document.getElementById('partNoteBanner').textContent;
  assert.ok(note18.includes('17/11/2026'), 'message de couverture attendu (fin au 17/11/2026) : ' + note18);

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Bogof Kool (onglet « Bogof », 2026-11-28) ----
// RÈGLE 1 : la participation est prise TELLE QUELLE depuis « Participation
// 2ème article » (DT), jamais calculée ni dérivée. RÈGLE 2 : la date vient
// de la ligne détail (Catégorie « Buy 1 Get 1 Free »), jamais de la feuille
// Bogof (les dates de la feuille sont ignorées — ici absentes).
// Split (interprétation à confirmer par l'utilisateur) : plateforme =
// participation, restaurant = remise − participation.
// 1008 (Alpha, Pizza Polo, 2ème article 12, participation 6) : remise 12,
// plateforme 6, resto 6. 1009 (Alpha, Sandwich A76, 2ème article 9,
// participation 2,5 — PAS la moitié calculée, la valeur telle quelle) :
// remise 9, plateforme 2,50, resto 6,50. 1010 (Beta, Pizza Polo, 2ème
// article 12, participation 4 — autre restaurant, autre règle) : remise 12,
// plateforme 4, resto 8. Totaux vue article : 3 / 33.00 / 20.50 / 12.50.
// La règle « Super Promo » d'Alpha ne doit PAS s'appliquer aux lignes BOGOF
// (catégorie différente, pas de Pack/BOGOF dans le libellé).
const koolCsvDataBogof = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '17/11/2026', '1008', '', 'Resto Alpha', '', '', '12.00', '3', '12'],
  ['', '', '', '17/11/2026', '1009', '', 'Resto Alpha', '', '', '9.00', '3', '9'],
  ['', '', '', '17/11/2026', '1010', '', 'Resto Beta', '', '', '12.00', '3', '12']
]);
const koolCsvItemsBogof = toCsv([
  ['Order ID', 'Date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit Price', 'Discount Price', 'Original Price', 'Type'],
  ['1008', '17/11/2026', 'Resto Alpha', 'Buy 1 Get 1 Free', 'Pizza Polo', 1, 12, 0, 12, 'Food'],
  ['1009', '17/11/2026', 'Resto Alpha', 'Buy 1 Get 1 Free', 'Sandwich A76', 1, 9, 0, 9, 'Food'],
  ['1010', '17/11/2026', 'Resto Beta', 'Buy 1 Get 1 Free', 'Pizza Polo', 1, 12, 0, 12, 'Food']
]);
const koolCsvOffreBogof = toCsv([
  ['Restaurant', 'Participation', 'Tag', 'Période'],
  ['Resto Alpha', '10', 'Super Promo', '01/11/2026 - 30/11/2026']
]);
const koolCsvBogof = toCsv([
  ['Area', 'Restaurant', 'Responsable AM', 'C%', 'C% Globale', 'Article', 'Prix article', '2ème Article (prix)', 'Participation 2ème article', 'Spécificité', "Détails de l'offre", 'Start Date', 'End Date', 'Période'],
  ['Tunis', 'Resto Alpha', 'Omar Beldi', '20', '', 'Pizza Polo', '25', '12', '6', '', 'Buy 1 Get 1 Free', '', '', ''],
  ['Tunis', 'Resto Alpha', 'Omar Beldi', '20', '', 'Sandwich A76', '14,5', '9', '2,5', '', 'Buy 1 Get 1 Free', '', '', ''],
  ['Ariana', 'Resto Beta', 'Nour Ali', '20', '', 'Pizza Polo', '25', '12', '4', '', 'Buy 1 Get 1 Free', '', '', '']
]);

test('Kool : Bogof — participation telle quelle depuis la feuille Bogof (vue Par article)', async () => {
  const w = bootKool({ data: koolCsvDataBogof, items: koolCsvItemsBogof, offre: koolCsvOffreBogof, bogof: koolCsvBogof });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);

  // La synchro Kool a chargé les 3 règles Bogof (onglet « Bogof »).
  assert.equal(w.yassirGetBogofRules().length, 3, 'règles Bogof chargées');
  assert.equal(w.yassirGetBogofRules()[0].participation2eme, 6, 'participation telle quelle (6 DT, pas un %)');
  assert.equal(w.yassirGetBogofRules()[1].participation2eme, 2.5, 'participation 2,5 telle quelle (pas la moitié de 9)');

  // Carte GMV : item total des livrées = 24 + 18 + 24 = 66,00 TND.
  assert.equal(w.document.getElementById('kpiGmvLivrees').textContent, '66,00 TND', 'GMV Kool Bogof');

  // Vue « Par article » : 3 offres / remise 33.00 / resto 20.50 / plateforme 12.50.
  w.yassirSwitchTab('participation');
  await wait(600);
  w.yassirSetParticipationView('article');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '3', 'Total Offres Bogof (article)');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '33.00 TND', 'Remise Bogof (article)');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '20.50 TND', 'Participation restaurant Bogof (article)');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '12.50 TND', 'Participation plateforme Bogof (article)');
  const bodyTxt = w.document.getElementById('partTableBody').textContent;
  assert.ok(bodyTxt.includes('Resto Alpha'), 'Resto Alpha absent en vue article Bogof');
  assert.ok(bodyTxt.includes('Resto Beta'), 'Resto Beta absent en vue article Bogof');
  // KPI budget « Participation Offres » (coût restaurant) : 6 + 6,50 + 8 = 20,50.
  assert.equal(w.yassirCalculerCoutParticipationOffresLivrees(w.yassirGetDeliveredRecords()), 20.5, 'KPI Participation Offres Bogof (coût restaurant)');
  // Coût PLATEFORME (règle budget 2026-11-29) : 6 + 2,50 + 4 = 12,50.
  assert.equal(w.yassirCalculerCoutPlateformeOffresLivrees(w.yassirGetDeliveredRecords()), 12.5, 'KPI budget Participation Offres Bogof (coût plateforme)');

  // Vue « Toute la carte » : aucune règle carte pour Alpha/Beta → 0 offre.
  // Le Bogof ne doit PAS fuiter dans la vue carte.
  w.yassirSetParticipationView('carte');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '0', 'Total Offres Bogof (carte — doit être 0)');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '0.00 TND', 'Remise Bogof (carte — doit être 0)');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Vue « Bogof » de Participation + colonne « Bogof » du tableau Offres (2026-11-28) ----
// Une commande avec 1 ligne Bogof + 1 ligne offre normale (Super Promo) :
// la vue « Bogof » ne compte QUE la ligne Bogof, la vue « Par article »
// compte les deux. La colonne « Bogof » du tableau Offres montre la remise
// Bogof (TND) — 0,00 pour un restaurant sans Bogof.
// 2001 (Alpha) : Pizza Polo Bogof (remise 12, participation 6 → plateforme 6,
// resto 6) + Burger Super Promo (remise 3, partPct 10 % → plateforme 1,50,
// resto 1,50). 2002 (Alpha) : Burger seul (remise 3, plateforme 1,50,
// resto 1,50). 2003 (Beta) : Burger seul (remise 3, plateforme 1,50, resto 1,50).
// Vue « Par article » : 3 offres / 21.00 / resto 10.50 / plateforme 10.50.
// Vue « Bogof » : 1 offre / 12.00 / resto 6.00 / plateforme 6.00 (Alpha seul).
// Tableau Offres : Alpha BOGOF 1 (nombre), DISCOUNT 1 ; Beta BOGOF 0, DISCOUNT 1.
const koolCsvDataBogofView = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '17/11/2026', '2001', '', 'Resto Alpha', '', '', '12.00', '3', '15'],
  ['', '', '', '17/11/2026', '2002', '', 'Resto Alpha', '', '', '12.00', '3', '3'],
  ['', '', '', '17/11/2026', '2003', '', 'Resto Beta', '', '', '12.00', '3', '3']
]);
const koolCsvItemsBogofView = toCsv([
  ['Order ID', 'Date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit Price', 'Discount Price', 'Original Price', 'Type'],
  ['2001', '17/11/2026', 'Resto Alpha', 'Buy 1 Get 1 Free', 'Pizza Polo', 1, 12, 0, 12, 'Food'],
  ['2001', '17/11/2026', 'Resto Alpha', 'Super Promo', 'Burger Classic', 1, 15, 12, 15, 'Food'],
  ['2002', '17/11/2026', 'Resto Alpha', 'Super Promo', 'Burger Classic', 1, 15, 12, 15, 'Food'],
  ['2003', '17/11/2026', 'Resto Beta', 'Super Promo', 'Burger Classic', 1, 15, 12, 15, 'Food']
]);
const koolCsvOffreBogofView = toCsv([
  ['Restaurant', 'Participation', 'Tag', 'Période'],
  ['Resto Alpha', '10', 'Super Promo', '01/11/2026 - 30/11/2026'],
  ['Resto Beta', '10', 'Super Promo', '01/11/2026 - 30/11/2026']
]);
const koolCsvBogofView = toCsv([
  ['Area', 'Restaurant', 'Responsable AM', 'C%', 'C% Globale', 'Article', 'Prix article', '2ème Article (prix)', 'Participation 2ème article', 'Spécificité', "Détails de l'offre", 'Start Date', 'End Date', 'Période'],
  ['Tunis', 'Resto Alpha', 'Omar Beldi', '20', '', 'Pizza Polo', '25', '12', '6', '', 'Buy 1 Get 1 Free', '', '', '']
]);

test('Kool : vue Bogof Participation + colonne Bogof Offres (ne compte que les lignes Bogof)', async () => {
  const w = bootKool({ data: koolCsvDataBogofView, items: koolCsvItemsBogofView, offre: koolCsvOffreBogofView, bogof: koolCsvBogofView });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);

  // Vue « Par article » (témoin) : 3 offres / 21.00 / resto 10.50 / plateforme 10.50.
  w.yassirSwitchTab('participation');
  await wait(600);
  w.yassirSetParticipationView('article');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '3', 'Total Offres (article)');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '21.00 TND', 'Remise (article)');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '10.50 TND', 'Participation restaurant (article)');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '10.50 TND', 'Participation plateforme (article)');

  // Vue « Bogof » : seule la ligne Pizza Polo de 2001 compte.
  // 1 offre / 12.00 / resto 6.00 / plateforme 6.00 ; Resto Beta absent.
  w.yassirSetParticipationView('bogof');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '1', 'Total Offres (bogof)');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '12.00 TND', 'Remise (bogof)');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '6.00 TND', 'Participation restaurant (bogof)');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '6.00 TND', 'Participation plateforme (bogof)');
  assert.equal(w.document.getElementById('partViewLabel').textContent.includes('Bogof'), true, 'label de vue Bogof : ' + w.document.getElementById('partViewLabel').textContent);
  var bodyBogof = w.document.getElementById('partTableBody').textContent;
  assert.ok(bodyBogof.includes('Resto Alpha'), 'Resto Alpha absent en vue Bogof');
  assert.ok(!bodyBogof.includes('Resto Beta'), 'Resto Beta ne doit pas apparaître en vue Bogof (pas de Bogof)');

  // Tableau Offres : colonne « Bogof » = NOMBRE d'offres Bogof (2026-11-28),
  // et les Bogof ne comptent plus dans « Discount Article » (exclusivité).
  // Resto Alpha : 2001 Bogof + 2002 article non-Bogof → TOTAL 2, DISCOUNT 1, BOGOF 1.
  // Resto Beta : 2003 article non-Bogof → TOTAL 1, DISCOUNT 1, BOGOF 0.
  // Identité : DISCOUNT ARTICLE + PROMO RESTAURANT + BOGOF = TOTAL OFFRES.
  w.yassirSwitchTab('offres');
  await wait(600);
  assert.equal(w.document.getElementById('previewTableHead').textContent.includes('Bogof'), true, 'colonne Bogof absente du tableau Offres');
  var offRows = w.document.querySelectorAll('#previewTableBody tr');
  var offresByResto = {};
  for (var ri = 0; ri < offRows.length; ri++) {
    var tds = offRows[ri].querySelectorAll('td');
    if (tds.length < 8) continue;
    var resto = tds[3].textContent.trim();
    offresByResto[resto] = { total: tds[4].textContent.trim(), discount: tds[5].textContent.trim(), promoResto: tds[6].textContent.trim(), bogof: tds[7].textContent.trim() };
  }
  assert.deepEqual(offresByResto['Resto Alpha'], { total: '2', discount: '1', promoResto: '0', bogof: '1' }, 'Resto Alpha Offres : ' + JSON.stringify(offresByResto));
  assert.deepEqual(offresByResto['Resto Beta'], { total: '1', discount: '1', promoResto: '0', bogof: '0' }, 'Resto Beta Offres : ' + JSON.stringify(offresByResto));

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Correctif 2026-11-28 : colonne « Bogof » = NOMBRE, pas montant ----
// La colonne « Bogof » du tableau Offres affichait le montant de la remise
// Bogof (TND) et les Bogof étaient aussi comptées dans « Discount Article »
// (double comptage : The Hood Menzah TOTAL 973 = DISCOUNT 399 + PROMO 574,
// avec BOGOF 6439.68 en montant à côté). Désormais : BOGOF = nombre d'offres
// Bogof, DISCOUNT ARTICLE = articles NON Bogof uniquement, et DISCOUNT
// ARTICLE + PROMO RESTAURANT + BOGOF = TOTAL OFFRES (colonnes exclusives,
// précédence Bogof > Article > Restaurant).
// Cas simulé : Resto Gamma, 4 commandes — 3001 + 3002 Bogof (Pizza Polo),
// 3003 article non-Bogof (Burger Classic Super Promo), 3004 promo restaurant
// (règle « Discount » toute la carte, sans ligne détail). Attendu : TOTAL 4,
// DISCOUNT ARTICLE 1, PROMO RESTAURANT 1, BOGOF 2.
const koolCsvDataBogofCount = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '17/11/2026', '3001', '', 'Resto Gamma', '', '', '12.00', '3', '12'],
  ['', '', '', '17/11/2026', '3002', '', 'Resto Gamma', '', '', '12.00', '3', '12'],
  ['', '', '', '17/11/2026', '3003', '', 'Resto Gamma', '', '', '15.00', '3', '3'],
  ['', '', '', '17/11/2026', '3004', '', 'Resto Gamma', '', '', '20.00', '3', '5']
]);
const koolCsvItemsBogofCount = toCsv([
  ['Order ID', 'Date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit Price', 'Discount Price', 'Original Price', 'Type'],
  ['3001', '17/11/2026', 'Resto Gamma', 'Buy 1 Get 1 Free', 'Pizza Polo', 1, 12, 0, 12, 'Food'],
  ['3002', '17/11/2026', 'Resto Gamma', 'Buy 1 Get 1 Free', 'Pizza Polo', 1, 12, 0, 12, 'Food'],
  ['3003', '17/11/2026', 'Resto Gamma', 'Super Promo', 'Burger Classic', 1, 15, 12, 15, 'Food']
]);
const koolCsvOffreBogofCount = toCsv([
  ['Restaurant', 'Participation', 'Tag', 'Période'],
  ['Resto Gamma', '10', 'Super Promo', '01/11/2026 - 30/11/2026'],
  ['Resto Gamma', '10', 'Discount', '01/11/2026 - 30/11/2026']
]);
const koolCsvBogofCount = toCsv([
  ['Area', 'Restaurant', 'Responsable AM', 'C%', 'C% Globale', 'Article', 'Prix article', '2ème Article (prix)', 'Participation 2ème article', 'Spécificité', "Détails de l'offre", 'Start Date', 'End Date', 'Période'],
  ['Tunis', 'Resto Gamma', 'Omar Beldi', '20', '', 'Pizza Polo', '25', '12', '6', '', 'Buy 1 Get 1 Free', '', '', '']
]);

test('Kool : colonne Bogof = nombre et Discount Article exclut les Bogof (somme = Total)', async () => {
  const w = bootKool({ data: koolCsvDataBogofCount, items: koolCsvItemsBogofCount, offre: koolCsvOffreBogofCount, bogof: koolCsvBogofCount });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);

  w.yassirSwitchTab('offres');
  await wait(600);
  var offRows = w.document.querySelectorAll('#previewTableBody tr');
  var rowGamma = null;
  for (var ri = 0; ri < offRows.length; ri++) {
    var tds = offRows[ri].querySelectorAll('td');
    if (tds.length < 8) continue;
    if (tds[3].textContent.trim() === 'Resto Gamma') {
      rowGamma = { total: tds[4].textContent.trim(), discount: tds[5].textContent.trim(), promoResto: tds[6].textContent.trim(), bogof: tds[7].textContent.trim() };
    }
  }
  assert.ok(rowGamma, 'Resto Gamma absent du tableau Offres');
  assert.equal(rowGamma.total, '4', 'Total Offres Resto Gamma : ' + JSON.stringify(rowGamma));
  assert.equal(rowGamma.bogof, '2', 'Bogof = nombre (2), pas le montant : ' + JSON.stringify(rowGamma));
  assert.equal(rowGamma.discount, '1', 'Discount Article = articles NON Bogof uniquement : ' + JSON.stringify(rowGamma));
  assert.equal(rowGamma.promoResto, '1', 'Promo Restaurant : ' + JSON.stringify(rowGamma));
  assert.equal(Number(rowGamma.discount) + Number(rowGamma.promoResto) + Number(rowGamma.bogof), Number(rowGamma.total), 'DISCOUNT + PROMO RESTO + BOGOF = TOTAL : ' + JSON.stringify(rowGamma));

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Correctif 2026-11-28 : Bogof bout en bout avec les vraies données ----
// Cas réel (feuille « Détails articles Kool », onglet Feuille 4, 28/11/2026) :
// en-têtes exacts « Order_id | date | Restaurant | Category | Article |
// Quantity | Unit price | Discount Price | Original Price | Type », lignes
// BOGOF « Box Crunchy = Extra » (Chihia Chicken, Original 48, payé 24) et
// « Makloub Escalope » (Marsois, Original 22, payé 11). Le matching
// unidirectionnel ne rattachait rien → vue « Par article » = 0 malgré des
// règles Bogof chargées. Attendu : 2 offres / remise 35.00 / resto 24.00 /
// plateforme 11.00 ; « Toute la carte » reste à 0.
const koolCsvDataBogofLong = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '28/11/2026', 'JGAJ-6099', '', 'Chihia Chicken', '', '', '24.00', '3', '24'],
  ['', '', '', '28/11/2026', 'zNAj-3684', '', 'Marsois', '', '', '11.00', '3', '11']
]);
const koolCsvItemsBogofLong = toCsv([
  ['Order_id', 'date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit price', 'Discount Price', 'Original Price', 'Type'],
  ['JGAJ-6099', '28/11/2026', 'Chihia Chicken', 'Buy 1 get 1 free', 'Box Crunchy = Extra', 1, 24, 24, 48, 'Food'],
  ['JGAJ-6099', '28/11/2026', 'Chihia Chicken', 'Frites', 'Fries Crinkle', 1, 4.7, '', 4.7, 'Food'],
  ['zNAj-3684', '28/11/2026', 'Marsois', 'Buy 1 Get 1 Free', 'Makloub Escalope', 1, 11, 11, 22, 'Food'],
  ['zNAj-3684', '28/11/2026', 'Marsois', 'Buy 1 Get 1 Free', 'Ketchup (Makloub)', 1, 0, '', 0, 'Extra']
]);
const koolCsvOffreBogofLong = toCsv([
  ['Restaurant', 'Participation', 'Tag', 'Période']
]);
const koolCsvBogofLong = toCsv([
  ['Area', 'Restaurant', 'Responsable AM', 'C%', 'C% Globale', 'Article', 'Prix article', '2ème Article (prix)', 'Participation 2ème article', 'Spécificité', "Détails de l'offre", 'Start Date', 'End Date', 'Période'],
  ['Tunis', 'Chihia Chicken', 'Ilyes Kammoun', '20', '', 'Box Crunchy', '24', '24', '6', '', 'Buy 1 Get 1 Free', '', '', ''],
  ['Sfax', 'Marsois', 'Ilyes Kammoun', '20', '', 'Makloub Escalope', '11', '11', '5', '', 'Buy 1 Get 1 Free', '', '', '']
]);
const koolCsvPortBogofLong = toCsv([
  ['Restaurant', 'Ville', 'AM'],
  ['Chihia Chicken', 'Tunis', 'Ilyes Kammoun'],
  ['Marsois', 'Sfax', 'Ilyes Kammoun']
]);

test('Kool : Bogof bout en bout — article détail plus long que la règle (Feuille 4 réelle)', async () => {
  const w = bootKool({ data: koolCsvDataBogofLong, items: koolCsvItemsBogofLong, offre: koolCsvOffreBogofLong, bogof: koolCsvBogofLong, port: koolCsvPortBogofLong });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);

  // La synchro Kool a chargé les 2 règles Bogof et indexé les détails (en-têtes Feuille 4).
  assert.equal(w.yassirGetBogofRules().length, 2, 'règles Bogof chargées');
  assert.ok(w.koolOrderItemsByOrderId.has('jgaj-6099'), 'commande JGAJ-6099 absente des détails articles');
  assert.ok(w.koolOrderItemsByOrderId.has('znaj-3684'), 'commande zNAj-3684 absente des détails articles');

  // Carte GMV : item total des livrées = (24 + 24) + (11 + 11) = 70,00 TND.
  assert.equal(w.document.getElementById('kpiGmvLivrees').textContent, '70,00 TND', 'GMV Kool Bogof (cas réel)');

  // Vue « Par article » : 2 offres / remise 35.00 / resto 24.00 / plateforme 11.00.
  w.yassirSwitchTab('participation');
  await wait(600);
  w.yassirSetParticipationView('article');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '2', 'Total Offres Bogof (article, cas réel)');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '35.00 TND', 'Remise Bogof (article, cas réel)');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '24.00 TND', 'Participation restaurant Bogof (article, cas réel)');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '11.00 TND', 'Participation plateforme Bogof (article, cas réel)');
  const bodyTxt = w.document.getElementById('partTableBody').textContent;
  assert.ok(bodyTxt.includes('Chihia Chicken'), 'Chihia Chicken absent en vue article Bogof');
  assert.ok(bodyTxt.includes('Marsois'), 'Marsois absent en vue article Bogof');
  // KPI budget « Participation Offres » (coût restaurant) : 18 + 6 = 24.
  assert.equal(w.yassirCalculerCoutParticipationOffresLivrees(w.yassirGetDeliveredRecords()), 24, 'KPI Participation Offres Bogof (cas réel)');
  // Coût PLATEFORME (règle budget 2026-11-29) : 6 + 5 = 11.
  assert.equal(w.yassirCalculerCoutPlateformeOffresLivrees(w.yassirGetDeliveredRecords()), 11, 'KPI budget Participation Offres Bogof (coût plateforme, cas réel)');

  // Vue « Toute la carte » : aucune règle carte → 0 offre (le Bogof ne fuit pas).
  w.yassirSetParticipationView('carte');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '0', 'Total Offres Bogof (carte — doit être 0)');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '0.00 TND', 'Remise Bogof (carte — doit être 0)');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Phase 2 (2026-11-29) : budget Kool — une remise Bogof ne doit pas être comptée deux fois ----
// Cas réel (règles 29/11) : The Hood a une règle « Toute la carte » Discount
// 10 % (16/11–03/12, Kool) ET des règles Bogof (participation 6). Une commande
// Bogof seule (remise 24, participation Bogof 6 → resto 18) se voyait
// facturer au budget : branche carte + branche article = 37,2 — plus que la
// remise réellement accordée (24). La branche carte ne doit s'appliquer qu'au
// résiduel de D non déjà attribué aux lignes articles.
// Modèle réduit ici avec Chihia Chicken (même motif : règle carte C% 20 +
// Bogof participation 6) + une 2e commande « carte seule » (D = 20 % × brut 50
// = 10 → resto 5) pour vérifier que la branche carte survit quand il n'y a pas
// d'article. Attendu : 18 + 5 = 23 (avant correctif : 42,2).
const koolCsvDataBudgetDouble = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '28/11/2026', 'JGAJ-6099', '', 'Chihia Chicken', '', '', '24.00', '3', '24'],
  ['', '', '', '28/11/2026', 'CMD-2', '', 'Chihia Chicken', '', '', '40.00', '3', '10']
]);
const koolCsvItemsBudgetDouble = toCsv([
  ['Order_id', 'date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit price', 'Discount Price', 'Original Price', 'Type'],
  ['JGAJ-6099', '28/11/2026', 'Chihia Chicken', 'Buy 1 get 1 free', 'Box Crunchy = Extra', 1, 24, 24, 48, 'Food'],
  ['JGAJ-6099', '28/11/2026', 'Chihia Chicken', 'Frites', 'Fries Crinkle', 1, 4.7, '', 4.7, 'Food']
]);
const koolCsvOffreBudgetDouble = toCsv([
  // C% = 20 : D carte commande 2 = 20 % × brut 50 = 10 (comme l'ancien L = 10),
  // donc les attendus 23 / 11 sont inchangés — la colonne L (coupons) est exclue.
  ['Restaurant', 'C%', 'Participation', 'Tag', 'Période'],
  ['Chihia Chicken', '20', '0,1', 'Toute la carte', '01/11/2026 - 30/11/2026']
]);
const koolCsvBogofBudgetDouble = toCsv([
  ['Area', 'Restaurant', 'Responsable AM', 'C%', 'C% Globale', 'Article', 'Prix article', '2ème Article (prix)', 'Participation 2ème article', 'Spécificité', "Détails de l'offre", 'Start Date', 'End Date', 'Période'],
  ['Tunis', 'Chihia Chicken', 'Ilyes Kammoun', '20', '', 'Box Crunchy', '24', '24', '6', '', 'Buy 1 Get 1 Free', '', '', '']
]);
const koolCsvPortBudgetDouble = toCsv([
  ['Restaurant', 'Ville', 'AM'],
  ['Chihia Chicken', 'Tunis', 'Ilyes Kammoun']
]);

test('Budget Kool : une remise Bogof + règle Toute la carte ne se compte pas deux fois', async () => {
  const w = bootKool({ data: koolCsvDataBudgetDouble, items: koolCsvItemsBudgetDouble, offre: koolCsvOffreBudgetDouble, bogof: koolCsvBogofBudgetDouble, port: koolCsvPortBudgetDouble });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  // Commande 1 (Bogof seule) : resto 18 (24 − 6) ; commande 2 (carte seule) :
  // resto 5 (10 − 10 % × 50). Total 23 — jamais plus que la remise totale (34).
  assert.equal(w.yassirCalculerCoutParticipationOffresLivrees(w.yassirGetDeliveredRecords()), 23, 'coût restaurant budget Kool (Bogof + carte)');
  // Coût PLATEFORME (règle budget 2026-11-29) : commande 1 Bogof 6 (carte résiduel 0)
  // + commande 2 carte 5 (10 % × 50) = 11.
  assert.equal(w.yassirCalculerCoutPlateformeOffresLivrees(w.yassirGetDeliveredRecords()), 11, 'coût plateforme budget Kool (Bogof + carte)');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Phase 2 (2026-11-29) : vue Bogof par AM ----
// Mêmes données réelles que le test bout en bout + The Hood L'Aouina (Omar) :
// commande HOOD-1 du 20/11, pizza pepperoni offerte (remise 25,8,
// participation Bogof 6 → resto 19,8) + une boisson payée. Connecté en AM
// Omar Beldi (synchro manuelle bloquée pour un AM : c'est la bascule de
// marque qui déclenche la synchro Kool automatique), la vue Bogof ne doit
// montrer que The Hood — ni Chihia Chicken ni Marsois (portefeuille Ilyes).
const koolCsvDataBogofAm = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '28/11/2026', 'JGAJ-6099', '', 'Chihia Chicken', '', '', '24.00', '3', '24'],
  ['', '', '', '28/11/2026', 'zNAj-3684', '', 'Marsois', '', '', '11.00', '3', '11'],
  ['', '', '', '20/11/2026', 'HOOD-1', '', "The Hood L'Aouina", '', '', '5.00', '3', '25.8']
]);
const koolCsvItemsBogofAm = toCsv([
  ['Order_id', 'date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit price', 'Discount Price', 'Original Price', 'Type'],
  ['JGAJ-6099', '28/11/2026', 'Chihia Chicken', 'Buy 1 get 1 free', 'Box Crunchy = Extra', 1, 24, 24, 48, 'Food'],
  ['JGAJ-6099', '28/11/2026', 'Chihia Chicken', 'Frites', 'Fries Crinkle', 1, 4.7, '', 4.7, 'Food'],
  ['zNAj-3684', '28/11/2026', 'Marsois', 'Buy 1 Get 1 Free', 'Makloub Escalope', 1, 11, 11, 22, 'Food'],
  ['zNAj-3684', '28/11/2026', 'Marsois', 'Buy 1 Get 1 Free', 'Ketchup (Makloub)', 1, 0, '', 0, 'Extra'],
  ['HOOD-1', '20/11/2026', "The Hood L'Aouina", 'Buy 1 Get 1 Free', 'Pizza ronde (40 cm) pepperoni', 1, 0, 0, 25.8, 'Food'],
  ['HOOD-1', '20/11/2026', "The Hood L'Aouina", 'Boisson', 'Eau minérale', 1, 5, '', 5, 'Food']
]);
const koolCsvBogofAm = toCsv([
  ['Area', 'Restaurant', 'Responsable AM', 'C%', 'C% Globale', 'Article', 'Prix article', '2ème Article (prix)', 'Participation 2ème article', 'Spécificité', "Détails de l'offre", 'Start Date', 'End Date', 'Période'],
  ['Tunis', 'Chihia Chicken', 'Ilyes Kammoun', '20', '', 'Box Crunchy', '24', '24', '6', '', 'Buy 1 Get 1 Free', '', '', ''],
  ['Sfax', 'Marsois', 'Ilyes Kammoun', '20', '', 'Makloub Escalope', '11', '11', '5', '', 'Buy 1 Get 1 Free', '', '', ''],
  ['Aouina', "The hood l'aouina", 'Omar', '21,42', '18,00%', 'Pizza ronde (40 cm) pepperoni  acheté = Pizza ronde (40 cm) pepperoni Offerte', '25,8', '12', '6', 'BOGOF', 'Pizza ronde (40 cm) PEPPY = Pizza ronde (40 cm)PEPPY   6 DT', '01/11/2026', '15/11/2026', '']
]);
const koolCsvPortBogofAm = toCsv([
  ['Restaurant', 'Ville', 'AM'],
  ['Chihia Chicken', 'Tunis', 'Ilyes Kammoun'],
  ['Marsois', 'Sfax', 'Ilyes Kammoun'],
  ["The Hood L'Aouina", 'Lac', 'Omar Beldi']
]);

test('Bogof par AM : Omar (The Hood) ne voit que son restaurant en vue Bogof', async () => {
  const w = bootKool({ data: koolCsvDataBogofAm, items: koolCsvItemsBogofAm, offre: koolCsvOffreBogofLong, bogof: koolCsvBogofAm, port: koolCsvPortBogofAm });
  await login(w, 'omar.beldi', 'Omar-Test-12345');
  // Synchro Kool automatique déclenchée par la bascule de marque (la synchro
  // manuelle est bloquée pour un AM).
  w.yassirSwitchBrand('kool');
  await waitFor(() => w.koolOrderItemsRawCount > 0);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  w.yassirSwitchTab('participation');
  await wait(600);
  w.yassirSetParticipationView('bogof');
  await wait(600);
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '1', 'Total Offres Bogof (Omar)');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '25.80 TND', 'Remise Bogof (Omar)');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '19.80 TND', 'Participation restaurant Bogof (Omar)');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '6.00 TND', 'Participation plateforme Bogof (Omar)');
  const bodyTxt = w.document.getElementById('partTableBody').textContent;
  assert.ok(bodyTxt.includes('The Hood'), 'The Hood absent en vue Bogof (Omar)');
  assert.equal(bodyTxt.includes('Chihia Chicken'), false, 'Chihia Chicken visible pour Omar (hors portefeuille)');
  assert.equal(bodyTxt.includes('Marsois'), false, 'Marsois visible pour Omar (hors portefeuille)');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Correctif 1 (diagnostic 2026-11-27) : partPct Kool lu 100 fois trop petit ----
// La feuille « Offre Participation » écrit la participation « 0,1 » (= 10 %) ;
// la synchro Kool lit la feuille en CSV (chaînes) et parsePercentNumber ne
// multipliait par 100 que les NOMBRES entre 0 et 1, pas les chaînes.
// W47 réel ramené à une commande : brut 37 076,50, règle partPct « 0,1 »
// (CSV) = 10 points. Avant le correctif : plateforme 37,08 (0,1 % du brut).
// Après : plateforme 3 707,65. (La remise d'offre est D = C% × brut, règle
// définitive 2026-11-30 — l'ancien L = 31 017,42 était des coupons.)
const koolCsvDataW47 = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '20/11/2026', '2001', '', 'Resto W47', '', '', '6059.08', '0', '31017.42']
]);
const koolCsvItemsW47 = toCsv([
  ['Order ID', 'Date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit Price', 'Discount Price', 'Original Price', 'Type'],
  ['2001', '20/11/2026', 'Resto W47', 'Food', 'Menu W47', 1, 37076.50, 6059.08, 37076.50, 'Food']
]);
const koolCsvOffreW47 = toCsv([
  // C% = 30 : D = 30 % × brut 37 076,50 = 11 122,95. La plateforme reste
  // 10 % × brut = 3 707,65 (le cœur du test : partPct « 0,1 » = 10 points).
  // L'ancien L = 31 017,42 était des coupons, pas la remise d'offre.
  ['Restaurant', 'C%', 'Participation', 'Tag', 'Période'],
  ['Resto W47', '30', '0,1', 'Toute la carte', '01/11/2026 - 30/11/2026']
]);

test('partPct CSV : "0,1" vaut 10 points, "0,238" vaut 23,8 (bug ×100 Kool)', () => {
  const w = boot();
  const p = w.yassirParsePercentNumber;
  assert.ok(typeof p === 'function', 'yassirParsePercentNumber non exposé');
  // Chaînes CSV (synchro Kool) : la feuille écrit 0,1 pour 10 %.
  assert.equal(p('0,1'), 10, '"0,1" doit valoir 10 points');
  assert.equal(p('0,238'), 23.8, '"0,238" doit valoir 23,8 points');
  assert.equal(p('0'), 0, '"0" doit valoir 0');
  assert.equal(p('10'), 10, '"10" inchangé');
  assert.equal(p('10%'), 10, '"10%" inchangé');
  assert.equal(p('23,8'), 23.8, '"23,8" inchangé');
  assert.equal(p(''), 0, 'chaîne vide = 0');
  assert.equal(p('abc'), 0, 'non numérique = 0');
  // Nombres (XLSX Yassir) : comportement inchangé.
  assert.equal(p(0.1), 10, '0.1 (nombre) = 10');
  assert.equal(p(0.238), 23.8, '0.238 (nombre) = 23,8');
  assert.equal(p(10), 10, '10 (nombre) inchangé');
  assert.equal(p(0), 0, '0 (nombre) = 0');
  // Par la feuille : des lignes « Offre Participation » en CSV.
  const rules = w.yassirParseOffreParticipationRows([
    ['Restaurant', 'Participation', 'Tag', 'Période'],
    ['Resto Alpha', '0,1', 'Toute la carte', '01/11/2026 - 30/11/2026'],
    ['Resto Beta', '0,238', 'Toute la carte', '01/11/2026 - 30/11/2026'],
    ['Resto Gamma', '0', 'Toute la carte', '01/11/2026 - 30/11/2026']
  ], 'Kool');
  assert.equal(rules.length, 3, '3 règles lues');
  assert.equal(rules[0].partPct, 10, 'Alpha partPct 10');
  assert.equal(rules[1].partPct, 23.8, 'Beta partPct 23,8');
  assert.equal(rules[2].partPct, 0, 'Gamma partPct 0');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Correctif 4a : parseCommissionRows — même motif ×100 que partPct ----
// La feuille Commissions écrit « 0,238 » (= 23,8 %) ; la synchro Kool lit
// la feuille en CSV (chaînes) et seuls les NOMBRES entre 0 et 1 étaient
// multipliés par 100 — « 0,238 » était lu 0,238 point au lieu de 23,8.
test('Commissions CSV : "0,238" vaut 23,8 (même motif ×100 que partPct)', () => {
  const w = boot();
  const p = w.yassirParseCommissionRows;
  assert.ok(typeof p === 'function', 'yassirParseCommissionRows non exposé');
  // Chaînes CSV (synchro Kool) : « 0,238 » = 23,8 %, « 0,1 » = 10 %.
  const rowsKool = p([
    ['Restaurant', 'Commission', 'APP'],
    ['Resto Alpha', '0,238', 'Kool'],
    ['Resto Beta', '0,1', 'Kool'],
    ['Resto Gamma', '23,8', 'Kool'],
    ['Resto Delta', '0', 'Kool'],
    ['Resto Epsilon', '25', 'Kool'],
    ['Resto Zeta', '20%', 'Kool']
  ], 'Kool');
  assert.equal(rowsKool.count, 5, '5 taux lus (le taux 0 est exclu)');
  assert.equal(rowsKool.map['resto alpha'], 23.8, '"0,238" doit valoir 23,8');
  assert.equal(rowsKool.map['resto beta'], 10, '"0,1" doit valoir 10');
  assert.equal(rowsKool.map['resto gamma'], 23.8, '"23,8" inchangé');
  assert.equal(rowsKool.map['resto epsilon'], 25, '"25" inchangé');
  assert.equal(rowsKool.map['resto zeta'], 20, '"20%" inchangé');
  assert.equal(rowsKool.map['resto delta'], undefined, 'taux 0 exclu');
  // Nombres (XLSX Yassir) : comportement inchangé.
  const rowsYassir = p([
    ['Restaurant', 'Commission', 'APP'],
    ['Resto Alpha', 0.238, 'Yassir'],
    ['Resto Beta', 23.8, 'Yassir']
  ], 'Yassir');
  assert.equal(rowsYassir.count, 2, '2 taux Yassir');
  assert.equal(rowsYassir.map['resto alpha'], 23.8, '0.238 (nombre) = 23,8');
  assert.equal(rowsYassir.map['resto beta'], 23.8, '23.8 (nombre) inchangé');
  // « 17,017 » reste 17.017 : une seule virgule suivie de 3 chiffres est
  // une décimale dans les vraies feuilles (45 taux), pas 17 017.
  const rowsM = p([['Restaurant', 'Commission', 'APP'], ['Resto M', '17,017', 'Yassir']], 'Yassir');
  assert.equal(rowsM.map['resto m'], 17.017, '"17,017" doit valoir 17.017');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Kool : partPct CSV "0,1" — plateforme 3 707,65 (10 % du brut, pas 0,1 %)', async () => {
  const w = bootKool({ data: koolCsvDataW47, items: koolCsvItemsW47, offre: koolCsvOffreW47 });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);

  // Vue « Toute la carte » : brut 37 076,50, remise d'offre D = C% 30 × brut
  // = 11 122,95, règle 10 points. Plateforme = min(10 % × 37 076,50 ;
  // 11 122,95) = 3 707,65 ; restaurant = 7 415,30.
  w.yassirSwitchTab('participation');
  await wait(600);
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '1', 'Total Offres W47');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '11122.95 TND', 'Remise totale W47');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '3707.65 TND', 'Plateforme W47 (10 % du brut, pas 0,1 %)');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '7415.30 TND', 'Restaurant W47');
  // KPI budget « Participation Offres » (coût restaurant) : même montant.
  assert.equal(w.yassirCalculerCoutParticipationOffresLivrees(w.yassirGetDeliveredRecords()), 7415.3, 'KPI budget W47 (coût restaurant)');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Vues du deck Kool (slides 33-38) : Executive Summary, Daily Orders vs Avg Daily
// GMV, Top 20 / Top Growth, Clients (Nouveaux vs Retours vs Réactivés) ----
// Données simulées à 33 colonnes : « ID Client » en col. F (index 5) et
// « New Client » en col. AG (index 32), comme dans la vraie feuille Data Kool.
// Semaine précédente W46 (9-15/11/2026) et semaine courante W47 (16-22/11/2026).
const deckRow = (date, oid, client, resto, j, k, l, isNew) => {
  const r = new Array(33).fill('');
  r[3] = date; r[4] = oid; r[5] = String(client); r[6] = resto;
  r[9] = j; r[10] = k; r[11] = l; r[32] = String(isNew);
  return r;
};
const deckHeader = new Array(33).fill('');
deckHeader[0] = 'Annulé'; deckHeader[2] = 'Raison annulation'; deckHeader[3] = 'Date';
deckHeader[4] = 'N° commande'; deckHeader[5] = 'ID Client'; deckHeader[6] = 'Restaurant';
deckHeader[9] = 'Montant HT'; deckHeader[10] = 'Frais livraison'; deckHeader[11] = 'Remise';
deckHeader[32] = 'New Client';
const koolCsvDataDeck = toCsv([
  deckHeader,
  // W46 (période précédente) : Alpha 4 livrées (GMV After 87), Beta 2 (55).
  deckRow('10/11/2026', '2001', 101, 'Resto Alpha', '30.00', '3', '5', 1),
  deckRow('11/11/2026', '2002', 102, 'Resto Alpha', '20.00', '2', '0', 0),
  deckRow('12/11/2026', '2003', 103, 'Resto Alpha', '25.00', '3', '0', 0),
  deckRow('09/11/2026', '2009', 105, 'Resto Alpha', '12.00', '2', '0', 0),
  deckRow('10/11/2026', '2004', 201, 'Resto Beta', '40.00', '4', '0', 1),
  deckRow('13/11/2026', '2005', 202, 'Resto Beta', '15.00', '2', '0', 0),
  // W47 (période courante) : Alpha 4 (GMV After 117), Beta 1 (40), Gamma 2 (80).
  deckRow('17/11/2026', '2006', 101, 'Resto Alpha', '35.00', '3', '5', 0),
  deckRow('18/11/2026', '2007', 104, 'Resto Alpha', '50.00', '5', '0', 1),
  deckRow('18/11/2026', '2008', 105, 'Resto Alpha', '10.00', '2', '0', 0),
  deckRow('19/11/2026', '2010', 106, 'Resto Alpha', '22.00', '2', '0', 1),
  deckRow('17/11/2026', '2011', 201, 'Resto Beta', '40.00', '4', '0', 0),
  deckRow('18/11/2026', '2013', 301, 'Resto Gamma', '60.00', '5', '0', 1),
  deckRow('19/11/2026', '2014', 302, 'Resto Gamma', '20.00', '2', '0', 1)
]);
const koolCsvCommDeck = toCsv([['Restaurant', 'Commission'], ['Resto Alpha', '20'], ['Resto Beta', '15'], ['Resto Gamma', '10']]);
const koolCsvPortDeck = toCsv([['Restaurant', 'Ville', 'AM'], ['Resto Alpha', 'Tunis', 'Omar Beldi'], ['Resto Beta', 'Ariana', 'Nour Ali'], ['Resto Gamma', 'Tunis', 'Omar Beldi']]);

test('Kool : vues du deck (Executive Summary, Daily Orders vs Avg Daily GMV, Top 20 / Top Growth, Clients)', async () => {
  const w = bootKool({ data: koolCsvDataDeck, comm: koolCsvCommDeck, port: koolCsvPortDeck });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);

  // Classifieur client (règle des 7 jours) — test unitaire direct : l'archive
  // couvre oct.–nov. 2026, un écart > 7 jours est fréquent via les données
  // synchronisées (le test d'intégration ci-dessous a donc 1 réactivé).
  // Le classifieur se base sur l'historique (commande précédente / nombre de
  // commandes / 2e commande), le drapeau feuille n'étant qu'un repli : le
  // drapeau vaut 1 pour la 1re commande de presque tous les clients dans
  // l'export, il ne peut donc pas être le critère principal.
  assert.equal(w.yassirClassifierClientKool({ isNew: true, prevIso: '', firstIso: '2026-11-16' }), 'new', 'New Client = 1, sans historique → nouveau (repli)');
  assert.equal(w.yassirClassifierClientKool({ isNew: false, prevIso: '2026-11-09', firstIso: '2026-11-16' }), 'returning', 'ancien, 7 jours exactement → retour (seuil > 7)');
  assert.equal(w.yassirClassifierClientKool({ isNew: false, prevIso: '2026-11-08', firstIso: '2026-11-16' }), 'reactivated', 'ancien, 8 jours → réactivé');
  assert.equal(w.yassirClassifierClientKool({ isNew: false, prevIso: '2026-10-20', firstIso: '2026-11-16' }), 'reactivated', 'ancien, 27 jours → réactivé');
  assert.equal(w.yassirClassifierClientKool({ isNew: false, prevIso: '2026-09-10', firstIso: '2026-11-16' }), 'reactivated', 'ancien, 67 jours → réactivé');
  assert.equal(w.yassirClassifierClientKool({ isNew: false, prevIso: '', firstIso: '2026-11-16' }), 'returning', 'ancien sans commande précédente → retour (repli)');
  // L'historique prime sur le drapeau : une commande précédente prouve que
  // le client n'est pas nouveau, même si la feuille dit New Client = 1.
  assert.equal(w.yassirClassifierClientKool({ isNew: true, prevIso: '2026-11-08', firstIso: '2026-11-16' }), 'reactivated', 'drapeau 1 mais commande précédente à 8 jours → réactivé');
  assert.equal(w.yassirClassifierClientKool({ isNew: true, prevIso: '2026-11-09', firstIso: '2026-11-16' }), 'returning', 'drapeau 1 mais commande précédente à 7 jours → retour');
  // Toute la période : pas de commande précédente possible (la 1re commande
  // de la période est la 1re de l'archive) — le nombre de commandes décide.
  assert.equal(w.yassirClassifierClientKool({ isNew: true, prevIso: '', firstIso: '2026-11-16', orderCount: 1 }), 'new', '1 seule commande dans l\'archive → nouveau');
  assert.equal(w.yassirClassifierClientKool({ isNew: true, prevIso: '', firstIso: '2026-11-16', orderCount: 1, flagOld: true }), 'returning', '1 commande mais feuille dit ancien → retour');
  assert.equal(w.yassirClassifierClientKool({ isNew: true, prevIso: '', firstIso: '2026-11-16', orderCount: 3, secondIso: '2026-11-18' }), 'returning', 'plusieurs commandes, 2e à 2 jours → retour');
  assert.equal(w.yassirClassifierClientKool({ isNew: true, prevIso: '', firstIso: '2026-11-16', orderCount: 3, secondIso: '2026-11-24' }), 'reactivated', 'plusieurs commandes, 2e à 8 jours → réactivé');
  assert.equal(w.yassirClassifierClientKool({ isNew: true, prevIso: '', firstIso: '2026-11-16', orderCount: 3, secondIso: '' }), 'returning', 'plusieurs commandes sans 2e date → retour (repli)');

  // Période courante W47 (16-22/11/2026).
  w.document.getElementById('filterDateStart').value = '2026-11-16';
  w.document.getElementById('filterDateEnd').value = '2026-11-22';
  w.yassirOnDateRangeChange();
  await wait(600);

  // Executive Summary (slide 33) : KPIs de la semaine filtrée.
  // Livrées W47 : 7 (Alpha 4, Beta 1, Gamma 2). GMV Kool J+L = 242 (Net J = 237).
  // CA KOOL base J+L unifiée : 38.4 ; CA HT = 38.4 / 1.19 ≈ 32.
  // Promo.Order : seule 2006 a une remise > 0 → 1 (14 %).
  w.yassirSwitchTab('synth_global');
  await wait(600);
  const kpi = {};
  w.document.querySelectorAll('#synthGlobalKpisBody tr').forEach((tr) => {
    const tds = tr.querySelectorAll('td');
    if (tds.length >= 2) kpi[tds[0].textContent.trim()] = tds[1].textContent.trim();
  });
  assert.equal(kpi['Requested'], '7', 'Requested W47 : ' + JSON.stringify(kpi));
  assert.equal(kpi['Delivered Orders'], '7', 'Delivered W47');
  assert.equal(kpi['GMV Brut (Item total)'], '242', 'GMV Brut W47');
  assert.equal(kpi['GMV (Total Food VF)'], '242', 'GMV Kool J+L W47');
  assert.equal(kpi['GMV Net (Total Food)'], '237', 'GMV Net Kool J W47');
  assert.equal(kpi['CA KOOL'], '38.4', 'CA KOOL W47 : ' + JSON.stringify(kpi));
  assert.equal(kpi['Promo Order'], '1', 'Promo Order W47');
  assert.equal(kpi['Active Store'], '3', 'Active Store W47');
  const numTxt = (s) => Number(String(s).replace(/[^0-9-]/g, ''));
  assert.equal(numTxt(w.document.getElementById('execGmvBrutVal').textContent), 242, 'carte GMV Brut');
  assert.equal(numTxt(w.document.getElementById('execGmvAfterVal').textContent), 242, 'carte GMV After (J+L Kool)');
  assert.equal(numTxt(w.document.getElementById('execCardCaVal').textContent), 32, 'carte CA HT');
  assert.equal(w.document.getElementById('execCardPromoVal').textContent, '1(14%)', 'carte Promo.Order');
  assert.equal(numTxt(w.document.getElementById('execAvgDayVal').textContent), 1, 'AVG/DAY = 7 livrées / 7 jours');
  assert.equal(w.document.getElementById('execCardStoreVal').textContent, '3', 'carte Active Store');

  // Records calculés sur les données disponibles (archive oct.–nov. 2026) :
  // meilleure semaine W47 (7 livrées), meilleur jour 18/11 (3 livrées).
  const bulletsTxt = w.document.getElementById('execSummaryBullets').textContent;
  assert.ok(bulletsTxt.includes('W47-26'), 'meilleure semaine W47 attendue : ' + bulletsTxt);
  assert.ok(bulletsTxt.includes('(Del)7'), 'meilleure semaine : 7 livrées');
  assert.ok(bulletsTxt.includes('3 (18/11/2026)'), 'meilleur jour 18/11 (3 livrées) : ' + bulletsTxt);
  assert.ok(bulletsTxt.includes('sur les données disponibles'), 'mention « sur les données disponibles »');
  assert.ok(!bulletsTxt.includes('3006'), 'le record codé en dur (3006, 2022) ne doit plus apparaître en mode Kool');

  // Slide 34 partie 1 : Daily Orders (barres) vs Avg Daily GMV (courbe), W44–W47.
  // W46 : 6 livrées → 1/jour, GMV J+L → 21/jour ; W47 : 7 livrées → 1/jour, GMV J+L 242 → 35/jour.
  assert.equal(w.document.getElementById('weeklyWowPerfTitle').textContent, 'Daily Orders vs Avg Daily GMV', 'titre du graphique hebdo Kool');
  const chartWithLabels = (labels) => w.__chartConfigs.find((c) => c && c.data && Array.isArray(c.data.datasets) && labels.every((lb, i) => c.data.datasets[i] && c.data.datasets[i].label === lb));
  const wowCfg = chartWithLabels(['Avg Daily GMV', 'Daily Orders']);
  assert.ok(wowCfg, 'graphique Daily Orders vs Avg Daily GMV non créé');
  // Étaler les tableaux jsdom dans le realm du test : deepEqual compare les
  // prototypes, et un tableau créé dans la fenêtre jsdom n'a pas le même
  // prototype qu'un littéral du test (échec « valeurs identiques » sinon).
  assert.deepEqual([...wowCfg.data.labels], ['w44', 'w45', 'w46', 'w47'], 'semaines W44–W47');
  assert.deepEqual([...wowCfg.data.datasets[0].data], [0, 0, 21, 35], 'Avg Daily GMV Kool (J+L) / 7');
  assert.deepEqual([...wowCfg.data.datasets[1].data], [0, 0, 1, 1], 'Daily Orders = livrées / 7');
  assert.equal(wowCfg.data.datasets[1].backgroundColor, '#FFD100', 'Daily Orders en jaune Kool');
  // Courbe 2025 absente (aucune donnée Kool 2025) + note explicative visible.
  const yoyCfg = w.__chartConfigs.find((c) => c && c.data && Array.isArray(c.data.datasets) && c.data.datasets.length === 2 && c.data.datasets[0].label === '2025' && c.data.datasets[1].label === '2026');
  assert.ok(yoyCfg, 'graphique YoY non créé');
  assert.ok(yoyCfg.data.datasets[0].data.every((v) => v === null), 'la série 2025 doit être vide (aucune donnée Kool 2025)');
  assert.equal(w.document.getElementById('koolNoYoyNote').classList.contains('hidden'), false, 'note « pas de données 2025 » visible');
  assert.ok(w.document.getElementById('koolNoYoyNote').textContent.includes('indisponible pour Kool'), 'message YoY Kool');

  // Top 20 / Top Growth (slides 35-36) : période précédente W46 (9-15/11) via « Data préc ».
  w.document.getElementById('filterPrevDateStart').value = '2026-11-09';
  w.document.getElementById('filterPrevDateEnd').value = '2026-11-15';
  w.yassirOnPrevDateRangeChange();
  await wait(600);
  assert.equal(w.document.getElementById('synthVariationSection').classList.contains('hidden'), false, 'section Variation masquée sans période précédente');
  assert.equal(w.document.getElementById('variationSortButtons').classList.contains('hidden'), false, 'boutons Top 20 / Top Growth masqués en Kool');
  const varRows = () => [...w.document.querySelectorAll('#synthVariationTableBody tr')].map((tr) => (tr.querySelector('td') || {}).textContent || '');
  w.yassirSetVariationSort('top20');
  assert.deepEqual(varRows(), ['Resto Alpha', 'Resto Gamma', 'Resto Beta'], 'Top 20 trié par livrées décroissantes');
  assert.ok(w.document.getElementById('synthVariationSubDesc').textContent.includes('Top 20'), 'sous-titre Top 20');
  w.yassirSetVariationSort('growth');
  assert.deepEqual(varRows(), ['Resto Alpha', 'Resto Beta'], 'Top Growth : Alpha 0 %, Beta −50 %, Gamma exclu (sans période précédente)');
  w.yassirSetVariationSort('score');

  // Clients Kool (slides 34 partie 3, 37-38) : période W47.
  // Nouveaux : 104, 106 (Alpha), 301, 302 (Gamma) = 4. Retours : 101 (Alpha),
  // 201 (Beta) = 2. Réactivés : 105 (Alpha, commande précédente le 09/11, soit
  // 9 jours avant sa première commande de la période) = 1.
  w.yassirSwitchTab('kool_clients');
  await wait(600);
  assert.equal(w.document.getElementById('koolCliKpiNouveaux').textContent, '4', 'Nouveaux clients W47');
  assert.equal(w.document.getElementById('koolCliKpiRetours').textContent, '2', 'Clients de retour W47');
  assert.equal(w.document.getElementById('koolCliKpiReactives').textContent, '1', 'Clients réactivés W47');
  assert.equal(w.document.getElementById('koolCliKpiTotal').textContent, '7', 'Total clients W47');
  const areaRows = [...w.document.querySelectorAll('#koolCliAreaTableBody tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent.trim()));
  assert.deepEqual(areaRows[0].slice(0, 5), ['Tunis', '4', '1', '1', '6'], 'Tunis : 4 nouveaux, 1 retour, 1 réactivé, 6 clients');
  assert.deepEqual(areaRows[1].slice(0, 5), ['Ariana', '0', '1', '0', '1'], 'Ariana : 0 nouveau, 1 retour, 1 client');
  const acqTxt = w.document.getElementById('koolCliTopAcqBody').textContent;
  assert.ok(acqTxt.includes('Resto Alpha') && acqTxt.includes('Resto Gamma'), 'Top Acquisition : Alpha et Gamma');
  assert.ok(!acqTxt.includes('Resto Beta'), 'Top Acquisition : Beta (0 nouveau) absent');
  const retTxt = w.document.getElementById('koolCliTopRetBody').textContent;
  assert.ok(retTxt.includes('Resto Alpha') && retTxt.includes('Resto Beta'), 'Top Returning : Alpha et Beta');
  assert.ok(w.document.getElementById('koolCliTopReaBody').textContent.includes('Resto Alpha'), 'Top Reactivated : Alpha (105 réactivé)');
  const cliCfg = chartWithLabels(['Nouveaux', 'Retours', 'Réactivés']);
  assert.ok(cliCfg, 'graphique clients par ville non créé');
  // (étaler aussi le résultat du .map : datasets est un tableau jsdom, son .map
  // renvoie un tableau jsdom — même piège de prototype que pour le graphique WoW.)
  assert.deepEqual([...cliCfg.data.datasets.map((d) => d.backgroundColor)], ['#FFD100', '#111111', '#9CA3AF'], 'couleurs du graphique clients');
  assert.ok(cliCfg.data.labels.includes('Tunis') && cliCfg.data.labels.includes('Ariana'), 'villes du graphique clients');
  assert.ok(w.document.getElementById('panelKoolClients').textContent.includes('7 jours'), 'seuil de réactivation (7 jours) affiché dans le panneau');
  // Bouton de téléchargement du graphique Clients Kool (.png).
  assert.ok(w.document.getElementById('btnDownloadKoolClientsChart'), 'bouton Télécharger le graphique absent');
  assert.equal(typeof w.yassirDownloadKoolClientsChart, 'function', 'fonction de téléchargement du graphique absente');
  // Bouton de téléchargement des Top 10 Clients Kool (.xlsx) : 3 feuilles,
  // mêmes chiffres que les tableaux affichés.
  assert.ok(w.document.getElementById('btnDownloadKoolClientsTop10'), 'bouton Télécharger les Top 10 absent');
  assert.equal(typeof w.yassirDownloadKoolClientsTop10, 'function', 'fonction de téléchargement des Top 10 absente');
  const wbTop10 = w.yassirConstruireClasseurTop10Kool();
  assert.ok(wbTop10, 'classeur Top 10 non construit');
  assert.deepEqual([...wbTop10.SheetNames], ['Acquisition', 'Returning', 'Reactivated'], 'feuilles du classeur Top 10');
  const topSheet = (n) => w.XLSX.utils.sheet_to_json(wbTop10.Sheets[n], { header: 1 });
  assert.deepEqual([...topSheet('Acquisition')[0]], ['#', 'Restaurant', 'Ville (Area)', 'Nouveaux'], 'en-tête Acquisition');
  assert.deepEqual([...topSheet('Acquisition').slice(1).map((r) => r[1])], ['Resto Alpha', 'Resto Gamma'], 'Top Acquisition : Alpha puis Gamma');
  assert.deepEqual([...topSheet('Returning').slice(1).map((r) => r[1])], ['Resto Alpha', 'Resto Beta'], 'Top Returning : Alpha puis Beta');
  assert.deepEqual([...topSheet('Reactivated').slice(1).map((r) => r[1])], ['Resto Alpha'], 'Top Reactivated : Alpha seul');

  // En mode Yassir, l'onglet Clients Kool disparaît (la vue est Kool uniquement).
  w.yassirSwitchBrand('yassir');
  await wait(600);
  assert.equal(w.document.getElementById('tabBtnKoolClients').classList.contains('hidden'), true, 'onglet Clients Kool visible en Yassir');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Filtre par Polygone Client (Kool uniquement) ----
// Données simulées à 33 colonnes : « Polygone Client » en col. AB (index 27),
// comme dans la vraie feuille Data Kool. 4 commandes : Menzah 1, Marsa 2,
// polygone vide 1.
const polyRow = (date, oid, client, resto, j, k, l, isNew, poly) => {
  const r = new Array(33).fill('');
  r[3] = date; r[4] = oid; r[5] = String(client); r[6] = resto;
  r[9] = j; r[10] = k; r[11] = l; r[27] = poly; r[32] = String(isNew);
  return r;
};
const polyHeader = new Array(33).fill('');
polyHeader[0] = 'Annulé'; polyHeader[2] = 'Raison annulation'; polyHeader[3] = 'Date';
polyHeader[4] = 'N° commande'; polyHeader[5] = 'ID Client'; polyHeader[6] = 'Restaurant';
polyHeader[9] = 'Montant HT'; polyHeader[10] = 'Frais livraison'; polyHeader[11] = 'Remise';
polyHeader[27] = 'Polygone Client'; polyHeader[32] = 'New Client';
const koolCsvDataPoly = toCsv([
  polyHeader,
  polyRow('17/11/2026', '3001', 401, 'Resto Alpha', '30.00', '3', '0', 1, 'Menzah'),
  polyRow('18/11/2026', '3002', 402, 'Resto Alpha', '40.00', '4', '0', 0, 'Marsa'),
  polyRow('18/11/2026', '3003', 403, 'Resto Beta', '20.00', '2', '0', 1, 'Marsa'),
  polyRow('19/11/2026', '3004', 404, 'Resto Gamma', '50.00', '5', '0', 0, '')
]);
const koolCsvCommPoly = toCsv([['Restaurant', 'Commission'], ['Resto Alpha', '20'], ['Resto Beta', '15'], ['Resto Gamma', '10']]);
const koolCsvPortPoly = toCsv([['Restaurant', 'Ville', 'AM'], ['Resto Alpha', 'Tunis', 'Omar Beldi'], ['Resto Beta', 'Ariana', 'Nour Ali'], ['Resto Gamma', 'Tunis', 'Omar Beldi']]);

test('Kool : filtre par Polygone Client (multi-sélection + recherche), Kool uniquement', async () => {
  const w = bootKool({ data: koolCsvDataPoly, comm: koolCsvCommPoly, port: koolCsvPortPoly });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);

  const foodCount = () => w.document.getElementById('tabCountFood').textContent;
  const polyLabel = () => w.document.getElementById('polygonFilterBtnLabel').textContent;
  const polyBoxes = () => [...w.document.querySelectorAll('#polygonCheckList input[type="checkbox"]')].map((cb) => cb.dataset.poly);

  // Ligne visible en Kool ; liste = Menzah + Marsa (le polygone vide n'apparaît pas).
  assert.equal(w.document.getElementById('polygonFilterRow').classList.contains('hidden'), false, 'ligne filtre polygone masquée en Kool');
  assert.deepEqual(polyBoxes(), ['Marsa', 'Menzah'], 'liste des polygones (triée)');
  assert.equal(foodCount(), '4', 'toutes les commandes sans filtre');
  assert.equal(polyLabel(), 'Polygone : Tous', 'libellé initial');

  // Sélection simple : Marsa → 2 commandes.
  w.yassirSetPolygonFilter(['Marsa']);
  assert.equal(foodCount(), '2', 'filtre Marsa : 2 commandes');
  assert.equal(polyLabel(), 'Polygone : Marsa', 'libellé 1 sélection');

  // Multi-sélection : Menzah + Marsa → 3 commandes.
  w.yassirSetPolygonFilter(['Menzah', 'Marsa']);
  assert.equal(foodCount(), '3', 'filtre Menzah + Marsa : 3 commandes');
  assert.equal(polyLabel(), 'Polygone : 2 sélectionnés', 'libellé 2 sélections');

  // Recherche : taper « mar » ne montre que Marsa, sans toucher à la sélection.
  const inp = w.document.getElementById('polygonSearchInput');
  inp.value = 'mar';
  w.yassirSearchPolygones(inp.value);
  assert.deepEqual(polyBoxes(), ['Marsa'], 'recherche « mar » : seul Marsa affiché');
  assert.equal(foodCount(), '3', 'la recherche ne change pas le filtre (Menzah + Marsa = 3)');
  assert.equal(polyLabel(), 'Polygone : 2 sélectionnés', 'libellé inchangé pendant la recherche');
  // Recherche sans résultat : message explicite, liste vide.
  inp.value = 'zzz';
  w.yassirSearchPolygones(inp.value);
  assert.deepEqual(polyBoxes(), [], 'recherche sans résultat : liste vide');
  assert.ok(w.document.getElementById('polygonCheckList').textContent.includes('ne correspond'), 'message « aucun polygone » affiché');
  // Effacer la recherche : la liste complète revient.
  inp.value = '';
  w.yassirSearchPolygones(inp.value);
  assert.deepEqual(polyBoxes(), ['Marsa', 'Menzah'], 'recherche effacée : liste complète');

  // « Effacer le filtre » efface AUSSI la recherche et remet tous les polygones.
  inp.value = 'men';
  w.yassirSearchPolygones(inp.value);
  assert.deepEqual(polyBoxes(), ['Menzah'], 'recherche « men » avant effacement');
  w.yassirClearPolygonFilter();
  assert.equal(w.document.getElementById('polygonSearchInput').value, '', 'recherche effacée');
  assert.deepEqual(polyBoxes(), ['Marsa', 'Menzah'], 'liste complète après effacement');
  assert.equal(foodCount(), '4', 'effacement : tout revient');
  assert.equal(polyLabel(), 'Polygone : Tous', 'libellé après effacement');
  assert.equal(w.document.getElementById('polygonCheckAll').checked, true, 'case « Tous » cochée après effacement');

  // « Tous les polygones » décoché = tout désélectionner : 0 commande, « Aucun »,
  // toutes les cases décochées. Recocher un polygone ensuite filtre sur lui seul.
  w.yassirToggleAllPolygones(false);
  assert.equal(foodCount(), '0', 'tout désélectionner : 0 commande');
  assert.equal(polyLabel(), 'Polygone : Aucun', 'libellé après désélection de tous');
  assert.equal(w.document.getElementById('polygonCheckAll').checked, false, 'case « Tous » décochée');
  assert.ok([...w.document.querySelectorAll('#polygonCheckList input[type="checkbox"]')].every((cb) => !cb.checked), 'toutes les cases décochées');
  const marsaBox = [...w.document.querySelectorAll('#polygonCheckList input[type="checkbox"]')].find((cb) => cb.dataset.poly === 'Marsa');
  w.yassirTogglePolygon(marsaBox);
  assert.equal(foodCount(), '2', 'Marsa seul après désélection totale : 2 commandes');
  assert.equal(polyLabel(), 'Polygone : Marsa', 'libellé Marsa seul');
  w.yassirToggleAllPolygones(true);
  assert.equal(foodCount(), '4', '« Tous » recoché : tout revient');
  assert.equal(polyLabel(), 'Polygone : Tous', 'libellé « Tous » recoché');

  // En mode Yassir, la ligne du filtre est masquée (pas de colonne polygone).
  w.yassirSwitchBrand('yassir');
  await wait(600);
  assert.equal(w.document.getElementById('polygonFilterRow').classList.contains('hidden'), true, 'ligne filtre polygone visible en Yassir');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// Règle comptable Yassir (2026-11-26) : offre sans règle → 100 % à la charge du
// restaurant (l'offre reste comptée). Données importées par fichier, comme un
// vrai Data exp : les règles arrivent par le fichier Offre Participation, les
// commandes par le fichier Data exp (en-têtes cibles exacts, IDs YAF-).
// Attendus recalculés : carte 3 offres / 23,00 / resto 13,00 / plateforme 10,00 ;
// article 2 / 10,00 / resto 4,00 / plateforme 6,00 ; KPI budget 17,00
// (ancien repli 100 % plateforme : carte resto 8,00 / plateforme 15,00,
// article resto 0,00 / plateforme 10,00, KPI 8,00).
test('Yassir : règle comptable — offre sans règle à 100 % restaurant (carte + article) et KPI budget', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');

  const makeXlsxFile = (aoa, sheetName, fileName) => {
    const wb = w.XLSX.utils.book_new();
    w.XLSX.utils.book_append_sheet(wb, w.XLSX.utils.aoa_to_sheet(aoa), sheetName);
    const buf = w.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    return new w.File([buf], fileName, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  };

  // Règles : A 10 % « Toute la carte », C 0 % (partPct vide) « Toute la carte »,
  // D 20 % « Super Promo » (article). B et E n'ont AUCUNE règle.
  const rulesFile = makeXlsxFile([
    ['Restaurant', 'Participation', 'Tag', 'Période'],
    ['Resto Yassir A', '10', 'Toute la carte', '01/11/2026 - 30/11/2026'],
    ['Resto Yassir C', '', 'Toute la carte', '01/11/2026 - 30/11/2026'],
    ['Resto Yassir D', '20', 'Super Promo', '01/11/2026 - 30/11/2026']
  ], 'Offre Participation', 'offre-participation.xlsx');
  w.yassirOnOffrePartFileChange({ target: { files: [rulesFile], value: 'x' } });
  await wait(800);

  const dataAoa = [TARGET_HEADERS_TEST.slice(),
    yassirRow('16/11/2026', 'YAF-3001', 'Resto Yassir A', 100, 10, 'Percentage', ''),
    yassirRow('17/11/2026', 'YAF-3002', 'Resto Yassir B', 50, 5, 'Percentage', ''),
    yassirRow('17/11/2026', 'YAF-3003', 'Resto Yassir C', 80, 8, 'Percentage', ''),
    yassirRow('18/11/2026', 'YAF-3004', 'Resto Yassir D', 60, 6, '', 'Super Promo'),
    yassirRow('18/11/2026', 'YAF-3005', 'Resto Yassir E', 40, 4, '', 'Super Promo')
  ];
  const dataFile = makeXlsxFile(dataAoa, 'Data exp', 'data-exp.xlsx');
  w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
  // La synchro auto à la connexion charge les lignes mock par tranches
  // (intervalle 1,5 s). Le GMV est filtré par la période courante : la
  // synchro applique la semaine par défaut S47, qui exclut YAF-1 (octobre).
  // On attend la semaine S47 (synchro terminée), puis on passe en période
  // « Tout » pour compter toutes les livrées, et on attend le GMV complet.
  // (Avant, l'assertion passait par une course : elle tombait avant que la
  // semaine S47 ne soit appliquée.)
  await waitFor(() => w.document.getElementById('filterWeekSelect').value.endsWith('|S47'));
  w.yassirApplyDatePreset('ALL');
  await waitFor(() => w.document.getElementById('kpiGmvLivrees').textContent === '490,00 TND');

  // Carte GMV (Export Offres, 2026-11-28) : GMV livrées = somme « item total »
  // (100 + 50 + 80 + 60 + 40 = 330 pour le fichier importé) + 160 des lignes
  // mock YAF-1 (100) et YAF-2 (60) chargées par la synchro auto à la connexion
  // — le GMV compte toutes les livrées, pas seulement les offres (YAF-1/YAF-2
  // n'ont ni remise ni Discount Type, donc la Participation ne les compte pas).
  assert.equal(w.document.getElementById('kpiGmvLivrees').textContent, '490,00 TND', 'GMV Yassir (item total livrées)');

  // Vue « Toute la carte » : A (règle 10 % : plateforme 10, resto 0), B (sans règle :
  // resto 5, plateforme 0), C (règle 0 % : resto 8, plateforme 0). D (règle article)
  // et E (offre article sans règle) sont exclus de cette vue.
  w.yassirSwitchTab('participation');
  await wait(600);
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '3', 'Total Offres Yassir (carte)');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '23.00 TND', 'Remise totale Yassir (carte)');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '13.00 TND', 'Participation restaurant Yassir (carte)');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '10.00 TND', 'Participation plateforme Yassir (carte)');
  const bodyTxt = w.document.getElementById('partTableBody').textContent;
  assert.ok(bodyTxt.includes('Resto Yassir A'), 'Resto Yassir A absent (carte)');
  assert.ok(bodyTxt.includes('Resto Yassir B'), 'Resto Yassir B (sans règle) doit apparaître à 100 % restaurant (carte)');
  assert.ok(bodyTxt.includes('Resto Yassir C'), 'Resto Yassir C (règle à 0 %) absent (carte)');
  assert.ok(!bodyTxt.includes('Resto Yassir D'), 'Resto Yassir D (règle article) ne doit pas apparaître en vue carte');
  assert.ok(!bodyTxt.includes('Resto Yassir E'), 'Resto Yassir E (offre article sans règle) ne doit pas apparaître en vue carte');

  // KPI budget « Participation Offres » (coût restaurant) : A 0 + B 5 + C 8 + D 0 + E 4 = 17.
  assert.equal(w.yassirCalculerCoutParticipationOffresLivrees(w.yassirGetDeliveredRecords()), 17, 'KPI Participation Offres Yassir (coût restaurant)');
  // Coût PLATEFORME (règle budget 2026-11-29) : A 10 (10 % × 100) + B 0 (sans règle)
  // + C 0 (0 %) + D 6 (20 % × 60, plafonné à 6) + E 0 (sans règle) = 16.
  assert.equal(w.yassirCalculerCoutPlateformeOffresLivrees(w.yassirGetDeliveredRecords()), 16, 'KPI budget Participation Offres Yassir (coût plateforme)');

  // Vue « Par article » : D (règle Super Promo 20 % : plateforme 6, resto 0),
  // E (sans règle : resto 4, plateforme 0). A, B, C sont exclus de cette vue.
  w.yassirSetParticipationView('article');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '2', 'Total Offres Yassir (article)');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '10.00 TND', 'Remise totale Yassir (article)');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '4.00 TND', 'Participation restaurant Yassir (article)');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '6.00 TND', 'Participation plateforme Yassir (article)');
  const bodyArt = w.document.getElementById('partTableBody').textContent;
  assert.ok(bodyArt.includes('Resto Yassir D'), 'Resto Yassir D absent (article)');
  assert.ok(bodyArt.includes('Resto Yassir E'), 'Resto Yassir E (sans règle) doit apparaître à 100 % restaurant (article)');
  assert.ok(!bodyArt.includes('Resto Yassir A'), 'Resto Yassir A (règle carte) ne doit pas apparaître en vue article');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Yassir : règle Admin — les offres Admin ne comptent pas dans Participation ni budget (affichées seulement en Offres)', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');

  const makeXlsxFile = (aoa, sheetName, fileName) => {
    const wb = w.XLSX.utils.book_new();
    w.XLSX.utils.book_append_sheet(wb, w.XLSX.utils.aoa_to_sheet(aoa), sheetName);
    const buf = w.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    return new w.File([buf], fileName, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  };

  // Règles : A et H ont une règle « Toute la carte » 10 %. F n'a aucune règle.
  const rulesFile = makeXlsxFile([
    ['Restaurant', 'Participation', 'Tag', 'Période'],
    ['Resto Yassir A', '10', 'Toute la carte', '01/11/2026 - 30/11/2026'],
    ['Resto Yassir H', '10', 'Toute la carte', '01/11/2026 - 30/11/2026']
  ], 'Offre Participation', 'offre-participation.xlsx');
  w.yassirOnOffrePartFileChange({ target: { files: [rulesFile], value: 'x' } });
  await wait(800);

  // A : témoin restaurant (règle 10 % carte, provider Restaurant) → compté.
  // F : admin sans règle (remise 10, provider Admin) → exclu.
  // H : admin AVEC règle carte 10 % (remise 10, provider Admin) → exclu aussi.
  const rowA = yassirRow('16/11/2026', 'YAF-6001', 'Resto Yassir A', 100, 10, 'Percentage', '');
  rowA[TARGET_HEADERS_TEST.indexOf('Discount Type Provider')] = 'Restaurant';
  const rowF = yassirRow('16/11/2026', 'YAF-6002', 'Resto Yassir F', 100, 10, 'Percentage', '');
  rowF[TARGET_HEADERS_TEST.indexOf('Discount Type Provider')] = 'Admin';
  const rowH = yassirRow('16/11/2026', 'YAF-6003', 'Resto Yassir H', 100, 10, 'Percentage', '');
  rowH[TARGET_HEADERS_TEST.indexOf('Discount Type Provider')] = 'Admin';
  const dataAoa = [TARGET_HEADERS_TEST.slice(), rowA, rowF, rowH];
  const dataFile = makeXlsxFile(dataAoa, 'Data exp', 'data-exp.xlsx');
  w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
  await waitFor(() => w.document.getElementById('filterWeekSelect').value.endsWith('|S47'));
  w.yassirApplyDatePreset('ALL');
  // GMV = mock YAF-1 (100) + YAF-2 (60) + A (100) + F (100) + H (100) = 460.
  await waitFor(() => w.document.getElementById('kpiGmvLivrees').textContent === '460,00 TND');

  // Vue « Toute la carte » : seul A compte (plateforme 10, resto 0).
  // F et H (admin) sont exclus, avec ou sans règle.
  w.yassirSwitchTab('participation');
  await wait(600);
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '1', 'Total Offres Yassir (carte) — admin exclu');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '10.00 TND', 'Remise totale Yassir (carte) — admin exclu');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '0.00 TND', 'Participation restaurant Yassir (carte) — admin exclu');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '10.00 TND', 'Participation plateforme Yassir (carte) — admin exclu');
  const bodyTxt = w.document.getElementById('partTableBody').textContent;
  assert.ok(bodyTxt.includes('Resto Yassir A'), 'Resto Yassir A absent (carte)');
  assert.ok(!bodyTxt.includes('Resto Yassir F'), 'Resto Yassir F (admin sans règle) ne doit pas apparaître (carte)');
  assert.ok(!bodyTxt.includes('Resto Yassir H'), 'Resto Yassir H (admin avec règle) ne doit pas apparaître (carte)');

  // KPI budget : coût restaurant 0 (A 0, F 0, H 0) ; coût plateforme 10 (A 10, F 0, H 0).
  assert.equal(w.yassirCalculerCoutParticipationOffresLivrees(w.yassirGetDeliveredRecords()), 0, 'KPI Participation Offres Yassir (coût restaurant) — admin exclu');
  assert.equal(w.yassirCalculerCoutPlateformeOffresLivrees(w.yassirGetDeliveredRecords()), 10, 'KPI budget Participation Offres Yassir (coût plateforme) — admin exclu');

  // Vue « Par article » : rien (ni A ni F ni H ne sont des offres article).
  w.yassirSetParticipationView('article');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '0', 'Total Offres Yassir (article) — admin exclu');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Yassir : Synthèse « Prop Promo Order » = Promo Order / Commandes livrées (correctif 2026-11-30)', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  // jsdom n'a pas de canvas : comme bootKool, on neutralise Chart.js (sinon
  // renderSynth2025Panel plante sur getContext('2d') = null).
  w.__chartConfigs = [];
  w.Chart = class { constructor(ctx, cfg) { w.__chartConfigs.push(cfg); } destroy() {} };

  const makeXlsxFile = (aoa, sheetName, fileName) => {
    const wb = w.XLSX.utils.book_new();
    w.XLSX.utils.book_append_sheet(wb, w.XLSX.utils.aoa_to_sheet(aoa), sheetName);
    const buf = w.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    return new w.File([buf], fileName, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  };

  // 2 commandes avec Discount Type « Percentage » (promo) ; les 2 commandes
  // mock YAF-1/YAF-2 (sans promo) sont aussi livrées → Delivered = 4,
  // Promo Order = 2, Prop = 50,00 %. L'ancien code donnait 0,00 % (il testait
  // « percentage » dans « Discount Amount », un montant, jamais ce mot).
  const rowP1 = yassirRow('16/11/2026', 'YAF-7001', 'Resto Yassir A', 100, 10, 'Percentage', '');
  const rowP2 = yassirRow('16/11/2026', 'YAF-7002', 'Resto Yassir A', 50, 5, 'Percentage', '');
  const dataAoa = [TARGET_HEADERS_TEST.slice(), rowP1, rowP2];
  const dataFile = makeXlsxFile(dataAoa, 'Data exp', 'data-exp.xlsx');
  w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
  await waitFor(() => w.document.getElementById('filterWeekSelect').value.endsWith('|S47'));
  w.yassirApplyDatePreset('ALL');
  // GMV = mock YAF-1 (100) + YAF-2 (60) + P1 (100) + P2 (50) = 310.
  await waitFor(() => w.document.getElementById('kpiGmvLivrees').textContent === '310,00 TND');

  w.yassirSwitchTab('synth_global');
  await wait(600);
  const kpiTxt = w.document.getElementById('synthGlobalKpisBody').textContent;
  assert.ok(kpiTxt.includes('Promo Order'), 'KPI Promo Order absent de la Synthèse');
  assert.ok(/Promo Order\s*2/.test(kpiTxt), 'Promo Order attendu = 2 : ' + kpiTxt.slice(0, 400));
  assert.ok(/Prop Promo Order\s*50\.00\s*%/.test(kpiTxt), 'Prop Promo Order attendu = 50.00 % : ' + kpiTxt.slice(0, 400));

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Kool : un onglet style Détails dans le classeur Data Kool ne crée pas de commandes fantômes (correctif 2026-11-30)', async () => {
  const w = bootKool();
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  // Référence : koolCsvData = 5 commandes (1001-1005).
  assert.ok(w.document.getElementById('mainFileName').textContent.includes('5 commandes'), 'total Kool de référence : ' + w.document.getElementById('mainFileName').textContent);

  // Onglet étranger style « Détails articles » ajouté au classeur Data Kool :
  // en-têtes Order_id | date | Restaurant | ... — l'ancien validateur
  // (date + N° commande) l'acceptait et ses lignes devenaient des commandes
  // fantômes (0 TND, toutes livrées). Le correctif l'ignore.
  setGoogleMockTabs(DATA_KOOL, {
    'Détails': [
      ['Order_id', 'date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit price', 'Discount Price', 'Original Price', 'Type'],
      ['JGAJ-6099', '16/11/2026', 'Resto Alpha', 'Pizza', 'Pizza Margherita', 2, 12, 0, 12, 'Food'],
      ['zNAj-3684', '17/11/2026', 'Resto Beta', 'Burger', 'Burger Classic', 1, 15, 12, 15, 'Food'],
      ['', '18/11/2026', 'Resto Gamma', 'Pizza', 'Pizza 4 Fromages', 1, 14, 0, 14, 'Food']
    ]
  });
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  assert.ok(w.document.getElementById('mainFileName').textContent.includes('5 commandes'), 'total Kool gonflé par l\'onglet Détails : ' + w.document.getElementById('mainFileName').textContent);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Sync Kool : une re-synchro purge les commandes supprimées de la feuille (purge robuste 2026-11-30)', async () => {
  const w = bootKool();
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  assert.ok(w.document.getElementById('mainFileName').textContent.includes('5 commandes'), 'total Kool de référence : ' + w.document.getElementById('mainFileName').textContent);

  // La feuille ne contient plus que 3 commandes (1004 annulée et 1005
  // retirées) : la re-synchro doit purger les lignes disparues au lieu de
  // les garder comme « fantômes ». L'ancien nettoyage à un seul index
  // __fileSourceIdx n'en retirait qu'une couche par synchro ; la purge
  // robuste retire toutes les lignes Data Kool absentes des données fraîches.
  const allRows = csvToRows(koolCsvData);
  setGoogleMockTabs(DATA_KOOL, { Data: allRows.slice(0, 4) }); // en-tête + 1001, 1002, 1003
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  assert.ok(w.document.getElementById('mainFileName').textContent.includes('3 commandes'), 'total Kool après purge des lignes supprimées : ' + w.document.getElementById('mainFileName').textContent);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Sync Kool : un onglet Détails en échec ne vide pas les anciennes Détails (robustesse 2026-11-30)', async () => {
  const w = bootKool({ data: koolCsvDataPart, items: koolCsvItemsPart, offre: koolCsvOffrePart });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  // Référence : vue « Par article » = 1 offre / 3.00 / 1.50 / 1.50 (Burger 1002).
  w.yassirSwitchTab('participation');
  await wait(600);
  w.yassirSetParticipationView('article');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '1', 'Total Offres (article) de référence');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '3.00 TND', 'Remise (article) de référence');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '1.50 TND', 'Participation restaurant (article) de référence');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '1.50 TND', 'Participation plateforme (article) de référence');

  // 2e synchro : l'onglet « Articles » ne contient plus que les lignes 1001
  // (le Burger remisé 1002 a disparu) ET un nouvel onglet « Feuille 3 » est
  // en échec (403) — le chargement Détails est donc PARTIEL. Sans le
  // correctif, le jeu partiel écrasait l'IndexedDB et la vue article
  // tombait à 0 offres / 0.00 TND (cas réel du 30/11 : 16 118 → 15 635).
  const itemsMoins = csvToRows(koolCsvItemsPart).slice(0, 4); // en-tête + 3 lignes 1001
  setGoogleMockTabs(DETAILS, {
    Articles: itemsMoins,
    'Feuille 3': [
      ['Order ID', 'Date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit Price', 'Discount Price', 'Original Price', 'Type'],
      ['1002', '17/11/2026', 'Resto Alpha', 'Super Promo', 'Burger Classic', 1, 15, 12, 15, 'Food']
    ]
  });
  googleFailTabs.add('Feuille 3');
  try {
    await w.yassirSyncKoolSheets(true);
  } finally {
    googleFailTabs.delete('Feuille 3');
  }
  // Les anciennes Détails sont conservées : la vue article est inchangée.
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  w.yassirSwitchTab('participation');
  await wait(600);
  w.yassirSetParticipationView('article');
  assert.equal(w.document.getElementById('partKpiOffres').textContent, '1', 'vue article vidée par la synchro partielle');
  assert.equal(w.document.getElementById('partKpiRemise').textContent, '3.00 TND', 'remise article perdue par la synchro partielle');
  assert.equal(w.document.getElementById('partKpiResto').textContent, '1.50 TND', 'participation restaurant (article) perdue');
  assert.equal(w.document.getElementById('partKpiPlateforme').textContent, '1.50 TND', 'participation plateforme (article) perdue');
  // Le statut de synchro signale l'échec partiel (pas de « Kool OK »).
  assert.equal(w.yassirStatutSynchroParSource()['Kool'], false, 'synchro partielle comptée comme succès');
  assert.equal(w.document.getElementById('labelSyncKoolSheets').textContent, 'Sync Kool partielle (Détails incomplets)', 'libellé après synchro partielle : ' + w.document.getElementById('labelSyncKoolSheets').textContent);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Anti-course : bascule vers Kool pendant la lecture historique Yassir ne pollue pas l\'archive Kool (correctif 2026-12-01)', async () => {
  const w = bootKool();
  await login(w, 'proprio', 'Proprio-Test-123');
  // Référence Kool : koolCsvData = 5 commandes (1001-1005).
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  assert.ok(w.document.getElementById('mainFileName').textContent.includes('5 commandes'), 'total Kool de référence : ' + w.document.getElementById('mainFileName').textContent);

  // Retour Yassir, puis synchro historique SANS attendre : la lecture des
  // tranches data-oct/data-nov est asynchrone — on bascule vers Kool
  // pendant qu'elle est encore en cours, comme l'utilisateur le 01/12
  // ~01:06 (auto-sync en arrière-plan). Sans le correctif, le handler de
  // fin fusionnait les lignes Yassir (YAF-1, YAF-2) dans l'état Kool et
  // les persistait dans l'archive Kool (cas réel : 117 550 → 158 122).
  w.yassirSwitchBrand('yassir');
  await wait(600);
  const histPromise = w.yassirSyncHistoricalSheets(true);
  // Bascule SYNCHRONE vers Kool, avant que le .then de la synchro ne tourne.
  w.yassirSwitchBrand('kool');
  await histPromise;
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  assert.ok(w.document.getElementById('mainFileName').textContent.includes('5 commandes'), 'archive Kool polluée par la synchro historique Yassir : ' + w.document.getElementById('mainFileName').textContent);

  // La synchro a bien fait son travail côté Yassir : YAF-1 (Oct) + YAF-2
  // (Nov) sont dans l'archive Yassir, pas dans Kool.
  w.yassirSwitchBrand('yassir');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  assert.ok(w.document.getElementById('mainFileName').textContent.includes('2 commandes'), 'historique Yassir non chargé : ' + w.document.getElementById('mainFileName').textContent);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Bascule de marque : le sous-titre Portefeuilles et la barre supérieure suivent la marque (8 Yassir / 7 Kool, correctif 2026-12-02)', async () => {
  const w = bootKool();
  await login(w, 'proprio', 'Proprio-Test-123');
  // Connexion sur Yassir (marque par défaut) : 8 portefeuilles.
  assert.ok(w.document.getElementById('headerScopeSubtitle').textContent.includes('8 Portefeuilles AM'), 'barre supérieure Yassir : ' + w.document.getElementById('headerScopeSubtitle').textContent);
  w.yassirSwitchTab('portefeuilles');
  await wait(400);
  assert.ok(w.document.getElementById('activeSectionSubtitle').textContent.includes('8 portefeuilles'), 'sous-titre section Yassir : ' + w.document.getElementById('activeSectionSubtitle').textContent);

  // Bascule vers Kool SANS changer d'onglet : les deux textes doivent passer à 7
  // (avant le correctif, ils restaient figés à la marque de la connexion).
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  assert.ok(w.document.getElementById('headerScopeSubtitle').textContent.includes('7 Portefeuilles AM'), 'barre supérieure Kool : ' + w.document.getElementById('headerScopeSubtitle').textContent);
  assert.ok(w.document.getElementById('activeSectionSubtitle').textContent.includes('7 portefeuilles'), 'sous-titre section Kool : ' + w.document.getElementById('activeSectionSubtitle').textContent);

  // Retour Yassir : les deux textes repassent à 8.
  w.yassirSwitchBrand('yassir');
  await wait(600);
  assert.ok(w.document.getElementById('headerScopeSubtitle').textContent.includes('8 Portefeuilles AM'), 'barre supérieure retour Yassir : ' + w.document.getElementById('headerScopeSubtitle').textContent);
  assert.ok(w.document.getElementById('activeSectionSubtitle').textContent.includes('8 portefeuilles'), 'sous-titre section retour Yassir : ' + w.document.getElementById('activeSectionSubtitle').textContent);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Export CSV : le bouton « CSV actif » fonctionne sur l\'onglet Participation (correctif 2026-11-30)', async () => {
  const w = bootKool({ data: koolCsvDataPart, items: koolCsvItemsPart, offre: koolCsvOffrePart });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  w.yassirSwitchTab('participation');
  await wait(600);
  // L'ancien code levait une erreur silencieuse (aoa_to_sheet(null)) : aucun
  // téléchargement, aucune erreur visible. Le correctif exporte le tableau
  // Participation affiché. jsdom n'implémente pas URL.createObjectURL : on
  // le bouche pour laisser la fonction aller jusqu'au bout (clic ancre neutre).
  w.URL.createObjectURL = () => 'blob:test';
  w.URL.revokeObjectURL = () => {};
  await w.yassirExportActiveCsv();
  await wait(300);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Yassir : CA Market = 5 % du CA restaurant (sans taux personnalisé ni CA précalculé)', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');

  const makeXlsxFile = (aoa, sheetName, fileName) => {
    const wb = w.XLSX.utils.book_new();
    w.XLSX.utils.book_append_sheet(wb, w.XLSX.utils.aoa_to_sheet(aoa), sheetName);
    const buf = w.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    return new w.File([buf], fileName, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  };

  // Ligne Market : services « Market », net = brut (amount to restaurant =
  // item total, comme les vraies données Market) → sans le correctif, le
  // repli « caRestaurant − amountToRest » donnait CA = 0 ; avec le correctif
  // (commission Market fixe 5 %, décision 2026-11-29), CA = 5 % × 100 = 5.
  // Le nom du restaurant ne contient pas « market » : c'est la colonne
  // « services » qui déclenche la branche. Ligne Food témoin, même net =
  // brut → le repli donne CA = 0 (pas de commission) : le Market doit s'en
  // distinguer.
  const marketRow = yassirRow('16/11/2026', 'YAF-MKT1', 'Resto MKT1', 100, 0, '', '');
  marketRow[TARGET_HEADERS_TEST.indexOf('services')] = 'Market';
  marketRow[TARGET_HEADERS_TEST.indexOf('amount to restaurant')] = 100;
  const foodRow = yassirRow('16/11/2026', 'YAF-FOOD1', 'Resto Food Test', 100, 0, '', '');
  foodRow[TARGET_HEADERS_TEST.indexOf('amount to restaurant')] = 100;

  const dataAoa = [TARGET_HEADERS_TEST.slice(), marketRow, foodRow];
  const dataFile = makeXlsxFile(dataAoa, 'Data exp', 'data-exp.xlsx');
  w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
  await waitFor(() => w.document.getElementById('filterWeekSelect').value.endsWith('|S47'));
  w.yassirApplyDatePreset('ALL');
  // GMV = mock YAF-1 (100) + YAF-2 (60) + Market (100) + Food (100) = 360.
  await waitFor(() => w.document.getElementById('kpiGmvLivrees').textContent === '360,00 TND');

  const idxCA = TARGET_HEADERS_TEST.indexOf('CA');
  const idxOid = TARGET_HEADERS_TEST.indexOf('order id');
  const byOid = {};
  w.yassirGetDeliveredRecords().forEach((rec) => { byOid[rec.cells[idxOid]] = rec.cells[idxCA]; });
  assert.equal(byOid['YAF-MKT1'], 5, 'CA Market = 5 % × 100 (commission Market fixe)');
  assert.equal(byOid['YAF-FOOD1'], 0, 'CA Food témoin (net = brut, sans commission) = 0');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Yassir : Global Analysis — périmètre « Tous services » par défaut pour Eya uniquement, « Food » pour les autres AM', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  // Attendre la fin de la connexion (loginScreen masqué = currentUser posé,
  // sinon yassirSelectAmFilter retourne immédiatement sans rien faire).
  await waitFor(() => w.document.getElementById('loginScreen').classList.contains('hidden'));
  const scope = () => w.document.getElementById('globalAnalysisServiceScope');
  // Le select existe dès le HTML avec les 2 options ; le défaut est appliqué
  // par mettreAJourInterface (proprio, vue Global → Food).
  await waitFor(() => scope() && scope().options.length === 2);
  assert.equal(scope().value, 'FOOD', 'défaut Global (proprio) = Food VF uniquement');

  // Eya Majdoub (AM Market) → « Tous services » par défaut : sinon son
  // Market (3 439 cmd) est invisible du tableau hebdomadaire (décision
  // utilisateur 2026-11-29 : Tous services pour Eya uniquement).
  w.yassirSelectAmFilter('Eya Majdoub');
  assert.equal(scope().value, 'ALL', 'défaut Eya = Tous services (Food + Market)');

  // Un autre AM → retour à « Food » par défaut.
  w.yassirSelectAmFilter('Omar Beldi');
  assert.equal(scope().value, 'FOOD', 'défaut Omar = Food VF uniquement');

  // Revenir à Eya réapplique le défaut « Tous services » (le changement
  // d'AM reconstruit le défaut ; le choix manuel est préservé tant qu'on
  // reste sur le même AM).
  w.yassirSelectAmFilter('Eya Majdoub');
  assert.equal(scope().value, 'ALL', 'retour Eya = Tous services à nouveau');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Notifications (étapes 1 et 2) ----
// Données Kool 16-22/11/2026 (ref = 22/11, aujourd'hui = 26/11 → données vieilles de 4 jours) :
// Alpha (1 livrée/jour, offre qui se termine le 23/11), Beta (dernière livrée le 17/11 → 0 cmd),
// Gamma (drop 5 -> 3 -> 1), Delta (10 reçues dont 3 annulées = 30 %).
const notifRow = (date, oid, resto, j, k, l, annule, raison) => {
  const r = new Array(33).fill('');
  r[0] = annule || ''; r[2] = raison || ''; r[3] = date; r[4] = oid; r[6] = resto;
  r[9] = j; r[10] = k; r[11] = l;
  return r;
};
const notifHeader = new Array(33).fill('');
notifHeader[0] = 'Annulé'; notifHeader[2] = 'Raison annulation'; notifHeader[3] = 'Date';
notifHeader[4] = 'N° commande'; notifHeader[6] = 'Restaurant';
notifHeader[9] = 'Montant HT'; notifHeader[10] = 'Frais livraison'; notifHeader[11] = 'Remise';
// Dates décalées : ces données ont été écrites le 26/11/2026, avec une
// dernière donnée le 22/11 (donc « 4 jours » d'ancienneté). Sans décalage,
// l'alerte « données anciennes » affiche 5 jours le 27/11, 6 le 28/11…
// et le test casse dès minuit. Le décalage garde la position relative
// exacte (dernière donnée = aujourd'hui − 4 jours, fin d'offre =
// aujourd'hui − 3 jours) ; toutes les dates du test sont décalées ensemble.
const _notifDecalageJours = Math.max(0, Math.floor((Date.now() - new Date(2026, 10, 26).getTime()) / 86400000));
const _notifDate = (s) => {
  const [jj, mm, aaaa] = s.split('/').map(Number);
  const d = new Date(aaaa, mm - 1, jj + _notifDecalageJours);
  return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear();
};
const notifDataRows = [notifHeader];
{
  let oid = 5000;
  const addDeliv = (date, resto, n) => { for (let i = 0; i < n; i++) notifDataRows.push(notifRow(_notifDate(date), String(++oid), resto, '20.00', '3', '0')); };
  ['16/11/2026', '17/11/2026', '18/11/2026', '19/11/2026', '20/11/2026', '21/11/2026', '22/11/2026'].forEach((d) => addDeliv(d, 'Resto Alpha', 1));
  addDeliv('16/11/2026', 'Resto Beta', 1);
  addDeliv('17/11/2026', 'Resto Beta', 1);
  addDeliv('20/11/2026', 'Resto Gamma', 5);
  addDeliv('21/11/2026', 'Resto Gamma', 3);
  addDeliv('22/11/2026', 'Resto Gamma', 1);
  ['16/11/2026', '17/11/2026', '18/11/2026', '19/11/2026', '20/11/2026', '21/11/2026', '22/11/2026'].forEach((d) => addDeliv(d, 'Resto Delta', 1));
  ['18/11/2026', '19/11/2026', '20/11/2026'].forEach((d) => notifDataRows.push(notifRow(_notifDate(d), String(++oid), 'Resto Delta', '20.00', '3', '0', 'oui', 'Client absent')));
}
const notifCsvComm = toCsv([['Restaurant', 'Commission'], ['Resto Alpha', '20'], ['Resto Beta', '15'], ['Resto Gamma', '20'], ['Resto Delta', '20']]);
const notifCsvPort = toCsv([['Restaurant', 'Ville', 'AM'], ['Resto Alpha', 'Tunis', 'Omar Beldi'], ['Resto Beta', 'Ariana', 'Nour Ali'], ['Resto Gamma', 'Tunis', 'Omar Beldi'], ['Resto Delta', 'Sfax', 'Omar Beldi']]);
const notifCsvOffre = toCsv([['Restaurant', 'Participation', 'Tag', 'Période'], ['Resto Alpha', '10', 'Toute la carte', _notifDate('01/11/2026') + ' - ' + _notifDate('23/11/2026')]]);

test('Notifications Kool : Traité / Tout lu, regroupement, tri, clic, nouvelles alertes', async () => {
  const w = bootKool({ data: toCsv(notifDataRows), comm: notifCsvComm, port: notifCsvPort, offre: notifCsvOffre });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  w.yassirRecalculerNotifications();
  await wait(200);

  const bell = () => w.document.getElementById('notifBellBadgeCount').textContent;
  const listTxt = () => w.document.getElementById('yassirNotifListBody').textContent;
  const groupCards = () => [...w.document.querySelectorAll('#yassirNotifListBody > div')];

  // 5 alertes non traitées : Beta 0 cmd, Gamma drop, Alpha fin offre, Delta annulations, données anciennes.
  assert.equal(bell(), '5', 'cloche : 5 alertes non traitées');
  assert.equal(w.document.getElementById('notifPanelTotalCount').textContent, '5', 'total panneau : 5');
  assert.equal(groupCards().length, 5, '5 cartes (4 restos + Système)');
  // Tri par gravité : Système d'abord, puis Beta (0 cmd) et Delta (annulations), Gamma (drop), Alpha (fin offre).
  const txt = listTxt();
  assert.ok(txt.indexOf('Système') < txt.indexOf('Resto Beta'), 'Système épinglé en haut');
  assert.ok(txt.indexOf('Resto Beta') < txt.indexOf('Resto Delta'), 'Beta (0 cmd) avant Delta (annulations)');
  assert.ok(txt.indexOf('Resto Delta') < txt.indexOf('Resto Gamma'), 'Delta avant Gamma (drop)');
  assert.ok(txt.indexOf('Resto Gamma') < txt.indexOf('Resto Alpha'), 'Gamma (drop) avant Alpha (fin offre)');
  // Compteurs par catégorie.
  assert.equal(w.document.getElementById('notifCntZero').textContent, '1', 'compteur 0 cmd : 1');
  assert.equal(w.document.getElementById('notifCntDrop').textContent, '1', 'compteur drop : 1');
  assert.equal(w.document.getElementById('notifCntOffer').textContent, '1', 'compteur fin offre : 1');
  assert.equal(w.document.getElementById('notifCntCanc').textContent, '1', 'compteur annulations : 1');
  assert.equal(w.document.getElementById('notifCntSystem').textContent, '1', 'compteur système : 1');
  assert.ok(txt.includes('4 jours'), 'alerte données anciennes : 4 jours');

  // Filtre catégorie : Fin offre → seule Alpha visible (la cloche ne change pas).
  w.yassirSetNotifCategoryFilter('OFFER_END');
  assert.ok(listTxt().includes('Resto Alpha'), 'filtre Fin offre : Alpha visible');
  assert.ok(!listTxt().includes('Resto Gamma'), 'filtre Fin offre : Gamma masqué');
  assert.equal(bell(), '5', 'cloche inchangée par le filtre catégorie');
  w.yassirSetNotifCategoryFilter('ALL');

  // « Traité » sur Beta : la cloche baisse, la carte disparaît.
  // Les clics passent par l'écouteur délégué (data-action) : un vrai clic
  // jsdom le déclenche, contrairement aux anciens onclick inline.
  const betaCard = groupCards().find((d) => d.textContent.includes('Resto Beta'));
  const traiteBtn = [...betaCard.querySelectorAll('button')].find((b) => b.textContent.includes('Traité'));
  assert.ok(traiteBtn, 'bouton Traité de Beta absent');
  assert.equal(traiteBtn.getAttribute('data-action'), 'treat-alert', 'câblage Traité de Beta incorrect');
  assert.equal(traiteBtn.getAttribute('data-key'), 'kool|ZERO_3D|resto beta|Nour Ali', 'clé Traité de Beta incorrecte');
  traiteBtn.click();
  assert.equal(bell(), '4', 'cloche : 4 après avoir traité Beta');
  assert.ok(!listTxt().includes('Resto Beta'), 'Beta disparaît de la liste');
  // L'alerte traitée ne réapparaît pas au recalcul (la situation existe toujours).
  w.yassirRecalculerNotifications();
  assert.equal(bell(), '4', 'cloche : toujours 4 après recalcul (Beta reste traitée)');

  // Clic sur la carte Gamma : onglet Analyse Restaurant, Gamma sélectionné.
  const gammaCard = groupCards().find((d) => d.textContent.includes('Resto Gamma'));
  const gammaItem = gammaCard.querySelector('[data-action="open-alert"]');
  assert.ok(gammaItem, 'carte Gamma sans câblage de navigation');
  assert.equal(gammaItem.getAttribute('data-key'), 'resto gamma', 'clé clic Gamma incorrecte');
  assert.equal(gammaItem.getAttribute('data-type'), 'DROP_3D', 'type clic Gamma incorrect');
  gammaItem.click();
  await wait(400);
  assert.equal(w.document.getElementById('panelRestoAnalytics').classList.contains('hidden'), false, 'clic Gamma : onglet Analyse Restaurant');
  assert.equal(w.document.getElementById('selectRestoAnalytics').value, 'resto gamma', 'clic Gamma : restaurant sélectionné');

  // Clic sur la carte Alpha (fin d'offre) : section Participation.
  w.yassirSetNotifCategoryFilter('ALL');
  const alphaCard = groupCards().find((d) => d.textContent.includes('Resto Alpha'));
  const alphaItem = alphaCard.querySelector('[data-action="open-alert"]');
  assert.ok(alphaItem, 'carte Alpha sans câblage de navigation');
  assert.equal(alphaItem.getAttribute('data-key'), 'resto alpha', 'clé clic Alpha incorrecte');
  assert.equal(alphaItem.getAttribute('data-type'), 'OFFER_END', 'type clic Alpha incorrect');
  alphaItem.click();
  await wait(400);
  assert.equal(w.document.getElementById('panelParticipation').classList.contains('hidden'), false, 'clic Alpha (fin offre) : section Participation');

  // Synchro en échec : alerte épinglée, puis effacée.
  w.localStorage.setItem('yassir_pulse_last_sync_fail_v1', JSON.stringify({ brand: 'kool', at: new Date().toISOString(), detail: 'Data Kool' }));
  w.yassirRecalculerNotifications();
  assert.equal(bell(), '5', 'cloche : 5 avec l\'alerte synchro en échec');
  assert.ok(listTxt().includes('Synchro en échec'), 'alerte synchro en échec affichée');
  w.yassirEffacerEchecSynchro('kool');
  w.yassirRecalculerNotifications();
  assert.equal(bell(), '4', 'cloche : 4 après effacement de l\'échec');

  // « Tout marquer lu » : la cloche se vide.
  assert.ok(w.document.getElementById('btnNotifMarkAllRead'), 'bouton Tout marquer lu absent');
  w.yassirToutMarquerNotifLu();
  assert.equal(bell(), '0', 'cloche : 0 après Tout marquer lu');
  assert.ok(listTxt().includes('marquées comme traitées'), 'message « toutes traitées » affiché');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Notifications : alerte Budget (Yassir uniquement) ----
// Même montage que le test de la règle comptable : Data exp + règles Offre
// Participation. Coût restaurant total = 17 (A 0 + B 5 + C 8 + D 0 + E 4).
// Budget global préréglé en localStorage avant le chargement de l'application.
function bootYassirWithBudget(globalBudget) {
  clearSheetCache();
  googleFailTabs.clear();
  googleFailAllValues = false;
  installGoogleMock();
  // La feuille Budget simulée est rendue illisible : le budget préréglé en
  // localStorage doit survivre à la synchro automatique (ancien comportement :
  // la lecture Google directe échouait en test, la synchro ne touchait pas
  // au budget local).
  googleFailTabs.add('Budget');
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.__PULSE_API__ = 'https://api.test';
  w.localStorage.setItem('yassir_vf_budget_v1', JSON.stringify({ byAm: {}, global: globalBudget }));
  w.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.test')) {
      const r = await handle(new Request(u, { method: opts.method || 'GET', body: opts.body, headers: { Origin: 'http://localhost', ...(opts.headers || {}) } }), env);
      return { ok: r.ok, status: r.status, json: () => r.json(), text: () => r.text() };
    }
    sheetCalls.push(u);
    return { ok: false, status: 404, text: async () => '', json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
  };
  w.addEventListener('error', (e) => errors.push(e.message));
  w.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  w.eval(bundle);
  return w;
}

test('Notifications Yassir : alerte Budget dépassé à 90 % puis 100 % (global)', async () => {
  const build = async (globalBudget) => {
    const w = bootYassirWithBudget(globalBudget);
    await login(w, 'proprio', 'Proprio-Test-123');
    const makeXlsxFile = (aoa, sheetName, fileName) => {
      const wb = w.XLSX.utils.book_new();
      w.XLSX.utils.book_append_sheet(wb, w.XLSX.utils.aoa_to_sheet(aoa), sheetName);
      const buf = w.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
      return new w.File([buf], fileName, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    };
    const rulesFile = makeXlsxFile([
      ['Restaurant', 'Participation', 'Tag', 'Période'],
      ['Resto Yassir A', '10', 'Toute la carte', '01/11/2026 - 30/11/2026'],
      ['Resto Yassir C', '', 'Toute la carte', '01/11/2026 - 30/11/2026'],
      ['Resto Yassir D', '20', 'Super Promo', '01/11/2026 - 30/11/2026']
    ], 'Offre Participation', 'offre-participation.xlsx');
    w.yassirOnOffrePartFileChange({ target: { files: [rulesFile], value: 'x' } });
    await wait(800);
    const dataAoa = [TARGET_HEADERS_TEST.slice(),
      yassirRow('16/11/2026', 'YAF-3001', 'Resto Yassir A', 100, 10, 'Percentage', ''),
      yassirRow('17/11/2026', 'YAF-3002', 'Resto Yassir B', 50, 5, 'Percentage', ''),
      yassirRow('17/11/2026', 'YAF-3003', 'Resto Yassir C', 80, 8, 'Percentage', ''),
      yassirRow('18/11/2026', 'YAF-3004', 'Resto Yassir D', 60, 6, '', 'Super Promo'),
      yassirRow('18/11/2026', 'YAF-3005', 'Resto Yassir E', 40, 4, '', 'Super Promo')
    ];
    // « Amount to restaurant » = montant brut (sinon la règle Comm. 100 % croit à tort
    // que le restaurant ne touche rien — la colonne est remplie dans le vrai Data exp).
    const idxAmtRest = TARGET_HEADERS_TEST.indexOf('amount to restaurant');
    dataAoa.slice(1).forEach((r) => { r[idxAmtRest] = r[TARGET_HEADERS_TEST.indexOf('item total')]; });
    const dataFile = makeXlsxFile(dataAoa, 'Data exp', 'data-exp.xlsx');
    w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
    await wait(1200);
    w.yassirRecalculerNotifications();
    await wait(200);
    return w;
  };

  // Budget global 10 TND, coût 16 (plateforme, règle budget 2026-11-29) → 160 % : alerte « Budget dépassé ».
  // (La cloche totale dépend du seed local — portefeuilles Yassir — on
  // vérifie le compteur Budget, indépendant du seed.)
  const w100 = await build(10);
  assert.equal(w100.document.getElementById('notifCntBudget').textContent, '1', 'compteur Budget : 1 à 160 %');
  w100.yassirSetNotifCategoryFilter('BUDGET');
  assert.ok(w100.document.getElementById('yassirNotifListBody').textContent.includes('Budget dépassé'), 'alerte Budget dépassé absente');

  // Budget global 17 TND, coût 16 → 94 % : alerte « Budget à 90 % ».
  const w90 = await build(17);
  assert.equal(w90.document.getElementById('notifCntBudget').textContent, '1', 'compteur Budget : 1 à 94 %');
  w90.yassirSetNotifCategoryFilter('BUDGET');
  assert.ok(w90.document.getElementById('yassirNotifListBody').textContent.includes('Budget à 90 %'), 'alerte Budget à 90 % absente');

  // Budget global 100 TND, coût 16 → 16 % : aucune alerte budget.
  const wOk = await build(100);
  assert.equal(wOk.document.getElementById('notifCntBudget').textContent, '0', 'compteur Budget : 0 à 16 %');
  wOk.yassirSetNotifCategoryFilter('BUDGET');
  assert.ok(!wOk.document.getElementById('yassirNotifListBody').textContent.includes('Budget'), 'alerte Budget présente à tort');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Carte profil du menu latéral : budget jamais négatif ----
// Bug signalé (capture Ahmed Marrouki, 27/11/2026) : Budget AM 0.00 TND,
// Reste Budget -99 915,79 TND — des dépenses réelles comparées à un budget
// absent (synchro Budget non chargée, ou AM sans ligne dans la feuille).
// Règle : budget du périmètre connu -> périmètre tel quel ; sinon, pour un
// compte qui voit tout (proprio / lecture), budget global face aux dépenses
// globales ; sinon « — », jamais 0 ni un reste négatif.
test('Carte profil : « — » pour un AM sans ligne de budget (jamais le budget global), « — » si aucun budget', async () => {
  // Dates relatives (jamais de date absolue figée : la CI casse sinon).
  const fmtFR = (d) => String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear();
  const ilYAJours = (n) => fmtFR(new Date(Date.now() - n * 86400000));

  const build = async (budgetStore, user, pwd, rowsSpec) => {
    clearSheetCache();
    installGoogleMock();
    // Comme bootYassirWithBudget : toutes les feuilles simulées sont
    // illisibles — les données préréglées en localStorage (budgets, règles
    // Offre, portefeuilles) survivent à la synchro automatique, comme avant
    // la migration quand la lecture Google directe échouait en test.
    googleFailAllValues = true;
    const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    w.__PULSE_API__ = 'https://api.test';
    w.localStorage.setItem('yassir_vf_budget_v1', JSON.stringify(budgetStore));
    // Au moins une règle Offre Participation : sans aucune règle, le coût de
    // participation des livrées vaut 0 (comportement existant) ; les remises
    // sans règle sont alors comptées à 100 % restaurant (règle Yassir).
    w.localStorage.setItem('yassir_vf_offre_participation_v1', JSON.stringify([
      { area: '', restaurant: 'resto test omar', restaurantNorm: 'resto test omar', cPct: 10, tag: 'Toute la carte', am: 'Omar Beldi', partPct: 10, details: '', startDate: '', endDate: '', periode: '' }
    ]));
    w.localStorage.setItem('yassir_vf_am_portfolios_v9', JSON.stringify({
      'resto test omar': { am: 'Omar Beldi', displayName: 'Resto Test Omar', ville: 'Tunis', segment: 'Top Performer' },
      'resto test nour': { am: 'Nour Ali', displayName: 'Resto Test Nour', ville: 'Tunis', segment: 'Top Performer' },
      'resto test eya': { am: 'Eya Majdoub', displayName: 'Resto Test Eya', ville: 'Tunis', segment: 'Top Performer' }
    }));
    w.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.startsWith('https://api.test')) {
        const r = await handle(new Request(u, { method: opts.method || 'GET', body: opts.body, headers: { Origin: 'http://localhost', ...(opts.headers || {}) } }), env);
        return { ok: r.ok, status: r.status, json: () => r.json(), text: () => r.text() };
      }
      sheetCalls.push(u);
      return { ok: false, status: 404, text: async () => '', json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
    };
    w.addEventListener('error', (e) => errors.push(e.message));
    w.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
    w.eval(bundle);
    await login(w, user, pwd);
    const makeXlsxFile = (aoa, sheetName, fileName) => {
      const wb = w.XLSX.utils.book_new();
      w.XLSX.utils.book_append_sheet(wb, w.XLSX.utils.aoa_to_sheet(aoa), sheetName);
      const buf = w.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
      return new w.File([buf], fileName, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    };
    const idxOrigDeliv = TARGET_HEADERS_TEST.indexOf('original delivery amount');
    const idxDeliv = TARGET_HEADERS_TEST.indexOf('delivery amount');
    const idxAmtRest = TARGET_HEADERS_TEST.indexOf('amount to restaurant');
    const dataAoa = [TARGET_HEADERS_TEST.slice()];
    rowsSpec.forEach((spec, i) => {
      const r = yassirRow(ilYAJours(spec.jours), 'YAF-90' + (10 + i), spec.resto, spec.itemTot, spec.remise, '', '');
      r[idxOrigDeliv] = spec.origDeliv; r[idxDeliv] = spec.deliv; r[idxAmtRest] = spec.itemTot;
      dataAoa.push(r);
    });
    const dataFile = makeXlsxFile(dataAoa, 'Data exp', 'data-exp.xlsx');
    w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
    await wait(1200);
    return w;
  };
  const cardTxt = (w, id) => w.document.getElementById(id).textContent;
  // Dépenses simulées (règle budget 2026-11-29, part plateforme) : Omar LR&LG 15
  // + offres 0 = 15 ; Nour 0 + 0 = 0 (sans règle → plateforme 0) ; Eya 0 + 0 = 0
  // (sans règle → plateforme 0) ; global LR&LG 15, offres 0, total 15.
  const rowsStd = [
    { jours: 3, resto: 'Resto Test Omar', itemTot: 100, remise: 0, origDeliv: 20, deliv: 5 },
    { jours: 3, resto: 'Resto Test Nour', itemTot: 50, remise: 5, origDeliv: 10, deliv: 10 },
    { jours: 2, resto: 'Resto Test Eya', itemTot: 200, remise: 20, origDeliv: 0, deliv: 0 }
  ];
  const budgets = { byAm: { 'Omar Beldi': 1000, 'Nour Ali': 500 }, global: 1500 };

  // (a) Lecture seule, filtre sur Eya (sans ligne de budget) -> « — »
  // (correctif 2026-12-01 : un AM sans ligne n'affiche JAMAIS le budget
  // global ; les montants restent ceux d'Eya, sans % faute de budget).
  const wA = await build(budgets, 'ahmed.marrouki', 'Ahmed-Test-12345', rowsStd);
  wA.yassirSelectAmFilter('Eya Majdoub');
  assert.equal(wA.document.getElementById('lmdProfileBudgetCard').classList.contains('hidden'), false, 'carte cachée (a)');
  assert.equal(cardTxt(wA, 'profileBudgetLabel'), 'Budget AM :', 'libellé (a)');
  assert.equal(cardTxt(wA, 'profileBudgetTnd'), '—', 'budget « — » (a)');
  assert.equal(cardTxt(wA, 'profileLrLgTnd'), '0.00 TND', 'LR&LG Eya (a)');
  assert.equal(cardTxt(wA, 'profileOfferPartTnd'), '0.00 TND', 'offres Eya (a)');
  assert.equal(cardTxt(wA, 'profileLrLgVsBudgetAmPct'), '—', '% « — » (a)');
  assert.equal(cardTxt(wA, 'profileRemainingBudgetTnd'), '—', 'reste « — » (a)');

  // (b) AM avec sa propre ligne de budget -> son budget, comportement inchangé.
  const wB = await build(budgets, 'omar.beldi', 'Omar-Test-12345', rowsStd);
  assert.equal(wB.document.getElementById('lmdProfileBudgetCard').classList.contains('hidden'), false, 'carte cachée (b)');
  assert.equal(cardTxt(wB, 'profileBudgetLabel'), 'Budget AM :', 'libellé (b)');
  assert.equal(cardTxt(wB, 'profileBudgetTnd'), '1000.00 TND', 'budget Omar (b)');
  assert.equal(cardTxt(wB, 'profileLrLgTnd'), '15.00 TND (1.5%)', 'LR&LG Omar (b)');
  assert.equal(cardTxt(wB, 'profileOfferPartTnd'), '0.00 TND (0.0%)', 'offres Omar (b)');
  assert.equal(cardTxt(wB, 'profileLrLgVsBudgetAmPct'), '1.5%', '% Omar (b)');
  assert.equal(cardTxt(wB, 'profileRemainingBudgetTnd'), '985.00 TND', 'reste Omar (b)');

  // (c) Aucun budget chargé -> « — » partout, jamais de reste négatif.
  const wC = await build({ byAm: {}, global: 0 }, 'ahmed.marrouki', 'Ahmed-Test-12345', rowsStd);
  wC.yassirSelectAmFilter('Omar Beldi');
  assert.equal(cardTxt(wC, 'profileBudgetTnd'), '—', 'budget « — » (c)');
  assert.equal(cardTxt(wC, 'profileLrLgVsBudgetAmPct'), '—', '% « — » (c)');
  assert.equal(cardTxt(wC, 'profileRemainingBudgetTnd'), '—', 'reste « — » (c)');
  assert.equal(cardTxt(wC, 'profileLrLgTnd'), '15.00 TND', 'LR&LG sans % (c)');
  assert.ok(!wC.document.getElementById('lmdProfileBudgetCard').textContent.includes('-'), 'signe négatif présent (c)');

  // (c2) Cas exact de la capture : LR&LG 57 278,79 + remise 42 637,00,
  // budget 0 -> plus jamais -99 915,79. (Resto sans règle : remise à 100 %
  // restaurant, mais la part PLATEFORME déduite du budget vaut 0 — règle
  // budget 2026-11-29 — donc la carte affiche offres 0,00 et reste « — ».)
  const wD = await build({ byAm: {}, global: 0 }, 'ahmed.marrouki', 'Ahmed-Test-12345', [
    { jours: 2, resto: 'Resto Test Nour', itemTot: 42637, remise: 42637, origDeliv: 57278.79, deliv: 0 }
  ]);
  wD.yassirSelectAmFilter('Nour Ali');
  assert.equal(cardTxt(wD, 'profileLrLgTnd'), '57278.79 TND', 'LR&LG capture (c2)');
  assert.equal(cardTxt(wD, 'profileOfferPartTnd'), '0.00 TND', 'offres capture (c2)');
  assert.equal(cardTxt(wD, 'profileRemainingBudgetTnd'), '—', 'reste « — » capture (c2)');
  assert.ok(!wD.document.getElementById('lmdProfileBudgetCard').textContent.includes('-99915.79'), 'reste -99915.79 toujours présent (c2)');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Cartes Portefeuilles : même correctif budget que la carte profil ----
// Mêmes données que le test de la carte profil (Omar LR&LG 15 + offres 0 = 15 ;
// Nour 0 + 5 = 5 ; Eya 0 + 20 = 20 ; global LR&LG 15, offres 25, total 40).
// Budgets : Omar 1000, Nour 500, global 1500 ; Eya n'a pas de ligne.
// Attendu : AM avec ligne -> son budget ; AM sans ligne -> « — »
// (correctif 2026-12-01, jamais le budget global) ; aucun budget connu ->
// « — » partout, jamais 0,00 ni reste négatif. Les montants restent ceux
// de l'AM, seul le budget vient du résolveur.
test('Cartes Portefeuilles : budget AM, « — » si aucun budget (jamais le budget global pour un AM sans ligne)', async () => {
  const fmtFR = (d) => String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear();
  const ilYAJours = (n) => fmtFR(new Date(Date.now() - n * 86400000));

  const build = async (budgetStore, user, pwd, rowsSpec) => {
    clearSheetCache();
    installGoogleMock();
    googleFailAllValues = true;
    const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    w.__PULSE_API__ = 'https://api.test';
    w.localStorage.setItem('yassir_vf_budget_v1', JSON.stringify(budgetStore));
    w.localStorage.setItem('yassir_vf_offre_participation_v1', JSON.stringify([
      { area: '', restaurant: 'resto test omar', restaurantNorm: 'resto test omar', cPct: 10, tag: 'Toute la carte', am: 'Omar Beldi', partPct: 10, details: '', startDate: '', endDate: '', periode: '' }
    ]));
    w.localStorage.setItem('yassir_vf_am_portfolios_v9', JSON.stringify({
      'resto test omar': { am: 'Omar Beldi', displayName: 'Resto Test Omar', ville: 'Tunis', segment: 'Top Performer' },
      'resto test nour': { am: 'Nour Ali', displayName: 'Resto Test Nour', ville: 'Tunis', segment: 'Top Performer' },
      'resto test eya': { am: 'Eya Majdoub', displayName: 'Resto Test Eya', ville: 'Tunis', segment: 'Top Performer' }
    }));
    w.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.startsWith('https://api.test')) {
        const r = await handle(new Request(u, { method: opts.method || 'GET', body: opts.body, headers: { Origin: 'http://localhost', ...(opts.headers || {}) } }), env);
        return { ok: r.ok, status: r.status, json: () => r.json(), text: () => r.text() };
      }
      sheetCalls.push(u);
      return { ok: false, status: 404, text: async () => '', json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
    };
    w.addEventListener('error', (e) => errors.push(e.message));
    w.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
    w.eval(bundle);
    await login(w, user, pwd);
    const makeXlsxFile = (aoa, sheetName, fileName) => {
      const wb = w.XLSX.utils.book_new();
      w.XLSX.utils.book_append_sheet(wb, w.XLSX.utils.aoa_to_sheet(aoa), sheetName);
      const buf = w.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
      return new w.File([buf], fileName, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    };
    const idxOrigDeliv = TARGET_HEADERS_TEST.indexOf('original delivery amount');
    const idxDeliv = TARGET_HEADERS_TEST.indexOf('delivery amount');
    const idxAmtRest = TARGET_HEADERS_TEST.indexOf('amount to restaurant');
    const dataAoa = [TARGET_HEADERS_TEST.slice()];
    rowsSpec.forEach((spec, i) => {
      const r = yassirRow(ilYAJours(spec.jours), 'YAF-90' + (10 + i), spec.resto, spec.itemTot, spec.remise, '', '');
      r[idxOrigDeliv] = spec.origDeliv; r[idxDeliv] = spec.deliv; r[idxAmtRest] = spec.itemTot;
      dataAoa.push(r);
    });
    const dataFile = makeXlsxFile(dataAoa, 'Data exp', 'data-exp.xlsx');
    w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
    await wait(1200);
    w.yassirSwitchTab('portefeuilles');
    await wait(600);
    return w;
  };
  const carte = (w, am) => {
    const el = w.document.querySelector('#amSummaryCardsGrid [data-key="' + am + '"]');
    assert.ok(el, 'carte ' + am + ' absente');
    return el;
  };
  const rowsStd = [
    { jours: 3, resto: 'Resto Test Omar', itemTot: 100, remise: 0, origDeliv: 20, deliv: 5 },
    { jours: 3, resto: 'Resto Test Nour', itemTot: 50, remise: 5, origDeliv: 10, deliv: 10 },
    { jours: 2, resto: 'Resto Test Eya', itemTot: 200, remise: 20, origDeliv: 0, deliv: 0 }
  ];
  const budgets = { byAm: { 'Omar Beldi': 1000, 'Nour Ali': 500 }, global: 1500 };

  // (a) Lecture seule : Omar et Nour ont leur budget, Eya (sans ligne) -> « — »
  // (correctif 2026-12-01 : un AM sans ligne n'affiche jamais le budget global).
  const wA = await build(budgets, 'ahmed.marrouki', 'Ahmed-Test-12345', rowsStd);
  const omarA = carte(wA, 'Omar Beldi');
  assert.ok(omarA.textContent.includes('Budget AM (TND)'), 'libellé Omar (a)');
  assert.ok(omarA.textContent.includes('1000.00 TND'), 'budget Omar (a)');
  assert.ok(omarA.textContent.includes('985.00 TND'), 'reste Omar (a)');
  assert.ok(omarA.textContent.includes('15.00 TND (1.5%)'), 'LR&LG Omar (a)');
  assert.ok(omarA.textContent.includes('0.00 TND (0.0%)'), 'offres Omar (a)');
  assert.ok(omarA.textContent.includes('1.5 %'), '% Omar (a)');
  const nourA = carte(wA, 'Nour Ali');
  assert.ok(nourA.textContent.includes('Budget AM (TND)'), 'libellé Nour (a)');
  assert.ok(nourA.textContent.includes('500.00 TND'), 'budget Nour (a)');
  // Règle budget 2026-11-29 (part plateforme) : Nour n'a AUCUNE règle Offre
  // (Yassir sans règle = 100 % restaurant) → part plateforme 0, reste 500.
  assert.ok(nourA.textContent.includes('500.00 TND'), 'reste Nour (a)');
  assert.ok(nourA.textContent.includes('0.00 TND (0.0%)'), 'offres Nour (a)');
  const eyaA = carte(wA, 'Eya Majdoub');
  assert.ok(eyaA.textContent.includes('Budget AM (TND)'), 'libellé Eya = Budget AM (a) : ' + eyaA.textContent.slice(0, 400));
  assert.ok(/Budget AM \(TND\)<\/span><strong[^>]*>—<\/strong>/.test(eyaA.innerHTML), 'budget Eya « — » (a)');
  assert.ok(/Reste Budget \(TND\)<\/span><strong[^>]*>—<\/strong>/.test(eyaA.innerHTML), 'reste Eya « — » (a)');
  assert.ok(/% Budget Utilisé \(LR\/LG \+ Offres\)<\/span><strong[^>]*>—<\/strong>/.test(eyaA.innerHTML), '% Eya « — » (a)');
  // Eya sans règle non plus → part plateforme 0 ; montants propres à Eya, sans %.
  assert.ok(eyaA.textContent.includes('0.00 TND (—)'), 'montants Eya sans % (a)');
  assert.ok(!wA.document.getElementById('amSummaryCardsGrid').textContent.includes('-'), 'signe négatif dans les cartes (a)');

  // (b) Aucun budget chargé -> « — » partout, jamais 0,00 ni reste négatif.
  const wB = await build({ byAm: {}, global: 0 }, 'ahmed.marrouki', 'Ahmed-Test-12345', rowsStd);
  const gridB = wB.document.getElementById('amSummaryCardsGrid');
  assert.ok(gridB.textContent.includes('—'), '« — » absent (b)');
  assert.ok(!gridB.textContent.includes('-'), 'signe négatif présent (b)');
  ['Omar Beldi', 'Nour Ali', 'Eya Majdoub'].forEach(function (am) {
    const c = carte(wB, am);
    assert.ok(/Budget AM \(TND\)<\/span><strong[^>]*>—<\/strong>/.test(c.innerHTML), 'budget « — » pour ' + am + ' (b)');
    assert.ok(/Reste Budget \(TND\)<\/span><strong[^>]*>—<\/strong>/.test(c.innerHTML), 'reste « — » pour ' + am + ' (b)');
    assert.ok(/% Budget Utilisé \(LR\/LG \+ Offres\)<\/span><strong[^>]*>—<\/strong>/.test(c.innerHTML), '% « — » pour ' + am + ' (b)');
  });

  // (c) AM avec sa propre ligne -> son budget, comportement inchangé.
  const wC = await build(budgets, 'omar.beldi', 'Omar-Test-12345', rowsStd);
  const cardsC = wC.document.querySelectorAll('#amSummaryCardsGrid > div');
  assert.equal(cardsC.length, 1, 'un AM ne voit que sa carte (c)');
  const omarC = carte(wC, 'Omar Beldi');
  assert.ok(omarC.textContent.includes('Budget AM (TND)'), 'libellé Omar (c)');
  assert.ok(omarC.textContent.includes('1000.00 TND'), 'budget Omar (c)');
  assert.ok(omarC.textContent.includes('985.00 TND'), 'reste Omar (c)');

  // (d) AM sans ligne de budget -> « — » (le budget global ne se montre
  // qu'à ceux qui voient tout, jamais à l'AM lui-même).
  const wD = await build({ byAm: { 'Nour Ali': 500 }, global: 1500 }, 'omar.beldi', 'Omar-Test-12345', rowsStd);
  const omarD = carte(wD, 'Omar Beldi');
  assert.ok(!omarD.textContent.includes('1500.00 TND'), 'budget global montré à un AM sans ligne (d)');
  assert.ok(/Budget AM \(TND\)<\/span><strong[^>]*>—<\/strong>/.test(omarD.innerHTML), 'budget « — » pour Omar sans ligne (d)');
  assert.ok(/Reste Budget \(TND\)<\/span><strong[^>]*>—<\/strong>/.test(omarD.innerHTML), 'reste « — » pour Omar sans ligne (d)');
  assert.ok(!omarD.textContent.includes('-'), 'signe négatif présent (d)');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Mission C : mot de passe changé par le proprio -> session AM tuée ----
test('Mot de passe AM changé par le proprio : la session AM meurt au prochain contrôle (401 -> écran de connexion)', async () => {
  const wAm = boot();
  await login(wAm, 'omar.beldi', 'Omar-Test-12345');
  assert.equal(wAm.document.getElementById('appWrapper').classList.contains('hidden'), false, 'AM non connecté');
  assert.ok(wAm.sessionStorage.getItem('pulse_token_v1'), 'pas de jeton AM');

  // Le proprio change le mot de passe d'Omar (même KV en mémoire, autre fenêtre).
  const wOwner = boot();
  await login(wOwner, 'proprio', 'Proprio-Test-123');
  const ownerToken = wOwner.sessionStorage.getItem('pulse_token_v1');
  const putRes = await handle(new Request('https://api.test/api/accounts/omar.beldi', {
    method: 'PUT',
    body: JSON.stringify({ password: 'Nouveau-Mot-De-Passe-1', role: 'am', amName: 'Omar Beldi', displayName: 'Omar Beldi' }),
    headers: { Origin: 'http://localhost', Authorization: 'Bearer ' + ownerToken }
  }), env);
  assert.equal(putRes.status, 200, 'changement de mot de passe refusé');

  // L'AM vérifie sa session : 401 -> jeton effacé, écran de connexion.
  await wAm.yassirVerifierSession();
  await wait(300);
  assert.equal(wAm.sessionStorage.getItem('pulse_token_v1'), null, 'jeton AM toujours présent après 401');
  assert.equal(wAm.localStorage.getItem('pulse_token_v1'), null, 'jeton AM persistant toujours présent après 401');
  assert.equal(wAm.document.getElementById('loginScreen').classList.contains('hidden'), false, 'écran de connexion non affiché après 401');
  assert.equal(wAm.document.getElementById('appWrapper').classList.contains('hidden'), true, 'application toujours visible après 401');

  // L'ancien mot de passe ne marche plus, le nouveau oui.
  await login(wAm, 'omar.beldi', 'Omar-Test-12345');
  assert.equal(wAm.document.getElementById('appWrapper').classList.contains('hidden'), true, 'ancien mot de passe accepté à tort');
  await login(wAm, 'omar.beldi', 'Nouveau-Mot-De-Passe-1');
  assert.equal(wAm.document.getElementById('appWrapper').classList.contains('hidden'), false, 'nouveau mot de passe refusé');

  // Remise en état pour les autres tests (même KV partagé) : mot de passe d'origine.
  const amToken = wAm.sessionStorage.getItem('pulse_token_v1');
  assert.ok(amToken, 'pas de jeton après reconnexion');
  const restoreRes = await handle(new Request('https://api.test/api/accounts/omar.beldi', {
    method: 'PUT',
    body: JSON.stringify({ password: 'Omar-Test-12345', role: 'am', amName: 'Omar Beldi', displayName: 'Omar Beldi' }),
    headers: { Origin: 'http://localhost', Authorization: 'Bearer ' + ownerToken }
  }), env);
  assert.equal(restoreRes.status, 200, 'restauration du mot de passe AM échouée');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Proprio change SON propre mot de passe : il reste connecté (reconnexion automatique)', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  assert.equal(w.document.getElementById('appWrapper').classList.contains('hidden'), false, 'proprio non connecté');
  const tokenBefore = w.sessionStorage.getItem('pulse_token_v1');

  w.yassirOpenAccessModal();
  await wait(800);
  const rows = [...w.document.querySelectorAll('#accountsTableBody tr')];
  const proprioIdx = rows.findIndex((tr) => tr.textContent.includes('proprio'));
  assert.ok(proprioIdx >= 0, 'compte proprio absent du tableau');
  w.yassirPrefillAccount(proprioIdx);
  w.document.getElementById('newAccountPassword').value = 'Nouveau-Proprio-123';
  w.yassirSaveAccount({ preventDefault() {} });
  await wait(1200);

  // Toujours connecté, avec un nouveau jeton (l'ancien est mort).
  assert.equal(w.document.getElementById('appWrapper').classList.contains('hidden'), false, 'proprio déconnecté après changement de son propre mot de passe');
  const tokenAfter = w.sessionStorage.getItem('pulse_token_v1');
  assert.ok(tokenAfter && tokenAfter !== tokenBefore, 'jeton non renouvelé');
  await w.yassirVerifierSession();
  await wait(300);
  assert.equal(w.document.getElementById('appWrapper').classList.contains('hidden'), false, 'session proprio invalide après vérification');

  // Le nouveau mot de passe fonctionne ; l'ancien ne marche plus. Puis remise en état.
  const w2 = boot();
  await login(w2, 'proprio', 'Proprio-Test-123');
  assert.equal(w2.document.getElementById('appWrapper').classList.contains('hidden'), true, 'ancien mot de passe proprio accepté à tort');
  await login(w2, 'proprio', 'Nouveau-Proprio-123');
  assert.equal(w2.document.getElementById('appWrapper').classList.contains('hidden'), false, 'nouveau mot de passe proprio refusé');
  const ownerToken2 = w2.sessionStorage.getItem('pulse_token_v1');
  const restoreRes = await handle(new Request('https://api.test/api/accounts/proprio', {
    method: 'PUT',
    body: JSON.stringify({ password: 'Proprio-Test-123', role: 'owner', displayName: 'Propriétaire Admin' }),
    headers: { Origin: 'http://localhost', Authorization: 'Bearer ' + ownerToken2 }
  }), env);
  assert.equal(restoreRes.status, 200, 'restauration du mot de passe proprio échouée');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Classeur fusionné : filtre par colonne APP ----
test('Classeur fusionné : filtre par colonne APP (portefeuilles, commissions, offres, budget)', () => {
  const w = boot();

  // Portefeuilles : lignes Yassir exclues de la carte Kool et inversement.
  const portRows = [
    ['Ville', 'Segment', 'restaurant Name', 'APP'],
    ['Tunis', 'Top Performer', 'Resto Yassir A', 'Yassir'],
    ['Sfax', 'Top Performer', 'Resto Kool A', 'Kool'],
    ['Tunis', 'Long Tail', 'Resto Commun', 'Yassir'],
    ['Tunis', 'Long Tail', 'Resto Commun', 'Kool']
  ];
  const mapK = {};
  w.yassirExtraireRestaurantsDepuisLignesSheet(portRows, 'Omar Beldi', mapK, 'Kool');
  assert.equal(Object.keys(mapK).length, 2, 'portefeuilles Kool : 2 restos');
  assert.ok(mapK['resto kool a'], 'portefeuilles Kool : Resto Kool A présent');
  assert.ok(mapK['resto commun'], 'portefeuilles Kool : Resto Commun présent');
  assert.ok(!mapK['resto yassir a'], 'portefeuilles Kool : Resto Yassir A exclu');
  const mapY = {};
  w.yassirExtraireRestaurantsDepuisLignesSheet(portRows, 'Omar Beldi', mapY, 'Yassir');
  assert.equal(Object.keys(mapY).length, 2, 'portefeuilles Yassir : 2 restos');
  assert.ok(mapY['resto yassir a'] && mapY['resto commun'], 'portefeuilles Yassir : bons restos');
  assert.ok(!mapY['resto kool a'], 'portefeuilles Yassir : Resto Kool A exclu');
  const mapAll = {};
  w.yassirExtraireRestaurantsDepuisLignesSheet(portRows, 'Omar Beldi', mapAll);
  assert.equal(Object.keys(mapAll).length, 3, 'sans filtre : 3 restos (Resto Commun fusionné)');
  // Sans colonne APP : tout est gardé (compatibilité anciens classeurs).
  const mapOld = {};
  w.yassirExtraireRestaurantsDepuisLignesSheet(
    [['Ville', 'Segment', 'restaurant Name'], ['Tunis', 'Top Performer', 'Resto Ancien']],
    'Omar Beldi', mapOld, 'Kool');
  assert.ok(mapOld['resto ancien'], 'sans colonne APP : ligne gardée');

  // Les anciens lecteurs directs Google (classeur XLSX, gviz, JSONP) n'existent
  // plus : le Worker ne lit que les onglets AM pour les portefeuilles (l'onglet
  // Budget ne peut plus injecter de restaurants 'Yassir'/'Kool').
  assert.equal(typeof w.yassirExtrairePortefeuillesDepuisClasseur, 'undefined', 'extracteur de classeur encore présent');
  assert.equal(typeof w.yassirLireClasseurToutesFeuilles, 'undefined', 'lecteur multi-onglets direct encore présent');
  assert.equal(typeof w.yassirFetchGoogleWorkbookXlsx, 'undefined', 'téléchargement XLSX direct encore présent');

  // Commissions : filtre APP, ancien format sans en-tête conservé.
  const commRows = [
    ['Restaurant', 'Commission', 'APP'],
    ['Resto Yassir A', 20, 'Yassir'],
    ['Resto Kool A', 15, 'Kool'],
    ['Resto Commun', 25, 'Yassir'],
    ['Resto Commun', 10, 'Kool']
  ];
  const ck = w.yassirParseCommissionRows(commRows, 'Kool');
  assert.equal(ck.count, 2, 'commissions Kool : 2 lignes');
  assert.equal(ck.map['resto kool a'], 15, 'commission Kool A');
  assert.equal(ck.map['resto commun'], 10, 'commission Kool Commun');
  const cy = w.yassirParseCommissionRows(commRows, 'Yassir');
  assert.equal(cy.count, 2, 'commissions Yassir : 2 lignes');
  assert.equal(cy.map['resto commun'], 25, 'commission Yassir Commun');
  const co = w.yassirParseCommissionRows([['Resto Alpha', 20], ['Resto Beta', 15]], 'Kool');
  assert.equal(co.count, 2, 'commissions sans en-tête : 2 lignes (ancien format)');

  // Offres : filtre APP.
  const offreRows = [
    ['Area', 'Restaurant Name', 'C %', 'TAG', 'Responsable Account', 'Répartition', 'Participation de C %', "Détails de l'offre", 'Start Date', 'End Date', 'Période', 'APP'],
    ['El Menzah', 'Resto Yassir A', 100, 'Discount', 'Aziza', 'OOK', 10, '30% sur tt la carte', '2026-11-01', '2026-11-30', 'Black Friday', 'Yassir'],
    ['Sfax', 'Resto Kool A', 25, 'BOGOF', 'Ilyes', 'Sud (Ilyes)', 0, '1 acheté = 1 offert', '2026-11-01', '2026-12-07', 'Black Friday', 'Kool']
  ];
  const ok = w.yassirParseOffreParticipationRows(offreRows, 'Kool');
  assert.equal(ok.length, 1, 'offres Kool : 1 règle');
  assert.equal(ok[0].restaurant, 'resto kool a', 'offre Kool : bon restaurant');
  const oy = w.yassirParseOffreParticipationRows(offreRows, 'Yassir');
  assert.equal(oy.length, 1, 'offres Yassir : 1 règle');
  assert.equal(oy[0].restaurant, 'resto yassir a', 'offre Yassir : bon restaurant');
  assert.equal(w.yassirParseOffreParticipationRows(offreRows).length, 2, 'offres sans filtre : 2 règles');

  // Budget : séparation par APP ; sans APP → Yassir.
  const budgetRows = [
    ['AM', 'Budget global', 'APP'],
    ['Omar beldi', 337181, 'Yassir'],
    ['Omar beldi', 90000, 'Kool'],
    ['Nour Ali', 100000, 'Yassir'],
    ['Nour Ali', 20000, 'Kool']
  ];
  const b = w.yassirParseBudgetRowsParMarque(budgetRows);
  assert.equal(b.yassir['Omar Beldi'], 337181, 'budget Yassir Omar');
  assert.equal(b.kool['Omar Beldi'], 90000, 'budget Kool Omar');
  assert.equal(b.yassir['Nour Ali'], 100000, 'budget Yassir Nour');
  assert.equal(b.kool['Nour Ali'], 20000, 'budget Kool Nour');
  const b2 = w.yassirParseBudgetRowsParMarque([['AM', 'Budget global'], ['Omar beldi', 50000]]);
  assert.equal(b2.yassir['Omar Beldi'], 50000, 'budget sans APP : Yassir');
  assert.equal(Object.keys(b2.kool).length, 0, 'budget sans APP : rien pour Kool');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- 2025 Kool : synchro et panneau YoY ----
test('Kool : données 2025 Kool synchronisées et utilisées par le panneau YoY', async () => {
  const w = bootKool({ data: koolCsvDataDeck, comm: koolCsvCommDeck, port: koolCsvPortDeck, hist2025: koolCsvHist2025Kool });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  // Lignes 2025 Kool stockées séparément des lignes Yassir.
  const stored = w.localStorage.getItem('kool_vf_hist_2025_rows_v1');
  assert.ok(stored && stored.includes('Requested'), 'lignes 2025 Kool stockées');
  assert.equal(w.yassirGetActive2025Rows().length, 5, 'lignes 2025 actives en Kool : 5');
  // Période courante W47 (16-22/11/2026).
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  w.document.getElementById('filterDateStart').value = '2026-11-16';
  w.document.getElementById('filterDateEnd').value = '2026-11-22';
  w.yassirOnDateRangeChange();
  await wait(600);
  w.yassirSwitchTab('synth_global');
  await wait(600);
  const yoyGrid = w.document.getElementById('synth2025YoyCardsGrid');
  assert.ok(yoyGrid, 'grille YoY absente');
  // La grille doit garder xl:col-span-12 (pleine largeur de la slide) :
  // renderSynth2025Panel écrasait className et les cartes finissaient
  // écrasées dans une étroite bande à gauche (capture du 2026-11-26).
  assert.ok(yoyGrid.classList.contains('xl:col-span-12'), 'grille YoY : doit garder xl:col-span-12 pour rester pleine largeur');
  assert.ok(!yoyGrid.textContent.includes('indisponible pour Kool'), 'la note « indisponible pour Kool » doit disparaître avec des données 2025 Kool');
  assert.ok(yoyGrid.textContent.includes('Variation YoY'), 'carte YoY W47 absente');
  // Cartes YoY : semaine en cours W47 + semaine précédente W46 (comme le
  // filtre) — plus W45 (bug : le code poussait curSelectedW - 2).
  assert.ok(yoyGrid.textContent.includes('W47'), 'carte YoY W47 absente');
  assert.ok(yoyGrid.textContent.includes('W46'), 'carte YoY W46 (semaine précédente) absente');
  assert.ok(!yoyGrid.textContent.includes('W45'), 'carte YoY W45 : ne doit plus s\'afficher');
  assert.ok(yoyGrid.textContent.indexOf('W47') < yoyGrid.textContent.indexOf('W46'), 'carte W47 : doit être avant W46');
  const note = w.document.getElementById('koolNoYoyNote');
  assert.ok(note && note.classList.contains('hidden'), 'note Kool sous les graphiques YoY : doit être masquée');
  // La série 2025 du graphique YoY n'est plus vide (W45 : 5 livrées, W46 : 6, W47 : 7).
  const yoyCfg = w.__chartConfigs.find(function (c) {
    return c && c.data && Array.isArray(c.data.datasets) && c.data.datasets.length === 2 &&
      c.data.datasets[0].label === '2025' && c.data.datasets[1].label === '2026';
  });
  assert.ok(yoyCfg, 'config graphique YoY introuvable');
  assert.ok(yoyCfg.data.datasets[0].data.some(function (v) { return v !== null && v !== undefined; }), 'série 2025 du graphique YoY : vide');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- 2025 : validation des lignes avant stockage (repli par nom d'onglet) ----
// Risque corrigé (2026-11-26) : gviz ignore parfois le gid et renvoie le 1er
// onglet (portefeuilles). Sans validation, ~1300 lignes de portefeuilles
// étaient stockées comme « données 2025 » et la comparaison YoY restait vide
// sans aucun message d'erreur.
test('2025 : le validateur accepte une matrice 2025 et rejette le reste', () => {
  const w = boot();
  const matrice = [
    ['', 'W 07', 'W 08', 'W 09'],
    ['Requested', 100, 110, 120],
    ['Delivered Orders', 5, 6, 7],
    ['GMV (Total Food VF)', 100, 120, 140]
  ];
  assert.equal(w.yassirValiderLignes2025(matrice), true, 'matrice 2025 refusée');
  // Lignes de portefeuilles (mauvaise feuille renvoyée malgré le gid).
  const portefeuilles = [
    ['Ville', 'Segment', 'restaurant Name', 'APP'],
    ['Sousse', 'Top Performer', 'BABKE Kebab & Plates', 'Yassir'],
    ['El Menzah', 'Top Performer', 'Plan B Ennasr', 'Yassir']
  ];
  assert.equal(w.yassirValiderLignes2025(portefeuilles), false, 'portefeuilles acceptés comme 2025');
  assert.equal(w.yassirValiderLignes2025([]), false, 'lignes vides acceptées');
  assert.equal(w.yassirValiderLignes2025([['', 'W 07', 'W 08'], ['Requested', 1, 2]]), false, 'moins de 3 colonnes semaine acceptées');
  // « W15 » sans espace et « Semaine 10 » sont aussi des semaines.
  assert.equal(w.yassirValiderLignes2025([['', 'W15', 'W16', 'Semaine 10'], ['Requested', 1, 2, 3]]), true, 'variantes W15 / Semaine 10 refusées');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('2025 Kool : le stockage validé stocke et compte, l\'invalide retourne 0 sans écraser', () => {
  const w = boot();
  const matrice = [
    ['', 'W 45', 'W 46', 'W 47'],
    ['Requested', 100, 110, 120],
    ['Delivered Orders', 5, 6, 7],
    ['GMV (Total Food VF)', 100, 120, 140],
    ['CA KOOL', 10, 12, 14]
  ];
  assert.equal(w.yassirStockerLignes2025Kool(matrice), 5, 'lignes 2025 valides : 5 attendues');
  const stored = w.localStorage.getItem('kool_vf_hist_2025_rows_v1');
  assert.ok(stored && stored.includes('Requested'), 'lignes 2025 Kool non stockées');
  // Lignes de portefeuilles : 0, et le bon stockage n'est pas écrasé.
  const portefeuilles = [
    ['Ville', 'Segment', 'restaurant Name', 'APP'],
    ['Sousse', 'Top Performer', 'BABKE Kebab & Plates', 'Yassir']
  ];
  assert.equal(w.yassirStockerLignes2025Kool(portefeuilles), 0, 'portefeuilles stockés comme 2025');
  assert.equal(w.localStorage.getItem('kool_vf_hist_2025_rows_v1'), stored, 'le stockage valide a été écrasé par des lignes invalides');
  assert.equal(w.yassirStockerLignes2025Kool([]), 0, 'lignes vides stockées');
  // Symétrique côté Yassir.
  assert.equal(w.yassirStockerLignes2025Yassir(matrice), 5, 'lignes 2025 Yassir : 5 attendues');
  assert.ok(w.localStorage.getItem('yassir_vf_hist_2025_rows_v1').includes('Requested'), 'lignes 2025 Yassir non stockées');
  assert.equal(w.yassirStockerLignes2025Yassir(portefeuilles), 0, 'portefeuilles stockés comme 2025 Yassir');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Multi-onglets : la fusion est désormais côté Worker (G3 suite) ----
// Les onglets journaliers sont fusionnés par /api/sheets/:source ; les tests
// G3 plus bas couvrent la pagination, la garde manuelle et l'échec isolé.

test('G3 : lecture par tranches — toutes les tranches fusionnées, en-têtes une seule fois', async () => {
  const w = bootKool();
  await login(w, 'proprio', 'Proprio-Test-123');
  // Data Kool simulée : 5 commandes (1001-1005). Grosses sources = tranches
  // (plan gratuit, correctif 2026-11-28), plus de pages : ?tabs=1 puis
  // ?slice=0&sliceSize=1000 — le Worker doit transmettre ces paramètres
  // (route /api/sheets/:source) sinon la boucle ne termine jamais.
  const callsBefore = w.__sheetApiCalls.length;
  const rows = await w.yassirLireFeuilleViaApi('data-kool', { brand: 'kool' });
  assert.equal(rows.length, 6, '1 en-tête + 5 lignes attendues, obtenu ' + rows.length);
  assert.equal(rows[0][4], 'N° commande', '1re ligne = en-têtes');
  assert.equal(rows.filter((r) => String(r[4] || '') === 'N° commande').length, 1, 'en-têtes répétés entre les tranches');
  const oids = rows.slice(1).map((r) => String(r[4] || '').trim()).sort();
  // Comparaison par join : les lignes alignées par le chemin tranches sont
  // des tableaux du realm jsdom — deepEqual strict les rejetterait alors que
  // le contenu est identique.
  assert.equal(oids.join(','), '1001,1002,1003,1004,1005', 'commandes fusionnées : ' + oids.join(','));
  const newCalls = w.__sheetApiCalls.slice(callsBefore);
  assert.ok(newCalls.some((u) => u.includes('/api/sheets/data-kool') && u.includes('tabs=1')), 'tabs=1 non appelé');
  assert.ok(newCalls.some((u) => u.includes('/api/sheets/data-kool') && u.includes('slice=0')), 'tranche 0 non appelée');
  // Scopé à data-kool : la synchro auto en arrière-plan peut paginer
  // d'autres sources (commissions) pendant la fenêtre de mesure.
  assert.ok(!newCalls.some((u) => u.includes('/api/sheets/data-kool') && u.includes('page=')), 'le chemin tranches ne doit pas paginer');
  assert.ok(!newCalls.some((u) => u.includes('/api/sheets/data-kool') && u.includes('fresh=1')), 'lecture par tranches sans fresh=1');
  assert.ok(!sheetCalls.some((u) => u.includes('docs.google.com')), 'appel Google direct pendant la lecture par tranches');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));

  // Chemin historique (petites sources) : la pagination est toujours en place.
  // Commissions simulées : 2 lignes de données → pageSize=1 donne 2 pages
  // (totalRows ne compte que les données, l'en-tête est répété sur chaque page).
  const callsBefore2 = w.__sheetApiCalls.length;
  const commRows = await w.yassirLireFeuilleViaApi('commissions', { brand: 'kool', pageSize: 1 });
  assert.equal(commRows.length, 3, 'commissions : 1 en-tête + 2 lignes, obtenu ' + commRows.length);
  assert.equal(commRows.filter((r) => String(r[0] || '') === 'Restaurant').length, 1, 'en-têtes commissions répétés');
  const newCalls2 = w.__sheetApiCalls.slice(callsBefore2);
  assert.ok(newCalls2.some((u) => u.includes('/api/sheets/commissions') && u.includes('page=0')), 'commissions page 0 non appelée');
  assert.ok(newCalls2.some((u) => u.includes('page=1')), 'commissions page 1 non appelée');
});

test('G3 : garde synchro manuelle proprio + échec d’une source isolé des autres', async () => {
  // Synchro manuelle par un AM : bloquée avant tout appel (pas de fresh=1).
  const wAm = bootKool();
  await login(wAm, 'omar.beldi', 'Omar-Test-12345');
  const labelBefore = wAm.document.getElementById('labelSyncKoolSheets').textContent;
  wAm.yassirSyncKoolSheets(true);
  assert.equal(wAm.document.getElementById('labelSyncKoolSheets').textContent, labelBefore, 'synchro manuelle Kool lancée par un AM');
  assert.ok(!wAm.__sheetApiCalls.some((u) => u.includes('fresh=1')), 'un AM a déclenché une lecture fresh=1');

  // Échec d'une source (onglet Statuts illisible) : Statuts en échec, Budget OK.
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  googleFailTabs.add('Statuts');
  try {
    await w.yassirSyncRestoStatusSheet(true);
    assert.equal(w.yassirStatutSynchroParSource()['Statut Active/Inactive'], false, 'Statuts non marqué en échec');
    await w.yassirSyncBudgetSheet(true);
    assert.equal(w.yassirStatutSynchroParSource()['Budget'], true, 'Budget en échec alors que sa feuille est lisible');
  } finally {
    googleFailTabs.delete('Statuts');
  }
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('G3 : synchro Budget via /api/sheets — budgets Yassir et Kool séparés', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncBudgetSheet(true);
  // Feuille simulée : Omar 100 000 (Yassir) + Eya 50 000 (Yassir), Omar 80 000 (Kool).
  const stored = JSON.parse(w.localStorage.getItem('yassir_vf_budget_v1') || '{}');
  assert.equal(stored.byAm['Omar Beldi'], 100000, 'budget Yassir Omar : ' + JSON.stringify(stored));
  assert.equal(stored.byAm['Eya Majdoub'], 50000, 'budget Yassir Eya');
  const storedKool = JSON.parse(w.localStorage.getItem('kool_vf_budget_v1') || '{}');
  assert.equal(storedKool.byAm['Omar Beldi'], 80000, 'budget Kool Omar : ' + JSON.stringify(storedKool));
  assert.equal(w.yassirStatutSynchroParSource()['Budget'], true, 'Budget non marqué OK');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Kool : synchro multi-onglets (Data + détails articles), pas de duplication au 2e sync', async () => {
  const w = bootKool();
  await login(w, 'proprio', 'Proprio-Test-123');
  // Onglet journalier Data : mêmes colonnes dans un ordre différent
  // (1006 le 19/11, 1007 le 20/11). On reste en novembre : le site ignore
  // les dates futures (garde préexistante de parseOrderDayToIsoDate), donc
  // un onglet de décembre ne sera lu qu'à partir de décembre — la fenêtre
  // décembre est testée unitairement plus bas (yassirEstDatePeriodeActive).
  const dailyDataAoa = [
    ['Restaurant', 'Remise', 'N° commande', 'Date', 'Montant HT', 'Annulé', 'Raison annulation', '', '', '', 'Frais livraison', ''],
    ['Resto Alpha', '2', '1006', '19/11/2026', '30.00', '', '', '', '', '', '4', ''],
    ['Resto Beta', '0', '1007', '20/11/2026', '20.00', '', '', '', '', '', '3', '']
  ];
  // Onglet journalier Détails articles : colonnes dans un ordre différent.
  const dailyItemsAoa = [
    ['Article', 'Order ID', 'Date', 'Restaurant', 'Category', 'Quantity', 'Unit Price', 'Discount Price', 'Original Price', 'Type'],
    ['Pizza Quatre Fromages', '1006', '19/11/2026', 'Resto Alpha', 'Pizza', 1, 14, 0, 14, 'Food'],
    ['Tiramisu', '1006', '19/11/2026', 'Resto Alpha', 'Dessert', 1, 6, 0, 6, 'Food'],
    ['Salade César', '1007', '20/11/2026', 'Resto Beta', 'Salade', 2, 8, 0, 8, 'Food']
  ];
  // Onglets journaliers ajoutés au mock Google (le Worker les fusionne et
  // ignore l'onglet invalide « Portefeuilles ») ; la synchro manuelle
  // (fresh=1) les relit.
  setGoogleMockTabs(DATA_KOOL, {
    '2026-11-19': dailyDataAoa,
    Portefeuilles: [['Ville', 'Segment', 'Restaurant'], ['Tunis', 'Top', 'Resto X']]
  });
  setGoogleMockTabs(DETAILS, { '2026-11-19': dailyItemsAoa });
  const lireKpiGmvBrut = () => {
    const kpi = {};
    w.document.querySelectorAll('#synthGlobalKpisBody tr').forEach((tr) => {
      const tds = tr.querySelectorAll('td');
      if (tds.length >= 2) kpi[tds[0].textContent.trim()] = tds[1].textContent.trim();
    });
    return kpi['GMV Brut (Item total)'];
  };
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  w.yassirSwitchTab('synth_global');
  await wait(600);
  // GMV Brut deck 98.5 + 1006 (30+2) + 1007 (20+0) = 150.5.
  assert.equal(lireKpiGmvBrut(), '150.5', 'GMV Brut Kool multi-onglets : ' + lireKpiGmvBrut());
  // Détails articles : 5 lignes du deck + 3 de l'onglet journalier = 8.
  assert.equal(w.koolOrderItemsRawCount, 8, 'détails articles multi-onglets : ' + w.koolOrderItemsRawCount);
  assert.ok(w.koolOrderItemsByOrderId.has('1006'), 'commande 1006 absente des détails articles');
  assert.ok(w.koolOrderItemsByOrderId.has('1007'), 'commande 1007 absente des détails articles');
  // 2e synchro : pas de duplication (fusion par Order ID + réindexation).
  await w.yassirSyncKoolSheets(true);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  w.yassirSwitchTab('synth_global');
  await wait(600);
  assert.equal(lireKpiGmvBrut(), '150.5', 'GMV Brut après 2e sync (duplication ?) : ' + lireKpiGmvBrut());
  assert.equal(w.koolOrderItemsRawCount, 8, 'détails articles après 2e sync : ' + w.koolOrderItemsRawCount);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Correctif 2026-11-29 : détails Kool persistés en IndexedDB ----
// Le JSON des détails (~130 000 lignes) dépasse la limite localStorage :
// safeSet avalait l'erreur de quota en silence et les détails ne vivaient
// qu'en mémoire vive → après rechargement, retour aux anciens détails
// octobre (The Hood seul en Bogof). La synchro écrit désormais aussi en
// IndexedDB ; au chargement, la copie IndexedDB (plus complète) reprend le
// dessus, et localStorage reste un repli (migré vers IndexedDB).
test('Kool : détails articles survivent au rechargement via IndexedDB (localStorage trop petit)', async () => {
  const w = bootKool();
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  await waitFor(() => w.koolOrderItemsRawCount > 0);
  // La synchro a écrit les détails en IndexedDB (5 lignes du deck).
  // L'écriture est best-effort (asynchrone) : on attend qu'elle soit visible.
  let saved = null;
  const t0 = Date.now();
  while (!saved && Date.now() - t0 < 10000) {
    saved = await w.yassirLoadKoolOrderItemsFromIndexedDb();
    if (!saved) await wait(200);
  }
  assert.ok(saved && Array.isArray(saved.rows) && saved.rows.length > 1, 'détails absents d\'IndexedDB après sync');
  assert.equal(saved.rows.length - 1, 5, 'lignes détails en IndexedDB : ' + (saved.rows.length - 1));
  // Scénario du bug (écriture localStorage en échec, quota) : on vide
  // localStorage + sessionStorage + mémoire, comme après un rechargement.
  // Un vrai rechargement repart d'un contexte JS neuf : le drapeau
  // « synchro fraîche dans cette session » ne survit pas — on le réinitialise
  // pour simuler le rechargement (sinon la restauration refuse à raison de
  // prendre le dessus sur les données fraîches de la session).
  w.localStorage.removeItem('kool_vf_order_items_v1');
  w.sessionStorage.removeItem('kool_vf_order_items_v1');
  w.koolOrderItemsByOrderId = new Map();
  w.koolOrderItemsByResto = new Map();
  w.koolOrderItemsRawCount = 0;
  w.koolOrderItemsFreshFromSync = false;
  const status = await w.yassirRestoreKoolOrderItemsFromIndexedDb();
  assert.equal(status, 'idb', 'restauration IndexedDB attendue, statut : ' + status);
  assert.equal(w.koolOrderItemsRawCount, 5, 'détails non restaurés depuis IndexedDB : ' + w.koolOrderItemsRawCount);
  assert.ok(w.koolOrderItemsByOrderId.has('1001'), 'commande 1001 absente après restauration IndexedDB');
  assert.ok(w.koolOrderItemsByOrderId.has('1003'), 'commande 1003 absente après restauration IndexedDB');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Yassir : synchro multi-onglets par mois (fusion des onglets journaliers)', async () => {
  // Mois simulés (la config de test n'en a pas par défaut) : on remplace la
  // config du worker pour ce test puis on la restaure.
  const octId = 'YASSIR_OCT_TEST_ID_000000000001';
  const novId = 'YASSIR_NOV_TEST_ID_000000000002';
  const prevConfig = store.get('config');
  try {
    store.set('config', JSON.stringify({ ...testConfigBase, live: { ...testConfigBase.live, HISTORICAL_MONTHS: [
      { label: 'Octobre (Google Sheets)', sheetId: octId, gid: '0', tab: 'Data exp' },
      { label: 'Novembre (Google Sheets)', sheetId: novId, gid: '0', tab: 'Data exp' }
    ] } }));
    const w = boot();
    const mkRow = (date, oid, resto, itemTot) => yassirRow(date, oid, resto, itemTot, 0, '', '');
    // Octobre : onglet principal (1 commande) + onglet journalier aux colonnes
    // mélangées (2 commandes).
    const octMainAoa = [TARGET_HEADERS_TEST.slice(), mkRow('16/10/2026', 'YAF-9001', 'Resto Yassir A', 100)];
    const octDailyHeaders = [...TARGET_HEADERS_TEST].reverse();
    const octDailyAoa = [octDailyHeaders,
      [...mkRow('17/10/2026', 'YAF-9002', 'Resto Yassir B', 50)].reverse(),
      [...mkRow('20/11/2026', 'YAF-9004', 'Resto Yassir C', 40)].reverse()];
    // Novembre : un seul onglet (comportement inchangé).
    const novMainAoa = [TARGET_HEADERS_TEST.slice(), mkRow('16/11/2026', 'YAF-9003', 'Resto Yassir A', 60)];
    // Onglets dans le mock Google (le Worker les fusionne par mois).
    setGoogleMockTabs(octId, { 'Data exp': octMainAoa, '2026-10-17': octDailyAoa });
    setGoogleMockTabs(novId, { 'Data exp': novMainAoa });
    await login(w, 'proprio', 'Proprio-Test-123');
    await w.yassirSyncHistoricalSheets(true);
    // 2 sources (Octobre + Novembre), 4 commandes (9001 + 9002 + 9004 + 9003).
    assert.ok(w.document.getElementById('mainFileName').textContent.includes('2 source(s)'), 'sources Yassir : ' + w.document.getElementById('mainFileName').textContent);
    assert.ok(w.document.getElementById('mainFileName').textContent.includes('4 commandes'), 'commandes Yassir fusionnées : ' + w.document.getElementById('mainFileName').textContent);
    // La 4e commande (onglet journalier) est bien dans l'archive.
    assert.ok(w.document.getElementById('mainFileSub').textContent.includes('2026-11-20'), 'période max sans 20/11 : ' + w.document.getElementById('mainFileSub').textContent);
    // 2e synchro : pas de duplication.
    await w.yassirSyncHistoricalSheets(true);
    assert.ok(w.document.getElementById('mainFileName').textContent.includes('4 commandes'), 'commandes après 2e sync : ' + w.document.getElementById('mainFileName').textContent);
    assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
  } finally {
    store.set('config', prevConfig);
  }
});

// ---- Fenêtre de données active : décembre accepté (data journalière) ----
// Le site ignore les dates futures (garde préexistante de
// parseOrderDayToIsoDate) : un onglet de décembre 2026 ne peut pas être
// testé de bout en bout tant qu'on est en novembre — on teste donc la
// fenêtre avec des dates de décembre déjà passées (2025).
test('Fenêtre active : décembre accepté, mai rejeté', () => {
  const w = boot();
  assert.equal(w.yassirEstDatePeriodeActive('19/12/2025'), true, 'décembre doit être dans la fenêtre active');
  assert.equal(w.yassirEstDatePeriodeActive('19/11/2026'), true, 'novembre doit être dans la fenêtre active');
  assert.equal(w.yassirEstDatePeriodeActive('19/10/2026'), true, 'octobre doit être dans la fenêtre active');
  assert.equal(w.yassirEstDatePeriodeActive('19/05/2026'), false, 'mai doit être hors fenêtre active');
  assert.equal(w.yassirEstDatePeriodeActive(''), false, 'date vide rejetée');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Budget Kool : alertes « Budget à 90 % » et « Budget dépassé » en mode Kool ----
// Données deck Kool (toute période), règle coupons 2026-11-30 (D = C% × brut,
// L exclue) : Utilisé = LR/LG (5 − K quand K < 5) + part plateforme des
// offres Resto Alpha. LR/LG Omar 21 (Alpha 18 + Gamma 3), Global 26 (+ Beta 5).
// Plateforme Alpha = 10 % × brut total (214) = 21,40 (plafonnée par partPct 10,
// D = 20 % × brut). Omar Utilisé 42,40 → 94 % avec budget 45 (alerte
// « Budget à 90 % »), Global Utilisé 47,40 → 118 % avec budget 40 (alerte
// « Budget dépassé »).
// Règle « Toute la carte » Alpha avec C% (la fixture offre par défaut n'a pas
// de C% → cPct 0 → plateforme 0 → aucune alerte).
const notifBudgetCsvOffre = toCsv([
  ['Restaurant', 'C%', 'Participation', 'Tag', 'Période'],
  ['Resto Alpha', '20', '10', 'Toute la carte', '01/11/2026 - 30/11/2026']
]);
test('Notifications Kool : alerte Budget à 90 % avec les budgets Kool', async () => {
  const w = bootKool({ data: koolCsvDataDeck, comm: koolCsvCommDeck, port: koolCsvPortDeck, offre: notifBudgetCsvOffre });
  // Budgets (règle budget 2026-11-29, part plateforme) : Omar Utilisé 42,40
  // (LR&LG 21 + plateforme 21,40) → 94 % avec budget 45 ; Global Utilisé 47,40
  // (LR&LG 26 + plateforme 21,40) → 118 % avec budget 40.
  w.localStorage.setItem('kool_vf_budget_v1', JSON.stringify({ byAm: { 'Omar Beldi': 45 }, global: 40 }));
  // Feuille Budget illisible : le budget préréglé survit à la synchro auto.
  googleFailTabs.add('Budget');
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  w.yassirRecalculerNotifications();
  await wait(200);
  assert.equal(w.document.getElementById('notifCntBudget').textContent, '2', 'compteur Budget Kool : 2 (Global + Omar)');
  w.yassirSetNotifCategoryFilter('BUDGET');
  const budTxt = w.document.getElementById('yassirNotifListBody').textContent;
  assert.ok(budTxt.includes('Budget à 90 %'), 'alerte Budget Kool à 90 % absente (Omar 94 %)');
  assert.ok(budTxt.includes('Budget dépassé'), 'alerte Budget Kool dépassé absente (Global 118 %)');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Journal d'activité des AM (visible uniquement par le proprio) ----
test("journal d'activité : un AM est journalisé (export + déconnexion), le proprio ne l'est pas", async () => {
  clearJournal();
  const w = boot();
  await login(w, 'omar.beldi', 'Omar-Test-12345');
  w.yassirJournaliser('export', 'Export Excel : Test.xlsx');
  await wait(400);
  // La connexion AM (côté Worker) + l'export sont journalisés.
  let entries = await journalEntries();
  assert.ok(entries.some((e) => e.type === 'login' && e.user === 'omar.beldi'), 'connexion AM absente du journal');
  assert.ok(entries.some((e) => e.type === 'export' && e.user === 'omar.beldi' && e.detail.includes('Test.xlsx')), 'export AM absent du journal');
  // Déconnexion journalisée.
  w.yassirLogout();
  await wait(400);
  entries = await journalEntries();
  assert.ok(entries.some((e) => e.type === 'logout' && e.user === 'omar.beldi'), 'déconnexion AM absente du journal');
  // Le proprio n'est jamais journalisé : ni sa connexion, ni ses appels à l'aide.
  const before = entries.length;
  const w2 = boot();
  await login(w2, 'proprio', 'Proprio-Test-123');
  w2.yassirJournaliser('export', 'Export Excel : Proprio.xlsx');
  await wait(400);
  entries = await journalEntries();
  assert.equal(entries.length, before, 'le proprio ne doit rien ajouter au journal');
  assert.ok(!entries.some((e) => e.user === 'proprio'), 'aucune entrée proprio dans le journal');
});

// ---- Déconnexion côté serveur (audit 2026-11-27, item 8) ----
test("déconnexion côté serveur : l'ancien jeton meurt, la reconnexion fonctionne", async () => {
  const w = boot();
  await login(w, 'omar.beldi', 'Omar-Test-12345');
  const token = w.sessionStorage.getItem('pulse_token_v1');
  assert.ok(token, 'jeton présent après connexion');
  // Déconnexion explicite (bouton Déconnexion) : le jeton est invalidé côté serveur.
  w.yassirLogout({ server: true });
  await wait(600);
  const me = await w.fetch('https://api.test/api/me', { headers: { Origin: 'http://localhost', Authorization: 'Bearer ' + token } });
  assert.equal(me.status, 401, 'ancien jeton toujours accepté après déconnexion serveur');
  // Le jeton est effacé du navigateur et la déconnexion est journalisée.
  assert.equal(w.sessionStorage.getItem('pulse_token_v1'), null, 'jeton non effacé');
  const entries = await journalEntries();
  assert.ok(entries.some((e) => e.type === 'logout' && e.user === 'omar.beldi'), 'déconnexion AM absente du journal');
  // Reconnexion possible avec le même mot de passe.
  await login(w, 'omar.beldi', 'Omar-Test-12345');
  assert.equal(w.document.getElementById('appWrapper').classList.contains('hidden'), false, 'reconnexion après déconnexion impossible');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test("déconnexion 401 (gardien de session) : locale seulement, le jeton reste valable côté serveur", async () => {
  const w = boot();
  await login(w, 'omar.beldi', 'Omar-Test-12345');
  const token = w.sessionStorage.getItem('pulse_token_v1');
  assert.ok(token, 'jeton présent après connexion');
  // Chemin 401 : le jeton est déjà rejeté par l'API, /api/logout est inutile.
  w.yassirLogout();
  await wait(400);
  const me = await w.fetch('https://api.test/api/me', { headers: { Origin: 'http://localhost', Authorization: 'Bearer ' + token } });
  assert.equal(me.status, 200, 'la déconnexion locale ne doit pas invalider le jeton côté serveur');
  assert.equal(w.sessionStorage.getItem('pulse_token_v1'), null, 'jeton non effacé');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test("déconnexion : l'échec de /api/logout ne bloque pas la déconnexion locale", async () => {
  const w = boot();
  await login(w, 'omar.beldi', 'Omar-Test-12345');
  const origFetch = w.fetch;
  w.fetch = async (url, opts = {}) => {
    if (String(url).includes('/api/logout')) throw new Error('réseau coupé');
    return origFetch(url, opts);
  };
  w.yassirLogout({ server: true });
  await wait(400);
  assert.equal(w.sessionStorage.getItem('pulse_token_v1'), null, 'jeton non effacé malgré l\'échec serveur');
  assert.equal(w.document.getElementById('loginScreen').classList.contains('hidden'), false, 'écran de connexion non affiché');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test("journal d'activité : échec de connexion AM journalisé côté Worker", async () => {
  clearJournal();
  const w = boot();
  await login(w, 'omar.beldi', 'mauvais-mot-de-passe');
  await wait(300);
  const entries = await journalEntries();
  assert.equal(entries.length, 1, 'un seul échec attendu');
  assert.equal(entries[0].type, 'login_fail');
  assert.equal(entries[0].user, 'omar.beldi');
  assert.ok(!JSON.stringify(entries).includes('mauvais-mot-de-passe'), 'jamais de mot de passe dans le journal');
});

test("journal d'activité : le proprio voit le journal et ses filtres, l'AM ne voit pas le bouton", async () => {
  clearJournal(); // vider aussi les clés activity:* des tests précédents (fusionnées en lecture)
  store.set('activity_log', JSON.stringify([
    { ts: Date.now() - 3000, user: 'omar.beldi', type: 'login', detail: 'Connexion' },
    { ts: Date.now() - 2000, user: 'omar.beldi', type: 'export', detail: 'Export Excel : Test.xlsx' },
    { ts: Date.now() - 1000, user: 'aziza.souli', type: 'alerte', detail: 'Alerte traitée : Commission 100 % — Resto Test' }
  ]));
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  assert.equal(w.document.getElementById('btnOpenActivityLog').classList.contains('hidden'), false, 'bouton journal absent pour le proprio');
  w.yassirOuvrirJournalActivite();
  await wait(1000);
  assert.equal(w.document.getElementById('activityLogModal').classList.contains('hidden'), false, 'modale journal non ouverte');
  const rows = () => w.document.querySelectorAll('#activityLogTableBody tr');
  assert.equal(rows().length, 3, '3 entrées attendues');
  assert.ok(rows()[0].textContent.includes('aziza.souli'), 'plus récentes d\'abord');
  // Filtre par type.
  w.document.getElementById('activityLogTypeFilter').value = 'export';
  w.yassirFiltrerJournalActivite();
  assert.equal(rows().length, 1, 'filtre export : 1 entrée');
  // Filtre par AM.
  w.document.getElementById('activityLogTypeFilter').value = 'ALL';
  w.document.getElementById('activityLogUserFilter').value = 'omar.beldi';
  w.yassirFiltrerJournalActivite();
  assert.equal(rows().length, 2, 'filtre omar.beldi : 2 entrées');
  assert.equal(w.document.getElementById('activityLogCount').textContent, '2', 'compteur filtré : 2');
  // Effacement (confirmation acceptée).
  w.confirm = function () { return true; };
  w.yassirEffacerJournalActivite();
  await wait(400);
  assert.equal(store.get('activity_log'), undefined, 'journal non effacé côté serveur');
  assert.ok(w.document.getElementById('activityLogTableBody').textContent.includes('Aucune activité'), 'tableau non vidé');
  // L'AM ne voit pas le bouton.
  const wAm = boot();
  await login(wAm, 'omar.beldi', 'Omar-Test-12345');
  assert.equal(wAm.document.getElementById('btnOpenActivityLog').classList.contains('hidden'), true, 'bouton journal visible pour un AM');
});

test("journal d'activité : alerte marquée « Traité » journalisée", async () => {
  clearJournal();
  const w = boot();
  await login(w, 'omar.beldi', 'Omar-Test-12345');
  w.yassirTraiterAlerte('test|key');
  await wait(400);
  const entries = await journalEntries();
  assert.ok(entries.some((e) => e.type === 'alerte' && e.detail.includes('test|key')), 'alerte traitée absente du journal');
});

test('thème : bouton de bascule présent dans l\'en-tête, visible par tous les comptes', async () => {
  const w = boot();
  const btn = w.document.getElementById('btnBasculerTheme');
  assert.ok(btn, 'bouton thème absent');
  assert.equal(btn.getAttribute('onclick'), 'window.yassirBasculerTheme()', 'bouton non câblé sur yassirBasculerTheme');
  assert.equal(btn.classList.contains('hidden'), false, 'bouton thème masqué');
  assert.ok(w.document.getElementById('iconTheme').classList.contains('fa-moon'), 'icône lune attendue en mode clair');
  // Même visible pour un AM (préférence d'affichage, pas une fonction admin).
  await login(w, 'omar.beldi', 'Omar-Test-12345');
  assert.equal(w.document.getElementById('btnBasculerTheme').classList.contains('hidden'), false, 'bouton thème masqué pour un AM');
});

test('thème : mode clair par défaut, bascule clair → sombre → clair mémorisée', async () => {
  const w = boot();
  assert.equal(w.document.documentElement.classList.contains('dark'), false, 'mode sombre actif par défaut');
  assert.notEqual(w.localStorage.getItem('yassir_pulse_theme_v1'), 'sombre', 'stockage sombre par défaut');
  // Bascule vers le sombre.
  w.yassirBasculerTheme();
  assert.equal(w.document.documentElement.classList.contains('dark'), true, 'classe dark non posée');
  assert.equal(w.localStorage.getItem('yassir_pulse_theme_v1'), 'sombre', 'choix sombre non mémorisé');
  assert.ok(w.document.getElementById('iconTheme').classList.contains('fa-sun'), 'icône soleil attendue en mode nuit');
  assert.ok(!w.document.getElementById('iconTheme').classList.contains('fa-moon'), 'icône lune encore présente en mode nuit');
  // Retour au clair.
  w.yassirBasculerTheme();
  assert.equal(w.document.documentElement.classList.contains('dark'), false, 'classe dark non retirée');
  assert.equal(w.localStorage.getItem('yassir_pulse_theme_v1'), 'clair', 'choix clair non mémorisé');
  assert.ok(w.document.getElementById('iconTheme').classList.contains('fa-moon'), 'icône lune attendue après retour au clair');
});

test('thème : le choix mémorisé est réappliqué au chargement', async () => {
  const w = boot();
  w.localStorage.setItem('yassir_pulse_theme_v1', 'sombre');
  w.yassirAppliquerTheme();
  assert.equal(w.document.documentElement.classList.contains('dark'), true, 'thème sombre mémorisé non réappliqué');
  w.localStorage.setItem('yassir_pulse_theme_v1', 'clair');
  w.yassirAppliquerTheme();
  assert.equal(w.document.documentElement.classList.contains('dark'), false, 'thème clair mémorisé non réappliqué');
  // Argument explicite prioritaire.
  w.yassirAppliquerTheme('sombre');
  assert.equal(w.document.documentElement.classList.contains('dark'), true, 'yassirAppliquerTheme(sombre) sans effet');
  assert.equal(w.localStorage.getItem('yassir_pulse_theme_v1'), 'sombre', 'argument explicite non mémorisé');
});

test('thème : script anti-flash dans le <head> et darkMode par classe', () => {
  assert.ok(html.includes('yassir_pulse_theme_v1'), 'clé de thème absente de index.html');
  assert.ok(html.includes("classList.add('dark')"), 'script anti-flash absent du <head>');
  assert.ok(html.includes('id="btnBasculerTheme"'), 'bouton thème absent de index.html');
  const twConfig = readFileSync('tailwind.config.js', 'utf8');
  assert.ok(twConfig.includes("darkMode: 'class'"), 'darkMode class absent de tailwind.config.js');
  assert.ok(!twConfig.includes("darkMode: 'media'"), 'darkMode media interdit (le choix manuel doit gagner)');
  assert.ok(existsSync('src/styles/theme-sombre.css'), 'couche CSS sombre absente');
  const cssSombre = readFileSync('src/styles/theme-sombre.css', 'utf8');
  assert.ok(cssSombre.includes('.dark .bg-white'), 'règle de surface sombre absente');
  assert.ok(cssSombre.includes('.dark .text-\\[\\#1A1A2E\\]'), 'règle de texte sombre absente');
});

test('thème : couleurs des graphiques adaptées en mode nuit, inchangées en mode clair', async () => {
  const w = boot();
  assert.equal(w.yassirCouleurGraphique('#6C2BD9'), '#6C2BD9', 'couleur graphique modifiée en mode clair');
  assert.equal(w.yassirCouleurGraphique('#E2E8F0'), '#E2E8F0', 'grille modifiée en mode clair');
  w.yassirAppliquerTheme('sombre');
  assert.equal(w.yassirCouleurGraphique('#6C2BD9'), '#C4B5FD', 'graduation non adaptée en mode nuit');
  assert.equal(w.yassirCouleurGraphique('#5B21B6'), '#C4B5FD', 'graduation violette non adaptée en mode nuit');
  assert.equal(w.yassirCouleurGraphique('#E2E8F0'), '#334155', 'grille non adaptée en mode nuit');
  assert.equal(w.yassirCouleurGraphique('#1A1A2E'), '#F1F5F9', 'texte graphique non adapté en mode nuit');
  assert.equal(w.yassirCouleurGraphique('#FFD100'), '#FFD100', 'couleur de série modifiée (les courbes ne doivent pas changer)');
  w.yassirAppliquerTheme('clair');
  assert.equal(w.yassirCouleurGraphique('#6C2BD9'), '#6C2BD9', 'couleur graphique non restaurée en mode clair');
});

// ---- XSS (audit 2026-11-27, item 2) : valeurs interpolées dans onclick ----
test('XSS : Test d\'essai, charge alert(1), raison piégée — Modifier/Supprimer fonctionnels, rien ne s\'exécute', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  // alert() piégé : si une charge s'exécute, le drapeau se lève.
  w.alert = () => { w.__ALERT__ = true; };

  const nameInput = w.document.getElementById('inputNewRestName');
  const rateInput = w.document.getElementById('inputNewRestRate');
  assert.ok(nameInput && rateInput, 'formulaire commission absent');
  const tbody = w.document.getElementById('commTableBody');
  const boutonSupprimer = (nom) => [...tbody.querySelectorAll('[data-action="remove-commission"]')].find((b) => b.getAttribute('data-key') === nom);
  // Espion sur la suppression : le clic délégué doit appeler la fonction avec le nom exact.
  let removed = null;
  const origRemove = w.yassirRemoveCommission;
  w.yassirRemoveCommission = (k) => { removed = k; return origRemove(k); };
  const ajouterCommission = (nom, taux) => {
    nameInput.value = nom;
    rateInput.value = String(taux);
    w.yassirAddCommission({ preventDefault() {} });
  };

  // 1. Restaurant « Test d'essai » (apostrophe réelle) : Supprimer fonctionne,
  // y compris en cliquant sur l'icône <i> à l'intérieur du bouton (closest()).
  ajouterCommission("Test d'essai", 15);
  removed = null;
  const btnEssai = boutonSupprimer("test d'essai");
  assert.ok(btnEssai, 'bouton Supprimer (Test d\'essai) absent');
  assert.equal(btnEssai.getAttribute('onclick'), null, 'onclick inline présent (Test d\'essai)');
  btnEssai.querySelector('i').click();
  assert.equal(removed, "test d'essai", 'la suppression ne reçoit pas le nom exact (Test d\'essai)');
  assert.ok(!tbody.textContent.includes("test d'essai"), 'le restaurant est toujours là après suppression');

  // 2. Charge de l'audit : ');alert(1);// — rien ne doit s'exécuter, la suppression reçoit le nom exact.
  const charge = "');alert(1);//";
  ajouterCommission(charge, 12);
  removed = null;
  const btnCharge = boutonSupprimer(charge);
  assert.ok(btnCharge, 'bouton Supprimer (charge) absent');
  assert.equal(btnCharge.getAttribute('onclick'), null, 'onclick inline présent (charge)');
  assert.ok(!tbody.innerHTML.includes('yassirRemoveCommission('), 'appel interpolé présent dans le HTML');
  btnCharge.click();
  assert.equal(removed, charge, 'la suppression ne reçoit pas le nom exact (charge)');
  assert.equal(w.__ALERT__, undefined, 'la charge alert(1) s\'est exécutée !');
  assert.ok(!tbody.textContent.includes(charge), 'la charge est toujours là après suppression');

  // 3. Autre charge (audit) : x');window.__xss__=1;//
  const charge2 = "x');window.__xss__=1;//";
  ajouterCommission(charge2, 10);
  removed = null;
  const btnCharge2 = boutonSupprimer(charge2.toLowerCase());
  assert.ok(btnCharge2, 'bouton Supprimer (charge 2) absent');
  btnCharge2.click();
  assert.equal(removed, charge2.toLowerCase(), 'la suppression ne reçoit pas le nom exact (charge 2)');
  assert.equal(w.__xss__, undefined, 'la charge window.__xss__ s\'est exécutée !');

  // 4. Bouton Modifier du portefeuille : le clic délégué ouvre la modale avec le bon restaurant.
  w.document.getElementById('inputAmRestName').value = "Test d'essai";
  w.document.getElementById('selectAmAgent').value = 'Omar Beldi';
  w.document.getElementById('inputAmRestVille').value = 'Tunis';
  w.yassirAddRestoToAm({ preventDefault() {} });
  // La table n'affiche que les 120 premiers restaurants par défaut : tout
  // afficher pour retrouver « Test d'essai » (tri alphabétique).
  w._amTableShowAll = true;
  w.yassirRenderAmTable();
  const btnModifier = [...w.document.querySelectorAll('[data-action="open-edit-resto"]')].find((b) => b.getAttribute('data-key') === "test d'essai");
  assert.ok(btnModifier, 'bouton Modifier (Test d\'essai) absent');
  assert.equal(btnModifier.getAttribute('onclick'), null, 'onclick inline présent (Modifier)');
  btnModifier.click();
  assert.equal(w.document.getElementById('editRestoModal').classList.contains('hidden'), false, 'la modale d\'édition ne s\'ouvre pas');
  assert.equal(w.document.getElementById('editRestoName').value, "Test d'essai", 'la modale n\'affiche pas le bon restaurant');
  w.yassirCloseEditRestoModal();

  // 5. Raison d'annulation piégée (+ type piégé) : le clic délégué transmet la valeur exacte sans l'exécuter.
  let raisonRecue = null;
  const origRaison = w.yassirSetCancReasonFilter;
  w.yassirSetCancReasonFilter = (r) => { raisonRecue = r; };
  let typeRecu = null;
  const origType = w.yassirSetCancTypeFilter;
  w.yassirSetCancTypeFilter = (t) => { typeRecu = t; };
  const raisonPiegee = "raison piégée');window.__XSS2__=1;//";
  const trRaison = w.document.createElement('tr');
  trRaison.setAttribute('data-action', 'set-canc-reason');
  trRaison.setAttribute('data-key', raisonPiegee);
  w.document.body.appendChild(trRaison);
  trRaison.click();
  assert.equal(raisonRecue, raisonPiegee, 'le filtre raison ne reçoit pas la valeur exacte');
  assert.equal(w.__XSS2__, undefined, 'la raison piégée s\'est exécutée !');
  const trType = w.document.createElement('tr');
  trType.setAttribute('data-action', 'set-canc-type');
  trType.setAttribute('data-key', "type piégé');alert(1);//");
  w.document.body.appendChild(trType);
  trType.click();
  assert.equal(typeRecu, "type piégé');alert(1);//", 'le filtre type ne reçoit pas la valeur exacte');
  assert.equal(w.__ALERT__, undefined, 'la charge alert(1) du type s\'est exécutée !');
  w.yassirSetCancReasonFilter = origRaison;
  w.yassirSetCancTypeFilter = origType;

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- G1 (2e audit) : les deux onchange de 22-growth-drop.js ----
test("G1 : onchange motif/CRM piégés — data-key + getAttribute, rien ne s'exécute, la saisie est enregistrée", async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  w.alert = () => { w.__ALERT__ = true; };

  const makeXlsxFile = (aoa, sheetName, fileName) => {
    const wb = w.XLSX.utils.book_new();
    w.XLSX.utils.book_append_sheet(wb, w.XLSX.utils.aoa_to_sheet(aoa), sheetName);
    const buf = w.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    return new w.File([buf], fileName, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  };

  // Resto piégé avec commandes W46 (1 livrée) puis W47 (2 livrées) -> en croissance sur W47.
  const charge = "');window.__xss__=1;//";
  const restoPiege = "Resto " + charge;
  const dataAoa = [TARGET_HEADERS_TEST.slice(),
    yassirRow('09/11/2026', 'YAF-4001', restoPiege, 100, 0, '', ''),
    yassirRow('16/11/2026', 'YAF-4002', restoPiege, 100, 0, '', ''),
    yassirRow('17/11/2026', 'YAF-4003', restoPiege, 100, 0, '', '')
  ];
  const dataFile = makeXlsxFile(dataAoa, 'Data exp', 'data-exp.xlsx');
  w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
  await wait(1200);

  // Resto à 0 commande (portefeuille seul, sans commande) -> input commentaire CRM.
  w.document.getElementById('inputAmRestName').value = "Zero " + charge;
  w.document.getElementById('selectAmAgent').value = 'Omar Beldi';
  w.document.getElementById('inputAmRestVille').value = 'Tunis';
  w.yassirAddRestoToAm({ preventDefault() {} });

  w.yassirRenderRestaurantAnalysis();
  await wait(300);

  // 1. Select du motif : data-key présent, pas de charge interpolée dans le onchange.
  const sel = w.document.querySelector('#growthTableBody select, #dropTableBody select');
  assert.ok(sel, 'select du motif absent');
  const cleMotif = sel.getAttribute('data-key');
  assert.ok(cleMotif && cleMotif.startsWith('w47_'), 'data-key du motif absente ou mal formée : ' + cleMotif);
  assert.ok(!sel.getAttribute('onchange').includes(charge), 'la charge est interpolée dans le onchange du motif');
  assert.ok(sel.getAttribute('onchange').includes("getAttribute('data-key')"), 'le onchange ne relit pas data-key');
  // Note : le harnais jsdom tourne en runScripts 'outside-only' : les gestionnaires
  // inline ne sont jamais compilés (sel.onchange === null). On exécute donc le
  // contenu LITTÉRAL de l'attribut onchange avec `this` = l'élément, exactement
  // comme le ferait le navigateur : si la charge était interpolée dans le code,
  // elle s'exécuterait ici.
  const handlerMotif = new w.Function(sel.getAttribute('onchange'));
  sel.value = 'Promo active';
  handlerMotif.call(sel);
  assert.equal(w.__xss__, undefined, 'la charge du motif s\'est exécutée !');
  assert.equal(w.__ALERT__, undefined, 'alert(1) du motif s\'est exécutée !');
  // Re-rendu : le motif choisi persiste (clé exacte retrouvée).
  w.yassirRenderRestaurantAnalysis();
  const sel2 = w.document.querySelector('#growthTableBody select, #dropTableBody select');
  assert.equal(sel2.value, 'Promo active', 'le motif choisi n\'a pas été enregistré');

  // 2. Input commentaire CRM : même protection.
  const input = w.document.querySelector('#zeroOrdersWeekTableBody input[type="text"]');
  assert.ok(input, 'input commentaire CRM absent');
  const cleCrm = input.getAttribute('data-key');
  assert.ok(cleCrm && cleCrm.startsWith('crm_w47_'), 'data-key CRM absente : ' + cleCrm);
  assert.ok(!input.getAttribute('onchange').includes(charge), 'la charge est interpolée dans le onchange CRM');
  const handlerCrm = new w.Function(input.getAttribute('onchange'));
  input.value = 'Appelé, relance semaine prochaine';
  handlerCrm.call(input);
  assert.equal(w.__xss__, undefined, 'la charge CRM s\'est exécutée !');
  w.yassirRenderRestaurantAnalysis();
  const input2 = w.document.querySelector('#zeroOrdersWeekTableBody input[type="text"]');
  assert.equal(input2.value, 'Appelé, relance semaine prochaine', 'le commentaire CRM n\'a pas été enregistré');

  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- I2 (audit 2026-11-27) : exports/imports en attente des bibliothèques lourdes ----
test('I2 : export Excel avec bibliothèques pas encore chargées — attend puis fonctionne', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  const xlsxMod = w.XLSX;
  const chartMod = w.Chart;
  assert.ok(xlsxMod && chartMod, 'libs lourdes chargées après connexion');
  const dataAoa = [TARGET_HEADERS_TEST.slice(),
    yassirRow('09/11/2026', 'YAF-5001', 'Resto Test I2', 100, 0, '', ''),
    yassirRow('10/11/2026', 'YAF-5002', 'Resto Test I2', 120, 0, '', '')
  ];
  const wb0 = xlsxMod.utils.book_new();
  xlsxMod.utils.book_append_sheet(wb0, xlsxMod.utils.aoa_to_sheet(dataAoa), 'Data exp');
  const buf0 = xlsxMod.write(wb0, { bookType: 'xlsx', type: 'array' });
  const dataFile = new w.File([buf0], 'data-exp.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
  await wait(1200);

  // Simuler un bloc lent (réseau mobile) : les libs sont retirées, le
  // chargement simulé les remet après 50 ms. L'export doit attendre.
  // (Le module XLSX est en lecture seule : on l'enveloppe pour espionner
  // writeFile au lieu de le modifier.)
  const ecrits = [];
  const wrapperXlsx = Object.assign(Object.create(null), xlsxMod, { writeFile: (wb, name) => { ecrits.push(name); } });
  delete w.XLSX;
  delete w.Chart;
  w.yassirLibsLourdesPretes = () => new Promise((res) => setTimeout(() => {
    w.XLSX = wrapperXlsx;
    w.Chart = chartMod;
    res(true);
  }, 50));
  await w.yassirExportExcelComplet();
  assert.equal(ecrits.length, 1, 'export non effectué après attente des libs');
  assert.ok(ecrits[0].startsWith('YASSIR_VF_Data_Offres_Global_'), 'nom de fichier inattendu : ' + ecrits[0]);
  assert.ok(w.document.getElementById('toastContainer').textContent.includes('Chargement des bibliothèques'), 'message « Chargement… » absent');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('I2 : import de fichier avec bibliothèques pas encore chargées — attend puis fonctionne', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  const xlsxMod = w.XLSX;
  const chartMod = w.Chart;
  const dataAoa = [TARGET_HEADERS_TEST.slice(),
    yassirRow('09/11/2026', 'YAF-5101', 'Resto Test I2 import', 100, 0, '', '')
  ];
  const wb0 = xlsxMod.utils.book_new();
  xlsxMod.utils.book_append_sheet(wb0, xlsxMod.utils.aoa_to_sheet(dataAoa), 'Data exp');
  const buf0 = xlsxMod.write(wb0, { bookType: 'xlsx', type: 'array' });
  const dataFile = new w.File([buf0], 'data-exp.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  delete w.XLSX;
  delete w.Chart;
  w.yassirLibsLourdesPretes = () => new Promise((res) => setTimeout(() => {
    w.XLSX = xlsxMod;
    w.Chart = chartMod;
    res(true);
  }, 50));
  w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
  await wait(1200);
  // L'import est confirmé par son propre toast (durable), pas par mainFileName :
  // la synchro automatique (déclenchée à la connexion) écrit aussi mainFileName
  // à sa fin, et son ordre d'arrivée dépend du débit des tranches (2/s depuis
  // le correctif quota 2026-11-28) — le libellé est donc une course, pas une
  // preuve de l'import. Le toast, lui, n'est jamais écrasé par la synchro.
  assert.ok(w.document.getElementById('toastContainer').textContent.includes('nouvelles lignes'), 'toast d\'import absent : ' + w.document.getElementById('toastContainer').textContent);
  assert.ok(w.document.getElementById('toastContainer').textContent.includes('enregistrées automatiquement'), 'import non effectué après attente des libs');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('I2 : échec de chargement du bloc — message d\'erreur clair, pas d\'échec silencieux', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  const xlsxMod = w.XLSX;
  const dataAoa = [TARGET_HEADERS_TEST.slice(),
    yassirRow('09/11/2026', 'YAF-5201', 'Resto Test I2 echec', 100, 0, '', '')
  ];
  const wb0 = xlsxMod.utils.book_new();
  xlsxMod.utils.book_append_sheet(wb0, xlsxMod.utils.aoa_to_sheet(dataAoa), 'Data exp');
  const buf0 = xlsxMod.write(wb0, { bookType: 'xlsx', type: 'array' });
  const dataFile = new w.File([buf0], 'data-exp.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
  await wait(1200);

  delete w.XLSX;
  delete w.Chart;
  w.yassirLibsLourdesPretes = () => Promise.resolve(false);
  await w.yassirExportExcelComplet();
  assert.ok(w.document.getElementById('toastContainer').textContent.includes('Impossible de charger les bibliothèques'), 'message d\'erreur clair absent');
  assert.ok(!w.document.getElementById('toastContainer').textContent.includes('Classeur Excel complet exporté'), 'export effectué malgré l\'échec de chargement');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Semaines (audit 2026-11-27, item 6) : générées en JavaScript ----
test('Semaines : options générées en JavaScript, 2026 inchangées, 2027 présentes', () => {
  const w = boot();
  const sel = w.document.getElementById('filterWeekSelect');
  const prev = w.document.getElementById('filterPrevWeekSelect');
  assert.ok(sel && prev, 'sélecteurs de semaine absents');
  const values = [...sel.options].map((o) => o.value);
  const labels = [...sel.options].map((o) => o.textContent);
  // Plus aucune option en dur dans le HTML.
  assert.ok(!html.includes('2025-12-29|2026-01-04|S01'), 'options 2026 encore en dur dans index.html');
  assert.ok(!html.includes('2026-12-28|2027-01-03|S53'), 'options 2026 encore en dur dans index.html');
  // 2026 strictement identique à l'ancienne liste en dur (valeurs inchangées ;
  // libellés avec l'année depuis M3 : « S47 2026 (16/11 → 22/11) »).
  assert.ok(values.includes('2025-12-29|2026-01-04|S01'), 'S01 2026 absente');
  assert.ok(labels.includes('S01 2026 (29/12 → 04/01)'), 'libellé S01 2026 incorrect');
  assert.ok(values.includes('2026-12-28|2027-01-03|S53'), 'S53 2026 absente');
  assert.ok(labels.includes('S53 2026 (28/12 → 03/01)'), 'libellé S53 2026 incorrect');
  // Année suivante présente : le filtre fonctionne en janvier 2027 et après.
  assert.ok(values.includes('2027-01-04|2027-01-10|S01'), 'S01 2027 absente');
  assert.ok(labels.includes('S01 2027 (04/01 → 10/01)'), 'libellé S01 2027 incorrect');
  // M3 : groupement par année (<optgroup>) et année dans chaque libellé —
  // c'est ce qui a fait choisir S47 2027 au lieu de S47 2026.
  const annee = new Date().getFullYear();
  const groupes = [...sel.querySelectorAll('optgroup')].map((g) => g.getAttribute('label'));
  assert.deepEqual(groupes, [String(annee - 1), String(annee), String(annee + 1)], 'groupes par année incorrects : ' + JSON.stringify(groupes));
  [...sel.options].forEach(function (o) {
    if (!o.value) return;
    // L'année du libellé est l'année ISO de la semaine (celle du groupe),
    // pas celle du lundi : S01 2026 commence le 29/12/2025.
    assert.equal(o.parentElement.tagName, 'OPTGROUP', 'option hors groupe : ' + o.textContent);
    var anneeGroupe = o.parentElement.getAttribute('label');
    assert.ok(o.textContent.includes(' ' + anneeGroupe + ' ('), 'libellé sans année du groupe : ' + o.textContent);
    assert.ok(/^S\d{2} \d{4} \(\d{2}\/\d{2} → \d{2}\/\d{2}\)$/.test(o.textContent), 'format de libellé inattendu : ' + o.textContent);
  });
  // La semaine qui a piégé l'utilisateur : S47 2026 (16→22/11) et S47 2027
  // (22→28/11) ont des valeurs et des libellés différents.
  assert.ok(values.includes('2026-11-16|2026-11-22|S47'), 'S47 2026 absente');
  assert.ok(labels.includes('S47 2026 (16/11 → 22/11)'), 'libellé S47 2026 incorrect');
  assert.ok(values.includes('2027-11-22|2027-11-28|S47'), 'S47 2027 absente');
  assert.ok(labels.includes('S47 2027 (22/11 → 28/11)'), 'libellé S47 2027 incorrect');
  // Les deux sélecteurs ont exactement les mêmes options.
  assert.equal(prev.options.length, sel.options.length, 'les deux sélecteurs diffèrent');
  assert.deepEqual([...prev.options].map((o) => o.value), values, 'options du sélecteur précédent différentes');
  assert.deepEqual([...prev.querySelectorAll('optgroup')].map((g) => g.getAttribute('label')), groupes, 'groupes du sélecteur précédent différents');
  // Nombre d'options : 1 vide + semaines ISO (année-1, année, année+1).
  // Nombre de semaines ISO d'une année (52 ou 53), calculé indépendamment :
  // le jeudi de la semaine du 28 décembre donne le numéro de la dernière semaine.
  const nbSemainesISO = (a) => {
    const d28 = new Date(a, 11, 28);
    const jeudi = new Date(d28);
    jeudi.setDate(d28.getDate() - ((d28.getDay() + 6) % 7) + 3);
    const jourAnnee = Math.round((jeudi - new Date(jeudi.getFullYear(), 0, 1)) / 86400000) + 1;
    return Math.ceil(jourAnnee / 7);
  };
  assert.equal(values.length, 1 + nbSemainesISO(annee - 1) + nbSemainesISO(annee) + nbSemainesISO(annee + 1), 'nombre d\'options incorrect');
  assert.equal(values[1].split('|')[2], 'S01', 'première semaine incorrecte');
  assert.ok(values[values.length - 1].endsWith('|S' + String(nbSemainesISO(annee + 1)).padStart(2, '0')), 'dernière semaine incorrecte');
});

// ---- Item 4 (audit 2026-11-27) : bouton « Recharger depuis Google Sheets » ----
test('Item 4 : le bouton relit la vraie feuille (pas l\u2019instantané KV), échec = grille conservée', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  w.yassirRenderCommTable(); // la table n'est rendue qu'à l'ouverture de l'onglet
  const corps = () => w.document.getElementById('commTableBody').textContent;
  // Marqueur dans la grille actuelle (instantané) : il doit disparaître après relecture.
  // (Ne pas supposer le contenu de la grille initiale : il vient de private/seed.json en local, du repli simulé en CI.)
  w.document.getElementById('inputNewRestName').value = 'marqueur test unique';
  w.document.getElementById('inputNewRestRate').value = '42';
  w.yassirAddCommission();
  assert.ok(corps().includes('marqueur test unique'), 'marqueur non ajouté à la grille');
  // La feuille simulée renvoie 2 taux, dont un nouveau restaurant : le mock
  // Google change, la relecture manuelle (fresh=1) relit la feuille.
  setGoogleMockData({ comm: 'Restaurant,Commission,APP\nResto Test,23.5,Yassir\nResto Deux,10,Yassir\n' });
  const ok = await w.yassirSyncDefaultCommissions();
  assert.equal(ok, true, 'la relecture a échoué');
  assert.ok(corps().includes('resto test'), 'le nouveau taux de la feuille n\u2019est pas dans la grille');
  assert.ok(corps().includes('23.50'), 'le taux relu (23.50) est absent');
  assert.ok(!corps().includes('marqueur test unique'), 'l\u2019ancienne grille (instantané KV) est toujours là');
  assert.ok(w.document.body.innerHTML.includes('Recharger depuis Google Sheets'), 'libellé du bouton incorrect');
  assert.ok(!w.document.body.innerHTML.includes('Restaurer grille Sheet'), 'ancien libellé trompeur toujours présent');
  // Échec de lecture (onglet Commissions illisible) : la grille actuelle est
  // conservée, jamais vidée.
  googleFailTabs.add('Commissions');
  const ok2 = await w.yassirSyncDefaultCommissions();
  googleFailTabs.delete('Commissions');
  assert.equal(ok2, false, 'la relecture en échec devrait renvoyer false');
  assert.ok(corps().includes('resto test'), 'la grille a été vidée après un échec de lecture');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// Correctif 2 (diagnostic 2026-11-27, semaine figée) : données Kool qui
// s'arrêtent le 22/11/2026 (W47), puis jusqu'au 26/11/2026 (W48).
const koolCsvDataW47fin = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '16/11/2026', '1001', '', 'Resto Alpha', '', '', '25.50', '3', '0'],
  ['', '', '', '22/11/2026', '1002', '', 'Resto Alpha', '', '', '40.00', '6', '0'],
]);
const koolCsvDataW48fin = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '23/11/2026', '1003', '', 'Resto Alpha', '', '', '25.50', '3', '0'],
  ['', '', '', '26/11/2026', '1004', '', 'Resto Alpha', '', '', '40.00', '6', '0'],
]);

test('Kool : après une synchro fraîche, la semaine par défaut suit les données (W48)', async () => {
  const w = bootKool({ data: koolCsvDataW47fin });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  await wait(600);
  w.yassirSwitchBrand('kool');
  await wait(600);
  await w.yassirSyncKoolSheets(true);
  await wait(600);
  let sel = w.document.getElementById('filterWeekSelect');
  assert.ok(sel.value.endsWith('|S47'), 'semaine par défaut = S47 avant données fraîches, pas ' + sel.value);
  // Données fraîches jusqu'au 26/11/2026 (W48) : le mock Google change, la
  // synchro manuelle (fresh=1) relit la feuille.
  setGoogleMockData({ data: koolCsvDataW48fin });
  await w.yassirSyncKoolSheets(true);
  await wait(600);
  sel = w.document.getElementById('filterWeekSelect');
  assert.ok(sel.value.endsWith('|S48'), 'semaine par défaut = S48 après synchro fraîche, pas ' + sel.value);
  assert.equal(w.document.getElementById('filterDateStart').value, '2026-11-23', 'début W48');
  assert.equal(w.document.getElementById('filterDateEnd').value, '2026-11-29', 'fin W48');
  const hint = w.document.getElementById('dateRangeBoundsHint').textContent;
  assert.ok(hint.includes('26/11/2026'), 'fraîcheur absente : ' + hint);
  assert.equal(errors.length, 0, 'erreurs JS inattendues : ' + errors.join(' | '));
});

// Correctif 4b : la semaine par défaut appliquée après synchro est persistée
// dans le cache de la marque active — sinon une bascule de marque restaure
// l'ancienne semaine (S47 au lieu de S48, ou aucune).
test('Cache de marque : bascule → synchro → la semaine est re-sauvegardée', async () => {
  // Kool : W47 puis W48 frais — le cache Kool doit contenir S48, pas S47.
  const w = bootKool({ data: koolCsvDataW47fin });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  await wait(600);
  w.yassirSwitchBrand('kool');
  await wait(600);
  await w.yassirSyncKoolSheets(true);
  await wait(600);
  assert.ok(w.document.getElementById('filterWeekSelect').value.endsWith('|S47'), 'semaine par défaut = S47 avant données fraîches, pas ' + w.document.getElementById('filterWeekSelect').value);
  setGoogleMockData({ data: koolCsvDataW48fin });
  await w.yassirSyncKoolSheets(true);
  await wait(600);
  assert.ok(w.document.getElementById('filterWeekSelect').value.endsWith('|S48'), 'semaine par défaut = S48 après synchro fraîche, pas ' + w.document.getElementById('filterWeekSelect').value);
  const cacheKool = w.yassirGetDatesCacheMarque('kool');
  assert.equal(cacheKool.dateStart, '2026-11-23', 'cache Kool : début S48, pas ' + JSON.stringify(cacheKool));
  assert.equal(cacheKool.dateEnd, '2026-11-29', 'cache Kool : fin S48, pas ' + JSON.stringify(cacheKool));

  // Yassir : données jusqu'au 16/11 (S47) à la connexion, puis une commande
  // du 26/11/2026 (S48, comme la fixture Kool W48) dans Novembre — le cache
  // Yassir doit contenir S48. (Une date future serait rejetée par
  // parseOrderDayToIsoDate, d'où le 26/11 et non début décembre.)
  const wY = boot();
  await login(wY, 'proprio', 'Proprio-Test-123');
  // La synchro auto à la connexion charge les données par tranches
  // (intervalle 1,5 s) : on attend la semaine S47 plutôt qu'un délai fixe.
  await waitFor(() => wY.document.getElementById('filterWeekSelect').value.endsWith('|S47'));
  assert.ok(wY.document.getElementById('filterWeekSelect').value.endsWith('|S47'), 'semaine Yassir = S47 avant données fraîches, pas ' + wY.document.getElementById('filterWeekSelect').value);
  setGoogleMockTabs(NOV, { 'Data exp': [TARGET_HEADERS_TEST.slice(), yassirRow('16/11/2026', 'YAF-2', 'Resto Yassir A', 60, 0, '', ''), yassirRow('26/11/2026', 'YAF-3', 'Resto Yassir A', 60, 0, '', '')] });
  await wY.yassirSyncHistoricalSheets(true);
  await wait(600);
  assert.ok(wY.document.getElementById('filterWeekSelect').value.endsWith('|S48'), 'semaine Yassir = S48 après synchro fraîche, pas ' + wY.document.getElementById('filterWeekSelect').value);
  const cacheYassir = wY.yassirGetDatesCacheMarque('yassir');
  assert.equal(cacheYassir.dateStart, '2026-11-23', 'cache Yassir : début S48, pas ' + JSON.stringify(cacheYassir));
  assert.equal(cacheYassir.dateEnd, '2026-11-29', 'cache Yassir : fin S48, pas ' + JSON.stringify(cacheYassir));
  assert.equal(errors.length, 0, 'erreurs JS inattendues : ' + errors.join(' | '));
});

test('Kool : un choix manuel de semaine (W47) n\'est jamais écrasé par une synchro fraîche', async () => {
  const w = bootKool({ data: koolCsvDataW47fin });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  await wait(600);
  w.yassirSwitchBrand('kool');
  await wait(600);
  await w.yassirSyncKoolSheets(true);
  await wait(600);
  const sel = w.document.getElementById('filterWeekSelect');
  assert.ok(sel.value.endsWith('|S47'), 'semaine par défaut = S47, pas ' + sel.value);
  // Choix manuel de W47 (la semaine déjà affichée, choisie exprès).
  w.yassirOnWeekSelectChange(sel.value);
  await wait(300);
  assert.equal(w.document.getElementById('filterDateStart').value, '2026-11-16', 'début W47 choisi');
  // Données fraîches jusqu'au 26/11/2026 (W48) : la synchro ne doit rien changer.
  setGoogleMockData({ data: koolCsvDataW48fin });
  await w.yassirSyncKoolSheets(true);
  await wait(600);
  assert.ok(w.document.getElementById('filterWeekSelect').value.endsWith('|S47'), 'semaine manuelle W47 écrasée : ' + w.document.getElementById('filterWeekSelect').value);
  assert.equal(w.document.getElementById('filterDateStart').value, '2026-11-16', 'début W47 perdu');
  assert.equal(w.document.getElementById('filterDateEnd').value, '2026-11-22', 'fin W47 perdue');
  assert.equal(errors.length, 0, 'erreurs JS inattendues : ' + errors.join(' | '));
});

// Correctif 4 (diagnostic 2026-11-27, KPI figés) : les cartes affichaient
// toujours le global — quand la période choisie ne contient aucune commande
// (ex. une semaine 2027 choisie par erreur, le libellé n'affiche pas l'année),
// le moteur sortait sans invalider le cache des stats.
// Données : S43 (19/10) = 2 commandes, J = 150 ; S47 (16-22/11) = 4 commandes,
// J = 375. Resto Alpha, commission 20 % → CA = 20 % × J (30 / 75 / 105 TND).
const koolCsvDataKpi = toCsv([
  ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
  ['', '', '', '19/10/2026', '3001', '', 'Resto Alpha', '', '', '100.00', '3', '0'],
  ['', '', '', '19/10/2026', '3002', '', 'Resto Alpha', '', '', '50.00', '3', '0'],
  ['', '', '', '16/11/2026', '3004', '', 'Resto Alpha', '', '', '200.00', '3', '0'],
  ['', '', '', '16/11/2026', '3005', '', 'Resto Alpha', '', '', '100.00', '3', '0'],
  ['', '', '', '22/11/2026', '3006', '', 'Resto Alpha', '', '', '50.00', '3', '0'],
  ['', '', '', '22/11/2026', '3007', '', 'Resto Alpha', '', '', '25.00', '3', '0'],
]);

test('KPI : les cartes suivent la semaine choisie (S47 puis S43), jamais le global figé', async () => {
  const w = bootKool({ data: koolCsvDataKpi });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  await wait(600);
  w.yassirSwitchBrand('kool');
  await wait(600);
  const kpi = (id) => w.document.getElementById(id).textContent;
  // Toute la période : 6 commandes, CA 105,00 TND (20 % × 525).
  assert.equal(kpi('kpiTotalOrders'), '6', 'total global');
  assert.equal(kpi('kpiTotalCa'), '105,00 TND', 'CA global');
  // GMV livrées (item total = Montant HT + Remise, Remise 0 ici) : 525,00.
  assert.equal(kpi('kpiGmvLivrees'), '525,00 TND', 'GMV global');
  // S47 (16→22 nov.) : 4 commandes, CA 75,00 TND.
  w.yassirOnWeekSelectChange('2026-11-16|2026-11-22|S47');
  await wait(300);
  assert.equal(kpi('kpiTotalOrders'), '4', 'total S47');
  assert.equal(kpi('kpiFoodOrders'), '4', 'food S47');
  assert.equal(kpi('kpiTotalCa'), '75,00 TND', 'CA S47');
  assert.equal(kpi('kpiGmvLivrees'), '375,00 TND', 'GMV S47');
  // S43 (19→25 oct.) : 2 commandes, CA 30,00 TND.
  w.yassirOnWeekSelectChange('2026-10-19|2026-10-25|S43');
  await wait(300);
  assert.equal(kpi('kpiTotalOrders'), '2', 'total S43');
  assert.equal(kpi('kpiTotalCa'), '30,00 TND', 'CA S43');
  assert.equal(kpi('kpiGmvLivrees'), '150,00 TND', 'GMV S43');
  // Semaine vide (S47 2027, choisie par erreur — le libellé n'affiche pas
  // l'année) : plus aucun chiffre figé du global, la section se masque et
  // les compteurs sont à 0.
  w.yassirOnWeekSelectChange('2027-11-22|2027-11-28|S47');
  await wait(300);
  assert.ok(w.document.getElementById('kpiSection').classList.contains('hidden'), 'la section KPI doit se masquer sur une période vide');
  assert.equal(kpi('kpiTotalOrders'), '0', 'total période vide (global figé !)');
  assert.equal(kpi('kpiTotalCa'), '0,00 TND', 'CA période vide (global figé !)');
  assert.equal(kpi('kpiGmvLivrees'), '0,00 TND', 'GMV période vide (global figé !)');
  // Retour à toute la période : les totaux globaux reviennent.
  w.yassirOnWeekSelectChange('');
  await wait(300);
  assert.equal(kpi('kpiTotalOrders'), '6', 'total global après retour');
  assert.equal(kpi('kpiTotalCa'), '105,00 TND', 'CA global après retour');
  assert.equal(kpi('kpiGmvLivrees'), '525,00 TND', 'GMV global après retour');
  assert.equal(errors.length, 0, 'erreurs JS inattendues : ' + errors.join(' | '));
});

test('KPI : les cartes suivent un changement de date jour par jour et les préréglages', async () => {
  const w = bootKool({ data: koolCsvDataKpi });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  await wait(600);
  w.yassirSwitchBrand('kool');
  await wait(600);
  const kpi = (id) => w.document.getElementById(id).textContent;
  assert.equal(kpi('kpiTotalOrders'), '6', 'total global');
  assert.equal(kpi('kpiGmvLivrees'), '525,00 TND', 'GMV global');
  // Un seul jour (16/11) : 2 commandes, CA 60,00 TND (20 % × 300).
  w.document.getElementById('filterDateStart').value = '2026-11-16';
  w.document.getElementById('filterDateEnd').value = '2026-11-16';
  w.yassirOnDateRangeChange();
  await wait(300);
  assert.equal(kpi('kpiTotalOrders'), '2', 'total 16/11');
  assert.equal(kpi('kpiTotalCa'), '60,00 TND', 'CA 16/11');
  assert.equal(kpi('kpiGmvLivrees'), '300,00 TND', 'GMV 16/11');
  // Préréglage 7 jours (depuis la date max 22/11 → 16→22/11) : 4 commandes, CA 75,00 TND.
  w.yassirApplyDatePreset('LAST_7');
  await wait(300);
  assert.equal(kpi('kpiTotalOrders'), '4', 'total 7 derniers jours');
  assert.equal(kpi('kpiTotalCa'), '75,00 TND', 'CA 7 derniers jours');
  assert.equal(kpi('kpiGmvLivrees'), '375,00 TND', 'GMV 7 derniers jours');
  // Préréglage Tout : retour au global.
  w.yassirApplyDatePreset('ALL');
  await wait(300);
  assert.equal(kpi('kpiTotalOrders'), '6', 'total global après Tout');
  assert.equal(kpi('kpiTotalCa'), '105,00 TND', 'CA global après Tout');
  assert.equal(kpi('kpiGmvLivrees'), '525,00 TND', 'GMV global après Tout');
  assert.equal(errors.length, 0, 'erreurs JS inattendues : ' + errors.join(' | '));
});

test('Item 4 : avertissement « modifications temporaires » visible pour le proprio, masqué pour les AM', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  const warn = w.document.getElementById('commTempWarning');
  assert.ok(warn, 'bandeau d\u2019avertissement commissions absent');
  assert.equal(warn.classList.contains('hidden'), false, 'avertissement masqué pour le proprio');
  assert.ok(warn.textContent.includes('temporaires'), 'texte d\u2019avertissement commissions incorrect');
  assert.ok(w.document.getElementById('ownerPortfolioAdminSection').textContent.includes('temporaires'), 'avertissement portefeuilles absent');
  assert.ok(w.document.getElementById('editRestoModal').textContent.includes('temporaire'), 'avertissement modale édition absent');
  const w2 = boot();
  await login(w2, 'omar.beldi', 'Omar-Test-12345');
  assert.equal(w2.document.getElementById('commTempWarning').classList.contains('hidden'), true, 'avertissement visible pour un AM');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Item 5a (audit 2026-11-27) : correspondance EXACTE article ↔ règle ----
test('Item 5a : association article-règle exacte, jamais par sous-chaîne, jamais de repli', () => {
  const w = boot();
  w.koolOrderItemsByOrderId = new Map([
    ['cmd-1', [
      { article: 'Pizza Margherita', category: 'Pizza', quantity: 1, unitPrice: 20, originalPrice: 20, discountPrice: 16 },
      { article: 'Pizza Margherita XL', category: 'Pizza', quantity: 1, unitPrice: 25, originalPrice: 25, discountPrice: 20 },
      { article: 'Tacos Poulet', category: 'Tacos', quantity: 2, unitPrice: 9, originalPrice: 9, discountPrice: 8 },
      { article: 'Burger Classic', category: 'Super Promo', quantity: 1, unitPrice: 15, originalPrice: 15, discountPrice: 12 }
    ]]
  ]);
  const regles = [
    { restaurant: 'Resto Test', details: 'Pizza Margherita', tag: 'Discount', partPct: 10 },
    { restaurant: 'Resto Test', details: 'Super Promo', tag: 'Pack', partPct: 0 }
  ];
  const res = w.yassirCalculerParticipationArticlesKool('CMD-1', regles);
  // Pizza Margherita : règle exacte (plateforme 10 % × 20 = 2.00, resto 4.00 − 2.00 = 2.00).
  // Burger Classic (catégorie Super Promo) : règle « Super Promo » à 0 % (resto 3.00).
  assert.equal(res.matchedItemsCount, 2, 'articles rattachés : ' + JSON.stringify(res.breakdown));
  assert.equal(res.costTnd, 5, 'part restaurant : ' + res.costTnd);
  assert.equal(res.discountTotalTnd, 7, 'remise rattachée : ' + res.discountTotalTnd);
  // « Pizza Margherita XL » n'est PAS « Pizza Margherita » (5.00) et « Tacos Poulet »
  // n'a aucune règle (2.00) : tous deux « non attribués », jamais rattachés à une règle.
  assert.equal(res.unattributedTnd, 7, 'montant non attribué : ' + res.unattributedTnd);
  assert.equal(res.unattributedCount, 3, 'articles non attribués : ' + res.unattributedCount);
  assert.equal(res.unattributedBreakdown.length, 2, 'détail non attribué incomplet');
  // Sous-chaîne interdite : une règle « Pizza » ne doit PAS s'appliquer à « Pizza Margherita ».
  const res2 = w.yassirCalculerParticipationArticlesKool('CMD-1', [{ restaurant: 'Resto Test', details: 'Pizza', tag: 'Discount', partPct: 50 }]);
  assert.equal(res2.matchedItemsCount, 0, 'la règle « Pizza » a attrapé des articles par sous-chaîne');
  assert.equal(res2.unattributedTnd, 14, 'tout doit être non attribué : ' + res2.unattributedTnd);
  assert.equal(res2.unattributedCount, 5, 'tous les articles doivent être non attribués');
  // Sans aucune règle : tout est non attribué (l'ancien repli sur articleRules[0] est supprimé).
  const res3 = w.yassirCalculerParticipationArticlesKool('CMD-1', []);
  assert.equal(res3.matchedItemsCount, 0, 'sans règle, rien ne doit être rattaché');
  assert.equal(res3.unattributedTnd, 14, 'sans règle, tout est non attribué');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// Correctif 3 (décision utilisateur 2026-11-27, assouplissement Pack/BOGOF) :
// les libellés de règles sont des phrases, jamais égales au nom de l'article —
// en octobre, 0 TND rattaché, 100 % « non attribué ». Pour une règle Pack/BOGOF,
// l'article se rattache quand son nom normalisé est CONTENU dans le libellé.
test('Pack/BOGOF : un article se rattache quand son nom est contenu dans le libellé de la règle', () => {
  const w = boot();
  w.koolOrderItemsByOrderId = new Map([
    ['cmd-2', [
      { article: 'Makloub viande hachée', category: 'Sandwich', quantity: 1, unitPrice: 20, originalPrice: 20, discountPrice: 10 },
      { article: 'Pizza Margherita', category: 'Pizza', quantity: 1, unitPrice: 12, originalPrice: 12, discountPrice: 6 },
      { article: 'Tacos Poulet', category: 'Tacos', quantity: 1, unitPrice: 9, originalPrice: 9, discountPrice: 8 }
    ]]
  ]);
  const regles = [
    { restaurant: 'Resto Test', details: '1 Makloub viande hachée achetée 20 dt = 1 makloub offerte', tag: 'Pack', partPct: 10 },
    { restaurant: 'Resto Test', details: 'Offre BOGOF Pizza Margherita', tag: 'BOGOF', partPct: 10 },
    { restaurant: 'Resto Test', details: 'Pack Burger Classic : 2 achetés = 1 offert', tag: 'Pack', partPct: 10 }
  ];
  const res = w.yassirCalculerParticipationArticlesKool('CMD-2', regles);
  // Makloub : rattaché par le tag Pack + nom dans le libellé (remise 10, plateforme 10 % × 20 = 2, resto 8).
  // Pizza Margherita : rattachée par le libellé BOGOF (remise 6, plateforme 10 % × 12 = 1,2, resto 4,8).
  assert.equal(res.matchedItemsCount, 2, 'articles rattachés : ' + JSON.stringify(res.breakdown));
  assert.equal(res.costTnd, 12.8, 'part restaurant : ' + res.costTnd);
  assert.equal(res.discountTotalTnd, 16, 'remise rattachée : ' + res.discountTotalTnd);
  // Tacos Poulet : aucun libellé ne contient son nom → « non attribué », jamais rattaché.
  assert.equal(res.unattributedTnd, 1, 'montant non attribué : ' + res.unattributedTnd);
  assert.equal(res.unattributedCount, 1, 'articles non attribués : ' + res.unattributedCount);
  // Pas de repli sur la première règle : avec la seule règle « Pack Burger Classic »,
  // aucun des trois articles ne doit être rattaché.
  const res2 = w.yassirCalculerParticipationArticlesKool('CMD-2', [regles[2]]);
  assert.equal(res2.matchedItemsCount, 0, 'la règle Pack Burger a attrapé des articles par repli');
  assert.equal(res2.unattributedTnd, 17, 'tout doit être non attribué : ' + res2.unattributedTnd);
  assert.equal(res2.unattributedCount, 3, 'tous les articles doivent être non attribués');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Correctif 2026-11-28 : matching article ↔ règle BIDIRECTIONNEL ----
// Cas réel (feuille « Détails articles Kool », onglet Feuille 4, 28/11/2026) :
// le nom d'article du détail porte du texte en plus (« Box Crunchy = Extra »)
// alors que la règle Bogof dit « Box Crunchy » : la règle est CONTENUE dans
// l'article, pas l'inverse. Le matching unidirectionnel (règle contient
// article) ne matchait rien → « Par article » = 0, DISCOUNT ARTICLE = 0,
// Top des ventes = 0, Bogof absent du site malgré 52 règles chargées.
test('Bogof : un article détail plus long que la règle se rattache (bidirectionnel)', () => {
  const w = boot();
  w.koolOrderItemsByOrderId = new Map([
    ['jgaj-6099', [
      { article: 'Box Crunchy = Extra', category: 'Buy 1 get 1 free', restaurant: 'Chihia Chicken', quantity: 1, unitPrice: 24, originalPrice: 48, discountPrice: 24 },
      { article: 'Fries Crinkle', category: 'Frites', restaurant: 'Chihia Chicken', quantity: 1, unitPrice: 4.7, originalPrice: 4.7, discountPrice: 0 }
    ]],
    ['znaj-3684', [
      { article: 'Makloub Escalope', category: 'Buy 1 Get 1 Free', restaurant: 'Marsois', quantity: 1, unitPrice: 11, originalPrice: 22, discountPrice: 11 }
    ]]
  ]);
  const bogofRules = [
    { restaurant: 'Chihia Chicken', restaurantNorm: 'chihia chicken', article: 'Box Crunchy', articleNorm: 'box crunchy', participation2eme: 6 },
    { restaurant: 'Marsois', restaurantNorm: 'marsois', article: 'Makloub Escalope', articleNorm: 'makloub escalope', participation2eme: 5 }
  ];
  // JGAJ-6099 : « Box Crunchy = Extra » contient la règle « Box Crunchy ».
  // Remise 48 − 24 = 24 ; plateforme min(6, 24) = 6 ; restaurant 24 − 6 = 18.
  const res = w.yassirCalculerParticipationArticlesKool('JGAJ-6099', [], bogofRules);
  assert.equal(res.matchedItemsCount, 1, 'Box Crunchy doit être rattaché : ' + JSON.stringify(res.breakdown));
  assert.equal(res.costTnd, 18, 'part restaurant Box Crunchy : ' + res.costTnd);
  assert.equal(res.discountTotalTnd, 24, 'remise Box Crunchy : ' + res.discountTotalTnd);
  assert.equal(res.unattributedTnd, 0, 'rien de non attribué sur JGAJ-6099');
  // zNAj-3684 : nom exact (« Makloub Escalope ») — déjà couvert avant le correctif (témoin).
  // Remise 22 − 11 = 11 ; plateforme min(5, 11) = 5 ; restaurant 11 − 5 = 6.
  const res2 = w.yassirCalculerParticipationArticlesKool('zNAj-3684', [], bogofRules);
  assert.equal(res2.matchedItemsCount, 1, 'Makloub Escalope doit être rattaché : ' + JSON.stringify(res2.breakdown));
  assert.equal(res2.costTnd, 6, 'part restaurant Makloub : ' + res2.costTnd);
  assert.equal(res2.discountTotalTnd, 11, 'remise Makloub : ' + res2.discountTotalTnd);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Correctif 2026-11-28 (soir) : matching Bogof Chihia Chicken ----
// Cas réel (captures utilisateur, feuille « Détails articles Kool » Feuille 3
// + onglet « Bogof », 26/11/2026) : la règle dit « 1 box crunchy » (participation
// 2ème article = 3) quand le détail dit « Box Crunchy = Box crunchy offert »,
// et « poulet rôti acheté » (participation 3) quand le détail dit
// « Poulet rôti = Poulet rôti ». Ni l'une ni l'autre n'est une sous-chaîne de
// l'autre (préfixe « 1 », suffixe « = ... offert », mot « acheté ») → le
// matching bidirectionnel simple ne rattachait rien : Chihia Chicken (le plus
// gros vendeur Bogof, ~280 lignes) n'apparaissait qu'avec 27 offres / 8,40 TND
// et plateforme 0,00, le reste partait en « non attribuées ». Le repli nettoyé
// (sans quantité, sans suffixe « = ... », sans « acheté/offert » final) rattache
// les deux.
test('Bogof Chihia Chicken : « 1 box crunchy » et « poulet rôti acheté » se rattachent (repli nettoyé)', () => {
  const w = boot();
  w.koolOrderItemsByOrderId = new Map([
    ['ywg-7443', [
      { article: 'Box Crunchy = Box crunchy offert', category: 'Buy 1 get 1 free', restaurant: 'Chihia Chicken', quantity: 1, unitPrice: 24, originalPrice: 48, discountPrice: 24 },
      { article: 'Poulet rôti = Poulet rôti', category: 'Buy 1 get 1 free', restaurant: 'Chihia Chicken', quantity: 1, unitPrice: 22.9, originalPrice: 45.8, discountPrice: 22.9 }
    ]]
  ]);
  const bogofRules = [
    { restaurant: 'Chihia Chicken', restaurantNorm: 'chihia chicken', article: '1 box crunchy', articleNorm: '1 box crunchy', participation2eme: 3 },
    { restaurant: 'Chihia Chicken', restaurantNorm: 'chihia chicken', article: 'poulet rôti acheté', articleNorm: 'poulet roti achete', participation2eme: 3 }
  ];
  // Box Crunchy : remise 48 − 24 = 24 ; plateforme min(3, 24) = 3 ; restaurant 21.
  // Poulet rôti : remise 45,8 − 22,9 = 22,9 ; plateforme min(3, 22,9) = 3 ; restaurant 19,9.
  const res = w.yassirCalculerParticipationArticlesKool('yWg-7443', [], bogofRules);
  assert.equal(res.matchedItemsCount, 2, 'les 2 Bogof Chihia Chicken doivent être rattachés : ' + JSON.stringify(res.breakdown));
  assert.equal(res.discountTotalTnd, 46.9, 'remise totale Bogof Chihia : ' + res.discountTotalTnd);
  assert.equal(res.costTnd, 40.9, 'part restaurant Bogof Chihia : ' + res.costTnd);
  assert.equal(res.unattributedTnd, 0, 'rien de non attribué sur yWg-7443');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Correctif 2026-11-29 : libellés Bogof RÉELS de Chihia Chicken ----
// Le 29/11, l'utilisateur signale Chihia absent de la vue Bogof après le sync
// du nouveau fichier Détails. Les libellés RÉELS de l'onglet « Bogof » sont
// plus longs que ceux des tests précédents (« 1 box crunchy (10 pcs escalope
// de poulet ) 24dt = 1 box crunchy offert », « poulet rôti acheté = pôulet
// roti offerte ») : ce test verrouille que le matching les rattache bien aux
// noms d'articles détails observés — l'absence de Chihia ne vient pas du
// matching.
test('Bogof Chihia Chicken : libellés RÉELS de la feuille Bogof (29/11) se rattachent', () => {
  const w = boot();
  w.koolOrderItemsByOrderId = new Map([
    ['ywg-7443', [
      { article: 'Box Crunchy = Box crunchy offert', category: 'Buy 1 get 1 free', restaurant: 'Chihia Chicken', quantity: 1, unitPrice: 24, originalPrice: 48, discountPrice: 24 },
      { article: 'Poulet rôti = Poulet rôti', category: 'Buy 1 get 1 free', restaurant: 'Chihia Chicken', quantity: 1, unitPrice: 22.9, originalPrice: 45.8, discountPrice: 22.9 }
    ]]
  ]);
  const bogofRules = [
    { restaurant: 'Chihia Chicken', restaurantNorm: 'chihia chicken', article: '1  box crunchy (10 pcs escalope de poulet )  24dt = 1  box crunchy offert', articleNorm: '1 box crunchy (10 pcs escalope de poulet ) 24dt = 1 box crunchy offert', participation2eme: 3 },
    { restaurant: 'Chihia Chicken', restaurantNorm: 'chihia chicken', article: 'poulet rôti acheté = pôulet roti offerte', articleNorm: 'poulet roti achete = poulet roti offerte', participation2eme: 3 }
  ];
  const res = w.yassirCalculerParticipationArticlesKool('yWg-7443', [], bogofRules);
  assert.equal(res.matchedItemsCount, 2, 'les 2 Bogof Chihia doivent être rattachés : ' + JSON.stringify(res.breakdown));
  assert.equal(res.discountTotalTnd, 46.9, 'remise totale Bogof Chihia : ' + res.discountTotalTnd);
  assert.equal(res.costTnd, 40.9, 'part restaurant Bogof Chihia : ' + res.costTnd);
  assert.equal(res.unattributedTnd, 0, 'rien de non attribué sur yWg-7443');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Correctif 2026-11-29 : parseBogofRows avec les VRAIS en-têtes ----
// Les en-têtes réels de l'onglet « Bogof » diffèrent des fixtures
// (« Participation 2ème article DT », « 2éme Article Food Cost »,
// « C% Globale en TTC », « Responsable Account », « Prix article sur App
// DT ») : la lecture ne doit pas en dépendre.
test('Bogof : parseBogofRows lit les VRAIS en-têtes de l\'onglet Bogof (29/11)', () => {
  const w = boot();
  const rows = w.yassirParseBogofRows([
    ['Area', 'Restaurant', 'Responsable Account', 'C% Globale en TTC', 'C% Globale en HT', 'Article', 'Prix article sur App DT', '2éme Article Food Cost', 'Participation 2ème article DT', "Spécificité de l'offre", "Détails de l'offre", 'Start Date', 'End Date', 'Période ( Jrs )'],
    ['Sfax', 'Chihia Chicken', 'Ilyess', '23,8', '20,00%', 'poulet rôti acheté = pôulet roti offerte', '22,9', '12', '3', 'BOGOF', '1 poulet rôti acheté = 1 poulet rôti offert.', '12/11/2026', '30/11/2026', ''],
    ['Sfax', 'Chihia Chicken', 'Ilyess', '23,8', '20,00%', '1  box crunchy (10 pcs escalope de poulet )  24dt = 1  box crunchy offert', '24', '12', '3', 'BOGOF', '1  box crunchy (10 pcs escalope de poulet )  24dt = 1  box crunchy offert', '16/11/2026', '30/11/2026', ''],
    ['El Menzah', 'The hood menzah', 'Omar', '21,42', '18,00%', 'Pizza ronde (40 cm) pepperoni  acheté = Pizza ronde (40 cm) pepperoni Offerte', '25,8', '12', '6', 'BOGOF', 'Pizza ronde (40 cm) PEPPY = Pizza ronde (40 cm)PEPPY   6 DT', '01/11/2026', '15/11/2026', '']
  ]);
  assert.equal(rows.length, 3, '3 règles Bogof lues : ' + JSON.stringify(rows));
  assert.equal(rows[0].restaurant, 'Chihia Chicken');
  assert.equal(rows[0].participation2eme, 3, 'participation poulet rôti : ' + rows[0].participation2eme);
  assert.equal(rows[1].participation2eme, 3, 'participation box crunchy : ' + rows[1].participation2eme);
  assert.equal(rows[2].participation2eme, 6, 'participation The Hood : ' + rows[2].participation2eme);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// Passe 2 Pack/BOGOF : même bidirectionnalité pour les règles articles —
// le libellé de la règle (« Makloub Escalope ») est contenu dans le nom
// d'article du détail (« Makloub Escalope XL »).
test('Pack/BOGOF (passe 2) : un article détail plus long que le libellé de la règle se rattache', () => {
  const w = boot();
  w.koolOrderItemsByOrderId = new Map([
    ['cmd-3', [
      { article: 'Makloub Escalope XL', category: 'Sandwich', quantity: 1, unitPrice: 22, originalPrice: 22, discountPrice: 11 },
      { article: 'Tacos Poulet', category: 'Tacos', quantity: 1, unitPrice: 9, originalPrice: 9, discountPrice: 8 }
    ]]
  ]);
  const regles = [
    { restaurant: 'Resto Test', details: 'Makloub Escalope', tag: 'BOGOF', partPct: 10 }
  ];
  const res = w.yassirCalculerParticipationArticlesKool('CMD-3', regles);
  // Makloub Escalope XL : rattaché (remise 11, plateforme 10 % × 22 = 2,2, resto 8,8).
  assert.equal(res.matchedItemsCount, 1, 'articles rattachés : ' + JSON.stringify(res.breakdown));
  assert.equal(res.costTnd, 8.8, 'part restaurant : ' + res.costTnd);
  assert.equal(res.discountTotalTnd, 11, 'remise rattachée : ' + res.discountTotalTnd);
  // Tacos Poulet : aucun libellé ne le contient → « non attribué ».
  assert.equal(res.unattributedTnd, 1, 'montant non attribué : ' + res.unattributedTnd);
  assert.equal(res.unattributedCount, 1, 'articles non attribués : ' + res.unattributedCount);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Item 5b (audit 2026-11-27) : règles de secours lues depuis /api/bootstrap ----
test('Item 5b : règles de secours depuis la config KV (plus rien en dur) + bandeau d\u2019avertissement', async () => {
  const prevConfig = store.get('config');
  const reglesSecours = [{ area: 'Test', restaurant: 'resto secours', cPct: 100, tag: 'Discount', am: 'Test AM', partPct: 10, startDate: '2026-11-01', endDate: '2026-11-30', periode: 'Secours Test' }];
  try {
    const cfg = JSON.parse(prevConfig);
    cfg.defaultOffreRules = reglesSecours;
    store.set('config', JSON.stringify(cfg));
    const w = boot();
    // La feuille Offre Participation simulée est illisible : la synchro
    // échoue, les règles de secours du bootstrap restent utilisées.
    googleFailTabs.add('Offre Participation');
    await login(w, 'proprio', 'Proprio-Test-123');
    // Les règles de secours arrivent par le bootstrap, pas par le dépôt.
    const lues = w.yassirGetDefaultOffreParticipationRules();
    assert.equal(lues.length, 1, 'règles de secours non lues depuis le bootstrap');
    assert.equal(lues[0].restaurant, 'resto secours', 'règle de secours incorrecte');
    // Aucune règle en dur ne reste dans le code source ni dans le bundle construit.
    const etatSrc = readFileSync('src/js/04-state.js', 'utf8');
    assert.ok(!etatSrc.includes('route 66 menzah 6'), 'règle Black Friday encore en dur dans 04-state.js');
    assert.ok(!etatSrc.includes('tacos chaneb nabeul'), 'règle Black Friday encore en dur dans 04-state.js');
    assert.ok(!etatSrc.includes('DEFAULT_OFFRE_PARTICIPATION_RULES = ['), 'tableau de règles encore en dur dans 04-state.js');
    assert.ok(!bundle.includes('route 66 menzah 6'), 'règle Black Friday encore dans le bundle');
    // Le panneau Participation affiche l'avertissement « règles de secours ».
    w.yassirSetParticipationView('article');
    const fb = w.document.getElementById('partFallbackBanner');
    assert.ok(fb, 'bandeau règles de secours absent');
    assert.equal(fb.classList.contains('hidden'), false, 'bandeau règles de secours masqué alors que le repli est utilisé');
    assert.ok(fb.textContent.includes('EXPIRÉES'), 'le bandeau ne dit pas que les règles sont expirées : ' + fb.textContent);
    assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
  } finally {
    googleFailTabs.delete('Offre Participation');
    store.set('config', prevConfig);
  }
});

// ---- G3 suite (2026-11-27) : /api/bootstrap restreint pour les non-proprio ----
test('G3 bootstrap restreint : un AM ne reçoit ni les IDs des classeurs ni les règles de secours', async () => {
  const prevConfig = store.get('config');
  const reglesSecours = [{ area: 'Test', restaurant: 'resto secours', cPct: 100, tag: 'Discount', am: 'Test AM', partPct: 10, startDate: '2026-11-01', endDate: '2026-11-30', periode: 'Secours Test' }];
  try {
    const cfg = JSON.parse(prevConfig);
    cfg.defaultOffreRules = reglesSecours;
    store.set('config', JSON.stringify(cfg));
    const w = boot();
    await login(w, 'omar.beldi', 'Omar-Test-12345');
    // L'AM ne reçoit pas les règles de secours : le repli ne s'applique pas.
    assert.equal(w.yassirGetDefaultOffreParticipationRules().length, 0, 'un AM ne doit pas recevoir les règles de secours du bootstrap');
    // Le front fonctionne quand même : écran applicatif visible, pas d'erreur JS.
    assert.equal(w.document.getElementById('appWrapper').classList.contains('hidden'), false, 'application non affichée après connexion AM');
    assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
  } finally {
    store.set('config', prevConfig);
  }
});

// ---- Item 5c (audit 2026-11-27) : purgerNombre, le dernier séparateur est décimal ----
test('Item 5c : purgerNombre lit le dernier séparateur comme décimal', () => {
  const w = boot();
  const pn = w.yassirPurgerNombre;
  assert.equal(pn('1,234.50'), 1234.5, 'format US 1,234.50');
  assert.equal(pn('1.234,50'), 1234.5, 'format FR 1.234,50');
  assert.equal(pn('1 234,50'), 1234.5, 'format FR avec espace 1 234,50');
  assert.equal(pn('1 234 567,89'), 1234567.89, 'grands nombres avec espaces');
  assert.equal(pn('42'), 42, 'entier simple');
  assert.equal(pn('10.5'), 10.5, 'décimal simple point');
  assert.equal(pn('10,5'), 10.5, 'décimal simple virgule');
  assert.equal(pn('1,234'), 1.234, 'une seule virgule = décimale');
  assert.equal(pn(123), 123, 'nombre déjà numérique');
  assert.equal(pn(''), 0, 'chaîne vide');
  assert.equal(pn(null), 0, 'null');
  assert.equal(pn('abc'), 0, 'texte non numérique');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Item 10a : SUPPRIMÉ (G3 suite) — le téléchargement XLSX direct du
// classeur n'existe plus : le Worker lit les feuilles et sert les pages via
// /api/sheets/:source (cache KV 5 min côté serveur). Remplacé par les tests
// G3 (lecture paginée, garde manuelle, échec isolé, Budget) plus haut.

// ---- Item 10b/10c (audit 2026-11-27) : marque active seulement + statut par source ----
test('Item 10b/10c : à la connexion, seules les synchros de la marque active + statut par source', async () => {
  const w = boot();
  const calls = [];
  const stubOk = (name) => () => { calls.push(name); w.yassirNoterStatutSynchro(name, true); return Promise.resolve(); };
  const stubKo = (name) => () => { calls.push(name); w.yassirNoterStatutSynchro(name, false); return Promise.resolve(); };
  w.yassirSyncAllFromGoogleSheets = stubOk('Portefeuilles & Comm.');
  w.yassirSyncHistoricalSheets = stubOk('Octobre & Novembre');
  w.yassirSyncBudgetSheet = stubKo('Budget');
  w.yassirSyncRestoStatusSheet = stubOk('Statut Active/Inactive');
  w.yassirSyncOffreParticipationSheet = stubOk('Participation Offres');
  w.yassirSync2025Sheet = stubOk('Données 2025 (YoY)');
  w.yassirSyncKoolSheets = () => { calls.push('Kool'); return Promise.resolve(); };
  await login(w, 'proprio', 'Proprio-Test-123');
  await wait(1200);
  assert.deepEqual(calls, ['Portefeuilles & Comm.', 'Octobre & Novembre', 'Budget', 'Statut Active/Inactive', 'Participation Offres', 'Données 2025 (YoY)'], 'synchros lancées à la connexion (Yassir) : Kool ne doit pas tourner en mode Yassir');
  const lbl = w.document.getElementById('footerLastSyncLabel').textContent;
  assert.ok(lbl.includes('Sync partielle'), 'le pied de page annonce un succès alors que Budget est en échec : ' + lbl);
  assert.ok(lbl.includes('5/6 OK'), 'compteur OK incorrect : ' + lbl);
  assert.ok(lbl.includes('Budget'), 'la source en échec n’est pas nommée : ' + lbl);
  assert.ok(!lbl.includes('Données synchronisées à'), 'ancien message de succès inconditionnel toujours présent : ' + lbl);
  // Marque Kool : seules Kool + Budget sont lancées.
  w.yassirSyncKoolSheets = stubOk('Kool');
  w.yassirSyncBudgetSheet = stubOk('Budget');
  w.yassirSwitchBrand('kool');
  await wait(600);
  calls.length = 0;
  await w.yassirSyncConnexion();
  assert.deepEqual(calls, ['Kool', 'Budget'], 'synchros lancées à la connexion (Kool) : les 6 synchros Yassir ne doivent pas tourner en mode Kool');
  const lbl2 = w.document.getElementById('footerLastSyncLabel').textContent;
  assert.ok(lbl2.includes('Données synchronisées à'), 'succès complet non annoncé en Kool : ' + lbl2);
  assert.ok(lbl2.includes('2/2 sources OK'), 'compteur OK Kool incorrect : ' + lbl2);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Item 11a (audit 2026-11-27) : SheetJS + Chart.js chargés après la connexion ----
test('Item 11a : chargement différé — la connexion fonctionne même si les libs lourdes sont absentes', async () => {
  const w = boot();
  // Simule une page de connexion sans SheetJS ni Chart.js (chargement différé).
  delete w.XLSX;
  delete w.Chart;
  assert.equal(w.yassirChargerLibsLourdes && typeof w.yassirChargerLibsLourdes, 'function', 'chargeur différé absent');
  const pretes = await w.yassirLibsLourdesPretes();
  assert.equal(typeof pretes, 'boolean', 'le chargeur doit résoudre un booléen, jamais rejeter');
  // La connexion fonctionne quand même.
  await login(w, 'proprio', 'Proprio-Test-123');
  assert.equal(w.document.getElementById('appWrapper').classList.contains('hidden'), false, 'l’app ne s’ouvre pas sans les libs');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});


test('Garde anti-date (2026-11-27, bug CA/GMV) : purgerNombre rejette les dates complètes', () => {
  const w = boot();
  const pn = w.yassirPurgerNombre;
  // Les colonnes montant de Data Yassir contiennent des cellules date
  // (format « d.m ») : une date complète ne doit jamais être sommée comme
  // un montant (« 31.05.2026 » valait 3 105,20 ; « 2026-11-26 » valait 2 026 ;
  // CA semaine 48 à −76 618 611,24 TND).
  assert.equal(pn('31.05.2026'), 0, 'date jj.mm.aaaa');
  assert.equal(pn('31/05/2026'), 0, 'date jj/mm/aaaa');
  assert.equal(pn('2026-11-26'), 0, 'date ISO aaaa-mm-jj');
  assert.equal(pn('2026-11-26 / 00:36:36'), 0, 'horodatage');
  assert.equal(pn(new w.Date(2026, 4, 31)), 0, 'objet Date (ancien import XLSX cellDates:true)');
  // « 31.5 » (jour.mois sans année) reste ambigu : c'est aussi un montant.
  assert.equal(pn('31.5'), 31.5, 'jour.mois sans année : montant conservé');
  // Les montants normaux ne sont pas affectés.
  assert.equal(pn('1.234,50'), 1234.5, 'format FR intact');
  assert.equal(pn('1234.57'), 1234.57, 'décimal simple intact');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});


test('End Date lue (2026-11-27, simulation Participation) : une règle expire', () => {
  const w = boot();
  // Avant : le prédicat idxEnd contenait h.includes('au') et « restAUrant
  // name » (colonne 1) était pris pour End Date — endDate valait '' pour
  // TOUTES les règles, aucune n'expirait jamais (les Pack 01–15/11
  // s'appliquaient aussi après le 15/11).
  const rows = [
    ['Area', 'Restaurant Name', 'C %', 'TAG', 'Responsable Account', 'Répartition', 'Participation de C %', "Détails de l'offre", 'Start Date', 'End Date', 'Période', 'APP'],
    ['Tunis', 'Tacos Chaneb Bardo', '20', 'Pack', 'Aziza Souli', '', '0', 'Tacos poulet pané + Boisson + frite = 12,9 au lieu de 18,4', '01/11/2026', '15/11/2026', '', 'Yassir']
  ];
  const rules = w.yassirParseOffreParticipationRows(rows, 'Yassir');
  assert.equal(rules.length, 1);
  assert.equal(rules[0].startDate, '2026-11-01', 'Start Date lue');
  assert.equal(rules[0].endDate, '2026-11-15', 'End Date lue (pas le nom du restaurant)');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});


test('BOGOF classé offre article (2026-11-27, simulation Participation)', () => {
  const w = boot();
  const estCarte = w.yassirEstOffreTouteLaCarteKool;
  // « 1 pizza achetée = 1 offerte » est une offre article, pas « toute la
  // carte » : avant, le repli « true par défaut » la comptait en vue carte
  // et l'excluait de la vue article.
  assert.equal(estCarte({ tag: 'BOGOF', details: '1 pizza achetée = 1 offerte', periode: '' }), false, 'BOGOF = article');
  assert.equal(estCarte({ tag: 'Pack', details: 'Tacos + boisson', periode: '' }), false, 'Pack = article (déjà)');
  assert.equal(estCarte({ tag: 'Discount', details: '40% sur tt la carte', periode: '' }), true, 'Discount carte = carte');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Item 10a : SUPPRIMÉ (G3 suite) — le téléchargement XLSX direct du
// classeur n'existe plus : le Worker lit les feuilles et sert les pages via
// /api/sheets/:source (cache KV 5 min côté serveur). Remplacé par les tests
// G3 (lecture paginée, garde manuelle, échec isolé, Budget) plus haut.

// ---- Assistant IA (Gemini) dans le site ----
// Dates relatives à aujourd'hui (jamais figées) : mardi le plus récent,
// lundi de la semaine en cours, lundi de la semaine précédente.
const _asstDdmmyyyy = (d) => String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear();
const _asstIso = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const _asstPlusJours = (d, n) => { const c = new Date(d); c.setDate(c.getDate() + n); return c; };
const _asstSemaineCle = (d) => {
  const dt = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const annee = dt.getUTCFullYear();
  const debut = new Date(Date.UTC(annee, 0, 1));
  return annee + '-S' + String(Math.ceil((((dt - debut) / 86400000) + 1) / 7)).padStart(2, '0');
};
const _asstDates = () => {
  const auj = new Date();
  const mardi = _asstPlusJours(auj, -((auj.getDay() + 5) % 7));
  const lundiSem = _asstPlusJours(auj, -((auj.getDay() + 6) % 7));
  const lundiPrec = _asstPlusJours(lundiSem, -7);
  return { auj, mardi, lundiSem, lundiPrec };
};

test('Assistant IA : contexte — Babke mardi (jour) et Oishi semaine vs semaine dernière', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  const { mardi, lundiSem, lundiPrec } = _asstDates();
  const makeXlsxFile = (aoa, sheetName, fileName) => {
    const wb = w.XLSX.utils.book_new();
    w.XLSX.utils.book_append_sheet(wb, w.XLSX.utils.aoa_to_sheet(aoa), sheetName);
    const buf = w.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    return new w.File([buf], fileName, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  };
  // Babke : 3 commandes mardi (100 + 50 + 30), 1 lundi ; Oishi : 5 cette
  // semaine (lundi), 2 la semaine dernière (lundi) ; un resto témoin mardi.
  const dataAoa = [TARGET_HEADERS_TEST.slice(),
    yassirRow(_asstDdmmyyyy(mardi), 'YAF-9001', 'Babke Kebab Sousse', 100, 0, '', ''),
    yassirRow(_asstDdmmyyyy(mardi), 'YAF-9002', 'Babke Kebab Sousse', 50, 0, '', ''),
    yassirRow(_asstDdmmyyyy(mardi), 'YAF-9003', 'Babke Kebab Sousse', 30, 0, '', ''),
    yassirRow(_asstDdmmyyyy(lundiSem), 'YAF-9004', 'Babke Kebab Sousse', 40, 0, '', ''),
    yassirRow(_asstDdmmyyyy(lundiSem), 'YAF-9011', 'Oishi', 20, 0, '', ''),
    yassirRow(_asstDdmmyyyy(lundiSem), 'YAF-9012', 'Oishi', 20, 0, '', ''),
    yassirRow(_asstDdmmyyyy(lundiSem), 'YAF-9013', 'Oishi', 20, 0, '', ''),
    yassirRow(_asstDdmmyyyy(lundiSem), 'YAF-9014', 'Oishi', 20, 0, '', ''),
    yassirRow(_asstDdmmyyyy(lundiSem), 'YAF-9015', 'Oishi', 20, 0, '', ''),
    yassirRow(_asstDdmmyyyy(lundiPrec), 'YAF-9021', 'Oishi', 20, 0, '', ''),
    yassirRow(_asstDdmmyyyy(lundiPrec), 'YAF-9022', 'Oishi', 20, 0, '', ''),
    yassirRow(_asstDdmmyyyy(mardi), 'YAF-9031', 'Resto Temoin', 10, 0, '', '')
  ];
  w.yassirOnMainFileChange({ target: { files: [makeXlsxFile(dataAoa, 'Data exp', 'data-exp.xlsx')], value: 'x' } });
  await wait(1200);

  // Question 1 (cas de test utilisateur) : Babke mardi.
  const ctxBabke = w.yassirConstruireContexteAssistant('restaurant Babke, 9adech amal men commande nhar ethleth ?', Date.now());
  assert.ok(ctxBabke.includes('Babke'), 'Babke absent du contexte');
  assert.ok(ctxBabke.includes(_asstIso(mardi) + ' (mardi) : 3 reçues, 3 livrées, CA 180.00 TND'), 'ligne mardi de Babke inattendue : ' + ctxBabke);
  // Le resto témoin n'est pas détaillé quand on demande Babke (il peut
  // apparaître au TOP 10, jamais dans « RESTAURANTS DEMANDÉS »).
  const apresDemandes = ctxBabke.split('RESTAURANTS DEMANDÉS :')[1] || '';
  assert.ok(!apresDemandes.includes('Resto Temoin'), 'le resto témoin ne doit pas être détaillé pour Babke');
  // Contexte borné (jamais de lignes brutes).
  assert.ok(ctxBabke.length < 12000, 'contexte trop grand : ' + ctxBabke.length);

  // Question 2 (cas de test utilisateur) : Oishi, cette semaine vs la dernière.
  const ctxOishi = w.yassirConstruireContexteAssistant('restaurant Oishi, 9adech amal e jem3a hethi par rapport e jem3a elli fetet ?', Date.now());
  const semCour = _asstSemaineCle(lundiSem);
  const semPrec = _asstSemaineCle(lundiPrec);
  assert.ok(ctxOishi.includes('Oishi'), 'Oishi absent du contexte');
  assert.ok(ctxOishi.includes(semCour + ' : 5 reçues, 5 livrées, CA 100.00 TND'), 'semaine en cours d\'Oishi inattendue : ' + ctxOishi);
  assert.ok(ctxOishi.includes(semPrec + ' : 2 reçues, 2 livrées, CA 40.00 TND'), 'semaine précédente d\'Oishi inattendue : ' + ctxOishi);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Assistant IA : panneau — bouton après connexion, envoi, réponse insérée en texte (XSS impossible)', async () => {
  const w = boot();
  // Avant connexion : bouton caché.
  assert.equal(w.document.getElementById('btnAssistantIA').classList.contains('hidden'), true);
  await login(w, 'proprio', 'Proprio-Test-123');
  // Après connexion : bouton visible.
  const btn = w.document.getElementById('btnAssistantIA');
  assert.equal(btn.classList.contains('hidden'), false, 'bouton assistant caché après connexion');
  // Micro absent sous jsdom (pas de SpeechRecognition) : bouton micro caché à l'ouverture.
  btn.click();
  await wait(200);
  const panel = w.document.getElementById('assistantIAPanel');
  assert.equal(panel.classList.contains('hidden'), false, 'panneau non ouvert');
  assert.ok(w.document.getElementById('assistantIABrand').textContent.includes('Yassir'), 'marque active absente de l\'en-tête');
  assert.equal(w.document.getElementById('assistantIAMic').classList.contains('hidden'), true, 'micro visible sans SpeechRecognition');

  // Gemini simulé : la réponse contient une balise piégée.
  // Clé Gemini de test : sans elle, le Worker répond 503 (comportement
  // voulu en production). La vraie clé n'est jamais écrite ici.
  // On utilise l'env du fichier (ligne 111), celui que le harnais passe
  // à handle() — worker/src/index.js n'exporte pas `env`.
  env.GEMINI_API_KEY = 'CLE_TEST_SIMULEE';
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'Babke a fait 3 commandes mardi. <img src=x onerror=alert(1)>' }] } }] }) };
    }
    return prevFetch(url, opts);
  };
  try {
    w.document.getElementById('assistantIAInput').value = 'Babke, combien de commandes mardi ?';
    w.document.getElementById('assistantIAEnvoyer').click();
    await wait(800);
    const zone = w.document.getElementById('assistantIAMessages');
    assert.ok(zone.textContent.includes('Babke a fait 3 commandes mardi.'), 'réponse absente : ' + zone.textContent);
    // La balise piégée est du TEXTE, jamais un élément : aucune img créée, aucune erreur.
    assert.equal(zone.querySelectorAll('img').length, 0, 'la réponse Gemini a créé un élément img (XSS)');
    assert.ok(zone.textContent.includes('<img src=x onerror=alert(1)>'), 'la réponse doit rester du texte littéral');
    assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
  } finally {
    globalThis.fetch = prevFetch;
    delete env.GEMINI_API_KEY;
  }
});

// ---- Correctif 2026-11-28 : Sync Kool qui EFFACE la Data (« Kool OK (0 cmd) ») ----
// Cas réel : hard reload → auto-sync + clic manuel = 2 synchros en parallèle →
// quota Google dépassé (429) → la source Data échoue et renvoie []. La synchro
// affichait alors « Kool OK (0 cmd) » (addedDataCount = 0 mais commissions /
// portefeuilles > 0) et comptait cela comme un succès, alors que l'utilisateur
// n'avait plus aucune donnée. Le correctif : (a) on ne retire les anciennes
// lignes Data que si les nouvelles sont non vides ; (b) un drapeau global
// empêche 2 synchros en parallèle ; (c) un sync vide n'est plus marqué
// « récent ». Ce test prouve (a) : une Data en échec ne vide pas le cache.
test('Sync Kool : une Data en échec ne vide pas le cache existant (pas de « Kool OK (0 cmd) »)', async () => {
  const w = bootKool({ data: koolCsvDataPart, comm: koolCsvCommDeck, port: koolCsvPortDeck });
  await login(w, 'proprio', 'Proprio-Test-123');
  // 1re synchro : le cache se remplit (7 commandes Data).
  await w.yassirSyncKoolSheets(true);
  const label = w.document.getElementById('labelSyncKoolSheets');
  assert.equal(label.textContent, 'Kool OK (7 cmd)', 'libellé après 1re synchro : ' + label.textContent);
  // 2e synchro : la Data échoue (onglet « Data » illisible, comme un quota/403),
  // les autres sources répondent. On vérifie que la 2e synchro a bien tenté
  // de lire la Data (pas bloquée par la garde anti-parallèle).
  const callsBefore = w.__sheetApiCalls.length;
  googleFailTabs.add('Data');
  try {
    await w.yassirSyncKoolSheets(true);
  } finally {
    googleFailTabs.delete('Data');
  }
  const newCalls = w.__sheetApiCalls.slice(callsBefore);
  assert.ok(newCalls.some(function (u) { return u.includes('/api/sheets/data-kool'); }), 'la 2e synchro n\'a pas tenté de lire la Data (garde anti-parallèle bloquante ?)');
  // Le cache est préservé : le libellé montre toujours le TOTAL (7), pas 0.
  assert.equal(label.textContent, 'Kool OK (7 cmd)', 'le cache Data a été vidé par la synchro en échec : ' + label.textContent);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// Garde-fou Bogof 2026-12-01 : le 01/12, l'onglet « Bogof » de la feuille ne
// contenait plus que 33 règles (toutes Aziza) contre 99 en cache — une Sync
// Kool aurait écrasé les bonnes règles par le jeu réduit et fait tomber la
// vue Bogof à ~11 restaurants. Le garde-fou garde le cache quand le jeu
// frais est plus petit, et avertit. Ce test prouve que le cache survit.
test('Garde-fou Bogof : une synchro Kool ne doit pas écraser les règles en cache par un jeu réduit de la feuille (correctif 2026-12-01)', async () => {
  const w = bootKool({ data: koolCsvDataBogof, items: koolCsvItemsBogof, offre: koolCsvOffreBogof, bogof: koolCsvBogof });
  await login(w, 'proprio', 'Proprio-Test-123');
  // 1re synchro : 3 règles Bogof en cache.
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  assert.equal(w.yassirGetBogofRules().length, 3, 'règles Bogof initiales : 3');
  // 2e synchro : la feuille ne contient plus qu'1 règle (cas réel 01/12).
  const koolCsvBogofReduit = toCsv([
    ['Area', 'Restaurant', 'Responsable AM', 'C%', 'C% Globale', 'Article', 'Prix article', '2ème Article (prix)', 'Participation 2ème article', 'Spécificité', "Détails de l'offre", 'Start Date', 'End Date', 'Période'],
    ['Tunis', 'Resto Alpha', 'Omar Beldi', '20', '', 'Pizza Polo', '25', '12', '6', '', 'Buy 1 Get 1 Free', '', '', '']
  ]);
  setGoogleMockData({ data: koolCsvDataBogof, items: koolCsvItemsBogof, offre: koolCsvOffreBogof, bogof: koolCsvBogofReduit });
  await w.yassirSyncKoolSheets(true);
  await wait(600);
  // Le garde-fou garde les 3 règles en cache (pas d'écrasement par le jeu réduit).
  assert.equal(w.yassirGetBogofRules().length, 3, 'règles Bogof écrasées par le jeu réduit : ' + JSON.stringify(w.yassirGetBogofRules().map(function (r) { return r.article; })));
  // Les 3 règles d'origine sont bien là (pas seulement 3 règles quelconques).
  assert.ok(w.yassirGetBogofRules().some(function (r) { return r.article === 'Sandwich A76'; }), 'règle Sandwich A76 perdue');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Calculateur participation (2026-12-05) : top 10 best sellers par
// restaurant, prix propre sans offre, participation max plateforme =
// commission gagnée (base nette, comme le CA du moteur), boutons % preset.
// Fonctions pures exposées sur window (même motif que yassirParsePercentNumber).
test('Calculateur : parsing Food Item ([Article{quantité}], multiples, malformés)', () => {
  const w = boot();
  const parse = w.yassirCalcParseFoodItem;
  assert.ok(typeof parse === 'function', 'yassirCalcParseFoodItem non exposé');
  const j = (x) => JSON.parse(JSON.stringify(x));
  assert.deepEqual(j(parse('[Tacos Twister{1}]')), [{ name: 'Tacos Twister', qty: 1 }]);
  assert.deepEqual(
    j(parse('[Makloub Crevettes{1}],[Eau minérale 1L{1}],[Coca Zero{2}]')),
    [{ name: 'Makloub Crevettes', qty: 1 }, { name: 'Eau minérale 1L', qty: 1 }, { name: 'Coca Zero', qty: 2 }]
  );
  // Virgule DANS le nom (entre crochets) : ne doit pas découper l'article.
  assert.deepEqual(j(parse('[Pizza, grande{1}],[Coca{1}]')), [{ name: 'Pizza, grande', qty: 1 }, { name: 'Coca', qty: 1 }]);
  // Doublons fusionnés.
  assert.deepEqual(j(parse('[Pizza{1}],[Pizza{2}]')), [{ name: 'Pizza', qty: 3 }]);
  // Malformés : jamais d'erreur, résultat vide ou repli raisonnable.
  assert.deepEqual(j(parse('')), []);
  assert.deepEqual(j(parse(null)), []);
  assert.deepEqual(j(parse('n/a')), []);
  assert.deepEqual(j(parse('[Pizza{0}]')), [], 'quantité 0 ignorée');
  assert.deepEqual(j(parse('[Pizza]')), [{ name: 'Pizza', qty: 1 }], 'crochets sans quantité = 1');
  assert.deepEqual(j(parse('2 x Burger, Frites (3)')), [{ name: 'Burger', qty: 2 }, { name: 'Frites', qty: 3 }], 'format repli');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Calculateur : prix propre (mode, sinon médiane, inconnu = null)', () => {
  const w = boot();
  const prix = w.yassirCalcPrixPropre;
  assert.ok(typeof prix === 'function', 'yassirCalcPrixPropre non exposé');
  assert.equal(prix([10, 10, 12, 10, 15]), 10, 'mode');
  assert.equal(prix([10, 12, 14]), 12, 'médiane (toutes distinctes)');
  assert.equal(prix([10, 12]), 11, 'médiane paire');
  assert.equal(prix([8.5]), 8.5, 'une seule observation');
  assert.equal(prix([]), null, 'aucune observation = null (jamais 0)');
  assert.equal(prix(null), null);
  assert.equal(prix([0, -5, 99999, 20, 20]), 20, 'valeurs corrompues filtrées');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Calculateur : participation NETTE + food cost + Bogof food cost (plafonds, manquants = null)', () => {
  const w = boot();
  const calc = w.yassirCalcParticipation;
  const foodCost = w.yassirCalcFoodCost;
  assert.ok(typeof calc === 'function', 'yassirCalcParticipation non exposé');
  assert.ok(typeof foodCost === 'function', 'yassirCalcFoodCost non exposé');
  // Food cost : défaut 40 % du prix propre, ajustable, prix inconnu = null.
  assert.equal(foodCost(20), 8, 'food cost défaut 40 %');
  assert.equal(foodCost(20, 35), 7, 'food cost ajustable 35 %');
  assert.equal(foodCost(20, 0), 0, 'food cost 0 %');
  assert.equal(foodCost(null, 40), null, 'food cost prix inconnu = null');
  assert.equal(foodCost(20, 'abc'), 8, 'food cost invalide = défaut 40 %');

  // Prix 20, commission réelle 20 %, remise -30 % : prix net 14,
  // remise 6, commission 20 % x 14 = 2,80. Participation NETTE : max
  // proposé = taux commission (20 %), participation 20 % x 14 = 2,80,
  // restaurant 3,20, reçoit le prix net 14, plateforme net 0.
  const c = calc(20, 20, 30);
  assert.equal(c.prixNet, 14, 'prix net après remise');
  assert.equal(c.montantRemise, 6);
  assert.equal(c.commission, 2.8, 'commission sur prix net après remise');
  assert.equal(c.foodCostPct, 40, 'food cost % défaut');
  assert.equal(c.foodCost, 8, 'food cost 40 % x 20');
  assert.equal(c.participationMaxPct, 20, 'max proposé % = taux commission réel');
  assert.equal(c.participationPct, 20, 'choix = max par défaut');
  assert.equal(c.partPlateforme, 2.8, 'participation max = commission (base nette)');
  assert.equal(c.partRestaurant, 3.2);
  assert.equal(c.partRestaurantPct, 22.86, 'part restaurant % du prix net');
  assert.equal(c.restoRecoit, 14, 'restaurant reçoit le prix net au max');
  assert.equal(c.plateformeNet, 0, 'plateforme ne perd pas au max');
  // Bogof food cost : commission sur prix plein 4, food cost 8,
  // max proposé 4/8 = 50 %, participation 4, restaurant 4 (reste du
  // food cost), reçoit 20, net 0.
  assert.equal(c.bogof.commission, 4, 'Bogof commission prix plein');
  assert.equal(c.bogof.foodCost, 8, 'Bogof food cost 2ème article');
  assert.equal(c.bogof.participationMaxPct, 50, 'Bogof max % = commission / food cost');
  assert.equal(c.bogof.participationPct, 50, 'Bogof choix = max par défaut');
  assert.equal(c.bogof.partPlateforme, 4, 'Bogof participation max');
  assert.equal(c.bogof.partRestaurant, 4, 'Bogof part restaurant = food cost - participation');
  assert.equal(c.bogof.partRestaurantPct, 50, 'Bogof part restaurant % du food cost');
  assert.equal(c.bogof.restoRecoit, 20, 'Bogof restaurant reçoit');
  assert.equal(c.bogof.plateformeNet, 0, 'Bogof net plateforme au max');

  // Exemple proprio papadam : prix 11,60, remise -20 %, net 9,28,
  // commission 21,99 %, participation choisie 10 % (base NETTE) :
  // participation 0,93, restaurant reçoit 9,28 x (1 - 21,99 % + 10 %)
  // = 8,1664 (affiché 8,17), net plateforme 1,11, part restaurant 1,39.
  const papadam = calc(11.60, 21.99, 20, 10);
  assert.equal(papadam.prixNet, 9.28, 'papadam prix net');
  assert.equal(papadam.montantRemise, 2.32, 'papadam remise');
  assert.equal(papadam.commission, 2.04, 'papadam commission');
  assert.equal(papadam.participationMaxPct, 21.99, 'papadam max proposé = commission réelle');
  assert.equal(papadam.participationPct, 10, 'papadam participation choisie');
  assert.equal(papadam.partPlateforme, 0.93, 'papadam participation 10 % du NET');
  assert.equal(papadam.partRestaurant, 1.39, 'papadam part restaurant');
  assert.equal(papadam.restoRecoit, 8.17, 'papadam restaurant reçoit 8,1664 arrondi');
  assert.equal(papadam.plateformeNet, 1.11, 'papadam net plateforme');
  assert.equal(papadam.foodCost, 4.64, 'papadam food cost 40 %');
  // Bogof papadam : commission 2,55, food cost 4,64, max 54,98 %,
  // choix 10 % -> participation 0,46, restaurant 4,18, net 2,09,
  // reçoit 9,51.
  assert.equal(papadam.bogof.commission, 2.55, 'papadam Bogof commission');
  assert.equal(papadam.bogof.participationMaxPct, 54.98, 'papadam Bogof max %');
  assert.equal(papadam.bogof.partPlateforme, 0.46, 'papadam Bogof participation 10 % du food cost');
  assert.equal(papadam.bogof.partRestaurant, 4.18, 'papadam Bogof part restaurant');
  assert.equal(papadam.bogof.plateformeNet, 2.09, 'papadam Bogof net plateforme');
  assert.equal(papadam.bogof.restoRecoit, 9.51, 'papadam Bogof restaurant reçoit');

  // Route 66 : prix 13, taux 23,8 %, remise -30 %, net 9,10.
  // Max proposé 23,80 % (base nette), participation 2,17, net 0.
  const r66 = calc(13, 23.8, 30);
  assert.equal(r66.prixNet, 9.1, 'Route 66 prix net');
  assert.equal(r66.participationMaxPct, 23.8, 'Route 66 max proposé % = commission réelle');
  assert.equal(r66.partPlateforme, 2.17, 'Route 66 participation max TND');
  assert.equal(r66.restoRecoit, 9.1, 'Route 66 reçoit prix net au max');
  assert.equal(r66.plateformeNet, 0, 'Route 66 net 0 au max');
  assert.equal(r66.foodCost, 5.2, 'Route 66 food cost 40 %');
  assert.equal(r66.bogof.participationMaxPct, 59.5, 'Route 66 Bogof max % = 23,8 / 40');
  assert.equal(r66.bogof.partPlateforme, 3.09, 'Route 66 Bogof participation max');
  assert.equal(r66.bogof.partRestaurant, 2.11, 'Route 66 Bogof part restaurant food cost');
  assert.equal(r66.bogof.restoRecoit, 13, 'Route 66 Bogof reçoit prix plein au max');
  // Manuel 15 % (base nette) : participation 1,37, restaurant 2,53,
  // reçoit 8,30, net +0,80 ; Bogof 15 % du food cost = 0,78.
  const m15 = calc(13, 23.8, 30, 15);
  assert.equal(m15.participationPct, 15, 'choix manuel 15 %');
  assert.equal(m15.partPlateforme, 1.37, 'manuel 15 % du net plateforme TND');
  assert.equal(m15.partRestaurant, 2.53, 'manuel 15 % restaurant TND');
  assert.equal(m15.restoRecoit, 8.3, 'manuel 15 % restaurant reçoit');
  assert.equal(m15.plateformeNet, 0.8, 'manuel 15 % net plateforme');
  assert.equal(m15.bogof.participationPct, 15, 'Bogof choix manuel %');
  assert.equal(m15.bogof.partPlateforme, 0.78, 'Bogof manuel 15 % du food cost');
  assert.equal(m15.bogof.partRestaurant, 4.42, 'Bogof manuel 15 % restaurant');
  assert.equal(m15.bogof.plateformeNet, 2.31, 'Bogof manuel 15 % net');
  assert.equal(m15.bogof.restoRecoit, 10.69, 'Bogof manuel 15 % reçoit');
  // Manuel 10 % : participation 0,91, restaurant 2,99, net +1,26.
  const m10 = calc(13, 23.8, 30, 10);
  assert.equal(m10.partPlateforme, 0.91, 'manuel 10 % du net plateforme');
  assert.equal(m10.partRestaurant, 2.99, 'manuel 10 % restaurant');
  assert.equal(m10.restoRecoit, 7.84, 'manuel 10 % reçoit');
  assert.equal(m10.plateformeNet, 1.26, 'manuel 10 % net');
  // Au-delà du max (30 % > 23,8 %) : autorisé, net négatif honnête.
  const m30 = calc(13, 23.8, 30, 30);
  assert.equal(m30.partPlateforme, 2.73, 'manuel 30 % du net plateforme');
  assert.equal(m30.plateformeNet, -0.56, 'net négatif si choix > max');
  // Plafond remise : manuel 50 % du net 9,10 = 4,55 > remise 3,90,
  // effectif plafonné à 42,86 % (3,90 / 9,10), restaurant 0.
  const mCap = calc(13, 23.8, 30, 50);
  assert.equal(mCap.participationDemandeePct, 50, 'demande conservée');
  assert.equal(mCap.participationPct, 42.86, 'effectif plafonné au montant remise');
  assert.equal(mCap.partPlateforme, 3.9, 'plateforme finance toute la remise');
  assert.equal(mCap.partRestaurant, 0, 'part restaurant jamais négative');
  assert.equal(mCap.plateformeNet, -1.73, 'net plafond remise');
  // Plafond max proposé : taux 30 %, remise -10 %, net 18,
  // commission 5,40 > remise 2 : participation plafonnée à 2,
  // % effectif 11,11 %, net positif 3,40.
  const cap = calc(20, 30, 10);
  assert.equal(cap.participationMaxPct, 30, 'max proposé = commission réelle même si > plafond remise');
  assert.equal(cap.participationPct, 11.11, 'choix effectif plafonné remise / net');
  assert.equal(cap.partPlateforme, 2, 'participation plafonnée à la remise');
  assert.equal(cap.partRestaurant, 0);
  assert.equal(cap.plateformeNet, 3.4);
  assert.equal(cap.restoRecoit, 14.6, 'reçoit net - commission + participation plafonnée');
  // Food cost ajustable : 30 % -> food cost 3,90, Bogof max 79,23 %,
  // manuel 15 % du food cost = 0,59.
  const fc30 = calc(13, 23.8, 30, 15, 30);
  assert.equal(fc30.foodCostPct, 30, 'food cost % ajusté');
  assert.equal(fc30.foodCost, 3.9, 'food cost 30 % x 13');
  assert.equal(fc30.bogof.participationMaxPct, 79.33, 'Bogof max % food cost 30 % = 23,8 / 30');
  assert.equal(fc30.bogof.partPlateforme, 0.59, 'Bogof manuel 15 % food cost 30 %');
  assert.equal(fc30.bogof.partRestaurant, 3.31, 'Bogof restaurant food cost 30 %');
  // Plafond Bogof : manuel 100 % = tout le food cost, restaurant 0.
  const bogofCap = calc(13, 23.8, 30, 100);
  assert.equal(bogofCap.bogof.participationPct, 100, 'Bogof choix 100 %');
  assert.equal(bogofCap.bogof.partPlateforme, 5.2, 'Bogof plafonné au food cost');
  assert.equal(bogofCap.bogof.partRestaurant, 0, 'Bogof restaurant 0 au plafond');
  assert.equal(bogofCap.bogof.plateformeNet, -2.11, 'Bogof net plafond food cost');
  // Food cost 0 % : max Bogof indéfini (null), participation nulle.
  const fc0 = calc(13, 23.8, 30, 15, 0);
  assert.equal(fc0.foodCost, 0, 'food cost 0');
  assert.equal(fc0.bogof.participationMaxPct, null, 'Bogof max indéfini si food cost 0');
  assert.equal(fc0.bogof.partPlateforme, 0, 'Bogof participation nulle si food cost 0');
  assert.equal(fc0.bogof.plateformeNet, 3.09, 'Bogof net = commission si food cost 0');
  // Données manquantes : rien n'est calculé (null, jamais 0), le
  // manuel ne ressuscite jamais une ligne ; reset (null) = max.
  assert.equal(calc(null, 20, 30), null, 'prix inconnu');
  assert.equal(calc(20, null, 30), null, 'commission inconnue');
  assert.equal(calc(0, 20, 30), null, 'prix 0 = inconnu');
  assert.equal(calc(null, 23.8, 30, 15), null, 'prix inconnu + manuel = null');
  assert.equal(calc(13, null, 30, 15), null, 'commission inconnue + manuel = null');
  assert.equal(calc(13, 23.8, 30, null).partPlateforme, 2.17, 'reset = max proposé');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Calculateur : commission dérivée des commandes + priorité des sources', () => {
  const w = boot();
  const tauxDerive = w.yassirCalcTauxDerive;
  const resoudre = w.yassirCalcResoudreTauxCommission;
  const agreger = w.yassirCalcAgregerYassir;
  assert.ok(typeof tauxDerive === 'function' && typeof resoudre === 'function', 'fonctions commission non exposées');
  // Taux effectif = somme CA / somme CA restaurant.
  assert.equal(tauxDerive(200, 1000), 20, 'taux dérivé 20 %');
  assert.equal(tauxDerive(238, 1000), 23.8, 'taux dérivé 23,8 %');
  assert.equal(tauxDerive(0, 1000), null, 'CA total 0 = inconnu (pas un faux 0 %)');
  assert.equal(tauxDerive(100, 0), null, 'base 0 = inconnu');
  assert.equal(tauxDerive(-5, 1000), null, 'CA négatif = inconnu');
  assert.equal(tauxDerive(800, 1000), 60, 'plafond de vraisemblance 60 %');
  // Priorité : feuille > dérivé (Yassir) > Market 5 % > inconnu.
  assert.deepEqual(JSON.parse(JSON.stringify(resoudre({ tauxFeuille: 18, tauxDerive: 25, toutesMarket: false, isKool: false }))), { taux: 18, source: 'feuille' }, 'feuille prioritaire');
  assert.deepEqual(JSON.parse(JSON.stringify(resoudre({ tauxFeuille: null, tauxDerive: 25, toutesMarket: false, isKool: false }))), { taux: 25, source: 'derive' }, 'dérivé si pas de feuille');
  assert.deepEqual(JSON.parse(JSON.stringify(resoudre({ tauxFeuille: null, tauxDerive: null, toutesMarket: true, isKool: false }))), { taux: 5, source: 'market' }, 'Market 5 % en dernier recours');
  assert.deepEqual(JSON.parse(JSON.stringify(resoudre({ tauxFeuille: null, tauxDerive: null, toutesMarket: false, isKool: false }))), { taux: null, source: null }, 'inconnu');
  // Kool : pas de dérivation (commandes sans montant commission).
  assert.deepEqual(JSON.parse(JSON.stringify(resoudre({ tauxFeuille: null, tauxDerive: 25, toutesMarket: false, isKool: true }))), { taux: null, source: null }, 'Kool sans feuille = inconnu');
  assert.deepEqual(JSON.parse(JSON.stringify(resoudre({ tauxFeuille: 27.37, tauxDerive: null, toutesMarket: false, isKool: true }))), { taux: 27.37, source: 'feuille' }, 'Kool feuille');
  // Agrégation des sommes CA / CA restaurant (livrées, base > 0, CA >= 0).
  const cmd = (resto, livree, ca, caResto) => ({ resto, am: 'Omar Beldi', area: 'Tunis', livree, foodItem: '[Pizza{1}]', itemTotal: 20, market: false, ca, caResto });
  const restos = agreger([
    cmd('Resto Dérivé', true, 5, 20),
    cmd('Resto Dérivé', true, 5, 20),
    cmd('Resto Dérivé', false, 100, 100),
    cmd('Resto Dérivé', true, -3, 20),
    cmd('Resto Dérivé', true, 5, 0),
    cmd('Resto Dérivé', true, 20, 20),
    cmd('Resto Zéro CA', true, 0, 20)
  ]);
  const derive = restos.find((r) => r.nom === 'Resto Dérivé');
  assert.ok(derive, 'Resto Dérivé absent');
  assert.equal(derive.sommeCA, 10, 'somme CA (annulée/anomalies exclues)');
  assert.equal(derive.sommeCaResto, 40, 'somme CA restaurant');
  assert.equal(derive.nbCommandesCommission, 2, 'commandes retenues pour le taux');
  assert.equal(tauxDerive(derive.sommeCA, derive.sommeCaResto), 25, 'taux dérivé agrégé 25 %');
  const zeroCa = restos.find((r) => r.nom === 'Resto Zéro CA');
  assert.equal(tauxDerive(zeroCa.sommeCA, zeroCa.sommeCaResto), null, 'CA 0 = taux inconnu');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Calculateur : agrégation Yassir + top 10 (quantités livrées, prix commandes article unique)', () => {
  const w = boot();
  const agreger = w.yassirCalcAgregerYassir;
  const top10 = w.yassirCalcTop10;
  assert.ok(typeof agreger === 'function' && typeof top10 === 'function', 'fonctions calculateur non exposées');
  const cmd = (resto, livree, foodItem, itemTotal) => ({ resto, am: 'Omar Beldi', area: 'Tunis', livree, foodItem, itemTotal, market: false });
  const restos = agreger([
    cmd('Resto Calc', true, '[Pizza{2}]', 40),
    cmd('Resto Calc', true, '[Pizza{1}]', 20),
    cmd('Resto Calc', true, '[Pizza{1}],[Coca{1}]', 25),
    cmd('Resto Calc', true, '[Coca{3}]', 9),
    cmd('Resto Calc', true, '[Tacos{1}]', 15),
    cmd('Resto Calc', true, '[Burger{1}]', 18),
    cmd('Resto Calc', true, '[Sandwich{1}]', 12),
    cmd('Resto Calc', true, '[Salade{1}]', 10),
    cmd('Resto Calc', true, '[Soupe{1}]', 8),
    cmd('Resto Calc', true, '[Wrap{1}]', 11),
    cmd('Resto Calc', true, '[Panini{1}]', 13),
    cmd('Resto Calc', true, '[Jus{1}]', 6),
    cmd('Resto Calc', true, '[Eau{1}]', 2),
    cmd('Resto Calc', true, '[Dessert{1}]', 7),
    cmd('Resto Calc', false, '[Pizza{10}]', 200),
    cmd('Resto Sans Prix', true, '[Plat{1}],[Extra{1}]', 30)
  ]);
  const restoCalc = restos.find((r) => r.nom === 'Resto Calc');
  assert.ok(restoCalc, 'Resto Calc absent');
  assert.equal(restoCalc.commandesLivrees, 14, 'commandes livrées (annulée exclue)');
  const top = top10(restoCalc.articles);
  assert.equal(top.length, 10, 'top 10 (12 articles vendus, coupé à 10)');
  // Quantités : Coca 4, Pizza 4 (annulée exclue), puis quantité 1 par ordre alphabétique.
  // (Comparaison JSON : les tableaux jsdom n'ont pas le même prototype que Node.)
  assert.equal(JSON.stringify(top.map((a) => a.nom + ':' + a.quantite)), JSON.stringify(['Coca:4', 'Pizza:4', 'Burger:1', 'Dessert:1', 'Eau:1', 'Jus:1', 'Panini:1', 'Salade:1', 'Sandwich:1', 'Soupe:1']));
  assert.ok(!top.some((a) => a.nom === 'Tacos' || a.nom === 'Wrap'), 'rangs 11-12 exclus du top 10');
  // Moins de 10 articles : on montre ce qu'il y a, sans remplissage.
  const douze = Array.from({ length: 12 }, (_, i) => ({ nom: 'A' + (i + 1), quantite: 12 - i, prixObserves: i === 6 ? [] : [10] }));
  const topDouze = top10(douze);
  assert.equal(topDouze.length, 10, 'top 10 sur 12 articles');
  assert.equal(topDouze[9].nom, 'A10', '10e rang');
  assert.equal(topDouze[6].prix, null, 'rang 7 sans prix = null (affiché —)');
  assert.equal(top10(douze.slice(0, 3)).length, 3, 'moins de 10 articles : aucun remplissage');
  // Prix propres : Pizza observé 20 (40/2 et 20/1, commande mixte exclue), Coca 3 (9/3).
  assert.equal(top.find((a) => a.nom === 'Pizza').prix, 20, 'prix propre Pizza');
  assert.equal(top.find((a) => a.nom === 'Coca').prix, 3, 'prix propre Coca');
  // Restaurant sans commande article unique : prix inconnu (null).
  const sansPrix = restos.find((r) => r.nom === 'Resto Sans Prix');
  assert.ok(sansPrix, 'Resto Sans Prix absent');
  assert.equal(top10(sansPrix.articles)[0].prix, null, 'prix inconnu sans commande article unique');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Calculateur : agrégation Kool depuis les lignes détails', () => {
  const w = boot();
  const agreger = w.yassirCalcAgregerKool;
  const top10 = w.yassirCalcTop10;
  assert.ok(typeof agreger === 'function' && typeof top10 === 'function', 'fonctions Kool calculateur non exposées');
  const ligne = (orderId, article, quantite, prixUnitaire) => ({ resto: 'Resto Kool Calc', am: 'Aziza Souli', area: 'Sfax', orderId, article, quantite, prixUnitaire });
  const restos = agreger([
    ligne('CMD-1', 'Pizza', 2, 25),
    ligne('CMD-1', 'Coca', 1, 3),
    ligne('CMD-2', 'Pizza', 1, 25),
    ligne('CMD-2', 'Pizza', 1, 25),
    ligne('CMD-3', 'Mystère', 5, null)
  ]);
  assert.equal(restos.length, 1);
  assert.equal(restos[0].commandesLivrees, 3, 'commandes distinctes');
  const top = top10(restos[0].articles);
  assert.equal(top.length, 3, 'Kool : moins de 10 articles, aucun remplissage');
  assert.equal(top[0].nom, 'Mystère', 'quantité 5 en tête');
  assert.equal(top[0].prix, null, 'prix inconnu = null');
  assert.equal(top[1].nom, 'Pizza');
  assert.equal(top[1].quantite, 4);
  assert.equal(top[1].prix, 25, 'prix propre Kool (Original Price)');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

test('Calculateur UI Yassir : onglet, top 10, boutons %, vue tous, export', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');

  const makeXlsxFile = (aoa, sheetName, fileName) => {
    const wb = w.XLSX.utils.book_new();
    w.XLSX.utils.book_append_sheet(wb, w.XLSX.utils.aoa_to_sheet(aoa), sheetName);
    const buf = w.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    return new w.File([buf], fileName, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  };

  const commFile = makeXlsxFile([
    ['Restaurant', 'Commission', 'APP'],
    ['Resto Calc', '20', 'Yassir']
  ], 'Commissions', 'commissions.xlsx');
  w.yassirOnCommFileChange({ target: { files: [commFile], value: 'x' } });
  await wait(800);

  const calcRow = (date, oid, foodItem, itemTotal) => {
    const r = new Array(TARGET_HEADERS_TEST.length).fill('');
    r[TARGET_HEADERS_TEST.indexOf('order day')] = date;
    r[TARGET_HEADERS_TEST.indexOf('order id')] = oid;
    r[TARGET_HEADERS_TEST.indexOf('restaurant name')] = 'Resto Calc';
    r[TARGET_HEADERS_TEST.indexOf('services')] = 'Food';
    r[TARGET_HEADERS_TEST.indexOf('status')] = 'Delivered';
    r[TARGET_HEADERS_TEST.indexOf('item total')] = itemTotal;
    r[TARGET_HEADERS_TEST.indexOf('Total Food')] = itemTotal;
    r[TARGET_HEADERS_TEST.indexOf('Food Item')] = foodItem;
    return r;
  };
  // Restaurant SANS taux feuille mais avec CA par commande : le taux doit
  // être dérivé des commandes (CA 5 / CA restaurant 20 = 25 %).
  const calcRowDerive = (date, oid) => {
    const r = new Array(TARGET_HEADERS_TEST.length).fill('');
    r[TARGET_HEADERS_TEST.indexOf('order day')] = date;
    r[TARGET_HEADERS_TEST.indexOf('order id')] = oid;
    r[TARGET_HEADERS_TEST.indexOf('restaurant name')] = 'Resto Dérivé';
    r[TARGET_HEADERS_TEST.indexOf('services')] = 'Food';
    r[TARGET_HEADERS_TEST.indexOf('status')] = 'Delivered';
    r[TARGET_HEADERS_TEST.indexOf('item total')] = 20;
    r[TARGET_HEADERS_TEST.indexOf('Total Food')] = 20;
    r[TARGET_HEADERS_TEST.indexOf("chiffre d'affaire restaurant")] = 20;
    r[TARGET_HEADERS_TEST.indexOf('CA')] = 5;
    r[TARGET_HEADERS_TEST.indexOf('Food Item')] = '[Burger{1}]';
    return r;
  };
  const dataAoa = [TARGET_HEADERS_TEST.slice(),
    calcRow('16/11/2026', 'YAF-4001', '[Pizza{2}]', 40),
    calcRow('16/11/2026', 'YAF-4002', '[Pizza{1}]', 20),
    calcRow('17/11/2026', 'YAF-4003', '[Pizza{1}],[Coca{1}]', 25),
    calcRow('17/11/2026', 'YAF-4004', '[Coca{3}]', 9),
    calcRow('18/11/2026', 'YAF-4005', '[Tacos{1}]', 15),
    calcRowDerive('18/11/2026', 'YAF-4006'),
    calcRowDerive('18/11/2026', 'YAF-4007')
  ];
  const dataFile = makeXlsxFile(dataAoa, 'Data exp', 'data-exp-calc.xlsx');
  w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
  await waitFor(() => w.document.getElementById('filterWeekSelect').value.endsWith('|S47'));
  w.yassirApplyDatePreset('ALL');

  // Onglet calculateur + sélection du restaurant (la synchro auto mock
  // charge aussi ses lignes : on attend que Resto Calc soit calculable).
  await waitFor(() => {
    w.yassirSwitchTab('calculateur');
    w.yassirCalcSelectResto('resto calc');
    const detail = w.document.getElementById('calcRestoDetail');
    return detail && detail.textContent.includes('Resto Calc') && detail.textContent.includes('20.00 %');
  });
  assert.equal(w.document.getElementById('panelCalculateur').classList.contains('hidden'), false, 'panneau calculateur visible');

  // Remise -30 % par défaut, mode offre article (Bogof OFF) : Pizza
  // prix 20, commission contractuelle 20 % (feuille), remise 6,
  // commission 2,80, max proposé 20 % (base nette), participation
  // 2,80, restaurant 3,20, reçoit 14. Modes exclusifs : AUCUN food
  // cost ni cellule Bogof (13 colonnes), boutons remise visibles,
  // champ food cost masqué, en-tête « Commission contractuelle ».
  const body30 = w.document.getElementById('calcRestoTableBody').textContent;
  assert.ok(body30.includes('Pizza'), 'Pizza absente du top 10');
  assert.ok(body30.includes('20.00'), 'prix propre Pizza 20 absent');
  assert.ok(body30.includes('20.00 % (feuille)'), 'colonne commission contractuelle absente');
  assert.ok(!body30.includes('8.00'), 'food cost présent en mode offre article');
  assert.ok(body30.includes('6.00'), 'remise -30 % absente');
  assert.ok(body30.includes('2.80'), 'participation max -30 % absente');
  assert.ok(body30.includes('3.20'), 'part restaurant -30 % absente');
  assert.ok(body30.includes('20.00 %'), 'participation max proposée % = commission contractuelle absente');
  assert.equal(w.document.getElementById('calcBogofSwitch').checked, false, 'Bogof doit être OFF par défaut');
  assert.notEqual(w.document.getElementById('calcBogofControls').style.display, 'none', 'switcher Bogof masqué en marque Yassir (Bogof = Yassir + Kool)');
  assert.equal(w.document.getElementById('calcFoodCostInput').value, '40', 'food cost défaut 40 %');
  const bogofHeadersOff = Array.from(w.document.querySelectorAll('#panelCalculateur .calc-bogof-col'));
  assert.ok(bogofHeadersOff.length >= 10, 'en-têtes Bogof introuvables');
  assert.ok(bogofHeadersOff.every((th) => th.style.display === 'none'), 'en-têtes Bogof/food cost visibles en mode offre article');
  const articleHeadersOff = Array.from(w.document.querySelectorAll('#panelCalculateur .calc-article-col'));
  assert.ok(articleHeadersOff.length >= 10, 'en-têtes offre article introuvables');
  assert.ok(articleHeadersOff.every((th) => th.style.display !== 'none'), 'en-têtes offre article masquées en mode offre article');
  assert.ok(w.document.getElementById('panelCalculateur').textContent.includes('Commission contractuelle (%)'), 'en-tête Commission contractuelle absent');
  assert.ok(!w.document.getElementById('panelCalculateur').textContent.includes('Commission réelle (%)'), 'ancien en-tête Commission réelle encore présent');
  assert.ok(w.document.getElementById('panelCalculateur').textContent.includes('Top 10 best sellers'), 'titre Top 10 absent');
  assert.ok(w.document.getElementById('panelCalculateur').textContent.includes('Article (Top 10)'), 'en-tête Article (Top 10) absent');
  assert.ok(!w.document.getElementById('panelCalculateur').textContent.includes('(Top 5)'), 'ancien en-tête Top 5 encore présent');
  assert.ok(w.document.getElementById('panelCalculateur').textContent.includes('top 10 avec prix + commission'), 'sous-libellé KPI calculables top 10 absent');
  assert.ok(w.document.getElementById('panelCalculateur').textContent.includes('top 10 sans prix propre connu'), 'sous-libellé KPI sans prix top 10 absent');
  assert.notEqual(w.document.getElementById('calcRemiseControls').style.display, 'none', 'boutons remise masqués en mode offre article');
  assert.equal(w.document.getElementById('calcFoodCostControls').style.display, 'none', 'champ food cost visible en mode offre article');
  const firstRowOff = w.document.querySelector('#calcRestoTableBody tr');
  assert.equal(firstRowOff.cells.length, 13, 'mode offre article : 13 colonnes attendues, sans food cost/Bogof');

  // Participation manuelle 15 % (base nette, sous le max 20 %) :
  // plateforme 2,10, restaurant 3,90, reçoit 13,30, net +0,70.
  w.yassirCalcSetPartManuelle('15');
  const bodyManuel = w.document.getElementById('calcRestoTableBody').textContent;
  assert.ok(bodyManuel.includes('15.00 %'), 'participation choisie manuelle % absente');
  assert.ok(bodyManuel.includes('2.10'), 'participation manuelle nette TND absente');
  assert.ok(bodyManuel.includes('3.90'), 'part restaurant manuelle absente');
  assert.ok(bodyManuel.includes('0.70'), 'net plateforme manuel absent');
  // Au-delà du max (25 % > 20 %) : autorisé, net négatif affiché.
  w.yassirCalcSetPartManuelle('25');
  const bodyManuel25 = w.document.getElementById('calcRestoTableBody').textContent;
  assert.ok(bodyManuel25.includes('3.50'), 'participation manuelle 25 % nette absente');
  assert.ok(bodyManuel25.includes('-0.70'), 'net plateforme négatif absent');
  // Reset : retour au max proposé, champ vidé.
  w.document.getElementById('calcPartManuelleInput').value = '25';
  w.yassirCalcResetPartManuelle();
  assert.equal(w.document.getElementById('calcPartManuelleInput').value, '', 'champ manuel non vidé au reset');
  assert.ok(w.document.getElementById('calcRestoTableBody').textContent.includes('2.80'), 'retour au max proposé absent');

  // Bogof = Yassir + Kool : en marque Yassir le switcher est visible
  // et le mode Bogof fonctionne (12 colonnes Bogof uniquement, food
  // cost 2ème 40 % de 20 = 8,00, boutons remise masqués), puis OFF
  // revient à l'offre article (13 colonnes, aucun food cost).
  w.yassirCalcSetBogof(true);
  assert.equal(w.document.getElementById('calcBogofSwitch').checked, true, 'Bogof non activé en Yassir');
  assert.notEqual(w.document.getElementById('calcBogofControls').style.display, 'none', 'switcher Bogof masqué en Yassir');
  assert.notEqual(w.document.getElementById('calcFoodCostControls').style.display, 'none', 'champ food cost masqué en Bogof Yassir');
  assert.equal(w.document.getElementById('calcRemiseControls').style.display, 'none', 'boutons remise visibles en Bogof Yassir');
  assert.equal(w.document.querySelector('#calcRestoTableBody tr').cells.length, 12, 'Yassir Bogof : 12 colonnes Bogof uniquement attendues');
  assert.ok(w.document.getElementById('calcRestoTableBody').textContent.includes('8.00'), 'food cost 2ème 40 % absent en Bogof Yassir');
  assert.ok(Array.from(w.document.querySelectorAll('#panelCalculateur .calc-bogof-col')).every((th) => th.style.display !== 'none'), 'en-têtes Bogof masquées en Bogof Yassir');
  assert.ok(Array.from(w.document.querySelectorAll('#panelCalculateur .calc-article-col')).every((th) => th.style.display === 'none'), 'en-têtes offre article visibles en Bogof Yassir');
  w.yassirCalcSetBogof(false);
  assert.equal(w.document.querySelector('#calcRestoTableBody tr').cells.length, 13, 'Yassir offre article : 13 colonnes attendues');
  assert.equal(w.document.getElementById('calcFoodCostControls').style.display, 'none', 'champ food cost visible en offre article Yassir');

  // Restaurant sans taux feuille : commission dérivée des commandes
  // (25 %, libellée), Burger prix 20, max proposé 25 %, participation
  // max -30 % = 3,50 (base nette).
  w.yassirCalcSelectResto('resto dérivé');
  const detailDerive = w.document.getElementById('calcRestoDetail').textContent;
  assert.ok(detailDerive.includes('25.00 %'), 'taux dérivé 25 % absent : ' + detailDerive);
  assert.ok(detailDerive.includes('dérivé'), 'source dérivée non libellée');
  const bodyDerive = w.document.getElementById('calcRestoTableBody').textContent;
  assert.ok(bodyDerive.includes('Burger'), 'Burger absent du top 10 dérivé');
  assert.ok(bodyDerive.includes('25.00 % (dérivé commandes)'), 'commission contractuelle dérivée absente du tableau');
  assert.ok(bodyDerive.includes('3.50'), 'participation max restaurant dérivé absente');
  w.yassirCalcSelectResto('resto calc');

  // Bouton -50 % : remise 10, net 10, commission 2, max 20 %,
  // participation 2, restaurant 8, reçoit 10.
  w.yassirCalcSetRemise(50);
  const body50 = w.document.getElementById('calcRestoTableBody').textContent;
  assert.ok(body50.includes('10.00'), 'remise -50 % absente');
  assert.ok(body50.includes('8.00'), 'part restaurant -50 % absente');
  assert.ok(w.document.getElementById('calcThRemise').textContent.includes('-50 %'), 'en-tête remise non mis à jour');

  // Vue tous les restaurants + filtre.
  w.yassirCalcSetView('tous');
  w.yassirCalcFilterInput('Resto Calc');
  await wait(500);
  const bodyTous = w.document.getElementById('calcTousTableBody').textContent;
  assert.ok(bodyTous.includes('Resto Calc'), 'Resto Calc absent de la vue tous');
  assert.ok(bodyTous.includes('Pizza'), 'Pizza absente de la vue tous');

  // Export mode offre article (vue tous filtrée, -50 %) : commission
  // contractuelle + source, modèle net, AUCUN food cost ni Bogof.
  const exp = w.yassirCalcConstruireExport();
  assert.ok(exp && exp.rows.length >= 3, 'export calculateur vide');
  assert.ok(exp.rows.every((r) => r[5] >= 1 && r[5] <= 10), 'export : rang hors top 10');
  assert.ok(exp.headers.includes('Commission contractuelle %'), 'export sans commission contractuelle');
  assert.ok(exp.headers.includes('Source commission'), 'export sans source commission');
  assert.ok(!exp.headers.some((h) => h.includes('Food cost')), 'export food cost présent en mode offre article');
  assert.ok(exp.headers.includes('Participation max proposée %'), 'export sans colonne max %');
  assert.ok(exp.headers.includes('Participation choisie %'), 'export sans colonne choisie %');
  assert.ok(!exp.headers.some((h) => h.startsWith('Bogof')), 'export Bogof présent alors que switch OFF');
  const pizzaRow = exp.rows.find((r) => r[6] === 'Pizza' && r[2] === 'Resto Calc');
  assert.ok(pizzaRow, 'ligne Pizza absente de l’export');
  assert.equal(pizzaRow[3], 20, 'export commission contractuelle %');
  assert.equal(pizzaRow[4], 'feuille', 'export source commission');
  assert.equal(pizzaRow[8], 20, 'export prix propre Pizza');
  assert.equal(pizzaRow[9], 50, 'export remise %');
  assert.equal(pizzaRow[10], 10, 'export prix net à -50 %');
  assert.equal(pizzaRow[13], 20, 'export participation max proposée % = commission contractuelle');
  assert.equal(pizzaRow[14], 20, 'export participation choisie % (max par défaut)');
  assert.equal(pizzaRow[15], 2, 'export participation plateforme Pizza à -50 %');
  assert.equal(pizzaRow[19], 0, 'export net plateforme au max');
  assert.equal(exp.headers.length, pizzaRow.length, 'export offre article : en-têtes/ligne désalignés');

  // Export Yassir en mode Bogof (Bogof = Yassir + Kool) : colonnes
  // Bogof + food cost, aucune colonne offre article.
  w.yassirCalcSetBogof(true);
  const expYassirBogof = w.yassirCalcConstruireExport();
  assert.ok(expYassirBogof.headers.includes('Food cost %'), 'export Bogof Yassir sans food cost %');
  assert.ok(expYassirBogof.headers.some((h) => h.startsWith('Bogof')), 'export Bogof Yassir sans colonnes Bogof');
  assert.ok(!expYassirBogof.headers.includes('Remise %'), 'export Bogof Yassir avec colonne offre article');
  assert.ok(expYassirBogof.fileName.includes('Bogof'), 'nom export Bogof Yassir : ' + expYassirBogof.fileName);
  w.yassirCalcSetBogof(false);

  // Commission manuelle ÉPHÉMÈRE par restaurant (2026-12-06) : champ
  // devant le nom (recherche + tous), recalcul immédiat article +
  // Bogof, source « manuelle », export inclus, champ vidé = retour
  // automatique, AUCUNE persistance (localStorage/sessionStorage
  // inchangés). Resto Calc : feuille 20 % -> manuelle 10 %, Pizza
  // prix 20, remise -30 % : net 14, commission 1,40, max 10 %.
  w.yassirCalcSetView('recherche');
  w.yassirCalcSelectResto('resto calc');
  w.yassirCalcSetRemise(30);
  const champComm = w.document.querySelector('#calcRestoDetail [data-calc-commission-manuelle="resto calc"]');
  assert.ok(champComm, 'champ commission manuelle absent devant le nom (recherche)');
  assert.ok(w.document.getElementById('calcRestoDetail').textContent.includes('Commission manuelle (%)'), 'libellé commission manuelle absent');
  const storageAvant = Object.keys(w.localStorage).sort().join('|') + '#' + Object.keys(w.sessionStorage).sort().join('|');
  w.yassirCalcSetCommissionManuelle('resto calc', '10');
  const bodyCommManuelle = w.document.getElementById('calcRestoTableBody').textContent;
  assert.ok(bodyCommManuelle.includes('10.00 % (manuelle)'), 'commission manuelle 10 % absente du tableau');
  assert.ok(bodyCommManuelle.includes('1.40'), 'recalcul article commission manuelle absent');
  assert.ok(!bodyCommManuelle.includes('20.00 % (feuille)'), 'ancien taux feuille encore affiché malgré manuelle');
  assert.ok(w.document.getElementById('calcRestoDetail').textContent.includes('10.00 % (manuelle)'), 'en-tête restaurant sans commission manuelle');
  const expManuelle = w.yassirCalcConstruireExport();
  const pizzaManuelle = expManuelle.rows.find((r) => r[6] === 'Pizza' && r[2] === 'Resto Calc');
  assert.ok(pizzaManuelle, 'ligne Pizza absente export manuelle');
  assert.equal(pizzaManuelle[3], 10, 'export commission manuelle %');
  assert.equal(pizzaManuelle[4], 'manuelle', 'export source commission manuelle');
  // Bogof : commission Bogof = 10 % x 20 = 2,00, food cost 8,00,
  // max Bogof = 2 / 8 = 25 %.
  w.yassirCalcSetBogof(true);
  const bodyCommBogof = w.document.getElementById('calcRestoTableBody').textContent;
  assert.ok(bodyCommBogof.includes('10.00 % (manuelle)'), 'commission manuelle absente en Bogof');
  assert.ok(bodyCommBogof.includes('25.00 %'), 'max Bogof commission manuelle absent');
  assert.ok(bodyCommBogof.includes('2.00'), 'commission Bogof manuelle absente');
  const expManuelleBogof = w.yassirCalcConstruireExport();
  assert.equal(expManuelleBogof.rows[0][3], 10, 'export Bogof commission manuelle %');
  assert.equal(expManuelleBogof.rows[0][4], 'manuelle', 'export Bogof source manuelle');
  w.yassirCalcSetBogof(false);
  // Invalide ignoré (retour automatique affiché), bornes 0..100.
  w.yassirCalcSetCommissionManuelle('resto calc', 'abc');
  assert.ok(w.document.getElementById('calcRestoTableBody').textContent.includes('20.00 % (feuille)'), 'saisie invalide non ignorée');
  w.yassirCalcSetCommissionManuelle('resto calc', '150');
  assert.ok(w.document.getElementById('calcRestoTableBody').textContent.includes('100.00 % (manuelle)'), 'commission manuelle non bornée à 100');
  w.yassirCalcSetCommissionManuelle('resto calc', '-5');
  assert.ok(w.document.getElementById('calcRestoTableBody').textContent.includes('0.00 % (manuelle)'), 'commission manuelle négative non bornée à 0');
  // Champ vidé = retour au taux automatique (feuille 20 %, 2,80).
  w.yassirCalcSetCommissionManuelle('resto calc', '');
  const bodyCommAuto = w.document.getElementById('calcRestoTableBody').textContent;
  assert.ok(bodyCommAuto.includes('20.00 % (feuille)'), 'retour automatique après vidage absent');
  assert.ok(bodyCommAuto.includes('2.80'), 'recalcul retour automatique absent');
  // Vue tous : champ devant chaque restaurant, virgule décimale OK.
  w.yassirCalcSetView('tous');
  const champTous = w.document.querySelector('#calcTousTableBody [data-calc-commission-manuelle="resto calc"]');
  assert.ok(champTous, 'champ commission manuelle absent devant le nom (tous)');
  w.yassirCalcSetCommissionManuelle('resto calc', '12,5');
  assert.ok(w.document.getElementById('calcTousTableBody').textContent.includes('12.50 % (manuelle)'), 'commission manuelle virgule décimale absente (tous)');
  w.yassirCalcSetCommissionManuelle('resto calc', '');
  const storageApres = Object.keys(w.localStorage).sort().join('|') + '#' + Object.keys(w.sessionStorage).sort().join('|');
  assert.equal(storageApres, storageAvant, 'commission manuelle persistée (interdit : éphémère uniquement)');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Régression 2026-12-05 : commissions Kool remplacées par la carte
// Yassir (215 taux APP=Yassir en mémoire en marque Kool, 273 restaurants
// « sans commission » au calculateur alors que la feuille contient 434
// taux APP=Kool). Scénario : le repli localStorage Kool contient la carte
// Yassir et la lecture Commissions Kool échoue pendant la 1re synchro
// (quota) — la carte fausse restait ensuite figée : la bascule de marque
// avec lignes déjà présentes ne relançait aucune synchro. La bascule
// suivante doit réessayer la lecture des commissions de la marque cible
// tant qu'elle n'a pas réussi dans la session, et le calculateur doit
// retrouver les taux Kool (sans commission = 0 ici).
test('Kool : carte commissions Yassir en contexte Kool — la bascule réessaie et le calculateur retrouve les taux Kool', async () => {
  const commApp = toCsv([
    ['Restaurant', 'Commission', 'APP'],
    ['Resto Yassir A', '25', 'Yassir'],
    ['Resto Alpha', '20', 'Kool'],
    ['Resto Beta', '15', 'Kool']
  ]);
  const w = bootKool({ comm: commApp });
  await login(w, 'proprio', 'Proprio-Test-123');
  // Synchro de connexion Yassir terminée : carte Yassir (1 taux) en mémoire.
  await waitFor(() => w.document.getElementById('badgeCommCount').textContent.startsWith('1 taux'));
  // Repli Kool pollué par la carte Yassir + lecture Commissions en échec
  // pendant la 1re bascule Kool (quota) : la carte fausse est restaurée.
  w.localStorage.setItem('kool_vf_commissions_v1', JSON.stringify({ 'resto yassir a': 25 }));
  googleFailTabs.add('Commissions');
  w.yassirSwitchBrand('kool');
  await waitFor(() => {
    w.yassirApplyDatePreset('ALL');
    w.yassirSwitchTab('calculateur');
    return w.document.getElementById('calcKpiRestos').textContent === '2'
      && w.document.getElementById('calcKpiSansCommission').textContent === '2';
  });
  assert.ok(w.document.getElementById('badgeCommCount').textContent.startsWith('1 taux'),
    'carte Yassir (1 taux) attendue en contexte Kool avant réparation : ' + w.document.getElementById('badgeCommCount').textContent);
  // Commission manuelle = Yassir UNIQUEMENT (2026-12-06) : en Kool
  // aucun champ manuel (recherche + tous), les commissions Kool
  // viennent toutes de la feuille. Le gestionnaire est sans effet.
  w.yassirCalcSetView('recherche');
  w.yassirCalcSelectResto('resto alpha');
  assert.equal(w.document.querySelectorAll('#calcRestoDetail [data-calc-commission-manuelle]').length, 0,
    'champ commission manuelle présent en Kool (recherche)');
  w.yassirCalcSetView('tous');
  assert.equal(w.document.querySelectorAll('#calcTousTableBody [data-calc-commission-manuelle]').length, 0,
    'champ commission manuelle présent en Kool (tous)');
  w.yassirCalcSetCommissionManuelle('resto alpha', '18');
  assert.equal(w.document.getElementById('calcKpiSansCommission').textContent, '2',
    'commission manuelle sans effet attendu en Kool');
  w.yassirCalcSetView('recherche');
  // La feuille redevient lisible : bascule Yassir puis Kool (lignes Kool
  // déjà présentes) — la lecture des commissions Kool doit être réessayée
  // et le calculateur doit retrouver Alpha/Beta (sans commission = 0).
  googleFailTabs.delete('Commissions');
  w.yassirSwitchBrand('yassir');
  await wait(400);
  w.yassirSwitchBrand('kool');
  await waitFor(() => {
    w.yassirApplyDatePreset('ALL');
    w.yassirSwitchTab('calculateur');
    return w.document.getElementById('calcKpiSansCommission').textContent === '0'
      && w.document.getElementById('badgeCommCount').textContent.startsWith('2 taux');
  });

  // Bogof = Yassir + Kool : en Kool le switcher est visible (OFF par
  // défaut, offre article 13 colonnes), ON = Bogof uniquement
  // (12 colonnes, food cost 40 % défaut, colonnes article masquées).
  assert.notEqual(w.document.getElementById('calcBogofControls').style.display, 'none', 'switcher Bogof masqué en Kool');
  assert.equal(w.document.getElementById('calcBogofSwitch').checked, false, 'Bogof Kool doit être OFF par défaut');
  w.yassirCalcSetView('recherche');
  w.yassirCalcSelectResto('resto alpha');
  assert.equal(w.document.querySelector('#calcRestoTableBody tr').cells.length, 13, 'Kool offre article : 13 colonnes');
  w.yassirCalcSetBogof(true);
  assert.equal(w.document.getElementById('calcBogofSwitch').checked, true, 'switch Bogof Kool non coché');
  assert.notEqual(w.document.getElementById('calcFoodCostControls').style.display, 'none', 'champ food cost masqué en Bogof Kool');
  assert.equal(w.document.getElementById('calcRemiseControls').style.display, 'none', 'boutons remise visibles en Bogof Kool');
  assert.equal(w.document.querySelector('#calcRestoTableBody tr').cells.length, 12, 'Kool Bogof : 12 colonnes Bogof uniquement');
  assert.ok(Array.from(w.document.querySelectorAll('#panelCalculateur .calc-bogof-col')).every((th) => th.style.display !== 'none'), 'en-têtes Bogof masquées en Bogof Kool');
  assert.ok(Array.from(w.document.querySelectorAll('#panelCalculateur .calc-article-col')).every((th) => th.style.display === 'none'), 'en-têtes article visibles en Bogof Kool');
  const bodyBogofKool = w.document.getElementById('calcRestoTableBody').textContent;
  assert.ok(bodyBogofKool.includes('Pizza Margherita'), 'article Kool absent en Bogof');
  assert.ok(bodyBogofKool.includes('20.00 % (feuille)'), 'commission contractuelle absente en Bogof Kool');
  assert.ok(bodyBogofKool.includes('4.80'), 'food cost 2ème 40 % de 12 absent en Bogof Kool');
  const expBogofKool = w.yassirCalcConstruireExport();
  assert.ok(expBogofKool.headers.includes('Food cost %'), 'export Bogof Kool sans food cost %');
  assert.ok(expBogofKool.headers.some((h) => h.startsWith('Bogof')), 'export Bogof Kool sans colonnes Bogof');
  assert.ok(!expBogofKool.headers.includes('Remise %'), 'export Bogof Kool avec colonne article');
  assert.ok(expBogofKool.fileName.includes('Bogof'), 'nom export Bogof Kool : ' + expBogofKool.fileName);
  assert.ok(expBogofKool.rows.every((r) => r[5] >= 1 && r[5] <= 10), 'export Bogof Kool : rang hors top 10');

  // Bascule Kool (Bogof ON) -> Yassir : Bogof = Yassir + Kool, le
  // switcher reste visible en Yassir et le mode Bogof reste utilisable.
  w.yassirSwitchBrand('yassir');
  await waitFor(() => {
    w.yassirApplyDatePreset('ALL');
    w.yassirSwitchTab('calculateur');
    return w.document.getElementById('calcBogofControls').style.display !== 'none';
  });
  w.yassirCalcSetBogof(true);
  assert.equal(w.document.getElementById('calcBogofSwitch').checked, true, 'Bogof non activable en Yassir après Bogof Kool');
  assert.notEqual(w.document.getElementById('calcFoodCostControls').style.display, 'none', 'champ food cost masqué en Bogof Yassir');
  const expYassir = w.yassirCalcConstruireExport();
  if (expYassir) {
    assert.ok(expYassir.headers.some((h) => h.startsWith('Bogof')), 'export Bogof Yassir sans colonnes Bogof');
  }
  w.yassirCalcSetBogof(false);

  // Retour Kool : switcher toujours là, taux Kool toujours là.
  w.yassirSwitchBrand('kool');
  await waitFor(() => {
    w.yassirApplyDatePreset('ALL');
    w.yassirSwitchTab('calculateur');
    return w.document.getElementById('calcBogofControls').style.display !== 'none'
      && w.document.getElementById('calcKpiSansCommission').textContent === '0';
  });
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Clients Yassir : Client Classification (New/First/Regular/Loyal) ----
// Commandes livrées comptées par classification (pas de clients distincts) ;
// vide/inconnu = Non classé ; % sur le total livrées ; Yassir uniquement.
test('Clients Yassir : classification, Non classé, service, export, visibilité marque', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');

  const makeXlsxFile = (aoa, sheetName, fileName) => {
    const wb = w.XLSX.utils.book_new();
    w.XLSX.utils.book_append_sheet(wb, w.XLSX.utils.aoa_to_sheet(aoa), sheetName);
    const buf = w.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    return new w.File([buf], fileName, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  };
  const cliRow = (oid, resto, services, status, classification, area) => {
    const r = new Array(TARGET_HEADERS_TEST.length).fill('');
    r[TARGET_HEADERS_TEST.indexOf('order day')] = '16/11/2026';
    r[TARGET_HEADERS_TEST.indexOf('order id')] = oid;
    r[TARGET_HEADERS_TEST.indexOf('restaurant name')] = resto;
    r[TARGET_HEADERS_TEST.indexOf('services')] = services;
    r[TARGET_HEADERS_TEST.indexOf('status')] = status;
    r[TARGET_HEADERS_TEST.indexOf('item total')] = 20;
    r[TARGET_HEADERS_TEST.indexOf('Total Food')] = 20;
    r[TARGET_HEADERS_TEST.indexOf('Area')] = area;
    r[TARGET_HEADERS_TEST.indexOf('Client Classification')] = classification;
    return r;
  };
  const dataAoa = [TARGET_HEADERS_TEST.slice(),
    cliRow('YAF-5001', 'Resto Alpha', 'Food', 'Delivered', 'New', 'Tunis'),
    cliRow('YAF-5002', 'Resto Alpha', 'Food', 'Delivered', 'First', 'Tunis'),
    cliRow('YAF-5003', 'Resto Alpha', 'Food', 'Delivered', 'Regular', 'Tunis'),
    cliRow('YAF-5004', 'Resto Alpha', 'Food', 'Delivered', 'Loyal', 'Tunis'),
    cliRow('YAF-5005', 'Resto Alpha', 'Food', 'Delivered', '', 'Tunis'),
    cliRow('YAF-5006', 'Resto Alpha', 'Food', 'Delivered', 'Inconnu', 'Tunis'),
    cliRow('YAF-5007', 'Resto Alpha', 'Food', 'Cancelled', 'New', 'Tunis'),
    cliRow('YAF-5008', 'Resto Beta', 'Market', 'Delivered', 'New', 'Ariana'),
    cliRow('YAF-5009', 'Resto Beta', 'Market', 'Delivered', 'Loyal', 'Ariana')
  ];
  const dataFile = makeXlsxFile(dataAoa, 'Data exp', 'data-exp-clients-yassir.xlsx');
  w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
  await waitFor(() => w.document.getElementById('filterWeekSelect').value.endsWith('|S47'));
  w.yassirApplyDatePreset('ALL');

  // La synchro auto mock ajoute Resto Yassir A (2 livrées sans
  // classification) : total attendu 8 importées livrées + 2 = 10,
  // New 2, First 1, Regular 1, Loyal 2, Non classé 4 (2 importées + 2 mock).
  await waitFor(() => {
    w.yassirSwitchTab('yassir_clients');
    return w.document.getElementById('yassirCliKpiTotal').textContent === '10';
  });
  assert.equal(w.document.getElementById('panelYassirClients').classList.contains('hidden'), false, 'panneau Clients Yassir visible');
  assert.equal(w.document.getElementById('tabBtnYassirClients').classList.contains('hidden'), false, 'onglet Clients Yassir visible en Yassir');
  assert.equal(w.document.getElementById('tabBtnKoolClients').classList.contains('hidden'), true, 'onglet Clients Kool visible en Yassir');
  assert.equal(w.document.getElementById('yassirCliKpiNew').textContent, '2', 'New');
  assert.equal(w.document.getElementById('yassirCliKpiFirst').textContent, '1', 'First');
  assert.equal(w.document.getElementById('yassirCliKpiRegular').textContent, '1', 'Regular');
  assert.equal(w.document.getElementById('yassirCliKpiLoyal').textContent, '2', 'Loyal');
  assert.equal(w.document.getElementById('yassirCliKpiNonClasse').textContent, '4', 'Non classé (vide + inconnu + mock)');
  assert.ok(w.document.getElementById('yassirCliPctnew').textContent.includes('20,0 %'), '% New sur total livrées');
  assert.ok(w.document.getElementById('yassirCliCoverage').textContent.includes('Non classé'), 'couverture Non classé absente');

  const restoRows = () => [...w.document.querySelectorAll('#yassirCliRestoTableBody tr')]
    .map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent.trim()));
  const alpha = restoRows().find((r) => r[0] === 'Resto Alpha');
  assert.deepEqual(alpha, ['Resto Alpha', 'Omar Beldi', 'Tunis', '6', '1 (16,7 %)', '1 (16,7 %)', '1 (16,7 %)', '1 (16,7 %)', '2 (33,3 %)'], 'ligne Resto Alpha');
  const amRows = [...w.document.querySelectorAll('#yassirCliAmTableBody tr')]
    .map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent.trim()));
  assert.ok(amRows.some((r) => r[0] === 'Omar Beldi' && r[1] === '6'), 'ligne AM Omar Beldi absente : ' + JSON.stringify(amRows));

  // Recherche restaurant.
  w.yassirClientsYassirSetSearch('beta');
  assert.deepEqual(restoRows().map((r) => r[0]), ['Resto Beta'], 'recherche Beta');
  w.yassirClientsYassirSetSearch('');

  // Service Food uniquement : Beta (Market) sort, total 10 -> 8.
  w.yassirClientsYassirSetService('food');
  assert.equal(w.document.getElementById('yassirCliKpiTotal').textContent, '8', 'total Food uniquement');
  assert.equal(w.document.getElementById('yassirCliKpiNew').textContent, '1', 'New Food uniquement');
  w.yassirClientsYassirSetService('all');
  assert.equal(w.document.getElementById('yassirCliKpiTotal').textContent, '10', 'retour Tous services');

  // Export Excel : 2 feuilles, chiffres du périmètre.
  const wbCli = w.yassirConstruireClasseurClientsYassir();
  assert.ok(wbCli, 'classeur Clients Yassir non construit');
  assert.deepEqual([...wbCli.SheetNames], ['Par restaurant', 'Par AM'], 'feuilles export Clients Yassir');
  const restoSheet = w.XLSX.utils.sheet_to_json(wbCli.Sheets['Par restaurant'], { header: 1 });
  const alphaExp = restoSheet.find((r) => r[0] === 'Resto Alpha');
  assert.deepEqual([...alphaExp], ['Resto Alpha', 'Omar Beldi', 'Tunis', 6, 1, 16.7, 1, 16.7, 1, 16.7, 1, 16.7, 2, 33.3], 'export ligne Alpha');

  // Normalisation : casse/espaces tolérés, inconnu = Non classé.
  assert.equal(w.yassirNormaliserClassificationClient(' loyal '), 'loyal');
  assert.equal(w.yassirNormaliserClassificationClient(''), 'nonclasse');
  assert.equal(w.yassirNormaliserClassificationClient('VIP'), 'nonclasse');

  // Bascule Kool : onglet Yassir masqué, onglet Kool visible, accès bloqué.
  w.yassirSwitchBrand('kool');
  await wait(600);
  assert.equal(w.document.getElementById('tabBtnYassirClients').classList.contains('hidden'), true, 'onglet Clients Yassir visible en Kool');
  assert.equal(w.document.getElementById('tabBtnKoolClients').classList.contains('hidden'), false, 'onglet Clients Kool masqué en Kool');
  w.yassirSwitchTab('yassir_clients');
  assert.equal(w.document.getElementById('panelYassirClients').classList.contains('hidden'), true, 'panneau Clients Yassir accessible en Kool');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Growth/Drop vs semaine précédente (WoW), pas vs AVG Last 4 Week ----
// Décision proprio 2026-12-06 : Growth si livrées >= semaine précédente,
// Drop si livrées < semaine précédente. AVG Last 4 Week = information.
test('Growth/Drop : classification WoW (36 vs prev 33 = Growth malgré avg4 38)', async () => {
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');

  const makeXlsxFile = (aoa, sheetName, fileName) => {
    const wb = w.XLSX.utils.book_new();
    w.XLSX.utils.book_append_sheet(wb, w.XLSX.utils.aoa_to_sheet(aoa), sheetName);
    const buf = w.XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    return new w.File([buf], fileName, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  };
  // Semaines ISO 2026 : W43 19/10, W44 26/10, W45 02/11, W46 09/11, W47 16/11.
  const mondays = ['19/10/2026', '26/10/2026', '02/11/2026', '09/11/2026', '16/11/2026'];
  let seq = 6000;
  const rowsFor = (resto, countsByWeek) => {
    const out = [];
    countsByWeek.forEach((n, wi) => {
      for (let i = 0; i < n; i++) {
        seq++;
        out.push(yassirRow(mondays[wi], 'YAF-' + seq, resto, 20, 0, '', ''));
      }
    });
    return out;
  };
  // Resto Wow Growth : prev4 = 40,40,39,33 (avg4 = 38), semaine préc. 33,
  // semaine choisie 36 -> WoW +3 = Growth (ancien calcul avg4 : Drop).
  // Resto Wow Drop : prev4 = 10,10,10,50 (avg4 = 20), semaine préc. 50,
  // semaine choisie 30 -> WoW -20 = Drop (ancien calcul avg4 : Growth).
  const dataAoa = [TARGET_HEADERS_TEST.slice(),
    ...rowsFor('Resto Wow Growth', [40, 40, 39, 33, 36]),
    ...rowsFor('Resto Wow Drop', [10, 10, 10, 50, 30])
  ];
  const dataFile = makeXlsxFile(dataAoa, 'Data exp', 'data-exp-growth-wow.xlsx');
  w.yassirOnMainFileChange({ target: { files: [dataFile], value: 'x' } });
  await waitFor(() => w.document.getElementById('filterWeekSelect').value.endsWith('|S47'));
  w.yassirSwitchTab('restaurant_analysis');
  await waitFor(() => w.document.getElementById('growthTableBody').textContent.includes('Resto Wow Growth'));

  const growthTxt = w.document.getElementById('growthTableBody').textContent;
  const dropTxt = w.document.getElementById('dropTableBody').textContent;
  assert.ok(growthTxt.includes('Resto Wow Growth'), '36 vs prev 33 (avg4 38) doit être Growth : ' + growthTxt.slice(0, 200));
  assert.ok(!dropTxt.includes('Resto Wow Growth'), 'Resto Wow Growth présent en Drop');
  assert.ok(dropTxt.includes('Resto Wow Drop'), '30 vs prev 50 (avg4 20) doit être Drop');
  assert.ok(!growthTxt.includes('Resto Wow Drop'), 'Resto Wow Drop présent en Growth');
  // AVG Last 4 Week toujours affichée en information (38 et 20).
  assert.ok(growthTxt.includes('38'), 'AVG Last 4 Week (38) absente du tableau Growth');
  assert.ok(dropTxt.includes('20'), 'AVG Last 4 Week (20) absente du tableau Drop');
  // Badges delta sur base WoW, libellés semaine précédente (pas Avg4W).
  const gBadge = w.document.getElementById('growthTotalDeltaBadge').textContent;
  const dBadge = w.document.getElementById('dropTotalDeltaBadge').textContent;
  assert.ok(gBadge.includes('semaine précédente'), 'badge Growth non libellé WoW : ' + gBadge);
  assert.ok(dBadge.includes('semaine précédente'), 'badge Drop non libellé WoW : ' + dBadge);
  assert.ok(!gBadge.includes('Avg4W') && !dBadge.includes('Avg4W'), 'ancien libellé Avg4W encore présent');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Growth/Drop WoW : même code partagé, vérifié aussi en marque Kool ----
test('Growth/Drop Kool : classification WoW (36 vs prev 33 = Growth malgré avg4 38)', async () => {
  const mondays = ['19/10/2026', '26/10/2026', '02/11/2026', '09/11/2026', '16/11/2026'];
  let seq = 7000;
  const rowsFor = (resto, countsByWeek) => {
    const out = [];
    countsByWeek.forEach((n, wi) => {
      for (let i = 0; i < n; i++) {
        seq++;
        out.push(['', '', '', mondays[wi], String(seq), '', resto, '', '', '20.00', '2', '0']);
      }
    });
    return out;
  };
  const dataWow = toCsv([
    ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
    ...rowsFor('Resto Alpha', [40, 40, 39, 33, 36]),
    ...rowsFor('Resto Beta', [10, 10, 10, 50, 30])
  ]);
  const w = bootKool({ data: dataWow });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  w.yassirSwitchTab('restaurant_analysis');
  await waitFor(() => w.document.getElementById('growthTableBody').textContent.includes('Resto Alpha'));

  const growthTxt = w.document.getElementById('growthTableBody').textContent;
  const dropTxt = w.document.getElementById('dropTableBody').textContent;
  assert.ok(growthTxt.includes('Resto Alpha'), 'Kool : 36 vs prev 33 (avg4 38) doit être Growth');
  assert.ok(!dropTxt.includes('Resto Alpha'), 'Kool : Resto Alpha présent en Drop');
  assert.ok(dropTxt.includes('Resto Beta'), 'Kool : 30 vs prev 50 (avg4 20) doit être Drop');
  assert.ok(!growthTxt.includes('Resto Beta'), 'Kool : Resto Beta présent en Growth');
  assert.ok(w.document.getElementById('growthTotalDeltaBadge').textContent.includes('semaine précédente'), 'Kool : badge Growth non libellé WoW');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Alias restaurant Wok Time → Wok N Roll (décision proprio 2026-12-07) ----
// Semaine 49 Kool réelle : Wok N Roll 19 livrées + Wok Time 8 livrées
// (30/11 : 2, 01/12 : 6) = 27. Le site affichait 19 (noms comptés séparément).
test('Alias Wok Time → Wok N Roll : 19 + 8 = 27 livrées, un seul restaurant', async () => {
  let seq = 9000;
  const row = (date, resto) => ['', '', '', date, String(++seq), '', resto, '', '', '20.00', '2', '0'];
  const rows = [];
  for (let i = 0; i < 2; i++) rows.push(row('30/11/2026', 'Wok Time'));
  for (let i = 0; i < 5; i++) rows.push(row('01/12/2026', 'Wok Time'));
  rows.push(row('01/12/2026', ' wok  TIME ')); // casse/espaces : même alias
  for (let i = 0; i < 19; i++) rows.push(row('03/12/2026', 'Wok N Roll'));
  for (let i = 0; i < 3; i++) rows.push(row('03/12/2026', 'Resto Beta'));
  const w = bootKool({
    data: toCsv([
      ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
      ...rows
    ]),
    port: toCsv([['Restaurant', 'Ville', 'AM'], ['Wok N Roll', 'Aouina', 'Omar Beldi'], ['Resto Beta', 'Ariana', 'Nour Ali']]),
    comm: toCsv([['Restaurant', 'Commission'], ['Wok N Roll', '20'], ['Resto Beta', '15']]),
    items: toCsv([
      ['Order ID', 'Date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit Price', 'Discount Price', 'Original Price', 'Type'],
      ['9001', '30/11/2026', 'Wok Time', 'Food', 'Nouilles', 1, 20, 0, 20, 'Food']
    ])
  });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');

  // Helper : exact, insensible casse/espaces, pas de fuzzy.
  assert.equal(w.yassirAppliquerAliasRestaurant('Wok Time'), 'Wok N Roll');
  assert.equal(w.yassirAppliquerAliasRestaurant('  wok   time '), 'Wok N Roll');
  assert.equal(w.yassirAppliquerAliasRestaurant('Wok Time Express'), 'Wok Time Express');
  assert.equal(w.yassirAppliquerAliasRestaurant('Resto Beta'), 'Resto Beta');

  // Détails articles indexés sous le nom canonique.
  assert.ok(w.koolOrderItemsByResto.has('wok n roll'), 'détails Wok Time non indexés sous Wok N Roll');
  assert.ok(!w.koolOrderItemsByResto.has('wok time'), 'détails encore sous Wok Time');

  // Liste complète : un seul Wok N Roll à 27 livrées, AM Omar Beldi, pas de Wok Time.
  w.yassirSwitchTab('resto_analytics');
  await waitFor(() => w.document.getElementById('restoOrdersSummaryListBody').textContent.includes('Wok N Roll'));
  const listTxt = w.document.getElementById('restoOrdersSummaryListBody').textContent;
  assert.ok(!listTxt.includes('Wok Time'), 'Wok Time encore affiché séparément : ' + listTxt.slice(0, 300));
  const wokRow = [...w.document.querySelectorAll('#restoOrdersSummaryListBody tr')]
    .find((tr) => tr.textContent.includes('Wok N Roll'));
  assert.ok(wokRow, 'ligne Wok N Roll absente de la liste');
  assert.ok(wokRow.textContent.includes('Omar Beldi'), 'AM Wok N Roll != Omar Beldi : ' + wokRow.textContent);
  assert.ok(wokRow.textContent.includes('27'), 'Wok N Roll != 27 livrées (19+8) : ' + wokRow.textContent);
  const betaRow = [...w.document.querySelectorAll('#restoOrdersSummaryListBody tr')]
    .find((tr) => tr.textContent.includes('Resto Beta'));
  assert.ok(betaRow && betaRow.textContent.includes('3'), 'Resto Beta affecté par alias : ' + (betaRow && betaRow.textContent));
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// Régression 2026-12-10 : % Global Livré AM affichait 100 % (dénominateur
// = ses propres lignes portefeuille). Dénominateur = agrégats quotidiens
// serveur sommés par semaine : 27 livrées Omar / 270 global = 10,00 %.
test('Global Analysis AM : % Global Livré depuis agrégats serveur, pas 100 %', async () => {
  let seq = 7000;
  const rows = [];
  for (let i = 0; i < 27; i++) rows.push(['', '', '', '01/12/2026', String(++seq), '', 'Wok N Roll', '', '', '20.00', '2', '0']);
  const w = bootKool({
    data: toCsv([
      ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
      ...rows
    ]),
    port: toCsv([['Restaurant', 'Ville', 'AM'], ['Wok N Roll', 'Aouina', 'Omar Beldi']]),
    comm: toCsv([['Restaurant', 'Commission'], ['Wok N Roll', '20']]),
    items: toCsv([
      ['Order ID', 'Date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit Price', 'Discount Price', 'Original Price', 'Type'],
      ['7001', '01/12/2026', 'Wok N Roll', 'Food', 'Nouilles', 1, 20, 0, 20, 'Food']
    ]),
  });
  await login(w, 'omar.beldi', 'Omar-Test-12345');
  w.yassirSwitchBrand('kool');
  await waitFor(() => w.koolOrderItemsRawCount > 0, 30000);
  w.yassirApplyDatePreset('ALL');
  await wait(600);
  w.yassirSnapshotGlobalAggDaily = { kool: { '2026-12-01': { delivered: 270, foodDelivered: 270, marketDelivered: 0 } } };
  w.yassirRenderGlobalAnalysis();
  const txt = w.document.getElementById('globalAnalysisTableBody').textContent;
  assert.ok(txt.includes('week 49'), 'week 49 absente : ' + txt.slice(0, 300));
  assert.ok(txt.includes('10.00%'), '% Global Livré != 10,00 % : ' + txt.slice(0, 300));
  assert.ok(!txt.includes('100.00%'), '% Global Livré encore 100 % : ' + txt.slice(0, 300));
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- GMV Kool = J+L (décision proprio 2026-12-07, comme son Excel) ----
// Commande Kool livrée J=100 (Montant Hors Frais), L=20 (Remise coupons) :
// GMV Global = 120, panier (AOV) = 120, CA Global = taux 20 % × 120 = 24.
// Participation/Offres inchangées : L reste exclu de l'Offre/Participation.
test('GMV Kool J+L : Global GMV 120, AOV 120, CA 20% x 120 = 24', async () => {
  const w = bootKool({
    data: toCsv([
      ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
      ['', '', '', '16/11/2026', '8001', '', 'Resto Alpha', '', '', '100.00', '2', '20']
    ]),
    comm: toCsv([['Restaurant', 'Commission'], ['Resto Alpha', '20']]),
    port: toCsv([['Restaurant', 'Ville', 'AM'], ['Resto Alpha', 'Tunis', 'Omar Beldi']])
  });
  await login(w, 'proprio', 'Proprio-Test-123');
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirApplyDatePreset('ALL');
  w.yassirSwitchTab('global_analysis');
  await waitFor(() => w.document.getElementById('globalAnalysisTableBody').textContent.includes('120'));
  const gTxt = w.document.getElementById('globalAnalysisTableBody').textContent.replace(/\s+/g, ' ');
  assert.ok(gTxt.includes('120'), 'GMV Global Kool != J+L=120 : ' + gTxt.slice(0, 300));
  assert.ok(gTxt.includes('24'), 'CA Global Kool != 20% x 120 = 24 : ' + gTxt.slice(0, 300));
  // Liste restaurants : GMV livrées = 120 aussi (surface alignée).
  w.yassirSwitchTab('resto_analytics');
  await waitFor(() => w.document.getElementById('restoOrdersSummaryListBody').textContent.includes('Resto Alpha'));
  const alphaRow = [...w.document.querySelectorAll('#restoOrdersSummaryListBody tr')]
    .find((tr) => tr.textContent.includes('Resto Alpha'));
  assert.ok(alphaRow && alphaRow.textContent.includes('120'), 'GMV liste restaurants != 120 : ' + (alphaRow && alphaRow.textContent));
  // CA KPI dashboard unifié J+L (décision proprio 2026-12-07) :
  // moteur CA = taux 20 % × (J+L=120) = 24, plus 20 % × J = 20.
  w.yassirSwitchTab('dashboard');
  await wait(400);
  const caKpiTxt = (w.document.getElementById('kpiCaBreakdown') || {}).textContent || '';
  assert.ok(caKpiTxt.includes('24'), 'CA KPI Kool != 24 (J+L) : ' + caKpiTxt);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Calculateur Flat / Tout à X (décision proprio 2026-12-07) ----
test('Calculateur Flat/Tout : participation DT, max commission plafonnée remise', async () => {
  const w = bootKool({
    data: toCsv([
      ['Annulé', '', 'Raison annulation', 'Date', 'N° commande', '', 'Restaurant', '', '', 'Montant HT', 'Frais livraison', 'Remise'],
      ['', '', '', '16/11/2026', '9001', '', 'Resto Alpha', '', '', '20.00', '2', '0']
    ]),
    comm: toCsv([['Restaurant', 'Commission'], ['Resto Alpha', '20']]),
    port: toCsv([['Restaurant', 'Ville', 'AM'], ['Resto Alpha', 'Tunis', 'Omar Beldi']]),
    items: toCsv([
      ['Order ID', 'Date', 'Restaurant', 'Category', 'Article', 'Quantity', 'Unit Price', 'Discount Price', 'Original Price', 'Type'],
      ['9001', '16/11/2026', 'Resto Alpha', 'Food', 'Plat Test', 1, 20, 0, 20, 'Food']
    ])
  });
  await login(w, 'proprio', 'Proprio-Test-123');
  // Pure : prix 20, flat 6, commission 20 % -> net 14, commission 2.8, max 2.8
  const flat = w.yassirCalcParticipationDt(20, 20, 6, null);
  assert.equal(flat.prixNet, 14); assert.equal(flat.commission, 2.8);
  assert.equal(flat.participationMaxDt, 2.8); assert.equal(flat.partPlateforme, 2.8);
  assert.equal(flat.partRestaurant, 3.2); assert.equal(flat.plateformeNet, 0);
  // Manuelle DT > commission : plafonnée remise, net négatif, jamais bloqué
  const flatMan = w.yassirCalcParticipationDt(20, 20, 6, 5);
  assert.equal(flatMan.partPlateforme, 5); assert.equal(flatMan.plateformeNet, -2.2);
  // Tout à 9.9 prix 20 -> remise 10.1 ; article prix 8 tout 10 -> remise 0
  const tout = w.yassirCalcParticipationDt(20, 20, Math.max(0, 20 - 9.9), null);
  assert.equal(tout.montantRemise, 10.1); assert.equal(tout.prixNet, 9.9);
  const dejaBas = w.yassirCalcParticipationDt(8, 20, Math.max(0, 8 - 10), null);
  assert.equal(dejaBas.montantRemise, 0); assert.equal(dejaBas.prixNet, 8);
  // UI modes exclusifs + export filename
  await w.yassirSyncKoolSheets(true);
  w.yassirSwitchBrand('kool');
  await wait(600);
  w.yassirSwitchTab('calculateur');
  await wait(400);
  w.yassirCalcSetMode('flat');
  w.yassirCalcSetFlat(6);
  await wait(300);
  assert.equal(w.document.getElementById('calcFlatControls').style.display, '');
  assert.equal(w.document.getElementById('calcPartDtControls').style.display, '');
  assert.ok(w.yassirCalcConstruireExport().fileName.includes('Flat6DT'), 'export Flat');
  // Participation % Flat (2026-12-07 soir) : flat 6 prix 20 commission
  // 20 % net 14, part 10 % du net = 1.4 DT, max % = 20.
  const flatPct = w.yassirCalcParticipationDt(20, 20, 6, null, 'pct', 10);
  assert.equal(flatPct.participationMaxPct, 20);
  assert.equal(flatPct.partPlateforme, 1.4);
  assert.equal(flatPct.participationPct, 10);
  const flatPctMax = w.yassirCalcParticipationDt(20, 20, 6, null, 'pct', null);
  assert.equal(flatPctMax.partPlateforme, 2.8, 'pct vide = max commission plafonnée remise');
  w.yassirCalcSetMode('tout');
  w.yassirCalcSetTout(9.9);
  await wait(300);
  assert.ok(w.yassirCalcConstruireExport().fileName.includes('ToutA9.9'), 'export ToutA');
  // Champ libre Tout à 12.5 : prix 20 -> remise 7.5, export ToutA12.5
  w.yassirCalcSetToutLibre('12.5');
  await wait(300);
  const expLibre = w.yassirCalcConstruireExport();
  assert.ok(expLibre.fileName.includes('ToutA12.5'), 'export ToutA libre : ' + expLibre.fileName);
  assert.ok(expLibre.rows.flat().includes(7.5), 'remise libre 7.5 absente export');
  // Bouton 10 efface le champ libre
  w.yassirCalcSetTout(10);
  await wait(200);
  assert.ok(w.yassirCalcConstruireExport().fileName.includes('ToutA10'), 'bouton efface libre');
  // Toggle participation % : colonnes/export en %
  w.yassirCalcSetMode('flat');
  w.yassirCalcSetPartUnite('pct');
  await wait(300);
  assert.equal(w.document.getElementById('calcPartUniteControls').style.display, '');
  assert.equal(w.document.getElementById('calcPartPctControls').style.display, '');
  assert.equal(w.document.getElementById('calcPartDtControls').style.display, 'none');
  const expPct = w.yassirCalcConstruireExport();
  assert.ok(expPct.fileName.includes('PartPct'), 'export PartPct : ' + expPct.fileName);
  assert.ok(expPct.headers.some((h) => h.includes('Participation max proposée (%)')), 'header %');
  w.yassirCalcSetPartUnite('dt');
  await wait(200);
  assert.ok(w.yassirCalcConstruireExport().headers.some((h) => h.includes('Participation max proposée (DT)')), 'header DT retour');
  w.yassirCalcSetMode('pct');
  await wait(200);
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Cache serveur : UI proprio-only (mode off par défaut, AM inchangés) ----
test('cache serveur : panneau proprio, statut, mode all avec confirm, AM sans accès', async () => {
  store.delete('snapshot:mode');
  const w = boot();
  await login(w, 'proprio', 'Proprio-Test-123');
  assert.equal(w.document.getElementById('syncSection').classList.contains('hidden'), false, 'section sync proprio visible');
  assert.ok(w.document.getElementById('btnSyncServeur'), 'bouton Sync serveur absent');
  assert.ok(w.document.getElementById('btnSnapshotRollback'), 'bouton rollback absent');
  // Rendu statut complet
  w.yassirSnapshotRenderStatus({ snapshotMode: 'off', activeVersion: 'snap-test', building: { version: 'snap-test2', startedAt: new Date().toISOString(), chunks: 42 }, finishedAt: new Date().toISOString(), counts: { 'yassir:data-nov': 1234 }, skippedTabs: ['kool:details-kool:30-06 dec'], lastCron: { at: new Date().toISOString(), result: 'started' }, reusedChunks: 400, kvWrites: 25 });
  const txt = w.document.getElementById('snapshotStatus').textContent;
  assert.ok(txt.includes('Mode : off') && txt.includes('snap-test') && txt.includes('42 tranches') && txt.includes('1'), 'statut incomplet : ' + txt);
  assert.ok(txt.includes('Onglets ignorés') && txt.includes('kool:details-kool:30-06 dec'), 'onglets ignorés invisibles : ' + txt);
  assert.ok(txt.includes('Dernier cron') && txt.includes('400 tranches réutilisées'), 'cron/incrémental invisibles : ' + txt);
  // Échec snapshot visible (régression live : building disparu sans erreur)
  w.yassirSnapshotRenderStatus({ snapshotMode: 'off', activeVersion: null, building: null, failedVersion: 'snap-ko', lastError: 'Quota Google Sheets dépassé.', lastFailed: { step: 'yassir:data-nov:Novembre:3' } });
  const txtKo = w.document.getElementById('snapshotStatus').textContent;
  assert.ok(txtKo.includes('Dernier échec') && txtKo.includes('snap-ko') && txtKo.includes('Quota'), 'échec snapshot invisible : ' + txtKo);
  // Mode all refusé au confirm : aucun changement serveur
  w.confirm = () => false;
  await w.yassirSnapshotSetMode('all');
  assert.equal(store.get('snapshot:mode') || 'off', 'off', 'mode all appliqué sans confirm');
  // Mode all accepté puis retour off
  w.confirm = () => true;
  await w.yassirSnapshotSetMode('all');
  assert.equal(store.get('snapshot:mode'), 'all');
  await w.yassirSnapshotSetMode('off');
  assert.equal(store.get('snapshot:mode'), 'off');
  // AM : section cachée, actions no-op
  const w2 = boot();
  await login(w2, 'omar.beldi', 'Omar-Test-12345');
  assert.equal(w2.document.getElementById('syncSection').classList.contains('hidden'), true, 'section sync visible AM');
  w2.confirm = () => true;
  await w2.yassirSnapshotSetMode('all');
  assert.equal(store.get('snapshot:mode'), 'off', 'AM a changé le mode');
  assert.equal(await w2.yassirSnapshotRefreshStatus(), null, 'AM a lu le statut');
  // AM navigateur neuf, mode proprio : base sheets (pas snapshot 404 en boucle)
  store.set('snapshot:mode', 'proprio');
  const w3 = boot();
  await login(w3, 'omar.beldi', 'Omar-Test-12345');
  assert.equal(await w3.yassirSnapshotBase(), '/api/sheets/', 'AM en mode proprio dirigé vers snapshot');
  store.set('snapshot:mode', 'off');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// ---- Snapshot parallèle : AM neuf, tranches en lots (timing simulé) ----
test('snapshot parallèle : 24 tranches en lots de 12, ordre préservé, < séquentiel', async () => {
  store.set('snapshot:mode', 'off');
  const w = boot();
  await login(w, 'omar.beldi', 'Omar-Test-12345');
  store.set('snapshot:mode', 'all');
  w.yassirSnapshotBaseReset();
  let inFlight = 0; let maxInFlight = 0;
  const origCall = w.PulseAuth.call;
  w.PulseAuth.call = (method, path) => {
    if (path === '/api/snapshot/status') return Promise.resolve({ snapshotMode: 'all', activeVersion: 'v-test' });
    if (path.includes('tabs=1')) return Promise.resolve({ tabs: ['Novembre'], snapshotVersion: 'v-test' });
    const m = path.match(/slice=(\d+)/);
    const slice = m ? Number(m[1]) : 0;
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise((resolve, reject) => setTimeout(() => {
      inFlight -= 1;
      if (slice >= 24) { const e = new Error('chunk absent'); e.status = 404; reject(e); return; }
      resolve({ headers: ['order id', 'restaurant name'], rows: [['cmd-' + slice, 'Resto ' + slice]], done: slice === 23, snapshotVersion: 'v-test' });
    }, 50));
  };
  const t0 = Date.now();
  const rows = await w.yassirLireFeuilleViaApiTranches('data-nov', { brand: 'yassir' });
  const elapsed = Date.now() - t0;
  w.PulseAuth.call = origCall;
  store.set('snapshot:mode', 'off');
  assert.equal(rows.length, 25, 'en-têtes + 24 tranches : ' + rows.length);
  assert.equal(rows[1][0], 'cmd-0');
  assert.equal(rows[24][0], 'cmd-23', 'ordre des tranches préservé');
  assert.ok(maxInFlight >= 8, 'concurrence insuffisante : ' + maxInFlight);
  assert.ok(elapsed < 600, 'trop lent (séquentiel = 1200 ms) : ' + elapsed + ' ms');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});

// Bug live 2026-12-08 : vue Global AM, période 01–03/12 affichait le
// total Tout (103 646) et CA/offres du portefeuille. Les agrégats
// quotidiens serveur doivent suivre la période ; l'onglet portefeuille
// reste inchangé.
test('Global AM par période : agrégats quotidiens, portefeuille inchangé', async () => {
  store.set('snapshot:mode', 'all');
  const w = boot();
  await login(w, 'omar.beldi', 'Omar-Test-12345');
  const day = (received, delivered, ca, offres) => ({
    received, delivered, foodReceived: received, foodDelivered: delivered,
    marketReceived: 0, marketDelivered: 0, gmvDelivered: received * 10,
    caDelivered: ca, caReceived: ca, offres, offresRestos: ['aaaa1111', 'bbbb2222'],
  });
  w.yassirSnapshotGlobalAggDaily = {
    yassir: {
      '2026-12-01': day(100, 80, 500, 10),
      '2026-12-02': day(200, 150, 700, 20),
      '2026-12-05': day(1000, 900, 9000, 90),
    },
  };
  w.document.getElementById('filterDateStart').value = '2026-12-01';
  w.document.getElementById('filterDateEnd').value = '2026-12-03';
  w.yassirOnDateRangeChange();
  w.yassirSelectAmFilter('Omar Beldi');
  const portfolioTotal = w.document.getElementById('kpiTotalOrders').textContent;
  w.yassirSelectAmFilter('ALL');
  // Période 01–03/12 : 100 + 200 = 300, pas le total Tout (1300).
  assert.equal(w.document.getElementById('kpiTotalOrders').textContent.replace(/\s/g, ''), '300',
    'Global période != somme quotidienne : ' + w.document.getElementById('kpiTotalOrders').textContent);
  assert.ok(w.document.getElementById('kpiTotalCa').textContent.replace(/\s/g, '').includes('1200'),
    'CA Global période != 500+700 : ' + w.document.getElementById('kpiTotalCa').textContent);
  assert.equal(w.document.getElementById('kpiOffresTotal').textContent.replace(/\s/g, ''), '30',
    'Offres Global période != 10+20');
  // Retour portefeuille : inchangé (lignes filtrées, pas les agrégats).
  w.yassirSelectAmFilter('Omar Beldi');
  assert.equal(w.document.getElementById('kpiTotalOrders').textContent, portfolioTotal,
    'onglet portefeuille modifié par les agrégats Global');
  store.set('snapshot:mode', 'off');
  assert.equal(errors.length, 0, 'erreurs JS : ' + JSON.stringify(errors));
});
