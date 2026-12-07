// Cache serveur (phase 0+1, parallèle) — snapshot immuable en KV,
// coordonné par un Durable Object. snapshotMode défaut « off » : le site
// actuel est inchangé tant que le propriétaire n'active pas le mode.
// Phase 0 (spike Node, valeurs synthétiques) : tranche Yassir 500 lignes
// x113 col ≈ 0,64 Mo JSON / ~5,6 ms stringify ; 1 000 lignes ≈ 11 ms
// (plafond CPU gratuit 10 ms) → Yassir data = 500, autres sources = 2 000.
import {
  SHEET_SOURCES, getSheetsSlice, getSheetsTabs, resolveSourcePlan,
  listAllowedTabs, sliceContextFromHeaders, sliceFilterRows, normalizeName,
} from './sheets.js';

export const SNAPSHOT_SLICE_ROWS = { 'data-oct': 500, 'data-nov': 500 };
export const SNAPSHOT_DEFAULT_SLICE = 2000;
export const SNAPSHOT_ALARM_MS = 1100; // quota Sheets 60 lectures/min
// Sources par marque (miroir des usages front).
export const SNAPSHOT_PLAN = [
  ...['portfolios', 'commissions', 'offres', 'bogof', 'budget', 'statuts', 'hist2025', 'data-oct', 'data-nov']
    .map((source) => ({ brand: 'yassir', source })),
  ...['portfolios', 'commissions', 'offres', 'bogof', 'budget', 'hist2025', 'data-kool', 'details-kool']
    .map((source) => ({ brand: 'kool', source })),
];

export function snapshotChunkKey(version, brand, source, tab, slice) {
  return `snap:${version}:${brand}:${source}:${encodeURIComponent(tab)}:${slice}`;
}
export function snapshotManifestKey(version) { return `snap:${version}:manifest`; }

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
  if (!stub) return { activeVersion: null, building: null, manifest: null };
  const res = await stub.fetch('https://do/state');
  return res.json();
}

// Validation avant bascule : aucun échec, anti-rétrécissement par source
// (nouveau total < 95 % de l'ancien = refus, leçon synchro partielle 06/12).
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

