// Cache serveur (phase 0+1, parallèle) — snapshot immuable en KV,
// coordonné par un Durable Object. snapshotMode défaut « off » : le site
// actuel est inchangé tant que le propriétaire n'active pas le mode.
// Phase 0 (spike Node, valeurs synthétiques) : tranche Yassir 500 lignes
// x113 col ≈ 0,64 Mo JSON / ~5,6 ms stringify ; 1 000 lignes ≈ 11 ms
// (plafond CPU gratuit 10 ms) → Yassir data = 500, autres sources = 2 000.
import {
  SHEET_SOURCES, getSheetsSlice, getSheetsTabs, resolveSourcePlan,
  listAllowedTabs, sliceContextFromHeaders, sliceFilterRows, normalizeName, canonicalRestaurantName,
} from './sheets.js';

export const SNAPSHOT_SLICE_ROWS = { 'data-oct': 500, 'data-nov': 500 };
export const SNAPSHOT_DEFAULT_SLICE = 2000;
// Quota Sheets : 60 lectures/min/compte. Le front espace ses tranches de
// 2 s ; à 1,1 s l'alarme dépassait le quota (sonde en-têtes + tranche =
// parfois 2 lectures) → 429, et UNE erreur abandonnait toute la version
// sans rien afficher (constaté en live le 2026-12-07). D'où : 2,1 s entre
// tranches + reprises avec attente (65 s sur 429) avant abandon.
export const SNAPSHOT_ALARM_MS = 2100;
export const SNAPSHOT_MAX_RETRIES = 5;
// Incrémental horaire : les petites feuilles (portefeuilles, commissions,
// offres, bogof, budget, statuts) sont réécrites à chaque run (changements
// proprio visibles vite) ; les grosses sources réutilisent les chunks KV
// inchangés (hash par tranche dans le manifeste), seuls les chunks modifiés
// sont réécrits. Budget écritures KV gratuit = 1 000/j : garde à 900/j
// (marge comptes/journal), abandon propre sans bascule si dépassé.
export const SNAPSHOT_SMALL_SOURCES = ['portfolios', 'commissions', 'offres', 'bogof', 'budget', 'statuts'];
export const SNAPSHOT_KV_WRITE_BUDGET_DAY = 900;
export const SNAPSHOT_CRON = '0 * * * *';

// Hash rapide non cryptographique (cyrb53 double) du JSON d'une tranche :
// détecte un chunk inchangé sans relire KV. Collision négligeable ici.
export function hashSnapshotChunk(str) {
  let h1 = 0xdeadbeef; let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}
export function snapshotSliceMetaKey(brand, source, tab, slice) {
  return `${brand}:${source}:${encodeURIComponent(tab)}:${slice}`;
}
// Version KV réelle d'une tranche : réutilisée (ancienne version) ou
// écrite dans la version du manifeste. Manifestes pré-incrémental : repli
// sur manifest.version.
export function snapshotSliceVersion(manifest, brand, source, tab, slice) {
  const meta = manifest && manifest.sliceMeta
    && manifest.sliceMeta[snapshotSliceMetaKey(brand, source, tab, slice)];
  return (meta && meta.v) || (manifest && manifest.version);
}
// Sources par marque (miroir des usages front).
export const SNAPSHOT_PLAN = [
  ...['portfolios', 'commissions', 'offres', 'bogof', 'budget', 'statuts', 'hist2025', 'data-oct', 'data-nov']
    .map((source) => ({ brand: 'yassir', source })),
  ...['portfolios', 'commissions', 'offres', 'bogof', 'budget', 'hist2025', 'details-kool', 'data-kool']
    .map((source) => ({ brand: 'kool', source })),
];

export function snapshotChunkKey(version, brand, source, tab, slice) {
  return `snap:${version}:${brand}:${source}:${encodeURIComponent(tab)}:${slice}`;
}
export function snapshotManifestKey(version) { return `snap:${version}:manifest`; }

