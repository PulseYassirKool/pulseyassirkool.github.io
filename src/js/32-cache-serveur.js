      /* ========================================================================
         32. CACHE SERVEUR (snapshot) — UI strictement proprio.
         Le panneau vit dans la section Synchronisation (déjà proprio-only) ;
         chaque action revérifie isOwnerAdmin() et le Worker revérifie le rôle
         owner sur sync/mode/rollback. Mode par défaut : off (AM inchangés,
         fallback automatique sur l'ancienne synchro côté lecture).
         Auth : PulseAuth.call, exactement comme les autres appels API.
         ======================================================================== */

      var _snapshotPollTimer = null;
      var _snapshotBusy = false;

      function snapshotFmtDate(v) {
        if (!v) return '—';
        try {
          var d = new Date(v);
          if (isNaN(d.getTime())) return String(v);
          return d.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
        } catch (e) { return String(v); }
      }

      function snapshotLigne(parent, label, valeur) {
        var div = document.createElement('div');
        var b = document.createElement('span');
        b.className = 'font-bold text-white/85';
        b.textContent = label + ' : ';
        div.appendChild(b);
        div.appendChild(document.createTextNode(valeur == null || valeur === '' ? '—' : String(valeur)));
        parent.appendChild(div);
      }

      // Rendu statut (textContent uniquement, aucun innerHTML de données).
      window.yassirSnapshotRenderStatus = function (d) {
        var box = document.getElementById('snapshotStatus');
        if (!box) return;
        d = d || {};
        box.textContent = '';
        snapshotLigne(box, 'Mode', d.snapshotMode || 'off');
        snapshotLigne(box, 'Version active', d.activeVersion || 'aucune');
        if (d.building) {
          snapshotLigne(box, 'Synchro en cours', (d.building.version || '') + ' — ' + (d.building.chunks || 0) + ' tranches, depuis ' + snapshotFmtDate(d.building.startedAt)
            + (d.building.step ? ' — étape ' + d.building.step : '')
            + (d.building.retries ? ' — reprise ' + d.building.retries + (d.building.lastError ? ' (' + d.building.lastError + ')' : '') : ''));
        } else {
          snapshotLigne(box, 'Synchro en cours', 'non');
        }
        if (d.failedVersion || d.lastError) {
          snapshotLigne(box, 'Dernier échec', (d.failedVersion || '') + (d.lastError ? ' — ' + d.lastError : '')
            + (d.lastFailed && d.lastFailed.step ? ' — étape ' + d.lastFailed.step : ''));
        }
        snapshotLigne(box, 'Dernière synchro', snapshotFmtDate(d.finishedAt));
        if (d.lastCron) {
          snapshotLigne(box, 'Dernier cron (horaire)', snapshotFmtDate(d.lastCron.at) + ' — ' + (d.lastCron.result || ''));
        }
        if (d.reusedChunks || d.kvWrites) {
          snapshotLigne(box, 'Incrémental', (d.reusedChunks || 0) + ' tranches réutilisées, ' + (d.kvWrites || 0) + ' écritures KV');
        }
        // Onglets ignorés (en-têtes invalides/vides, ex. onglet Data Kool
        // mal placé dans le classeur Détails) : affichés, jamais bloquants.
        var ignores = [];
        if (Array.isArray(d.skippedTabs)) ignores = ignores.concat(d.skippedTabs);
        if (d.building && Array.isArray(d.building.skippedTabs)) {
          d.building.skippedTabs.forEach(function (t) { if (ignores.indexOf(t) === -1) ignores.push(t); });
        }
        if (ignores.length) snapshotLigne(box, 'Onglets ignorés', ignores.join(', '));
        if (d.counts && typeof d.counts === 'object') {
          var cles = Object.keys(d.counts).sort();
          for (var i = 0; i < cles.length; i++) {
            snapshotLigne(box, cles[i], Number(d.counts[cles[i]] || 0).toLocaleString('fr-FR') + ' lignes');
          }
        }
        var modes = { off: 'btnSnapshotModeOff', proprio: 'btnSnapshotModeProprio', all: 'btnSnapshotModeAll' };
        Object.keys(modes).forEach(function (m) {
          var btn = document.getElementById(modes[m]);
          if (!btn) return;
          if ((d.snapshotMode || 'off') === m) btn.classList.add('ring-2', 'ring-[#00BFA5]');
          else btn.classList.remove('ring-2', 'ring-[#00BFA5]');
        });
        var btnSync = document.getElementById('btnSyncServeur');
        if (btnSync) btnSync.disabled = !!d.building || _snapshotBusy;
      };

      window.yassirSnapshotRefreshStatus = function () {
        if (!isOwnerAdmin()) return Promise.resolve(null);
        return PulseAuth.call('GET', '/api/snapshot/status').then(function (d) {
          window.yassirSnapshotRenderStatus(d);
          if (_snapshotPollTimer) { clearTimeout(_snapshotPollTimer); _snapshotPollTimer = null; }
          if (d && d.building) {
            _snapshotPollTimer = setTimeout(function () { window.yassirSnapshotRefreshStatus(); }, 5000);
          }
          return d;
        }).catch(function (e) {
          var box = document.getElementById('snapshotStatus');
          if (box) box.textContent = 'État indisponible : ' + ((e && e.message) || 'erreur');
          return null;
        });
      };

      window.yassirSnapshotSyncServeur = function () {
        if (!isOwnerAdmin() || _snapshotBusy) return Promise.resolve(null);
        _snapshotBusy = true;
        return PulseAuth.call('POST', '/api/snapshot/sync', {}).then(function (r) {
          _snapshotBusy = false;
          showToast('Synchro serveur lancée : elle tourne en arrière-plan sur le serveur.', 'success');
          return window.yassirSnapshotRefreshStatus().then(function () { return r; });
        }).catch(function (e) {
          _snapshotBusy = false;
          showToast('Sync serveur impossible : ' + ((e && e.message) || 'erreur'), 'error');
          return window.yassirSnapshotRefreshStatus();
        });
      };

      window.yassirSnapshotSetMode = function (mode) {
        if (!isOwnerAdmin()) return Promise.resolve(null);
        if (['off', 'proprio', 'all'].indexOf(mode) === -1) return Promise.resolve(null);
        if (mode === 'all' && !window.confirm('Activer le cache serveur pour TOUS les AM ? Ils liront les données depuis le serveur au lieu de Google Sheets.')) {
          return Promise.resolve(null);
        }
        return PulseAuth.call('POST', '/api/snapshot/mode', { mode: mode }).then(function (r) {
          showToast('Cache serveur : mode ' + mode + '.', 'success');
          return window.yassirSnapshotRefreshStatus().then(function () { return r; });
        }).catch(function (e) {
          showToast('Changement de mode impossible : ' + ((e && e.message) || 'erreur'), 'error');
          return null;
        });
      };

      window.yassirSnapshotRollback = function () {
        if (!isOwnerAdmin()) return Promise.resolve(null);
        if (!window.confirm('Revenir à la version précédente du cache serveur ?')) return Promise.resolve(null);
        return PulseAuth.call('POST', '/api/snapshot/rollback', {}).then(function (r) {
          showToast('Rollback cache serveur effectué.', 'success');
          return window.yassirSnapshotRefreshStatus().then(function () { return r; });
        }).catch(function (e) {
          showToast('Rollback impossible : ' + ((e && e.message) || 'erreur'), 'error');
          return null;
        });
      };

      // Chargement initial du statut, proprio uniquement (aucun appel AM) :
      // on attend la connexion proprio (le script démarre avant le login).
      var _snapshotInitTries = 0;
      (function snapshotInit() {
        try {
          if (isOwnerAdmin()) { window.yassirSnapshotRefreshStatus(); return; }
        } catch (e) {}
        if (++_snapshotInitTries < 40) setTimeout(snapshotInit, 3000);
      })();