export class SyncCoordinator {
  constructor(state, env) { this.state = state; this.env = env; }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/state') {
      const [activeVersion, building, manifest] = await Promise.all([
        this.state.storage.get('activeVersion'),
        this.state.storage.get('building'),
        this.state.storage.get('manifest'),
      ]);
      return Response.json({ activeVersion: activeVersion || null, building: building || null, manifest: manifest || null });
    }
    if (url.pathname === '/start' && request.method === 'POST') {
      const building = await this.state.storage.get('building');
      if (building) return Response.json({ ok: false, reason: 'synchro déjà en cours', building }, { status: 409 });
      const version = String(Date.now());
      const b = {
        version, startedAt: new Date().toISOString(), planIdx: 0,
        tabs: null, tabIdx: 0, slice: 0, counts: {}, failedTabs: 0, chunks: 0, tabsMeta: {},
      };
      await this.state.storage.put('building', b);
      await this.state.storage.setAlarm(Date.now() + 50);
      return Response.json({ ok: true, version });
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

  async alarm() {
    const b = await this.state.storage.get('building');
    if (!b) return;
    const owner = { username: 'snapshot', role: 'owner', amName: null };
    try {
      if (b.planIdx >= SNAPSHOT_PLAN.length) return this.finish(b);
      const { brand, source } = SNAPSHOT_PLAN[b.planIdx];
      if (!b.tabs) {
        const t = await getSheetsTabs(this.env, owner, source, brand);
        b.tabs = t.tabs || [];
        b.tabIdx = 0; b.slice = 0;
        b.tabsMeta[`${brand}:${source}`] = b.tabs;
        if (b.tabs.length === 0) { b.planIdx++; b.tabs = null; }
      } else {
        const tab = b.tabs[b.tabIdx];
        const sliceSize = SNAPSHOT_SLICE_ROWS[source] || SNAPSHOT_DEFAULT_SLICE;
        const res = await getSheetsSlice(this.env, owner, source, brand, { tab, slice: b.slice, sliceSize });
        if (res.skipped && b.slice === 0) b.failedTabs++;
        await this.env.PULSE_KV.put(
          snapshotChunkKey(b.version, brand, source, tab, b.slice),
          JSON.stringify({ headers: res.headers, rows: res.rows, done: res.done, skipped: res.skipped }),
        );
        b.chunks++;
        const k = `${brand}:${source}`;
        b.counts[k] = (b.counts[k] || 0) + res.rows.length;
        if (res.done) {
          b.tabIdx++; b.slice = 0;
          if (b.tabIdx >= b.tabs.length) { b.planIdx++; b.tabs = null; }
        } else b.slice++;
      }
    } catch (e) {
      b.failedTabs++;
      b.lastError = String((e && e.message) || e).slice(0, 200);
      // Échec d'une tranche : on abandonne la version (jamais de bascule
      // partielle), l'ancienne version reste active.
      await this.state.storage.put('lastFailed', b);
      await this.state.storage.delete('building');
      return;
    }
    await this.state.storage.put('building', b);
    await this.state.storage.setAlarm(Date.now() + SNAPSHOT_ALARM_MS);
  }

  async finish(b) {
    const manifest = {
      version: b.version, startedAt: b.startedAt, finishedAt: new Date().toISOString(),
      counts: b.counts, failedTabs: b.failedTabs, chunks: b.chunks, tabsMeta: b.tabsMeta,
      sliceRows: SNAPSHOT_SLICE_ROWS, defaultSlice: SNAPSHOT_DEFAULT_SLICE,
    };
    const prevManifest = await this.state.storage.get('manifest');
    const v = validateSnapshot(manifest, prevManifest);
    await this.state.storage.delete('building');
    if (!v.ok) {
      await this.state.storage.put('lastFailed', { ...b, reason: v.reason });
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
  }
}

// Portefeuille AM lu depuis le snapshot (aucune lecture Sheets).
async function portfolioSetFromSnapshot(env, manifest, me, brand) {
  const tabs = (manifest.tabsMeta && manifest.tabsMeta[`${brand}:portfolios`]) || [];
  const set = new Set();
  for (const tab of tabs) {
    if (!normalizeName(tab).includes(normalizeName(me.amName || ''))) continue;
    for (let slice = 0; ; slice++) {
      const raw = await env.PULSE_KV.get(snapshotChunkKey(manifest.version, brand, 'portfolios', tab, slice));
      if (!raw) break;
      const chunk = JSON.parse(raw);
      const sctx = sliceContextFromHeaders(chunk.headers || []);
      const idx = sctx.idxResto === -1 ? 2 : sctx.idxResto;
      for (const row of chunk.rows || []) {
        const name = normalizeName(row[idx]);
        if (name && name !== 'restaurant' && !name.startsWith('total')) set.add(name);
      }
      if (chunk.done) break;
    }
  }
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
    const config = (await env.PULSE_KV.get('config', 'json')) || {};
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
  const raw = await env.PULSE_KV.get(snapshotChunkKey(manifest.version, brand, source, tab, slice));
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

export async function startSnapshotSync(env) {
  const stub = coordinator(env);
  if (!stub) return { status: 503, body: { error: 'Coordonnateur snapshot non configuré.' } };
  const res = await stub.fetch('https://do/start', { method: 'POST' });
  return { status: res.status, body: await res.json() };
}
export async function rollbackSnapshot(env) {
  const stub = coordinator(env);
  if (!stub) return { status: 503, body: { error: 'Coordonnateur snapshot non configuré.' } };
  const res = await stub.fetch('https://do/rollback', { method: 'POST' });
  return { status: res.status, body: await res.json() };
}
