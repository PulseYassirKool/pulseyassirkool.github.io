      /* ========================================================================
         30. CALCULATEUR PARTICIPATION — top 5 best sellers par restaurant
         ------------------------------------------------------------------------
         But : pour chaque restaurant (Yassir d'abord, Kool ensuite), sur la
         période filtrée du site, montrer les 5 articles les plus vendus
         (quantité livrée), leur prix propre (sans offre), et combien la
         plateforme peut participer au maximum sur une offre article
         (-10 % à -50 %, boutons preset) ou un Bogof (2ème article offert)
         pour que les deux gagnent : participation max = commission gagnée
         sur l'article, plafonnée au montant de la remise. Le restaurant
         prend le reste de la remise.

         Base de commission (alignée sur le moteur, 10-moteur-principal.js) :
         avec un taux personnalisé, CA = taux % x « chiffre d'affaire
         restaurant », et ce CA restaurant = Total Food (NET de remise) +
         coupons (+ remise Admin). Pour une offre article à la charge du
         restaurant, sans coupon, la base est donc le prix NET après remise :
         commission = taux % x prix propre x (1 - remise %). C'est la
         commission réellement gagnée sur l'article remisé ; participer
         au-delà ferait perdre la plateforme. Bogof : l'article payé est au
         prix plein, commission = taux % x prix propre, participation max
         plafonnée au prix du 2ème article offert.

         Données Yassir : colonne « Food Item » des commandes déjà chargées
         (« [Article{quantité}] », plusieurs séparés par virgule) + colonne
         « item total » (BRUT avant remise). Prix propre = item total /
         quantité sur les commandes livrées à UN seul type d'article
         (mode des valeurs observées, sinon médiane). Aucune source
         supplémentaire : state.marketRows / state.foodRows sont déjà
         filtrées par période et par rôle, le périmètre AM suit
         getEffectiveAmFilter() comme les autres vues.

         Données Kool : lignes détails articles (window.koolOrderItemsByOrderId)
         des commandes livrées du périmètre ; prix propre = Original Price
         (sinon Unit price). Les lignes « Buy 1 Get 1 Free » comptent dans
         les quantités (unités sorties), comme le Top de l'Analyse Restaurant.

         Participation en % (correctif 2026-12-05, demande proprio) : la
         participation se négocie en POINTS du prix propre, comme la feuille
         « Offre Participation » (participation % + part restaurant % =
         remise %). Le calculateur PROPOSE le max % par article
         (= taux commission x (1 - remise %), plafonné à la remise) et le
         proprio peut saisir une participation % MANUELLE globale (champ
         vide = max proposé par article ; valeur saisie = appliquée partout,
         plafonnée à la remise, aussi au Bogof ; net plateforme négatif
         affiché en rouge si le choix dépasse le max, jamais bloqué).

         Commission pour TOUS les restaurants (correctif 2026-12-05) : la
         feuille Commissions ne contient que les taux personnalisés
         (~205 restaurants Yassir) ; les autres affichaient « — » alors que
         chaque commande porte son CA. Taux effectif dérivé des commandes
         livrées de la période : somme(CA) / somme(chiffre d'affaire
         restaurant), colonnes calculées par le moteur (même base que le
         CA du site). Priorité : taux feuille > taux dérivé commandes >
         Market Yassir 5 % > inconnu. Kool : les commandes ne portent
         aucun montant de commission (CA moteur = 0 sans taux feuille),
         pas de dérivation possible, taux feuille uniquement.

         Règle d'affichage : prix propre ou commission inconnu = « — » et
         aucun montant calculé (jamais un faux 0).
         ======================================================================== */

      var CALCULATEUR_REMISES_PCT = [10, 15, 20, 25, 30, 35, 40, 45, 50];
      var CALCULATEUR_PAGE_SIZE = 25;
      // Plafond de vraisemblance d'un prix unitaire d'article (au-delà, la
      // valeur observée est corrompue : extra, erreur de saisie, date lue
      // comme montant… elle ne doit pas empoisonner le prix propre).
      var CALCULATEUR_PRIX_MAX_PLAUSIBLE = 1000;

      function calculateurArrondir2(valeur) {
        return Number(Number(valeur || 0).toFixed(2));
      }

      function calculateurCleNom(nom) {
        return String(nom || '').trim().toLowerCase().replace(/\s+/g, ' ');
      }

      // Parse la cellule « Food Item » Yassir.
      // Format réel : "[Tacos Twister{1}]" ou
      // "[Makloub{1}],[Eau minérale 1L{1}],[Coca Zero{2}]".
      // Le nom peut contenir une virgule (entre crochets) : on scanne les
      // crochets au lieu de découper sur les virgules. Replis tolérés :
      // "[Article]" sans quantité, "2 x Article", "Article (2)",
      // "Article x2", "Article" seul. Doublons fusionnés (quantités
      // additionnées). Ne lève jamais d'erreur : cellule illisible = [].
      function calculateurParseFoodItem(rawFoodItemCell) {
        var str = String(rawFoodItemCell || '').trim();
        if (!str || str.toLowerCase() === 'n/a') return [];

        var bruts = [];
        var reCrochetsQty = /\[([^\[\]]*?)\{(\d+)\}\]/g;
        var m;
        var aVuCrochetsQty = false;
        while ((m = reCrochetsQty.exec(str)) !== null) {
          aVuCrochetsQty = true;
          var nomQty = String(m[1] || '').replace(/[{}\s]+$/, '').trim();
          var qtyQty = parseInt(m[2], 10);
          if (nomQty && qtyQty > 0) bruts.push({ name: nomQty, qty: qtyQty });
        }

        // Format crochets+quantité vu (même avec {0} = non vendu) : ne pas
        // retomber sur les replis, sinon « [Pizza{0}] » redeviendrait qty 1.
        var aVuCrochets = false;
        if (bruts.length === 0 && !aVuCrochetsQty) {
          var reCrochets = /\[([^\[\]]+)\]/g;
          while ((m = reCrochets.exec(str)) !== null) {
            aVuCrochets = true;
            var nomSansQty = String(m[1] || '').replace(/\{[^}]*\}\s*$/, '').trim();
            if (nomSansQty) bruts.push({ name: nomSansQty, qty: 1 });
          }
        }

        if (bruts.length === 0 && !aVuCrochetsQty && !aVuCrochets) {
          str.split(/[,|\n;]+/).forEach(function (part) {
            var token = part.trim();
            if (!token) return;
            var qty = 1;
            var itemName = token;
            var mPrefix = token.match(/^(\d+)\s*[xX×]\s*(.+)$/);
            if (mPrefix) {
              qty = parseInt(mPrefix[1], 10) || 1;
              itemName = mPrefix[2].trim();
            } else {
              var mSuffix = token.match(/^(.+?)\s*(?:\(\s*(\d+)\s*\)|[xX×]\s*(\d+))$/);
              if (mSuffix) {
                itemName = mSuffix[1].trim();
                qty = parseInt(mSuffix[2] || mSuffix[3], 10) || 1;
              }
            }
            if (itemName && qty > 0) bruts.push({ name: itemName, qty: qty });
          });
        }

        var parCle = new Map();
        var ordre = [];
        bruts.forEach(function (it) {
          var cle = calculateurCleNom(it.name);
          if (!cle) return;
          if (!parCle.has(cle)) {
            parCle.set(cle, { name: it.name.replace(/\s+/g, ' ').trim(), qty: 0 });
            ordre.push(cle);
          }
          parCle.get(cle).qty += it.qty;
        });
        return ordre.map(function (cle) { return parCle.get(cle); });
      }

      // Prix propre d'un article depuis les prix unitaires observés :
      // mode (valeur la plus fréquente, arrondie à 2 décimales) dès qu'une
      // valeur se répète, sinon médiane. Aucune observation valide = null
      // (affiché « — », jamais 0).
      function calculateurPrixPropre(prixObserves) {
        var vals = (Array.isArray(prixObserves) ? prixObserves : [])
          .map(function (v) { return calculateurArrondir2(v); })
          .filter(function (v) { return isFinite(v) && v > 0 && v <= CALCULATEUR_PRIX_MAX_PLAUSIBLE; });
        if (vals.length === 0) return null;
        var triees = vals.slice().sort(function (a, b) { return a - b; });
        var mediane = triees.length % 2 === 1
          ? triees[(triees.length - 1) / 2]
          : calculateurArrondir2((triees[triees.length / 2 - 1] + triees[triees.length / 2]) / 2);
        var comptes = new Map();
        vals.forEach(function (v) { comptes.set(v, (comptes.get(v) || 0) + 1); });
        var maxCompte = 0;
        comptes.forEach(function (c) { if (c > maxCompte) maxCompte = c; });
        if (maxCompte < 2) return mediane;
        var modes = [];
        comptes.forEach(function (c, v) { if (c === maxCompte) modes.push(v); });
        modes.sort(function (a, b) {
          var da = Math.abs(a - mediane);
          var db = Math.abs(b - mediane);
          return da !== db ? da - db : a - b;
        });
        return modes[0];
      }

      // Calcul de participation pour UN article.
      // prix : prix propre (TND) ; tauxCommission : % (ex. 20 pour 20 %) ;
      // remisePct : % de remise de l'offre article (10..50) ;
      // participationPctManuelle : participation % choisie par le proprio
      // (points du prix propre), ou null/undefined = max proposé.
      // Retourne null si prix ou commission inconnu (rien n'est calculé,
      // la saisie manuelle ne ressuscite jamais une ligne manquante).
      // Montants arrondis à 2 décimales, dérivés des composantes arrondies
      // pour que les sommes affichées tombent juste.
      function calculateurParticipation(prix, tauxCommission, remisePct, participationPctManuelle) {
        var p = Number(prix);
        var taux = Number(tauxCommission);
        var remise = Number(remisePct);
        if (!isFinite(p) || p <= 0) return null;
        if (tauxCommission === null || tauxCommission === undefined || !isFinite(taux) || taux < 0) return null;
        if (!isFinite(remise) || remise < 0 || remise > 100) return null;

        var manuelle = null;
        if (participationPctManuelle !== null && participationPctManuelle !== undefined && participationPctManuelle !== '') {
          var manuelleNum = Number(participationPctManuelle);
          if (isFinite(manuelleNum)) manuelle = Math.max(0, Math.min(100, manuelleNum));
        }

        var d = remise / 100;
        var montantRemise = calculateurArrondir2(p * d);
        // Commission réellement gagnée : taux x prix NET après remise
        // (base « chiffre d'affaire restaurant » du moteur).
        var commission = calculateurArrondir2((taux / 100) * p * (1 - d));
        // Max proposé en % (points du prix propre) : commission / prix,
        // plafonné à la remise (participation % + restaurant % = remise %).
        var participationMaxPct = calculateurArrondir2(Math.min(taux * (1 - d), remise));
        var participationDemandeePct = manuelle === null ? participationMaxPct : calculateurArrondir2(manuelle);
        // Effectif plafonné à la remise : la plateforme ne finance jamais
        // plus que la remise elle-même.
        var participationPct = calculateurArrondir2(Math.min(participationDemandeePct, remise));
        // Au max proposé, montant = commission plafonnée (exact, comme
        // avant) ; en manuel, montant = % choisi x prix, plafonné remise.
        var partPlateforme = manuelle === null
          ? Math.min(commission, montantRemise)
          : calculateurArrondir2(Math.min((participationPct / 100) * p, montantRemise));
        var partRestaurant = calculateurArrondir2(montantRemise - partPlateforme);
        var restoRecoit = calculateurArrondir2(p * (1 - d) - commission + partPlateforme);
        // Peut être négatif si le choix manuel dépasse le max : affiché
        // honnêtement (rouge), jamais bloqué.
        var plateformeNet = calculateurArrondir2(commission - partPlateforme);

        // Bogof : article payé au prix plein, 2ème offert (valeur = prix).
        // Max proposé % = taux de commission (plafonné à 100 % du prix) ;
        // la même saisie manuelle % s'applique, plafonnée au prix.
        var commissionBogof = calculateurArrondir2((taux / 100) * p);
        var bogofMaxPct = calculateurArrondir2(Math.min(taux, 100));
        var bogofDemandeePct = manuelle === null ? bogofMaxPct : calculateurArrondir2(manuelle);
        var bogofPct = calculateurArrondir2(Math.min(bogofDemandeePct, 100));
        var partPlateformeBogof = manuelle === null
          ? Math.min(commissionBogof, calculateurArrondir2(p))
          : calculateurArrondir2(Math.min((bogofPct / 100) * p, p));
        var partRestaurantBogof = calculateurArrondir2(p - partPlateformeBogof);
        var restoRecoitBogof = calculateurArrondir2(p - commissionBogof + partPlateformeBogof);
        var plateformeNetBogof = calculateurArrondir2(commissionBogof - partPlateformeBogof);

        return {
          prix: calculateurArrondir2(p),
          tauxCommission: taux,
          remisePct: remise,
          montantRemise: montantRemise,
          commission: commission,
          participationMaxPct: participationMaxPct,
          participationDemandeePct: participationDemandeePct,
          participationPct: participationPct,
          partRestaurantPct: calculateurArrondir2(remise - participationPct),
          partPlateforme: partPlateforme,
          partRestaurant: partRestaurant,
          restoRecoit: restoRecoit,
          plateformeNet: plateformeNet,
          bogof: {
            commission: commissionBogof,
            participationMaxPct: bogofMaxPct,
            participationDemandeePct: bogofDemandeePct,
            participationPct: bogofPct,
            partRestaurantPct: calculateurArrondir2(100 - bogofPct),
            partPlateforme: partPlateformeBogof,
            partRestaurant: partRestaurantBogof,
            restoRecoit: restoRecoitBogof,
            plateformeNet: plateformeNetBogof
          }
        };
      }

      // Taux de commission effectif dérivé des commandes livrées :
      // somme(CA) / somme(chiffre d'affaire restaurant) x 100.
      // Inconnu (null) si base nulle/négative ou CA total <= 0 (impossible
      // de distinguer un vrai 0 % d'une donnée absente). Plafonné à 60 %
      // (au-delà = donnée corrompue, pas un taux négocié).
      var CALCULATEUR_TAUX_DERIVE_MAX = 60;
      function calculateurTauxDerive(sommeCA, sommeCaResto) {
        var ca = Number(sommeCA);
        var base = Number(sommeCaResto);
        if (!isFinite(ca) || !isFinite(base) || base <= 0 || ca <= 0) return null;
        var taux = (ca / base) * 100;
        if (!isFinite(taux) || taux <= 0) return null;
        return calculateurArrondir2(Math.min(taux, CALCULATEUR_TAUX_DERIVE_MAX));
      }

      // Résolution du taux de commission d'un restaurant.
      // Priorité : taux feuille Commissions (négocié) > taux dérivé des
      // commandes (Yassir uniquement) > Market Yassir 5 % > inconnu.
      function calculateurResoudreTauxCommission(opts) {
        var o = opts || {};
        var tauxFeuille = (o.tauxFeuille === null || o.tauxFeuille === undefined) ? null : Number(o.tauxFeuille);
        if (tauxFeuille !== null && isFinite(tauxFeuille) && tauxFeuille >= 0) {
          return { taux: tauxFeuille, source: 'feuille' };
        }
        var tauxDerive = (o.tauxDerive === null || o.tauxDerive === undefined) ? null : Number(o.tauxDerive);
        if (!o.isKool && tauxDerive !== null && isFinite(tauxDerive) && tauxDerive > 0) {
          return { taux: tauxDerive, source: 'derive' };
        }
        if (!o.isKool && o.toutesMarket) return { taux: 5, source: 'market' };
        return { taux: null, source: null };
      }

      // Agrégation commune : construit la structure restaurant/articles.
      function calculateurNouveauResto(cle, nomBrut, am, area) {
        return {
          cle: cle,
          cleBrute: String(nomBrut || '').trim().toLowerCase(),
          nom: String(nomBrut || '').replace(/\s+/g, ' ').trim(),
          variantesNom: new Map(),
          am: am || 'Non attribué',
          area: area || '',
          commandesLivrees: 0,
          commandesMarket: 0,
          commandesFood: 0,
          // Sommes pour le taux de commission dérivé (commandes livrées,
          // base chiffre d'affaire restaurant > 0 et CA >= 0 uniquement).
          sommeCA: 0,
          sommeCaResto: 0,
          nbCommandesCommission: 0,
          articlesParCle: new Map()
        };
      }

      function calculateurToucherResto(parCle, nomBrut, am, area) {
        var cle = calculateurCleNom(nomBrut);
        if (!cle) return null;
        if (!parCle.has(cle)) parCle.set(cle, calculateurNouveauResto(cle, nomBrut, am, area));
        var resto = parCle.get(cle);
        var variante = String(nomBrut || '').replace(/\s+/g, ' ').trim();
        if (variante) resto.variantesNom.set(variante, (resto.variantesNom.get(variante) || 0) + 1);
        if (resto.am === 'Non attribué' && am && am !== 'Non attribué') resto.am = am;
        if (!resto.area && area) resto.area = area;
        return resto;
      }

      function calculateurToucherArticle(resto, nomArticle) {
        var cle = calculateurCleNom(nomArticle);
        if (!cle) return null;
        if (!resto.articlesParCle.has(cle)) {
          resto.articlesParCle.set(cle, {
            cle: cle,
            nom: String(nomArticle || '').replace(/\s+/g, ' ').trim(),
            quantite: 0,
            prixObserves: []
          });
        }
        return resto.articlesParCle.get(cle);
      }

      function calculateurFinaliserRestos(parCle) {
        var restos = Array.from(parCle.values()).map(function (resto) {
          var meilleurNom = resto.nom;
          var meilleurCompte = -1;
          resto.variantesNom.forEach(function (compte, variante) {
            if (compte > meilleurCompte) { meilleurCompte = compte; meilleurNom = variante; }
          });
          return {
            cle: resto.cle,
            cleBrute: resto.cleBrute,
            nom: meilleurNom,
            am: resto.am,
            area: resto.area,
            commandesLivrees: resto.commandesLivrees,
            toutesMarket: resto.commandesMarket > 0 && resto.commandesFood === 0,
            sommeCA: resto.sommeCA,
            sommeCaResto: resto.sommeCaResto,
            nbCommandesCommission: resto.nbCommandesCommission,
            articles: Array.from(resto.articlesParCle.values())
          };
        }).filter(function (resto) { return resto.articles.length > 0; });
        restos.sort(function (a, b) {
          if (b.commandesLivrees !== a.commandesLivrees) return b.commandesLivrees - a.commandesLivrees;
          return a.nom.toLowerCase().localeCompare(b.nom.toLowerCase(), 'fr');
        });
        return restos;
      }

      // Agrégation Yassir depuis des commandes normalisées :
      // [{ resto, am, area, livree, foodItem, itemTotal, market, ca, caResto }]
      // Quantités : toutes les commandes livrées. Prix observés : seulement
      // les commandes livrées à UN seul type d'article (item total BRUT /
      // quantité = prix propre, valide même avec remise). Sommes CA / CA
      // restaurant (colonnes calculées par le moteur) pour le taux dérivé :
      // commandes livrées à base > 0 et CA >= 0 uniquement (les anomalies
      // remboursement/base négative ne doivent pas fausser le taux).
      function calculateurAgregerYassir(commandes) {
        var parCle = new Map();
        (Array.isArray(commandes) ? commandes : []).forEach(function (cmd) {
          if (!cmd || !cmd.livree) return;
          var resto = calculateurToucherResto(parCle, cmd.resto, cmd.am, cmd.area);
          if (!resto) return;
          resto.commandesLivrees += 1;
          if (cmd.market) resto.commandesMarket += 1; else resto.commandesFood += 1;
          var caCmd = Number(cmd.ca);
          var caRestoCmd = Number(cmd.caResto);
          // CA >= base exclu : commission de 100 % impossible, c'est le
          // repli moteur quand « amount to restaurant » est absent
          // (CA = CA restaurant) — l'inclure gonflerait le taux dérivé.
          if (isFinite(caCmd) && isFinite(caRestoCmd) && caRestoCmd > 0 && caCmd >= 0 && caCmd < caRestoCmd) {
            resto.sommeCA += caCmd;
            resto.sommeCaResto += caRestoCmd;
            resto.nbCommandesCommission += 1;
          }
          var items = calculateurParseFoodItem(cmd.foodItem);
          items.forEach(function (it) {
            var article = calculateurToucherArticle(resto, it.name);
            if (article) article.quantite += it.qty;
          });
          if (items.length === 1) {
            var itemTotal = Number(cmd.itemTotal);
            if (isFinite(itemTotal) && itemTotal > 0 && items[0].qty > 0) {
              var articleUnique = calculateurToucherArticle(resto, items[0].name);
              if (articleUnique) articleUnique.prixObserves.push(itemTotal / items[0].qty);
            }
          }
        });
        return calculateurFinaliserRestos(parCle);
      }

      // Agrégation Kool depuis des lignes détails normalisées :
      // [{ resto, am, area, orderId, article, quantite, prixUnitaire }]
      // (commandes livrées uniquement, filtrées par l'adaptateur).
      // prixUnitaire : prix propre de la ligne (Original Price, sinon Unit
      // price) ou null si inconnu.
      function calculateurAgregerKool(lignes) {
        var parCle = new Map();
        var commandesVuesParResto = new Map();
        (Array.isArray(lignes) ? lignes : []).forEach(function (ligne) {
          if (!ligne || !ligne.article) return;
          var resto = calculateurToucherResto(parCle, ligne.resto, ligne.am, ligne.area);
          if (!resto) return;
          resto.commandesFood += 1;
          if (ligne.orderId) {
            if (!commandesVuesParResto.has(resto.cle)) commandesVuesParResto.set(resto.cle, new Set());
            commandesVuesParResto.get(resto.cle).add(String(ligne.orderId).trim().toLowerCase());
          }
          var article = calculateurToucherArticle(resto, ligne.article);
          if (!article) return;
          var q = Number(ligne.quantite);
          article.quantite += (isFinite(q) && q > 0) ? q : 1;
          var prix = Number(ligne.prixUnitaire);
          if (ligne.prixUnitaire !== null && ligne.prixUnitaire !== undefined && isFinite(prix) && prix > 0) {
            article.prixObserves.push(prix);
          }
        });
        parCle.forEach(function (resto) {
          var vues = commandesVuesParResto.get(resto.cle);
          resto.commandesLivrees = vues ? vues.size : 0;
        });
        return calculateurFinaliserRestos(parCle);
      }

      // Top 5 best sellers (quantité décroissante, nom en départage) avec
      // prix propre résolu (null si aucune observation).
      function calculateurTop5(articles) {
        return (Array.isArray(articles) ? articles : [])
          .filter(function (a) { return a && a.quantite > 0; })
          .slice()
          .sort(function (a, b) {
            if (b.quantite !== a.quantite) return b.quantite - a.quantite;
            return String(a.nom).toLowerCase().localeCompare(String(b.nom).toLowerCase(), 'fr');
          })
          .slice(0, 5)
          .map(function (a) {
            return {
              nom: a.nom,
              quantite: a.quantite,
              prix: calculateurPrixPropre(a.prixObserves),
              nbObservationsPrix: (a.prixObserves || []).length
            };
          });
      }

      // Fonctions pures exposées (tests + réutilisation), même motif que
      // window.yassirParsePercentNumber.
      window.yassirCalcParseFoodItem = calculateurParseFoodItem;
      window.yassirCalcPrixPropre = calculateurPrixPropre;
      window.yassirCalcParticipation = calculateurParticipation;
      window.yassirCalcAgregerYassir = calculateurAgregerYassir;
      window.yassirCalcAgregerKool = calculateurAgregerKool;
      window.yassirCalcTop5 = calculateurTop5;
      window.yassirCalcTauxDerive = calculateurTauxDerive;
      window.yassirCalcResoudreTauxCommission = calculateurResoudreTauxCommission;

      /* ========================================================================
         Adaptateur état du site -> données du calculateur
         ======================================================================== */
      var _calculateurCache = { key: '', restos: [], note: '' };
      var calcRemisePct = 30;
      // Participation % manuelle globale : null = max proposé par article.
      var calcPartManuellePct = null;
      var calcViewMode = 'recherche';
      var calcSelectedRestoCle = '';
      var calcFilterQuery = '';
      var calcPage = 1;
      var _calcFilterTimer = null;

      function calculateurTauxCommission(resto, isKool) {
        var map = state.customCommissions || {};
        var tauxFeuille = null;
        if (Object.prototype.hasOwnProperty.call(map, resto.cleBrute)) {
          tauxFeuille = Number(map[resto.cleBrute]);
        } else if (Object.prototype.hasOwnProperty.call(map, resto.cle)) {
          tauxFeuille = Number(map[resto.cle]);
        }
        // Taux effectif dérivé des commandes livrées de la période
        // (Yassir uniquement : Kool ne porte pas de montant commission).
        var tauxDerive = isKool ? null : calculateurTauxDerive(resto.sommeCA, resto.sommeCaResto);
        return calculateurResoudreTauxCommission({
          tauxFeuille: tauxFeuille,
          tauxDerive: tauxDerive,
          toutesMarket: resto.toutesMarket,
          isKool: isKool
        });
      }

      function calculateurCollecterRestos() {
        var isKool = (typeof currentBrand !== 'undefined' && currentBrand === 'kool');
        // Clé : révision moteur (données + période), marque, périmètre AM /
        // polygone, volumes, commissions feuille, détails Kool, bornes de
        // période explicites (le taux dérivé dépend des commandes de la
        // période). La participation manuelle % n'y entre pas : elle ne
        // change que le rendu, pas l'agrégation.
        var cacheKey = String(state._calcRevision || 0) + '|' + (isKool ? 'kool' : 'yassir') + '|' +
          getEffectiveAmFilter() + '|' + getPolygonFilterKey() + '|' +
          state.marketRows.length + '|' + state.foodRows.length + '|' +
          Object.keys(state.customCommissions || {}).length + '|' +
          (window.koolOrderItemsRawCount || 0) + '|' +
          String(state.dateStart || '') + '|' + String(state.dateEnd || '');
        if (_calculateurCache.key === cacheKey) return _calculateurCache;

        var idxResto = TARGET_HEADERS.indexOf('restaurant name');
        var idxStatus = TARGET_HEADERS.indexOf('status');
        var idxArea = TARGET_HEADERS.indexOf('Area');
        var idxFoodItem = TARGET_HEADERS.indexOf('Food Item');
        var idxItemTotal = TARGET_HEADERS.indexOf('item total');
        var idxOrderId = TARGET_HEADERS.indexOf('order id');
        // Colonnes calculées par le moteur (10-moteur-principal.js) :
        // CA = commission plateforme de la commande, chiffre d'affaire
        // restaurant = base de cette commission.
        var idxCA = TARGET_HEADERS.indexOf('CA');
        var idxCaResto = TARGET_HEADERS.indexOf("chiffre d'affaire restaurant");

        var marketSet = new Set(state.marketRows);
        var records = filtrerParPolygoneSelectionne(
          filtrerParAmSelectionne(state.marketRows.concat(state.foodRows))
        );

        var restos = [];
        var note = '';
        if (records.length === 0) {
          note = 'no_data';
        } else if (!isKool) {
          var commandes = records.map(function (rec) {
            return {
              resto: String(rec.cells[idxResto] || '').trim(),
              am: rec.am,
              area: String(rec.cells[idxArea] || '').trim(),
              livree: estCommandeLivree(rec.cells[idxStatus]),
              foodItem: rec.cells[idxFoodItem],
              itemTotal: purgerNombre(rec.cells[idxItemTotal]),
              market: marketSet.has(rec),
              ca: purgerNombre(rec.cells[idxCA]),
              caResto: purgerNombre(rec.cells[idxCaResto])
            };
          });
          restos = calculateurAgregerYassir(commandes);
          if (restos.length === 0) note = 'no_articles';
        } else {
          var details = window.koolOrderItemsByOrderId;
          if (!details || details.size === 0) {
            note = 'no_items_loaded';
          } else {
            var lignes = [];
            records.forEach(function (rec) {
              if (!estCommandeLivree(rec.cells[idxStatus])) return;
              var oidLow = String(rec.cells[idxOrderId] || '').trim().toLowerCase();
              var items = oidLow ? details.get(oidLow) : null;
              if (!items || items.length === 0) return;
              var restoNom = String(rec.cells[idxResto] || '').trim();
              var area = String(rec.cells[idxArea] || '').trim();
              items.forEach(function (it) {
                var prixUnitaire = null;
                if (Number(it.originalPrice) > 0) prixUnitaire = Number(it.originalPrice);
                else if (Number(it.unitPrice) > 0) prixUnitaire = Number(it.unitPrice);
                lignes.push({
                  resto: restoNom,
                  am: rec.am,
                  area: area,
                  orderId: oidLow,
                  article: it.article,
                  quantite: it.quantity,
                  prixUnitaire: prixUnitaire
                });
              });
            });
            restos = calculateurAgregerKool(lignes);
            if (restos.length === 0) note = 'items_out_of_coverage';
          }
        }

        restos.forEach(function (resto) {
          var info = state.amPortfolios[resto.cle];
          if (info) {
            if (info.displayName) resto.nom = info.displayName;
            if (info.am) resto.am = info.am;
            if (!resto.area && info.ville) resto.area = info.ville;
          }
          resto.commission = calculateurTauxCommission(resto, isKool);
          resto.top5 = calculateurTop5(resto.articles);
        });

        _calculateurCache = { key: cacheKey, restos: restos, note: note };
        return _calculateurCache;
      }

      /* ========================================================================
         Rendu
         ======================================================================== */
      function fmtCalcMontant(valeur) {
        if (valeur === null || valeur === undefined || !isFinite(Number(valeur))) return '—';
        return Number(valeur).toFixed(2);
      }

      function fmtCalcQuantite(valeur) {
        return Number(valeur || 0).toLocaleString('fr-FR');
      }

      function fmtCalcPct(valeur) {
        if (valeur === null || valeur === undefined || !isFinite(Number(valeur))) return '—';
        return Number(valeur).toFixed(2) + ' %';
      }

      function fmtCalcCommission(resto) {
        if (!resto.commission || resto.commission.taux === null) return '—';
        var libelle = Number(resto.commission.taux).toFixed(2) + ' %';
        if (resto.commission.source === 'feuille') libelle += ' (feuille)';
        else if (resto.commission.source === 'derive') libelle += ' (dérivé commandes)';
        else if (resto.commission.source === 'market') libelle += ' (Market)';
        return libelle;
      }

      // Une ligne article du tableau (partagée recherche / tous).
      // Colonnes % : max proposé, choix effectif (manuel ou max), Bogof
      // max. Net plateforme négatif (choix manuel au-delà du max) en rouge.
      function calculateurLigneArticleHtml(resto, article, rang) {
        var calc = calculateurParticipation(article.prix, resto.commission ? resto.commission.taux : null, calcRemisePct, calcPartManuellePct);
        var tdNum = 'px-3 py-2 whitespace-nowrap text-right font-mono';
        var tdNumFort = 'px-3 py-2 whitespace-nowrap text-right font-mono font-bold text-[#6C2BD9] bg-[#F3EBFF]/50';
        var tdNumResto = 'px-3 py-2 whitespace-nowrap text-right font-mono font-semibold text-[#00897B]';
        var tdNet = tdNum;
        if (calc && calc.plateformeNet < 0) tdNet = tdNum + ' font-bold text-red-600 bg-red-50';
        var tdChoix = tdNumFort;
        if (calc && calcPartManuellePct !== null) tdChoix = tdNumFort + ' ring-1 ring-inset ring-[#FF2A6D]/40';
        return '<tr class="hover:bg-[#F3EBFF]/40 transition-colors">' +
          '<td class="px-3 py-2 text-slate-400 font-mono bg-slate-50 border-r border-slate-100">' + Number(rang) + '</td>' +
          '<td class="px-3 py-2 font-semibold text-[#1A1A2E]">' + escapeHtml(article.nom) + '</td>' +
          '<td class="' + tdNum + '">' + fmtCalcQuantite(article.quantite) + '</td>' +
          '<td class="' + tdNum + ' font-bold">' + fmtCalcMontant(article.prix) + '</td>' +
          '<td class="' + tdNum + ' text-[#FF2A6D]">' + fmtCalcMontant(calc ? calc.montantRemise : null) + '</td>' +
          '<td class="' + tdNum + '">' + fmtCalcMontant(calc ? calc.commission : null) + '</td>' +
          '<td class="' + tdNum + '">' + fmtCalcPct(calc ? calc.participationMaxPct : null) + '</td>' +
          '<td class="' + tdChoix + '">' + fmtCalcPct(calc ? calc.participationPct : null) + '</td>' +
          '<td class="' + tdNumFort + '">' + fmtCalcMontant(calc ? calc.partPlateforme : null) + '</td>' +
          '<td class="' + tdNumResto + '">' + fmtCalcMontant(calc ? calc.partRestaurant : null) + '</td>' +
          '<td class="' + tdNum + '">' + fmtCalcMontant(calc ? calc.restoRecoit : null) + '</td>' +
          '<td class="' + tdNet + '">' + fmtCalcMontant(calc ? calc.plateformeNet : null) + '</td>' +
          '<td class="' + tdNum + '">' + fmtCalcPct(calc ? calc.bogof.participationMaxPct : null) + '</td>' +
          '<td class="' + tdNumFort + '">' + fmtCalcMontant(calc ? calc.bogof.partPlateforme : null) + '</td>' +
          '<td class="' + tdNumResto + '">' + fmtCalcMontant(calc ? calc.bogof.partRestaurant : null) + '</td>' +
          '</tr>';
      }

      function calculateurEnteteRestoHtml(resto) {
        var meta = resto.am + (resto.area ? ' • ' + resto.area : '') +
          ' • Commission ' + fmtCalcCommission(resto) +
          ' • ' + fmtCalcQuantite(resto.commandesLivrees) + ' commande(s) livrée(s)';
        return '<tr class="bg-[#F3EBFF]">' +
          '<td colspan="15" class="px-3 py-2">' +
          '<span class="font-extrabold text-[#1A1A2E]">' + escapeHtml(resto.nom) + '</span>' +
          '<span class="text-slate-500"> — ' + escapeHtml(meta) + '</span>' +
          '</td></tr>';
      }

      function calculateurBlocRestoHtml(resto) {
        var lignes = resto.top5.map(function (article, idx) {
          return calculateurLigneArticleHtml(resto, article, idx + 1);
        }).join('');
        if (!lignes) {
          lignes = '<tr><td colspan="15" class="px-4 py-6 text-center text-slate-400">Aucun article vendu sur la période.</td></tr>';
        }
        return calculateurEnteteRestoHtml(resto) + lignes;
      }

      function calculateurRestosFiltres(restos) {
        var q = calcFilterQuery.trim().toLowerCase();
        if (!q) return restos;
        return restos.filter(function (resto) {
          return resto.nom.toLowerCase().includes(q) || String(resto.am || '').toLowerCase().includes(q);
        });
      }

      function renderCalculateurPanel() {
        var panel = document.getElementById('panelCalculateur');
        if (!panel) return;
        var isKool = (typeof currentBrand !== 'undefined' && currentBrand === 'kool');
        var data = calculateurCollecterRestos();
        var restos = data.restos;

        // Boutons marque / vue / % : état actif posé via le DOM.
        var btnYassir = document.getElementById('calcBrandYassirBtn');
        var btnKool = document.getElementById('calcBrandKoolBtn');
        var brandActif = 'px-3.5 py-1.5 rounded-full text-xs font-bold bg-[#6C2BD9] text-white shadow-sm transition cursor-pointer';
        var brandInactif = 'px-3.5 py-1.5 rounded-full text-xs font-bold text-[#6C2BD9] hover:text-[#5521B5] transition cursor-pointer';
        if (btnYassir) btnYassir.className = !isKool ? brandActif : brandInactif;
        if (btnKool) btnKool.className = isKool ? brandActif : brandInactif;

        var btnRecherche = document.getElementById('calcViewRechercheBtn');
        var btnTous = document.getElementById('calcViewTousBtn');
        if (btnRecherche) btnRecherche.className = calcViewMode === 'recherche' ? brandActif : brandInactif;
        if (btnTous) btnTous.className = calcViewMode === 'tous' ? brandActif : brandInactif;

        document.querySelectorAll('#calcPctButtons button').forEach(function (btn) {
          var pct = parseInt(btn.getAttribute('data-pct'), 10);
          btn.className = pct === calcRemisePct
            ? 'px-3 py-1.5 rounded-full text-xs font-extrabold bg-[#FF2A6D] text-white shadow-sm transition cursor-pointer'
            : 'px-3 py-1.5 rounded-full text-xs font-bold bg-white text-[#6C2BD9] border border-purple-200 hover:bg-[#F3EBFF] transition cursor-pointer';
        });

        var thRemise = document.getElementById('calcThRemise');
        if (thRemise) thRemise.textContent = 'Remise -' + calcRemisePct + ' % (TND)';
        var thRemiseTous = document.getElementById('calcThRemiseTous');
        if (thRemiseTous) thRemiseTous.textContent = 'Remise -' + calcRemisePct + ' % (TND)';

        var label = document.getElementById('calcPeriodLabel');
        if (label) {
          var periode = (typeof getParticipationPeriodLabel === 'function') ? getParticipationPeriodLabel() : 'toute la période';
          var filtreAm = getEffectiveAmFilter();
          label.textContent = 'Marque : ' + (isKool ? 'Kool' : 'Yassir') +
            ' • Période : ' + periode +
            ' • Remise article : -' + calcRemisePct + ' %' +
            ' • Participation : ' + (calcPartManuellePct === null ? 'max proposé par article' : 'manuelle ' + Number(calcPartManuellePct).toFixed(2) + ' %') +
            ' • Périmètre : ' + (filtreAm === 'ALL' ? 'tous les portefeuilles' : filtreAm);
        }

        // KPI
        var nbCalculables = 0;
        var nbSansPrix = 0;
        var nbSansCommission = 0;
        restos.forEach(function (resto) {
          if (!resto.commission || resto.commission.taux === null) nbSansCommission += 1;
          resto.top5.forEach(function (article) {
            if (article.prix === null) nbSansPrix += 1;
            else if (resto.commission && resto.commission.taux !== null) nbCalculables += 1;
          });
        });
        var kpiRestos = document.getElementById('calcKpiRestos');
        if (kpiRestos) kpiRestos.textContent = Number(restos.length).toLocaleString('fr-FR');
        var kpiCalc = document.getElementById('calcKpiCalculables');
        if (kpiCalc) kpiCalc.textContent = Number(nbCalculables).toLocaleString('fr-FR');
        var kpiSansPrix = document.getElementById('calcKpiSansPrix');
        if (kpiSansPrix) kpiSansPrix.textContent = Number(nbSansPrix).toLocaleString('fr-FR');
        var kpiSansComm = document.getElementById('calcKpiSansCommission');
        if (kpiSansComm) kpiSansComm.textContent = Number(nbSansCommission).toLocaleString('fr-FR');

        // Bandeau d'état (données absentes / couverture Kool)
        var banner = document.getElementById('calcNoteBanner');
        if (banner) {
          var msg = '';
          if (data.note === 'no_data') {
            msg = 'Aucune donnée chargée : lancez « Sync Yassir » / « Sync Kool » (ou importez un fichier) pour charger les commandes.';
          } else if (data.note === 'no_articles') {
            msg = 'Aucun article trouvé sur la période : aucune commande livrée avec détail « Food Item » dans le périmètre.';
          } else if (data.note === 'no_items_loaded') {
            msg = 'Aucun détail article Kool chargé : faites un « Sync Kool » pour charger la feuille des détails articles.';
          } else if (data.note === 'items_out_of_coverage') {
            var covMax = window.koolOrderItemsMaxDate || '';
            msg = covMax
              ? 'Aucun détail article pour cette période : la feuille « détails articles » Kool s’arrête au ' + covMax.split('-').reverse().join('/') + '. Ajoutez les lignes manquantes ou changez de période.'
              : 'Aucun détail article pour cette période : la feuille « détails articles » Kool ne couvre pas ces commandes.';
          }
          if (msg) {
            banner.textContent = msg;
            banner.classList.remove('hidden');
          } else {
            banner.classList.add('hidden');
          }
        }

        var blocRecherche = document.getElementById('calcBlocRecherche');
        var blocTous = document.getElementById('calcBlocTous');
        if (blocRecherche) blocRecherche.classList.toggle('hidden', calcViewMode !== 'recherche');
        if (blocTous) blocTous.classList.toggle('hidden', calcViewMode !== 'tous');

        if (calcViewMode === 'recherche') {
          renderCalculateurRecherche(restos);
        } else {
          renderCalculateurTous(restos);
        }
      }

      function renderCalculateurRecherche(restos) {
        var detail = document.getElementById('calcRestoDetail');
        var tbody = document.getElementById('calcRestoTableBody');
        if (!detail || !tbody) return;

        var selected = null;
        for (var i = 0; i < restos.length; i++) {
          if (restos[i].cle === calcSelectedRestoCle) { selected = restos[i]; break; }
        }
        if (!selected && restos.length > 0) {
          selected = restos[0];
          calcSelectedRestoCle = selected.cle;
        }
        if (!selected) {
          detail.innerHTML = '<p class="px-4 py-8 text-center text-xs text-slate-400">Aucun restaurant dans le périmètre sur la période.</p>';
          tbody.innerHTML = '';
          return;
        }

        var meta = selected.am + (selected.area ? ' • ' + selected.area : '') +
          ' • Commission ' + fmtCalcCommission(selected) +
          ' • ' + fmtCalcQuantite(selected.commandesLivrees) + ' commande(s) livrée(s) sur la période';
        detail.innerHTML = '<div class="flex flex-wrap items-center gap-2">' +
          '<h4 class="text-base font-extrabold text-[#1A1A2E]">' + escapeHtml(selected.nom) + '</h4>' +
          '<span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-[#F3EBFF] text-[#6C2BD9]">' + escapeHtml(selected.am) + '</span>' +
          '</div>' +
          '<p class="text-xs text-slate-500 mt-1">' + escapeHtml(meta) + '</p>';

        if (selected.top5.length === 0) {
          tbody.innerHTML = '<tr><td colspan="15" class="px-4 py-8 text-center text-slate-400">Aucun article vendu sur la période.</td></tr>';
          return;
        }
        tbody.innerHTML = selected.top5.map(function (article, idx) {
          return calculateurLigneArticleHtml(selected, article, idx + 1);
        }).join('');
      }

      function renderCalculateurTous(restos) {
        var tbody = document.getElementById('calcTousTableBody');
        if (!tbody) return;
        var filtres = calculateurRestosFiltres(restos);
        var totalPages = Math.max(1, Math.ceil(filtres.length / CALCULATEUR_PAGE_SIZE));
        if (calcPage > totalPages) calcPage = totalPages;
        if (calcPage < 1) calcPage = 1;
        var startIdx = (calcPage - 1) * CALCULATEUR_PAGE_SIZE;
        var pageRestos = filtres.slice(startIdx, startIdx + CALCULATEUR_PAGE_SIZE);

        if (pageRestos.length === 0) {
          tbody.innerHTML = '<tr><td colspan="15" class="px-4 py-10 text-center text-slate-400">Aucun restaurant trouvé pour ce filtre.</td></tr>';
        } else {
          tbody.innerHTML = pageRestos.map(function (resto) {
            return calculateurBlocRestoHtml(resto);
          }).join('');
        }

        var counter = document.getElementById('calcRowsCounterText');
        if (counter) {
          counter.textContent = filtres.length === 0
            ? 'Aucun restaurant'
            : 'Affichage de ' + (startIdx + 1) + ' à ' + (startIdx + pageRestos.length) + ' sur ' + filtres.length + ' restaurant(s)';
        }
        var indicator = document.getElementById('calcPageIndicator');
        if (indicator) indicator.textContent = 'Page ' + calcPage + ' / ' + totalPages;
        var btnPrev = document.getElementById('calcBtnPrevPage');
        if (btnPrev) btnPrev.disabled = calcPage <= 1;
        var btnNext = document.getElementById('calcBtnNextPage');
        if (btnNext) btnNext.disabled = calcPage >= totalPages;
      }

      function calculateurRenderSuggestions(query) {
        var box = document.getElementById('calcSearchSuggestions');
        if (!box) return;
        var q = String(query || '').trim().toLowerCase();
        if (!q) {
          box.innerHTML = '';
          box.classList.add('hidden');
          return;
        }
        var restos = calculateurCollecterRestos().restos;
        var matches = restos.filter(function (resto) {
          return resto.nom.toLowerCase().includes(q) || String(resto.am || '').toLowerCase().includes(q);
        }).slice(0, 12);
        if (matches.length === 0) {
          box.innerHTML = '<p class="px-3 py-2 text-xs text-slate-400">Aucun restaurant trouvé.</p>';
          box.classList.remove('hidden');
          return;
        }
        box.innerHTML = matches.map(function (resto) {
          return '<button type="button" data-key="' + escapeHtml(resto.cle) + '" onclick="window.yassirCalcSelectResto(this.getAttribute(\'data-key\'))" class="w-full text-left px-3 py-2 rounded-lg hover:bg-[#F3EBFF] transition cursor-pointer">' +
            '<span class="block text-xs font-bold text-[#1A1A2E]">' + escapeHtml(resto.nom) + '</span>' +
            '<span class="block text-[11px] text-slate-500">' + escapeHtml(resto.am) + ' • Commission ' + escapeHtml(fmtCalcCommission(resto)) + '</span>' +
            '</button>';
        }).join('');
        box.classList.remove('hidden');
      }

      /* ========================================================================
         Export Excel / CSV (vue courante, journalisé comme les autres exports)
         ======================================================================== */
      function calculateurConstruireExport() {
        var isKool = (typeof currentBrand !== 'undefined' && currentBrand === 'kool');
        var restos = calculateurCollecterRestos().restos;
        var cible = [];
        var suffixe = 'Global';
        if (calcViewMode === 'recherche') {
          var selected = null;
          for (var i = 0; i < restos.length; i++) {
            if (restos[i].cle === calcSelectedRestoCle) { selected = restos[i]; break; }
          }
          if (!selected && restos.length > 0) selected = restos[0];
          if (selected) {
            cible = [selected];
            suffixe = selected.nom.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || 'Restaurant';
          }
        } else {
          cible = calculateurRestosFiltres(restos);
          var filtreAm = getEffectiveAmFilter();
          suffixe = filtreAm === 'ALL' ? 'Global' : filtreAm.replace(/\s+/g, '_');
        }
        if (cible.length === 0) return null;

        var headers = [
          'Portefeuille AM', 'Area', 'Restaurant', 'Commission %', 'Source commission',
          'Rang', 'Article',
          'Quantité vendue (période)', 'Prix propre (TND)', 'Remise %',
          'Montant remise (TND)', 'Commission plateforme (TND)',
          'Participation max proposée %', 'Participation choisie %',
          'Participation plateforme (TND)', 'Part restaurant %', 'Part restaurant (TND)',
          'Restaurant reçoit (TND)', 'Net plateforme (TND)',
          'Bogof participation max proposée %', 'Bogof participation choisie %',
          'Bogof participation plateforme (TND)', 'Bogof part restaurant %',
          'Bogof part restaurant (TND)',
          'Bogof restaurant reçoit (TND)', 'Bogof net plateforme (TND)'
        ];
        var sourceLibelle = { feuille: 'feuille', derive: 'dérivé commandes', market: 'Market' };
        var rows = [];
        cible.forEach(function (resto) {
          var taux = resto.commission ? resto.commission.taux : null;
          var source = resto.commission && resto.commission.source ? (sourceLibelle[resto.commission.source] || '') : '';
          resto.top5.forEach(function (article, idx) {
            var calc = calculateurParticipation(article.prix, taux, calcRemisePct, calcPartManuellePct);
            rows.push([
              resto.am,
              resto.area || '',
              resto.nom,
              taux === null ? '' : Number(taux),
              source,
              idx + 1,
              article.nom,
              article.quantite,
              article.prix === null ? '' : article.prix,
              calcRemisePct,
              calc ? calc.montantRemise : '',
              calc ? calc.commission : '',
              calc ? calc.participationMaxPct : '',
              calc ? calc.participationPct : '',
              calc ? calc.partPlateforme : '',
              calc ? calc.partRestaurantPct : '',
              calc ? calc.partRestaurant : '',
              calc ? calc.restoRecoit : '',
              calc ? calc.plateformeNet : '',
              calc ? calc.bogof.participationMaxPct : '',
              calc ? calc.bogof.participationPct : '',
              calc ? calc.bogof.partPlateforme : '',
              calc ? calc.bogof.partRestaurantPct : '',
              calc ? calc.bogof.partRestaurant : '',
              calc ? calc.bogof.restoRecoit : '',
              calc ? calc.bogof.plateformeNet : ''
            ]);
          });
        });
        if (rows.length === 0) return null;

        var dateStr = new Date().toISOString().slice(0, 10);
        var fileName = (isKool ? 'KOOL' : 'YASSIR') + '_Calculateur_Participation_' +
          calcRemisePct + 'pct_' + suffixe + '_' + dateStr + '.xlsx';
        return { headers: headers, rows: rows, fileName: fileName };
      }
      window.yassirCalcConstruireExport = calculateurConstruireExport;

      window.yassirCalcExportExcel = async function () {
        var exp = calculateurConstruireExport();
        if (!exp) {
          showToast('Rien à exporter : aucun restaurant calculable dans le périmètre.', 'info');
          return;
        }
        if (!(await window.yassirAttendreLibsLourdes())) return;
        var wb = XLSX.utils.book_new();
        var ws = XLSX.utils.aoa_to_sheet([exp.headers].concat(exp.rows));
        ws['!cols'] = exp.headers.map(function (h) { return { wch: Math.max(14, h.length + 2) }; });
        XLSX.utils.book_append_sheet(wb, ws, 'Calculateur participation');
        XLSX.writeFile(wb, exp.fileName);
        window.yassirJournaliser('export', 'Export Excel : ' + exp.fileName);
        showToast('Fichier <strong>' + escapeHtml(exp.fileName) + '</strong> téléchargé.', 'success');
      };

      /* ========================================================================
         Gestionnaires UI
         ======================================================================== */
      window.yassirCalcSetRemise = function (pct) {
        var valeur = parseInt(pct, 10);
        if (CALCULATEUR_REMISES_PCT.indexOf(valeur) === -1) return;
        calcRemisePct = valeur;
        renderCalculateurPanel();
      };

      // Participation % manuelle globale. Champ vide / invalide = retour
      // au max proposé par article. Valeur bornée 0..50 (le plafond à la
      // remise s'applique ligne par ligne). Le champ n'est jamais réécrit
      // pendant la saisie ; seul le bouton reset le vide.
      window.yassirCalcSetPartManuelle = function (val) {
        var txt = String(val === null || val === undefined ? '' : val).trim().replace(',', '.');
        if (!txt) {
          calcPartManuellePct = null;
        } else {
          var num = Number(txt);
          calcPartManuellePct = isFinite(num) ? Math.max(0, Math.min(50, num)) : null;
        }
        renderCalculateurPanel();
      };

      window.yassirCalcResetPartManuelle = function () {
        calcPartManuellePct = null;
        var input = document.getElementById('calcPartManuelleInput');
        if (input) input.value = '';
        renderCalculateurPanel();
      };

      window.yassirCalcSetView = function (view) {
        calcViewMode = (view === 'tous') ? 'tous' : 'recherche';
        calcPage = 1;
        renderCalculateurPanel();
      };

      window.yassirCalcSearchInput = function (val) {
        calculateurRenderSuggestions(val);
      };

      window.yassirCalcSelectResto = function (cle) {
        calcSelectedRestoCle = String(cle || '');
        var box = document.getElementById('calcSearchSuggestions');
        if (box) {
          box.innerHTML = '';
          box.classList.add('hidden');
        }
        renderCalculateurPanel();
      };

      window.yassirCalcFilterInput = function (val) {
        calcFilterQuery = String(val || '');
        calcPage = 1;
        if (_calcFilterTimer) clearTimeout(_calcFilterTimer);
        _calcFilterTimer = setTimeout(function () {
          renderCalculateurPanel();
        }, 180);
      };

      window.yassirCalcPrevPage = function () {
        if (calcPage > 1) {
          calcPage -= 1;
          renderCalculateurPanel();
        }
      };

      window.yassirCalcNextPage = function () {
        calcPage += 1;
        renderCalculateurPanel();
      };
