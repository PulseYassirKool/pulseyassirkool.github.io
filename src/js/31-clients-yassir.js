      /* ========================================================================
         E9. MODULE CLIENTS YASSIR : classification client des commandes.
         Colonne lue : « Client Classification » (col. AJ des classeurs Data
         Yassir Octobre et Novembre, tous onglets vérifiés le 2026-12-06),
         valeurs New / First / Regular / Loyal. Ajoutée en FIN de
         TARGET_HEADERS (03-constants.js) : le moteur l'aligne par nom
         d'en-tête, elle survit donc à la synchro et à IndexedDB.
         Pas d'identifiant client dans Data Yassir : on compte des
         COMMANDES livrées par classification, jamais des clients distincts
         (contrairement à Clients Kool, basé sur l'ID Client).
         Valeur vide ou inconnue = « Non classé », affiché séparément ;
         les % sont calculés sur le TOTAL des livrées du périmètre, donc
         New + First + Regular + Loyal + Non classé = 100 %.
         Périmètre : période filtrée + portefeuille AM (filtrerParAmSelectionne,
         comme le calculateur) + service choisi dans le panneau
         (Tous / Food / Market). Yassir uniquement.
         ======================================================================== */
      var YASSIR_CLIENT_CLASSES = [
        { key: 'new', label: 'New' },
        { key: 'first', label: 'First' },
        { key: 'regular', label: 'Regular' },
        { key: 'loyal', label: 'Loyal' },
        { key: 'nonclasse', label: 'Non classé' }
      ];
      var yassirClientsCache = { key: '', result: null };
      var yassirClientsUi = { service: 'all', search: '', page: 1, perPage: 25 };

      function normaliserClassificationClientYassir(val) {
        var v = String(val === null || val === undefined ? '' : val).trim().toLowerCase();
        if (v === 'new' || v === 'first' || v === 'regular' || v === 'loyal') return v;
        return 'nonclasse';
      }
      window.yassirNormaliserClassificationClient = normaliserClassificationClientYassir;

      function nouveauCompteurClientsYassir() {
        return { total: 0, new: 0, first: 0, regular: 0, loyal: 0, nonclasse: 0 };
      }

      function calculerClientsYassir(service) {
        var svc = (service === 'food' || service === 'market') ? service : 'all';
        var cacheKey = String(state._calcRevision || 0) + '|' +
          (typeof currentBrand !== 'undefined' ? currentBrand : '') + '|' +
          getEffectiveAmFilter() + '|' + svc + '|' +
          (state.dateStart || '') + '|' + (state.dateEnd || '') + '|' +
          state.marketRows.length + '|' + state.foodRows.length;
        if (yassirClientsCache.key === cacheKey && yassirClientsCache.result) return yassirClientsCache.result;

        var idxClass = TARGET_HEADERS.indexOf('Client Classification');
        var idxStatus = TARGET_HEADERS.indexOf('status');
        var idxResto = TARGET_HEADERS.indexOf('restaurant name');
        var idxArea = TARGET_HEADERS.indexOf('Area');
        var idxCity = TARGET_HEADERS.indexOf('city');

        var base = svc === 'food' ? state.foodRows
          : (svc === 'market' ? state.marketRows : state.marketRows.concat(state.foodRows));
        var records = filtrerParAmSelectionne(base);

        var totals = nouveauCompteurClientsYassir();
        var byRestoMap = new Map();
        var byAmMap = new Map();
        for (var r = 0; r < records.length; r++) {
          var rec = records[r];
          var c = rec.cells;
          if (!estCommandeLivree(c[idxStatus])) continue;
          var cls = idxClass === -1 ? 'nonclasse' : normaliserClassificationClientYassir(c[idxClass]);
          totals.total++;
          totals[cls]++;

          var resto = String(c[idxResto] || '').trim() || '(sans restaurant)';
          var area = String(c[idxArea] || c[idxCity] || '').trim();
          var am = String(rec.am || '').trim();
          var restoKey = resto.toLowerCase() + '|' + am.toLowerCase();
          if (!byRestoMap.has(restoKey)) {
            byRestoMap.set(restoKey, { resto: resto, am: am, area: area, compteur: nouveauCompteurClientsYassir() });
          }
          var rEntry = byRestoMap.get(restoKey);
          if (!rEntry.area && area) rEntry.area = area;
          rEntry.compteur.total++;
          rEntry.compteur[cls]++;

          var amKey = am || '(sans AM)';
          if (!byAmMap.has(amKey)) {
            byAmMap.set(amKey, { am: amKey, compteur: nouveauCompteurClientsYassir() });
          }
          var aEntry = byAmMap.get(amKey);
          aEntry.compteur.total++;
          aEntry.compteur[cls]++;
        }

        var byResto = Array.from(byRestoMap.values()).sort(function (a, b) {
          return (b.compteur.total - a.compteur.total) || a.resto.localeCompare(b.resto, 'fr');
        });
        var byAm = Array.from(byAmMap.values()).sort(function (a, b) {
          return (b.compteur.total - a.compteur.total) || a.am.localeCompare(b.am, 'fr');
        });

        var result = {
          service: svc,
          hasClassificationColumn: idxClass !== -1,
          totals: totals,
          byResto: byResto,
          byAm: byAm
        };
        yassirClientsCache = { key: cacheKey, result: result };
        return result;
      }
      window.yassirCalculerClientsYassir = calculerClientsYassir;

      function fmtNombreClientsYassir(n) {
        return Number(n || 0).toLocaleString('fr-FR');
      }
      function fmtPctClientsYassir(part, total) {
        if (!total) return '—';
        return (part / total * 100).toFixed(1).replace('.', ',') + ' %';
      }
      function fmtCelluleClasseYassir(compteur, key) {
        return fmtNombreClientsYassir(compteur[key]) + ' (' + fmtPctClientsYassir(compteur[key], compteur.total) + ')';
      }

      function renderYassirClientsPanel() {
        var res = calculerClientsYassir(yassirClientsUi.service);
        var tot = res.totals;

        var kpiIds = {
          total: 'yassirCliKpiTotal', new: 'yassirCliKpiNew', first: 'yassirCliKpiFirst',
          regular: 'yassirCliKpiRegular', loyal: 'yassirCliKpiLoyal', nonclasse: 'yassirCliKpiNonClasse'
        };
        Object.keys(kpiIds).forEach(function (k) {
          var el = document.getElementById(kpiIds[k]);
          if (el) el.textContent = fmtNombreClientsYassir(tot[k]);
        });
        YASSIR_CLIENT_CLASSES.forEach(function (cl) {
          var pctEl = document.getElementById('yassirCliPct' + cl.key);
          if (pctEl) pctEl.textContent = tot.total > 0
            ? (fmtPctClientsYassir(tot[cl.key], tot.total) + ' des livrées')
            : '—';
        });

        var covEl = document.getElementById('yassirCliCoverage');
        if (covEl) {
          var periodTxt = (state.dateStart || state.dateEnd)
            ? ('Période : ' + (state.dateStart || '…') + ' → ' + (state.dateEnd || '…'))
            : 'Période : toute la période chargée';
          var svcTxt = res.service === 'food' ? 'Food uniquement'
            : (res.service === 'market' ? 'Market uniquement' : 'Tous services (Food + Market)');
          covEl.textContent = periodTxt + ' • ' + svcTxt + ' • Commandes livrées uniquement • ' +
            (res.hasClassificationColumn
              ? (tot.nonclasse > 0
                ? (fmtNombreClientsYassir(tot.nonclasse) + ' commande(s) livrée(s) sans classification reconnue (comptées en « Non classé »).')
                : 'Toutes les commandes livrées sont classées.')
              : 'Colonne « Client Classification » absente des données chargées — refaites « Sync Yassir ».');
        }

        // Tableau par AM.
        var amBody = document.getElementById('yassirCliAmTableBody');
        if (amBody) {
          if (res.byAm.length === 0) {
            amBody.innerHTML = '<tr><td colspan="7" class="px-4 py-8 text-center text-slate-400">Aucune commande livrée dans la période filtrée.</td></tr>';
          } else {
            amBody.innerHTML = res.byAm.map(function (a) {
              return '<tr class="border-b border-slate-100 hover:bg-slate-50">' +
                '<td class="px-3 py-2 font-bold text-slate-700">' + escapeHtml(a.am) + '</td>' +
                '<td class="px-3 py-2 text-center font-mono font-extrabold">' + fmtNombreClientsYassir(a.compteur.total) + '</td>' +
                '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(a.compteur, 'new') + '</td>' +
                '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(a.compteur, 'first') + '</td>' +
                '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(a.compteur, 'regular') + '</td>' +
                '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(a.compteur, 'loyal') + '</td>' +
                '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(a.compteur, 'nonclasse') + '</td></tr>';
            }).join('') +
            '<tr class="bg-slate-50 font-extrabold">' +
              '<td class="px-3 py-2 text-slate-700">Total</td>' +
              '<td class="px-3 py-2 text-center font-mono">' + fmtNombreClientsYassir(tot.total) + '</td>' +
              '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(tot, 'new') + '</td>' +
              '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(tot, 'first') + '</td>' +
              '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(tot, 'regular') + '</td>' +
              '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(tot, 'loyal') + '</td>' +
              '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(tot, 'nonclasse') + '</td></tr>';
          }
        }

        // Tableau par restaurant : recherche + pagination (25/page).
        var q = yassirClientsUi.search.trim().toLowerCase();
        var filtered = q
          ? res.byResto.filter(function (x) {
              return x.resto.toLowerCase().includes(q) || x.am.toLowerCase().includes(q) || x.area.toLowerCase().includes(q);
            })
          : res.byResto;
        var pageCount = Math.max(1, Math.ceil(filtered.length / yassirClientsUi.perPage));
        if (yassirClientsUi.page > pageCount) yassirClientsUi.page = pageCount;
        if (yassirClientsUi.page < 1) yassirClientsUi.page = 1;
        var startIdx = (yassirClientsUi.page - 1) * yassirClientsUi.perPage;
        var pageRows = filtered.slice(startIdx, startIdx + yassirClientsUi.perPage);

        var restoBody = document.getElementById('yassirCliRestoTableBody');
        if (restoBody) {
          if (pageRows.length === 0) {
            restoBody.innerHTML = '<tr><td colspan="9" class="px-4 py-8 text-center text-slate-400">Aucun restaurant dans la période filtrée.</td></tr>';
          } else {
            restoBody.innerHTML = pageRows.map(function (x) {
              return '<tr class="border-b border-slate-100 hover:bg-slate-50">' +
                '<td class="px-3 py-2 font-bold text-slate-700">' + escapeHtml(x.resto) + '</td>' +
                '<td class="px-3 py-2 text-slate-600">' + escapeHtml(x.am || '—') + '</td>' +
                '<td class="px-3 py-2 text-slate-600">' + escapeHtml(x.area || '—') + '</td>' +
                '<td class="px-3 py-2 text-center font-mono font-extrabold">' + fmtNombreClientsYassir(x.compteur.total) + '</td>' +
                '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(x.compteur, 'new') + '</td>' +
                '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(x.compteur, 'first') + '</td>' +
                '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(x.compteur, 'regular') + '</td>' +
                '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(x.compteur, 'loyal') + '</td>' +
                '<td class="px-3 py-2 text-center font-mono">' + fmtCelluleClasseYassir(x.compteur, 'nonclasse') + '</td></tr>';
            }).join('');
          }
        }
        var pageInfo = document.getElementById('yassirCliPageInfo');
        if (pageInfo) {
          pageInfo.textContent = filtered.length === 0
            ? '0 restaurant'
            : ('Restaurants ' + fmtNombreClientsYassir(startIdx + 1) + '–' +
              fmtNombreClientsYassir(Math.min(startIdx + yassirClientsUi.perPage, filtered.length)) +
              ' sur ' + fmtNombreClientsYassir(filtered.length) +
              ' • Page ' + fmtNombreClientsYassir(yassirClientsUi.page) + ' / ' + fmtNombreClientsYassir(pageCount));
        }
      }
      window.yassirRenderYassirClientsPanel = renderYassirClientsPanel;

      window.yassirClientsYassirSetService = function (svc) {
        yassirClientsUi.service = (svc === 'food' || svc === 'market') ? svc : 'all';
        yassirClientsUi.page = 1;
        renderYassirClientsPanel();
      };
      window.yassirClientsYassirSetSearch = function (val) {
        yassirClientsUi.search = String(val || '');
        yassirClientsUi.page = 1;
        renderYassirClientsPanel();
      };
      window.yassirClientsYassirSetPage = function (delta) {
        yassirClientsUi.page += Number(delta) || 0;
        if (yassirClientsUi.page < 1) yassirClientsUi.page = 1;
        renderYassirClientsPanel();
      };

      // Export Excel : tableau par restaurant (périmètre + service actifs,
      // recherche ignorée : tout le périmètre) + feuille par AM.
      window.yassirConstruireClasseurClientsYassir = function () {
        var res = calculerClientsYassir(yassirClientsUi.service);
        if (typeof XLSX === 'undefined') return null;
        var wb = XLSX.utils.book_new();
        function pctNum(part, total) {
          return total > 0 ? Number((part / total * 100).toFixed(1)) : '';
        }
        var aoaResto = [['Restaurant', 'AM', 'Area', 'Total livrées',
          'New', '% New', 'First', '% First', 'Regular', '% Regular',
          'Loyal', '% Loyal', 'Non classé', '% Non classé']];
        res.byResto.forEach(function (x) {
          var cp = x.compteur;
          aoaResto.push([x.resto, x.am, x.area, cp.total,
            cp.new, pctNum(cp.new, cp.total), cp.first, pctNum(cp.first, cp.total),
            cp.regular, pctNum(cp.regular, cp.total), cp.loyal, pctNum(cp.loyal, cp.total),
            cp.nonclasse, pctNum(cp.nonclasse, cp.total)]);
        });
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoaResto), 'Par restaurant');
        var aoaAm = [['AM', 'Total livrées', 'New', '% New', 'First', '% First',
          'Regular', '% Regular', 'Loyal', '% Loyal', 'Non classé', '% Non classé']];
        res.byAm.forEach(function (a) {
          var cp = a.compteur;
          aoaAm.push([a.am, cp.total,
            cp.new, pctNum(cp.new, cp.total), cp.first, pctNum(cp.first, cp.total),
            cp.regular, pctNum(cp.regular, cp.total), cp.loyal, pctNum(cp.loyal, cp.total),
            cp.nonclasse, pctNum(cp.nonclasse, cp.total)]);
        });
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoaAm), 'Par AM');
        return wb;
      };
      window.yassirDownloadClientsYassir = async function () {
        if (!(await window.yassirAttendreLibsLourdes())) return;
        var wb = window.yassirConstruireClasseurClientsYassir();
        if (!wb) {
          showToast('Export Excel <strong>non disponible</strong> pour le moment.', 'warning');
          return;
        }
        var dateStr = new Date().toISOString().slice(0, 10);
        XLSX.writeFile(wb, 'YASSIR_Clients_Classification_' + dateStr + '.xlsx');
        window.yassirJournaliser('export', 'Export Excel : YASSIR_Clients_Classification_' + dateStr + '.xlsx');
        showToast('Clients Yassir <strong>(.xlsx)</strong> téléchargé.', 'success');
      };