// Limite valeur Durable Object SQLite = 2 Mo : SQLITE_TOOBIG constaté en
// live 2026-12-09 à kool:details-kool:Feuille 2:14, quand les candidats
// offre Kool (~35 000 commandes) étaient persistés en UNE valeur
// aggMatchedKool. On persiste désormais en DELTA chunké : seules les
// commandes modifiées par la tranche, en valeurs ≤ 512 Ko, meta petite.
export const DO_STORAGE_VALUE_MAX_BYTES = 512 * 1024;
export function chunkAggMatchedEntries(entries, maxBytes = DO_STORAGE_VALUE_MAX_BYTES) {
  const chunks = []; let cur = []; let size = 2;
  for (const e of entries || []) {
    const s = JSON.stringify(e).length + 1;
    if (cur.length && size + s > maxBytes) { chunks.push(cur); cur = []; size = 2; }
    cur.push(e); size += s;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}
export async function saveAggMatchedDelta(storage, version, matched) {
  const dirty = matched && matched._dirty ? [...matched._dirty] : [];
  if (!dirty.length) return 0;
  const entries = dirty.filter((oid) => matched.has(oid)).map((oid) => [oid, matched.get(oid)]);
  const meta = await storage.get('aggMatchedKool');
  const chunks = meta && meta.version === version && Array.isArray(meta.chunks) ? [...meta.chunks] : [];
  let seq = meta && meta.version === version ? (meta.nextSeq || chunks.length) : 0;
  for (const part of chunkAggMatchedEntries(entries)) {
    const key = `aggMatchedKool:${version}:${seq++}`;
    await storage.put(key, part);
    chunks.push(key);
  }
  await storage.put('aggMatchedKool', { version, chunks, nextSeq: seq });
  matched._dirty.clear();
  return entries.length;
}
export async function loadAggMatched(storage, version) {
  const meta = await storage.get('aggMatchedKool');
  const matched = new Map();
  if (!meta || meta.version !== version) return matched;
  if (Array.isArray(meta.entries)) { // ancien format (pré-chunk)
    for (const [oid, cands] of meta.entries) matched.set(oid, cands);
    return matched;
  }
  for (const key of meta.chunks || []) {
    const part = await storage.get(key);
    if (Array.isArray(part)) for (const [oid, cands] of part) matched.set(oid, cands);
  }
  return matched;
}
export async function deleteAggMatched(storage) {
  const meta = await storage.get('aggMatchedKool');
  if (meta && Array.isArray(meta.chunks)) {
    for (const key of meta.chunks) await storage.delete(key);
  }
  await storage.delete('aggMatchedKool');
}
// lastFailed : résumé seul, jamais l'état complet (aggCtx, agrégats,
// sliceMeta) — même garde SQLITE_TOOBIG.
export function snapshotFailureSummary(b, reason) {
  return {
    version: b && b.version, failedVersion: b && b.version,
    failedAt: new Date().toISOString(), step: (b && b.step) || null,
    counts: (b && b.counts) || {}, chunks: (b && b.chunks) || 0,
    skippedTabs: (b && b.skippedTabs) || [], reason, lastError: reason,
  };
}

export async function getSnapshotMode(env) {
  const m = await env.PULSE_KV.get('snapshot:mode');
  return ['off', 'proprio', 'all'].includes(m) ? m : 'off';
}

function coordinator(env) {
  if (!env.SYNC_COORDINATOR) return null;
  return env.SYNC_COORDINATOR.get(env.SYNC_COORDINATOR.idFromName('global'));
}
export async function snapshotState(env) {
  const stub = coordinator(env);
  if (!stub) return { activeVersion: null, building: null, manifest: null, lastFailed: null };
  const res = await stub.fetch('https://do/state');
  return res.json();
}

// Validation avant bascule : aucun échec dur (failedTabs = reprises
// épuisées), anti-rétrécissement par source (nouveau total < 95 % de
// l'ancien = refus, leçon synchro partielle 06/12). Les onglets ignorés
// (skippedTabs : en-têtes invalides/vides, ex. onglet « 30-06 dec » du
// classeur Détails portant les en-têtes Data Kool, constaté en live le
// 2026-12-07 après 324 tranches) ne bloquent PAS la bascule — le front
// les ignore de la même façon ; l'anti-rétrécissement reste le garde-fou
// si un onglet ignoré contenait en fait beaucoup de données valides.
export function validateSnapshot(manifest, previousManifest) {
  if (!manifest || manifest.failedTabs > 0) return { ok: false, reason: 'onglet en échec' };
  if (previousManifest && previousManifest.counts) {
    for (const k of Object.keys(previousManifest.counts)) {
      const oldN = previousManifest.counts[k] || 0;
      const newN = (manifest.counts && manifest.counts[k]) || 0;
      if (oldN > 100 && newN < oldN * 0.95) return { ok: false, reason: `rétrécissement ${k}: ${oldN} -> ${newN}` };
    }
  }
  return { ok: true };
}

// ---------- Agrégats globaux quotidiens (vue Global AM par période) ----------
// Le front AM ne reçoit que les lignes de son portefeuille ; les KPI
// « Global » viennent d'agrégats marque accumulés ici pendant la synchro
// serveur, PAR JOUR opérationnel (00:00–01:30 = veille, comme le front),
// pour que le filtre de période s'applique aussi en vue Global.
// Aucune ligne ne fuite : seuls des totaux journaliers sont exposés.
const aggNorm = (s) => String(s ?? '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const aggNormSpace = (s) => aggNorm(s).replace(/\s+/g, ' ').trim();
const aggAlias = (name) => (aggNormSpace(name) === 'wok time' ? 'Wok N Roll' : String(name ?? '').trim());
function aggNum(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) <= 1e7 ? v : 0;
  const str = String(v).replace(/\s+/g, '');
  if (/^\d{4}[-/](0?[1-9]|1[0-2])[-/]([0-2]?[0-9]|3[01])/.test(str)
    || /^([0-2]?[0-9]|3[01])[./](0?[1-9]|1[0-2])[./]\d{2,4}/.test(str)
    || /^(0?[1-9]|1[0-2])\/([0-2]?[0-9]|3[01])\/\d{2,4}/.test(str)) return 0;
  const decPos = Math.max(str.lastIndexOf(','), str.lastIndexOf('.'));
  let parsed;
  if (decPos === -1) parsed = parseFloat(str.replace(/[^0-9\-+]/g, ''));
  else {
    const intPart = str.slice(0, decPos).replace(/[^0-9\-+]/g, '');
    const decPart = str.slice(decPos + 1).replace(/[^0-9]/g, '');
    parsed = parseFloat((intPart || '0') + '.' + (decPart || '0'));
  }
  return Number.isFinite(parsed) && Math.abs(parsed) <= 1e7 ? parsed : 0;
}
function aggPct(v) {
  if (v === null || v === undefined || v === '') return 0;
  const num = typeof v === 'number' ? v : parseFloat(String(v).replace(/%/g, '').replace(',', '.').trim());
  if (!Number.isFinite(num)) return 0;
  return num > 0 && num < 1 ? Number((num * 100).toFixed(4)) : num;
}
function aggTodayIso() {
  // Jour local proprio (Africa/Tunis), comme getTodayIsoLocal front.
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Tunis' }).format(new Date());
  } catch (e) { return new Date().toISOString().slice(0, 10); }
}
// Réplique exacte de parseOrderDayToIsoDate front (09-indexeddb.js),
// garde « date future » incluse : une Start/End Date future vaut ''
// côté front (pas de filtre), un order day futur est rejeté à la fusion.
export function aggParseIsoDate(val) {
  if (val === null || val === undefined || val === '') return '';
  const todayIso = aggTodayIso();
  let iso = '';
  if (typeof val === 'number' && val > 25569) {
    const dt = new Date(Math.round((val - 25569) * 86400000));
    iso = dt.toISOString().slice(0, 10);
  } else {
    const str = String(val).trim();
    if (!str) return '';
    let m = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) {
      iso = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    } else if ((m = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/))) {
      const p1 = +m[1]; const p2 = +m[2];
      const candDdMm = (p2 >= 1 && p2 <= 12 && p1 >= 1 && p1 <= 31)
        ? `${m[3]}-${String(p2).padStart(2, '0')}-${String(p1).padStart(2, '0')}` : '';
      const candMmDd = (p1 >= 1 && p1 <= 12 && p2 >= 1 && p2 <= 31)
        ? `${m[3]}-${String(p1).padStart(2, '0')}-${String(p2).padStart(2, '0')}` : '';
      if (candDdMm && candDdMm <= todayIso) iso = candDdMm;
      else if (candMmDd && candMmDd <= todayIso) iso = candMmDd;
      else iso = candDdMm || candMmDd;
    } else if ((m = str.match(/^Date\((\d+),(\d+),(\d+)/))) {
      const gY = +m[1];
      if (gY >= 2020 && gY <= 2035) iso = `${gY}-${String(+m[2] + 1).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
    } else if (/\b20\d{2}\b/.test(str)) {
      const parsed = Date.parse(str);
      if (!Number.isNaN(parsed)) {
        const dObj = new Date(parsed);
        const yr = dObj.getFullYear();
        if (yr >= 2020 && yr <= 2035) {
          iso = `${yr}-${String(dObj.getMonth() + 1).padStart(2, '0')}-${String(dObj.getDate()).padStart(2, '0')}`;
        }
      }
    }
  }
  if (iso && iso > todayIso) iso = '';
  return iso;
}
function aggOperationalIso(calendarIso, timeVal) {
  if (!calendarIso) return '';
  const m = String(timeVal ?? '').match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return calendarIso;
  const sec = (+m[1]) * 3600 + (+m[2]) * 60 + (+(m[3] || 0));
  if (sec > 90 * 60) return calendarIso;
  const dt = new Date(calendarIso + 'T00:00:00Z');
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}
function aggHeaderIdx(headers) {
  const norm = (headers || []).map((h) => aggNorm(h));
  const first = (name) => norm.indexOf(name);
  const last = (name) => norm.lastIndexOf(name);
  return { norm, first, last };
}
export function emptyAggCtx() {
  return {
    yassir: { commissions: {}, rules: [] },
    kool: { commissions: {}, rules: [], bogof: [] },
  };
}
// Contexte petit (commissions + règles) accumulé tranche par tranche,
// persisté dans `building` : survit à une éviction du Durable Object.
export function aggIngestContext(ctx, brand, source, headers, rows) {
  if (!ctx[brand]) return;
  const { norm } = aggHeaderIdx(headers);
  const appIdx = norm.indexOf('app');
  const brandOk = (row) => {
    if (appIdx === -1) return true;
    const v = aggNorm(row[appIdx]);
    return !v || v === brand;
  };
  if (source === 'commissions') {
    let iRest = norm.findIndex((h) => h.includes('restaurant') || h.includes('partenaire') || h.includes('nom') || h.includes('store'));
    let iRate = norm.findIndex((h) => h.includes('commission') || h.includes('taux') || h.includes('%') || h.includes('facture'));
    if (iRest === -1) iRest = 0;
    if (iRate === -1) iRate = 1;
    for (const row of rows || []) {
      if (!row || !brandOk(row)) continue;
      const name = String(row[iRest] ?? '').trim().toLowerCase();
      let rate = aggNum(String(row[iRate] ?? '').replace(/%/g, ''));
      if (rate > 0 && rate < 1) rate = Number((rate * 100).toFixed(4));
      if (name && name !== 'restaurant' && name !== 'restaurant name' && rate > 0) ctx[brand].commissions[name] = rate;
    }
  } else if (source === 'offres') {
    const find = (pred, dflt = -1) => { const i = norm.findIndex(pred); return i === -1 ? dflt : i; };
    const iResto = find((h) => h.includes('restaurant') || h.includes('partenaire') || h.includes('store') || h.includes('enseigne') || h.includes('nom'), 1);
    const iTag = find((h) => h === 'tag' || h.includes('type') || h.includes('categorie') || h.includes('offre'));
    const iDetails = find((h) => h.includes('detail') || h.includes('libelle') || h.includes('description') || h.includes('condition'));
    const iStart = find((h) => h.includes('start') || h.includes('debut'));
    const iEnd = find((h) => h.includes('end') || h.includes('fin') || h.includes('expiration'));
    const iPeriode = find((h) => h.includes('periode') || h.includes('campagne'));
    for (const row of rows || []) {
      if (!row || !brandOk(row)) continue;
      const name = aggAlias(row[iResto]);
      if (!name || aggNorm(name) === 'restaurant' || aggNorm(name) === 'restaurant name') continue;
      let startDate = iStart !== -1 ? aggParseIsoDate(row[iStart]) : '';
      let endDate = iEnd !== -1 ? aggParseIsoDate(row[iEnd]) : '';
      const periode = iPeriode !== -1 ? String(row[iPeriode] ?? '').trim() : '';
      if ((!startDate || !endDate) && periode) {
        const rm = periode.match(/(\d{1,4}[/-]\d{1,2}[/-]\d{1,4})\s*(?:->|-|au|to)\s*(\d{1,4}[/-]\d{1,2}[/-]\d{1,4})/i);
        if (rm) { startDate = startDate || aggParseIsoDate(rm[1]); endDate = endDate || aggParseIsoDate(rm[2]); }
      }
      ctx[brand].rules.push({
        restaurant: name.toLowerCase(), restaurantNorm: aggNorm(name),
        tag: iTag !== -1 ? String(row[iTag] ?? '').trim() : '',
        details: iDetails !== -1 ? String(row[iDetails] ?? '').trim() : '',
        startDate, endDate, periode,
      });
    }
  } else if (source === 'bogof' && brand === 'kool') {
    const find = (pred) => norm.findIndex(pred);
    const iResto = find((h) => h === 'restaurant' || h === 'restaurant name');
    const iArticle = find((h) => h === 'article');
    let iPart = find((h) => h.includes('participation 2eme article'));
    if (iPart === -1) iPart = find((h) => h.includes('participation'));
    if (iResto === -1 || iArticle === -1 || iPart === -1) return;
    for (const row of rows || []) {
      if (!row) continue;
      const name = aggAlias(row[iResto]);
      const article = String(row[iArticle] ?? '').trim();
      if (!name || !article || !(aggNum(row[iPart]) > 0)) continue;
      ctx.kool.bogof.push({ restaurant: name, restaurantNorm: aggNorm(name), articleNorm: aggNormSpace(article) });
    }
  }
}
function aggArticleCorrespond(a, b) {
  // Réplique articleCorrespond front (04-state.js) : égalité, inclusion
  // bidirectionnelle (plus courte >= 4), puis repli noms nettoyés.
  if (!a || !b) return false;
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const clean = (x) => x.replace(/^\d+\s*x?\s+/, '').split(' = ')[0]
    .replace(/\s+(achete|achetee|achetes|offert|offerte|offerts)$/, '').trim();
  const ca = clean(a); const cb = clean(b);
  if (!ca || !cb) return false;
  if (ca === cb) return true;
  if (Math.min(ca.length, cb.length) < 4) return false;
  return ca.includes(cb) || cb.includes(ca);
}
function aggEstTouteLaCarte(rl) {
  const combined = aggNorm(`${rl.tag || ''} ${rl.details || ''} ${rl.periode || ''}`);
  if (!combined) return true;
  if (['article', 'pack', 'bogof', 'menu specifique', 'produit', 'super promo'].some((k) => combined.includes(k))) return false;
  return true;
}
// Détails Kool (lus AVANT data-kool dans le plan) : candidats offre par
// commande, vérifiés à la lecture data-kool contre le restaurant de la
// COMMANDE et la date de commande — réplique evaluerOffreKoolPourCommande
// front : les règles article sont celles du restaurant de la commande
// (le restaurant de la ligne détail est ignoré), les règles Bogof sont
// présélectionnées par restaurant de commande puis doivent égaler le
// restaurant de la ligne détail. L'ancien matching par restaurant de
// ligne détail seul perdait les commandes dont le nom détail diffère
// (branche/accents) : offres Kool 01-03/12 = 1 587 vs 1 659 proprio.
// matched : Map oidLower -> [{kind, restoLow, restoNorm, startDate, endDate}]
export function aggIngestKoolDetails(ctx, headers, rows, matched) {
  const { norm } = aggHeaderIdx(headers);
  const idx = (names, dflt) => { for (const n of names) { const i = norm.indexOf(n); if (i !== -1) return i; } return dflt; };
  const iOid = idx(['order_id', 'order id', 'n commande'], 0);
  const iResto = idx(['restaurant'], 2);
  const iCat = idx(['category', 'categorie'], 3);
  const iArt = idx(['article'], 4);
  const iQty = idx(['quantity', 'quantite'], 5);
  const iUnit = idx(['unit price'], 6);
  const iDisc = idx(['discount price'], 7);
  const iOrig = idx(['original price'], 8);
  const iType = idx(['type'], 9);
  const articleRules = ctx.kool.rules.filter((rl) => !aggEstTouteLaCarte(rl));
  // Déduplication commande|article première ligne gagne, comme
  // indexKoolOrderItemsRows front.
  if (!matched.seenDetailKeys) matched.seenDetailKeys = new Set();
  const addCandidate = (oid, cand) => {
    if (!matched.has(oid)) matched.set(oid, []);
    const arr = matched.get(oid);
    const key = `${cand.kind}|${cand.restoLow}|${cand.startDate}|${cand.endDate}`;
    if (!arr.some((c) => `${c.kind}|${c.restoLow}|${c.startDate}|${c.endDate}` === key)) {
      arr.push(cand);
      if (!matched._dirty) matched._dirty = new Set();
      matched._dirty.add(oid);
    }
  };
  for (const row of rows || []) {
    if (!row) continue;
    const oidRaw = String(row[iOid] ?? '').trim();
    const artRaw = String(row[iArt] ?? '').trim();
    if (!oidRaw && !artRaw) continue;
    const dedupeKey = `${aggNorm(oidRaw)}|${aggNorm(artRaw)}`;
    if (matched.seenDetailKeys.has(dedupeKey)) continue;
    matched.seenDetailKeys.add(dedupeKey);
    const oid = oidRaw.toLowerCase();
    if (!oid) continue;
    const resto = aggAlias(row[iResto]);
    const restoLow = resto.toLowerCase();
    const catNorm = aggNorm(row[iCat]);
    const artNorm = aggNormSpace(row[iArt]);
    if (!artNorm) continue;
    const qty = aggNum(row[iQty]) || 1;
    const unit = aggNum(row[iUnit]); const disc = aggNum(row[iDisc]);
    const orig = aggNum(row[iOrig]) || unit;
    if (aggNorm(row[iType]).includes('extra') && unit === 0 && disc === 0 && orig === 0) continue;
    if (orig * qty <= 0) continue;
    // Bogof : règle du restaurant de la ligne détail (exact, minuscules),
    // comme calculerParticipationArticlesCommandeKool.
    if (catNorm.includes('buy 1 get 1') || catNorm.includes('bogof')) {
      for (const rb of ctx.kool.bogof) {
        if (rb.restaurant.trim().toLowerCase() !== restoLow) continue;
        if (aggArticleCorrespond(artNorm, rb.articleNorm)) {
          addCandidate(oid, {
            kind: 'bogof', restoLow: rb.restaurant.trim().toLowerCase(),
            restoNorm: rb.restaurantNorm || aggNorm(rb.restaurant), startDate: '', endDate: '',
          });
        }
      }
    }
    // Article : toute règle article dont le libellé matche ; le restaurant
    // de la règle sera confronté à celui de la commande en data-kool.
    const isDiscounted = (disc > 0 && disc < orig) || catNorm.includes('super promo');
    for (const rl of articleRules) {
      const det = aggNormSpace(rl.details || ''); const tag = aggNormSpace(rl.tag || '');
      let applied = artNorm === det || artNorm === tag
        || (aggNormSpace(catNorm) === 'super promo' && (['super promo', 'pack'].includes(det) || ['super promo', 'pack'].includes(tag)));
      if (!applied && (det.includes('pack') || det.includes('bogof') || tag.includes('pack') || tag.includes('bogof'))) {
        applied = aggArticleCorrespond(artNorm, det) || aggArticleCorrespond(artNorm, tag);
      }
      if (applied && (isDiscounted || rl.details)) {
        addCandidate(oid, {
          kind: 'article', restoLow: rl.restaurant, restoNorm: rl.restaurantNorm,
          startDate: rl.startDate || '', endDate: rl.endDate || '',
        });
      }
    }
  }
  return matched;
}
// Le restaurant de commande sélectionne-t-il cette règle ? Réplique les
// index front : clés restaurant minuscules + normalisé, recherche par
// nom minuscules puis normalisé.
function aggRestoMatchesRule(orderLow, orderNorm, restoLow, restoNorm) {
  return orderLow === restoLow || orderLow === restoNorm || orderNorm === restoNorm;
}
function aggDayBucket(daily, brand, iso) {
  if (!daily[brand]) daily[brand] = {};
  const key = iso || 'unknown';
  if (!daily[brand][key]) {
    daily[brand][key] = {
      received: 0, delivered: 0, foodReceived: 0, foodDelivered: 0,
      marketReceived: 0, marketDelivered: 0, gmvDelivered: 0,
      caDelivered: 0, caReceived: 0, offres: 0, offresRestos: [],
    };
  }
  return daily[brand][key];
}
const round2 = (n) => Number(n.toFixed(2));
// État de déduplication des agrégats : le front fusionne les onglets par
// N° commande, la DERNIÈRE ligne écrase les précédentes
// (fusionnerNouveauFichierDansArchive). Sans déduplication, les
// commandes présentes dans deux onglets comptaient double côté serveur
// (Yassir 01-03/12 : reçues 4 529 vs 4 525 proprio, CA reçues +10,70).
// On garde la contribution de chaque commande pour la soustraire quand
// une ligne plus récente la remplace. État en mémoire du DO pendant la
// synchro (les onglets data se lisent en alarmes rapprochées) ; en cas
// d'éviction de l'isolate, les doublons post-éviction recomptent —
// jamais pire que l'ancien comportement.
export function emptyAggOrderState() {
  return { seen: new Map(), restoCounts: new Map() };
}
const _aggStateByDaily = new WeakMap();
// Fenêtre active front (MOIS_PERIODE_ACTIVE, 09-indexeddb.js) : la fusion
// rejette toute ligne hors octobre/novembre/décembre ou sans date valide.
const AGG_MOIS_ACTIFS = ['10', '11', '12'];
// Accumule une tranche data-oct/data-nov/data-kool dans les agrégats
// journaliers. matchedKool : Map oid -> candidats article/Bogof.
export function aggIngestData(daily, ctx, brand, headers, rows, matchedKool, orderState) {
  const { norm, first, last } = aggHeaderIdx(headers);
  const isKool = brand === 'kool';
  if (!orderState) {
    orderState = _aggStateByDaily.get(daily);
    if (!orderState) { orderState = emptyAggOrderState(); _aggStateByDaily.set(daily, orderState); }
  }
  // Kool : colonnes fixes du normaliseur front en repli (A,D,E,G,J,L).
  const iStatus = first('status');
  const iAnn = first('annulee?') !== -1 ? first('annulee?') : (isKool ? 0 : -1);
  const iDay = first('order day') !== -1 ? first('order day') : (isKool ? 3 : first('date'));
  const iTime = first('order time');
  const iOid = first('order id') !== -1 ? first('order id') : (isKool ? 4 : -1);
  const iResto = first('restaurant name') !== -1 ? first('restaurant name') : (isKool ? 6 : -1);
  const iServices = first('services');
  // « item total » peut exister en double : le moteur front calibre et
  // garde la colonne à la plus grande somme livrée Food ; à défaut de
  // sommes par tranche, le max par ligne approche la colonne brute
  // (GMV 01-03/12 : 91 254,50 serveur première colonne vs 91 254,64).
  const itemIdxs = norm.map((h, i) => (h === 'item total' ? i : -1)).filter((i) => i !== -1);
  const iJ = first('montant hors frais de livraison') !== -1 ? first('montant hors frais de livraison')
    : (first('montant hors frais') !== -1 ? first('montant hors frais') : (isKool ? 9 : -1));
  const iL = first('remise') !== -1 ? first('remise') : (isKool ? 11 : -1);
  const iTotalFood = first('total food');
  const iCouponAdmin = last('coupon admin');
  const iCouponResto = last('coupon restaurant');
  const iCouponDisc = last('coupon discount');
  const iDiscAmt = last('discount amount');
  const iProviderLast = last('discount type provider');
  const iProviderFirst = first('discount type provider');
  const iDiscType = last('discount type');
  const iFoodCat = first('food category');
  const iAmountRest = first('amount to restaurant');
  const iCaPre = first('ca');
  const iCaRestoPre = first("chiffre d'affaire restaurant");
  const commissions = (ctx[brand] && ctx[brand].commissions) || {};
  const koolRulesByResto = new Map();
  if (isKool) {
    for (const rl of ctx.kool.rules) {
      for (const k of [rl.restaurant, rl.restaurantNorm]) {
        if (!koolRulesByResto.has(k)) koolRulesByResto.set(k, []);
        koolRulesByResto.get(k).push(rl);
      }
    }
  }
  const applyContribution = (c, sign) => {
    const bucket = aggDayBucket(daily, brand, c.iso);
    bucket.received += sign;
    if (c.isMarket) bucket.marketReceived += sign; else bucket.foodReceived += sign;
    bucket.caReceived = round2(bucket.caReceived + sign * c.ca);
    if (c.delivered) {
      bucket.delivered += sign;
      if (c.isMarket) bucket.marketDelivered += sign; else bucket.foodDelivered += sign;
      bucket.caDelivered = round2(bucket.caDelivered + sign * c.ca);
      bucket.gmvDelivered = round2(bucket.gmvDelivered + sign * c.gmv);
    }
    if (c.isOffre) {
      bucket.offres += sign;
      const key = `${brand}|${c.iso || 'unknown'}|${c.restoHash}`;
      const n = (orderState.restoCounts.get(key) || 0) + sign;
      if (n <= 0) {
        orderState.restoCounts.delete(key);
        bucket.offresRestos = bucket.offresRestos.filter((h) => h !== c.restoHash);
      } else {
        orderState.restoCounts.set(key, n);
        if (!bucket.offresRestos.includes(c.restoHash)) bucket.offresRestos.push(c.restoHash);
      }
    }
  };
  for (const row of rows || []) {
    if (!row || row.every((c) => c === null || c === undefined || String(c).trim() === '')) continue;
    const oid = iOid !== -1 ? String(row[iOid] ?? '').trim() : '';
    if (iOid !== -1) {
      if (isKool ? (!oid || /\s/.test(oid) || /^order[\s_]*id$/i.test(oid)) : !/^yaf/i.test(oid)) continue;
    }
    const calIso = iDay !== -1 ? aggParseIsoDate(row[iDay]) : '';
    // Fusion front : date invalide/future/hors fenêtre active = rejetée.
    if (!calIso || !AGG_MOIS_ACTIFS.includes(calIso.slice(5, 7))) continue;
    const restoRaw = iResto !== -1 ? aggAlias(row[iResto]) : '';
    const restoLow = restoRaw.toLowerCase();
    const services = iServices !== -1 ? String(row[iServices] ?? '').trim().toLowerCase() : '';
    const isMarket = !isKool && (services.includes('market') || restoLow.includes('market'));
    const timeVal = iTime !== -1 ? row[iTime] : row[iDay];
    const iso = aggOperationalIso(calIso, timeVal);
    const delivered = iStatus !== -1
      ? aggNorm(row[iStatus]).includes('delivered')
      : !['oui', 'yes', '1', 'true', 'vrai'].includes(aggNorm(row[iAnn]));
    // CA par commande (même logique que le moteur front, arrondi ligne).
    let ca = 0; let gmv = 0;
    if (isKool) {
      const brut = aggNum(row[iJ]) + aggNum(row[iL]);
      const rate = commissions[restoLow] ?? commissions[aggNormSpace(restoRaw)];
      ca = rate ? round2((rate * brut) / 100) : 0;
      gmv = round2(brut);
    } else {
      const totalFood = iTotalFood !== -1 ? aggNum(row[iTotalFood]) : 0;
      const effCoupon = Math.max(
        (iCouponAdmin !== -1 ? aggNum(row[iCouponAdmin]) : 0) + (iCouponResto !== -1 ? aggNum(row[iCouponResto]) : 0),
        iCouponDisc !== -1 ? aggNum(row[iCouponDisc]) : 0);
      const provider = iProviderLast !== -1 ? String(row[iProviderLast] ?? '').trim().toLowerCase() : '';
      const caResto = (iCaRestoPre !== -1 && row[iCaRestoPre] !== '' && row[iCaRestoPre] != null)
        ? aggNum(row[iCaRestoPre])
        : totalFood + effCoupon + ((provider === 'admin' || provider === 'yassir') && iDiscAmt !== -1 ? aggNum(row[iDiscAmt]) : 0);
      if (iCaPre !== -1 && row[iCaPre] !== '' && row[iCaPre] != null) ca = round2(aggNum(row[iCaPre]));
      else if (commissions[restoLow] !== undefined) ca = round2((commissions[restoLow] * caResto) / 100);
      else if (commissions[aggNormSpace(restoRaw)] !== undefined) ca = round2((commissions[aggNormSpace(restoRaw)] * caResto) / 100);
      else if (isMarket) ca = round2((5 * caResto) / 100);
      else ca = round2(caResto - (iAmountRest !== -1 ? aggNum(row[iAmountRest]) : 0));
      gmv = itemIdxs.length ? round2(Math.max(...itemIdxs.map((i) => aggNum(row[i])))) : 0;
    }
    let isOffre = false;
    if (delivered && !isMarket && restoRaw) {
      if (isKool) {
        const orderNorm = aggNorm(restoRaw);
        const cand = koolRulesByResto.get(restoLow) || koolRulesByResto.get(orderNorm) || [];
        isOffre = cand.some((rl) => aggEstTouteLaCarte(rl)
          && !(rl.startDate && calIso < rl.startDate)
          && !(rl.endDate && calIso > rl.endDate));
        if (!isOffre && matchedKool) {
          const cands = matchedKool.get ? (matchedKool.get(oid.toLowerCase()) || []) : [];
          isOffre = cands.some((c) => aggRestoMatchesRule(restoLow, orderNorm, c.restoLow, c.restoNorm)
            && !(c.startDate && calIso < c.startDate)
            && !(c.endDate && calIso > c.endDate));
        }
      } else {
        // calculerOffresDepuisDataExp : Food Category première colonne
        // (repli index 82 si en-tête absent), Discount Type dernière
        // (repli valeur colonne 78 si vide), Provider PREMIÈRE colonne
        // (repli valeur colonne 90 si vide).
        const foodCat = iFoodCat !== -1 ? String(row[iFoodCat] ?? '') : String(row[82] ?? '');
        let discType = iDiscType !== -1 ? String(row[iDiscType] ?? '') : '';
        if (!discType.trim() && row.length > 78) discType = String(row[78] ?? '');
        let provider = iProviderFirst !== -1 ? String(row[iProviderFirst] ?? '') : '';
        if (!provider.trim() && row.length > 90) provider = String(row[90] ?? '');
        isOffre = /super\s*promo/i.test(foodCat)
          || (/(percentage|pourcentage)/i.test(discType) && /(restaurant|admin)/i.test(provider));
      }
    }
    const contribution = {
      iso, isMarket, delivered, ca, gmv, isOffre,
      restoHash: hashSnapshotChunk(restoLow).slice(0, 8),
    };
    const dedupeKey = oid ? `${brand}|${oid}` : '';
    if (dedupeKey && orderState.seen.has(dedupeKey)) {
      applyContribution(orderState.seen.get(dedupeKey), -1);
    }
    applyContribution(contribution, 1);
    if (dedupeKey) orderState.seen.set(dedupeKey, contribution);
  }
  return daily;
}
export function aggTotalsFromDaily(daily) {
  const out = {};
  for (const brand of Object.keys(daily || {})) {
    const t = { received: 0, delivered: 0, gmvDelivered: 0 };
    for (const day of Object.values(daily[brand])) {
      t.received += day.received || 0;
      t.delivered += day.delivered || 0;
      t.gmvDelivered = round2(t.gmvDelivered + (day.gmvDelivered || 0));
    }
    out[brand] = t;
  }
  return out;
}


export class SyncCoordinator {
  constructor(state, env) { this.state = state; this.env = env; }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/state') {
      const [activeVersion, building, manifest, lastFailed, lastCron] = await Promise.all([
        this.state.storage.get('activeVersion'),
        this.state.storage.get('building'),
        this.state.storage.get('manifest'),
        this.state.storage.get('lastFailed'),
        this.state.storage.get('lastCron'),
      ]);
      return Response.json({
        activeVersion: activeVersion || null, building: building || null,
        manifest: manifest || null, lastFailed: lastFailed || null,
        lastCron: lastCron || null,
      });
    }
    if (url.pathname === '/start' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      const trigger = body && body.trigger === 'cron' ? 'cron' : 'manual';
      const building = await this.state.storage.get('building');
      if (building) {
        if (trigger === 'cron') {
          await this.state.storage.put('lastCron', {
            at: new Date().toISOString(), result: 'skipped-building', version: building.version,
          });
        }
        return Response.json({ ok: false, reason: 'synchro déjà en cours', building }, { status: 409 });
      }
      if (trigger === 'cron') {
        const day = await this.kvWriteDay();
        if (day.count >= SNAPSHOT_KV_WRITE_BUDGET_DAY - 30) {
          await this.state.storage.put('lastCron', {
            at: new Date().toISOString(), result: 'skipped-budget', kvWritesToday: day.count,
          });
          return Response.json({ ok: false, reason: 'budget écritures KV du jour presque épuisé' }, { status: 409 });
        }
      }
      const version = String(Date.now());
      const b = {
        version, startedAt: new Date().toISOString(), trigger, planIdx: 0,
        tabs: null, tabIdx: 0, slice: 0, counts: {}, failedTabs: 0, skippedTabs: [], chunks: 0, tabsMeta: {},
        sliceMeta: {}, reusedChunks: 0, kvWrites: 0,
        retries: 0, lastError: null, step: null, aggCtx: emptyAggCtx(), globalAggDaily: {},
      };
      await deleteAggMatched(this.state.storage);
      this._aggMatched = null; this._aggMatchedVersion = null; this._aggOrderState = null; this._aggOrderVersion = null;
      await this.state.storage.put('building', b);
      if (trigger === 'cron') {
        await this.state.storage.put('lastCron', {
          at: new Date().toISOString(), result: 'started', version,
        });
      }
      await this.state.storage.setAlarm(Date.now() + 50);
      return Response.json({ ok: true, version, trigger });
    }
    if (url.pathname === '/rollback' && request.method === 'POST') {
      const prev = await this.state.storage.get('previous');
      if (!prev) return Response.json({ ok: false, reason: 'aucune version précédente' }, { status: 409 });
      const cur = {
        version: await this.state.storage.get('activeVersion'),
        manifest: await this.state.storage.get('manifest'),
      };
      await this.state.storage.put('activeVersion', prev.version);
      await this.state.storage.put('manifest', prev.manifest);
      await this.state.storage.put('previous', cur);
      return Response.json({ ok: true, activeVersion: prev.version });
    }
    return new Response('not found', { status: 404 });
  }

  async kvWriteDay() {
    const today = new Date().toISOString().slice(0, 10);
    const cur = await this.state.storage.get('kvWriteDay');
    return cur && cur.day === today ? cur : { day: today, count: 0 };
  }
  // Réserve 1 écriture KV du budget du jour (manifeste final réservé :
  // les chunks s'arrêtent à budget-1). Lève une erreur non reprenable.
  async reserveKvWrite(isManifest) {
    const day = await this.kvWriteDay();
    const limit = isManifest ? SNAPSHOT_KV_WRITE_BUDGET_DAY : SNAPSHOT_KV_WRITE_BUDGET_DAY - 1;
    if (day.count >= limit) {
      const e = new Error(`budget écritures KV du jour épuisé (${day.count}/${SNAPSHOT_KV_WRITE_BUDGET_DAY})`);
      e.kvBudget = true;
      throw e;
    }
    day.count++;
    await this.state.storage.put('kvWriteDay', day);
    return day.count;
  }

  async alarm() {
    const b = await this.state.storage.get('building');
    if (!b) return;
    const owner = { username: 'snapshot', role: 'owner', amName: null };
    const fetchImpl = this.fetchImpl || fetch;
    try {
      if (b.planIdx >= SNAPSHOT_PLAN.length) return this.finish(b);
      const { brand, source } = SNAPSHOT_PLAN[b.planIdx];
      b.step = `${brand}:${source}` + (b.tabs ? `:${b.tabs[b.tabIdx] || ''}:${b.slice}` : ':tabs');
      if (!b.tabs) {
        const t = await getSheetsTabs(this.env, owner, source, brand, fetchImpl);
        b.tabs = t.tabs || [];
        b.tabIdx = 0; b.slice = 0;
        b.tabsMeta[`${brand}:${source}`] = b.tabs;
        if (b.tabs.length === 0) { b.planIdx++; b.tabs = null; }
      } else {
        const tab = b.tabs[b.tabIdx];
        const sliceSize = SNAPSHOT_SLICE_ROWS[source] || SNAPSHOT_DEFAULT_SLICE;
        const res = await getSheetsSlice(this.env, owner, source, brand, { tab, slice: b.slice, sliceSize }, fetchImpl);
        if (res.skipped) {
          // Onglet aux en-têtes invalides (ou vide) : IGNORÉ, comme côté
          // front (lireOnglet retourne false sur data.skipped) — pas un
          // échec de version. Cas live 2026-12-07 : onglet « 30-06 dec »
          // du classeur Détails Kool portant les en-têtes Data Kool
          // (Annulée?…), onglet mal placé ; la synchro mourait à
          // l'étape kool:details-kool:30-06 dec:0 après 324 tranches.
          // On l'enregistre dans skippedTabs (manifeste + statut), on le
          // retire de tabsMeta (les clients ne le demanderont jamais),
          // aucun chunk écrit, et on continue. L'anti-rétrécissement de
          // validateSnapshot protège si l'onglet contenait de vraies
          // données de la source.
          const label = `${brand}:${source}:${tab}`;
          b.skippedTabs = b.skippedTabs || [];
          if (!b.skippedTabs.includes(label)) b.skippedTabs.push(label);
          const meta = b.tabsMeta[`${brand}:${source}`];
          if (Array.isArray(meta)) b.tabsMeta[`${brand}:${source}`] = meta.filter((t) => t !== tab);
          b.tabIdx++; b.slice = 0;
          if (b.tabIdx >= b.tabs.length) { b.planIdx++; b.tabs = null; }
        } else {
          const payload = JSON.stringify({ headers: res.headers, rows: res.rows, done: res.done, skipped: res.skipped });
          const hash = hashSnapshotChunk(payload);
          const metaKey = snapshotSliceMetaKey(brand, source, tab, b.slice);
          b.sliceMeta = b.sliceMeta || {};
          const prevManifest = await this.state.storage.get('manifest');
          let prevMeta = prevManifest && prevManifest.sliceMeta && prevManifest.sliceMeta[metaKey];
          if (!SNAPSHOT_SMALL_SOURCES.includes(source) && !prevMeta && prevManifest && prevManifest.version) {
            // Bootstrap incrémental : manifeste pré-incrémental sans
            // sliceMeta — hash du chunk KV existant (lecture, pas
            // d'écriture) pour réutiliser dès le premier run horaire
            // au lieu de réécrire ~400 chunks.
            const prevRaw = await this.env.PULSE_KV.get(
              snapshotChunkKey(prevManifest.version, brand, source, tab, b.slice));
            if (prevRaw) prevMeta = { v: prevManifest.version, h: hashSnapshotChunk(prevRaw) };
          }
          if (!SNAPSHOT_SMALL_SOURCES.includes(source) && prevMeta && prevMeta.h === hash && prevMeta.v) {
            // Tranche inchangée : réutilise le chunk KV de l'ancienne
            // version, aucune écriture. Le manifeste pointe dessus.
            b.sliceMeta[metaKey] = { v: prevMeta.v, h: hash, rows: res.rows.length };
            b.reusedChunks = (b.reusedChunks || 0) + 1;
          } else {
            await this.reserveKvWrite(false);
            await this.env.PULSE_KV.put(snapshotChunkKey(b.version, brand, source, tab, b.slice), payload);
            b.sliceMeta[metaKey] = { v: b.version, h: hash, rows: res.rows.length };
            b.kvWrites = (b.kvWrites || 0) + 1;
          }
          b.chunks++;
          const k = `${brand}:${source}`;
          b.counts[k] = (b.counts[k] || 0) + res.rows.length;
          // Agrégats globaux quotidiens (vue Global AM par période) :
          // contexte commissions/règles d'abord (petites feuilles en tête
          // du plan), détails Kool avant data-kool (commandes matchées
          // article/Bogof), puis accumulation par jour opérationnel.
          b.aggCtx = b.aggCtx || emptyAggCtx();
          b.globalAggDaily = b.globalAggDaily || {};
          if (['commissions', 'offres', 'bogof'].includes(source)) {
            aggIngestContext(b.aggCtx, brand, source, res.headers, res.rows);
          } else if (source === 'details-kool') {
            if (!this._aggMatched || this._aggMatchedVersion !== b.version) {
              this._aggMatched = await loadAggMatched(this.state.storage, b.version);
              this._aggMatchedVersion = b.version;
            }
            aggIngestKoolDetails(b.aggCtx, res.headers, res.rows, this._aggMatched);
            await saveAggMatchedDelta(this.state.storage, b.version, this._aggMatched);
          } else if (['data-oct', 'data-nov', 'data-kool'].includes(source)) {
            let matched = null;
            if (source === 'data-kool') {
              if (!this._aggMatched || this._aggMatchedVersion !== b.version) {
                this._aggMatched = await loadAggMatched(this.state.storage, b.version);
                this._aggMatchedVersion = b.version;
              }
              matched = this._aggMatched;
            }
            if (!this._aggOrderState || this._aggOrderVersion !== b.version) {
              this._aggOrderState = emptyAggOrderState();
              this._aggOrderVersion = b.version;
            }
            aggIngestData(b.globalAggDaily, b.aggCtx, brand, res.headers, res.rows, matched, this._aggOrderState);
          }
          if (res.done) {
            b.tabIdx++; b.slice = 0;
            if (b.tabIdx >= b.tabs.length) { b.planIdx++; b.tabs = null; }
          } else b.slice++;
        }
      }
    } catch (e) {
      // Erreur transitoire (quota 429, 502 Google, KV) : on REPREND la même
      // étape après attente, au lieu d'abandonner toute la version sur la
      // première erreur. Abandon seulement après SNAPSHOT_MAX_RETRIES,
      // avec lastFailed exposé dans le statut (jamais silencieux).
      if (e && e.kvBudget) {
        b.failedTabs++;
        await this.state.storage.put('lastFailed', snapshotFailureSummary(b, String(e.message || e)));
        await this.state.storage.delete('building');
        return;
      }
      b.retries = (b.retries || 0) + 1;
      b.lastError = String((e && e.message) || e).slice(0, 200);
      b.lastErrorStatus = (e && e.status) || null;
      if (b.retries > SNAPSHOT_MAX_RETRIES) {
        b.failedTabs++;
        await this.state.storage.put('lastFailed', snapshotFailureSummary(b, b.lastError));
        await this.state.storage.delete('building');
        return;
      }
      await this.state.storage.put('building', b);
      const wait = b.lastErrorStatus === 429 ? 65000 : Math.min(60000, 5000 * 2 ** (b.retries - 1));
      await this.state.storage.setAlarm(Date.now() + wait);
      return;
    }
    b.retries = 0; b.lastError = null; b.lastErrorStatus = null;
    await this.state.storage.put('building', b);
    await this.state.storage.setAlarm(Date.now() + SNAPSHOT_ALARM_MS);
  }

  async finish(b) {
    const manifest = {
      version: b.version, startedAt: b.startedAt, finishedAt: new Date().toISOString(),
      counts: b.counts, globalAgg: aggTotalsFromDaily(b.globalAggDaily || {}), globalAggDaily: b.globalAggDaily || {}, failedTabs: b.failedTabs, skippedTabs: b.skippedTabs || [],
      chunks: b.chunks, tabsMeta: b.tabsMeta, sliceMeta: b.sliceMeta || {},
      reusedChunks: b.reusedChunks || 0, kvWrites: (b.kvWrites || 0) + 1,
      trigger: b.trigger || 'manual',
      sliceRows: SNAPSHOT_SLICE_ROWS, defaultSlice: SNAPSHOT_DEFAULT_SLICE,
    };
    const prevManifest = await this.state.storage.get('manifest');
    const v = validateSnapshot(manifest, prevManifest);
    await this.state.storage.delete('building');
    if (!v.ok) {
      await this.state.storage.put('lastFailed', snapshotFailureSummary(b, v.reason));
      return;
    }
    try { await this.reserveKvWrite(true); } catch (e) {
      await this.state.storage.put('lastFailed', snapshotFailureSummary(b, String((e && e.message) || e)));
      return;
    }
    await this.env.PULSE_KV.put(snapshotManifestKey(b.version), JSON.stringify(manifest));
    const prevVersion = await this.state.storage.get('activeVersion');
    if (prevVersion) {
      await this.state.storage.put('previous', { version: prevVersion, manifest: prevManifest });
    }
    // Bascule atomique : pointeur + manifeste dans le DO (cohérence forte).
    await this.state.storage.put('manifest', manifest);
    await this.state.storage.put('activeVersion', b.version);
    await this.state.storage.delete('lastFailed');
  }
}

// Cache isolate : sans lui, CHAQUE tranche AM relit config KV +
// portefeuille complet en KV (latence × ~200 tranches, AM neuf >2 min).
const _portfolioCache = new Map();
let _configCache = null;
async function cachedConfig(env) {
  if (!_configCache || Date.now() - _configCache.at > 60000) {
    _configCache = { at: Date.now(), config: (await env.PULSE_KV.get('config', 'json')) || {} };
  }
  return _configCache.config;
}
// Portefeuille AM lu depuis le snapshot (aucune lecture Sheets).
async function portfolioSetFromSnapshot(env, manifest, me, brand) {
  const cacheKey = `${manifest.version}:${brand}:${me.amName || me.username || ''}`;
  const hit = _portfolioCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 300000) return hit.set;
  const tabs = (manifest.tabsMeta && manifest.tabsMeta[`${brand}:portfolios`]) || [];
  const set = new Set();
  for (const tab of tabs) {
    if (!normalizeName(tab).includes(normalizeName(me.amName || ''))) continue;
    for (let slice = 0; ; slice++) {
      const raw = await env.PULSE_KV.get(snapshotChunkKey(
        snapshotSliceVersion(manifest, brand, 'portfolios', tab, slice), brand, 'portfolios', tab, slice));
      if (!raw) break;
      const chunk = JSON.parse(raw);
      const sctx = sliceContextFromHeaders(chunk.headers || []);
      const idx = sctx.idxResto === -1 ? 2 : sctx.idxResto;
      for (const row of chunk.rows || []) {
        const name = canonicalRestaurantName(row[idx]);
        if (name && name !== 'restaurant' && !name.startsWith('total')) set.add(name);
      }
      if (chunk.done) break;
    }
  }
  _portfolioCache.set(cacheKey, { at: Date.now(), set });
  return set;
}

// GET /api/snapshot/:source?brand=&tab=&slice= — même forme que /api/sheets
// tranche + snapshotVersion. Absent/mode off → { fallback: true } (404),
// le front retombe sur la synchro actuelle.
export async function getSnapshotSlice(env, me, source, brand, opts = {}) {
  if (!SHEET_SOURCES.includes(source)) return { status: 400, body: { error: 'Source inconnue.' } };
  if (brand !== 'yassir' && brand !== 'kool') return { status: 400, body: { error: 'Marque invalide.' } };
  const mode = await getSnapshotMode(env);
  const filteredRole = me.role === 'am' || me.role === 'market_am';
  if (mode === 'off' || (mode === 'proprio' && me.role !== 'owner')) {
    return { status: 404, body: { fallback: true, reason: 'snapshot désactivé', snapshotMode: mode } };
  }
  if (me.role === 'market_am' && brand === 'kool') {
    return { status: 200, body: { source, brand, access: 'none', rows: [], headers: [], done: true, snapshotVersion: null } };
  }
  const state = await snapshotState(env);
  if (!state.activeVersion || !state.manifest) {
    return { status: 404, body: { fallback: true, reason: 'aucun snapshot', snapshotMode: mode } };
  }
  const manifest = state.manifest;
  const tab = typeof opts.tab === 'string' ? opts.tab : '';
  const slice = Math.max(0, Math.floor(opts.slice ?? 0) || 0);
  if (opts.tabs) {
    let tabs = (manifest.tabsMeta && manifest.tabsMeta[`${brand}:${source}`]) || [];
    if (filteredRole && source === 'portfolios') {
      tabs = tabs.filter((t) => normalizeName(t).includes(normalizeName(me.amName || '')));
    }
    return { status: 200, body: { source, brand, tabs, mainTab: tabs[0] || '', snapshotVersion: manifest.version, updatedAt: manifest.finishedAt } };
  }
  if (!tab) return { status: 400, body: { error: 'Onglet manquant.' } };
  // Validation onglet AM (même règle que getSheetsSlice).
  if (filteredRole) {
    const config = await cachedConfig(env);
    const plan = resolveSourcePlan(config, source, brand);
    if (plan) {
      const allowed = await listAllowedTabs(env, me, plan, async () => { throw new Error('no-fetch'); })
        .catch(() => null);
      // listAllowedTabs lit les métadonnées Sheets pour les sources named ;
      // en cas d'échec, repli strict : portfolios = onglet de l'AM seulement.
      if (allowed !== null && !allowed.some((t) => normalizeName(t) === normalizeName(tab))) {
        return { status: 403, body: { error: 'Onglet non autorisé.' } };
      }
      if (allowed === null && source === 'portfolios'
        && !normalizeName(tab).includes(normalizeName(me.amName || ''))) {
        return { status: 403, body: { error: 'Onglet non autorisé.' } };
      }
    }
  }
  const raw = await env.PULSE_KV.get(snapshotChunkKey(
    snapshotSliceVersion(manifest, brand, source, tab, slice), brand, source, tab, slice));
  if (!raw) return { status: 404, body: { fallback: true, reason: 'chunk absent', snapshotVersion: manifest.version } };
  const chunk = JSON.parse(raw);
  let rows = chunk.rows || [];
  if (filteredRole && source !== 'hist2025') {
    const portfolioSet = await portfolioSetFromSnapshot(env, manifest, me, brand);
    const sctx = sliceContextFromHeaders(chunk.headers || []);
    rows = sliceFilterRows(rows, sctx, {
      source, brand, me, filteredRole, portfolioSet,
      isDataSource: ['data-oct', 'data-nov', 'data-kool', 'details-kool'].includes(source),
    });
  } else if (filteredRole && source === 'hist2025') {
    // hist2025 agrégé : pas de filtre restaurant (comme l'existant).
  }
  return {
    status: 200,
    body: {
      source, brand, role: me.role, filtered: filteredRole, tab, slice,
      headers: chunk.headers || [], rows, done: !!chunk.done, skipped: !!chunk.skipped,
      partial: !!chunk.skipped, snapshotVersion: manifest.version, updatedAt: manifest.finishedAt,
    },
  };
}

export async function startSnapshotSync(env, opts = {}) {
  const stub = coordinator(env);
  if (!stub) return { status: 503, body: { error: 'Coordonnateur snapshot non configuré.' } };
  const res = await stub.fetch('https://do/start', {
    method: 'POST', body: JSON.stringify({ trigger: opts.trigger === 'cron' ? 'cron' : 'manual' }),
  });
  return { status: res.status, body: await res.json() };
}
// Cron horaire Cloudflare (wrangler [triggers] + cf.py schedules) :
// démarre une synchro incrémentale ; le DO saute si building en cours ou
// budget écritures KV presque épuisé, et note lastCron dans le statut.
export async function scheduledSnapshot(env) {
  return startSnapshotSync(env, { trigger: 'cron' });
}
export async function rollbackSnapshot(env) {
  const stub = coordinator(env);
  if (!stub) return { status: 503, body: { error: 'Coordonnateur snapshot non configuré.' } };
  const res = await stub.fetch('https://do/rollback', { method: 'POST' });
  return { status: res.status, body: await res.json() };
}
