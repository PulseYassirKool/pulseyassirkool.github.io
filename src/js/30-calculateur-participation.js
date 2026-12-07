      /* ========================================================================
         30. CALCULATEUR PARTICIPATION — top 10 best sellers par restaurant
         ------------------------------------------------------------------------
         But : pour chaque restaurant (Yassir d'abord, Kool ensuite), sur la
         période filtrée du site, montrer les 10 articles les plus vendus
         (quantité livrée), leur prix propre (sans offre), et combien la
         plateforme peut participer au maximum sur une offre article
         (-10 % à -50 %, boutons preset) ou un Bogof (2ème article offert)
         pour que les deux gagnent. Le restaurant prend le reste de la
         remise.

         Base de commission (alignée sur le moteur, 10-moteur-principal.js) :
         avec un taux personnalisé, CA = taux % x « chiffre d'affaire
         restaurant », et ce CA restaurant = Total Food (NET de remise) +
         coupons (+ remise Admin). Pour une offre article à la charge du
         restaurant, sans coupon, la base est donc le prix NET après remise :
         commission = taux % x prix propre x (1 - remise %). C'est la
         commission réellement gagnée sur l'article remisé.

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

         Participation en % — BASE NETTE, toujours (décision proprio
         2026-12-05, remplace l'ancien modèle en points du prix brut) :
         participation plateforme = participation % x prix NET après
         remise. Le max proposé % = taux de commission contractuel (au max, net
         plateforme = prix net x (commission % - participation %) = 0).
         Le proprio peut saisir une participation % MANUELLE globale
         (champ vide = max proposé par article ; valeur saisie = appliquée
         partout, montant plafonné au montant de la remise ; net
         plateforme négatif affiché en rouge si le choix dépasse le max,
         jamais bloqué). Exemple proprio : prix 11,60, remise -20 %,
         prix net 9,28, commission 21,99 %, participation choisie 10 %
         -> restaurant reçoit 9,28 x (1 - 21,99 % + 10 %) = 8,1664.

         Food cost + Bogof (décision proprio 2026-12-05, modes exclusifs) :
         switcher Bogof présent dans les DEUX marques (Yassir + Kool).
         Le food cost ne concerne QUE le Bogof.
         Switch OFF = offre article
         uniquement (aucune colonne food cost/Bogof, boutons remise
         visibles). Switch ON = Bogof uniquement (colonnes offre article
         et boutons remise masqués) : le client paie 1 article, le 2ème
         est offert et la plateforme participe au FOOD COST du 2ème
         article (% ajustable du prix propre, défaut 40 %, champ visible
         seulement en mode Bogof ; participation % x food cost, plafonnée
         au food cost), pas à son prix plein. Max proposé Bogof % =
         commission Bogof (taux x prix plein) / food cost. Colonne
         « Commission contractuelle » (taux % + source) visible dans les
         deux modes.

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

         Commission manuelle par restaurant (décision proprio
         2026-12-06) : champ % devant le nom de CHAQUE restaurant
         YASSIR (recherche + tous les restaurants). Kool : AUCUN champ
         (les 434 commissions Kool sont toutes dans la feuille
         Commissions, taux feuille uniquement comme avant). Si le taux calculé
         (feuille / dérivé commandes / Market) est faux, le proprio
         tape le bon taux : recalcul immédiat de ce restaurant seul,
         modes offre article ET Bogof, source libellée « manuelle »,
         export inclus. ÉPHÉMÈRE, calculateur uniquement : mémoire de
         la session seulement — JAMAIS enregistré (ni localStorage, ni
         IndexedDB, ni KV, ni feuille, ni Worker). Recharger la page =
         retour au taux automatique. Champ vidé = retour automatique.
         ======================================================================== */

      var CALCULATEUR_REMISES_PCT = [10, 15, 20, 25, 30, 35, 40, 45, 50];
      var CALCULATEUR_FLAT_DT = [5, 6, 7, 8, 9, 10];
      var CALCULATEUR_TOUT_X = [9.9, 10];
      var CALCULATEUR_PAGE_SIZE = 25;
      // Nombre d'articles best sellers par restaurant (décision proprio
      // 2026-12-05 : top 10 partout, recherche + tous, Yassir + Kool).
      var CALCULATEUR_TOP_N = 10;
      // Plafond de vraisemblance d'un prix unitaire d'article (au-delà, la
      // valeur observée est corrompue : extra, erreur de saisie, date lue
      // comme montant… elle ne doit pas empoisonner le prix propre).
      var CALCULATEUR_PRIX_MAX_PLAUSIBLE = 1000;

      function calculateurArrondir2(valeur) {
        // Arrondi monétaire demi-supérieur (54,975 -> 54,98) : le
        // toFixed natif retombe à 54,97 à cause de la représentation
        // binaire. Petit epsilon relatif avant arrondi.
        var v = Number(valeur || 0);
        if (!isFinite(v)) return 0;
        var signe = v < 0 ? -1 : 1;
        return signe * Math.round((Math.abs(v) + 1e-9) * 100) / 100;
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

      // Food cost d'un article : % ajustable du prix propre (défaut
      // 40 %). Prix inconnu = null (affiché « — »). % invalide = défaut.
      var CALCULATEUR_FOOD_COST_PCT_DEFAUT = 40;
      function calculateurFoodCostPctNormalise(foodCostPct) {
        if (foodCostPct === null || foodCostPct === undefined || foodCostPct === '') {
          return CALCULATEUR_FOOD_COST_PCT_DEFAUT;
        }
        var num = Number(foodCostPct);
        if (!isFinite(num)) return CALCULATEUR_FOOD_COST_PCT_DEFAUT;
        return Math.max(0, Math.min(100, num));
      }
      function calculateurFoodCost(prix, foodCostPct) {
        var p = Number(prix);
        if (!isFinite(p) || p <= 0) return null;
        return calculateurArrondir2((calculateurFoodCostPctNormalise(foodCostPct) / 100) * p);
      }

      // Calcul de participation pour UN article — BASE NETTE.
      // prix : prix propre (TND) ; tauxCommission : % réel (ex. 21,99) ;
      // remisePct : % de remise de l'offre article (10..50) ;
      // participationPctManuelle : participation % choisie par le proprio
      // (appliquée au prix NET après remise ; au food cost pour le
      // Bogof), ou null/undefined = max proposé ;
      // foodCostPct : % du prix propre (défaut 40).
      // Retourne null si prix ou commission inconnu (rien n'est calculé,
      // la saisie manuelle ne ressuscite jamais une ligne manquante).
      // Montants arrondis à 2 décimales, dérivés des composantes arrondies
      // pour que les sommes affichées tombent juste.
      function calculateurParticipation(prix, tauxCommission, remisePct, participationPctManuelle, foodCostPct) {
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
        var foodPct = calculateurFoodCostPctNormalise(foodCostPct);
        var foodCostBrut = (foodPct / 100) * p;
        var foodCost = calculateurArrondir2(foodCostBrut);

        var d = remise / 100;
        var prixNetBrut = p * (1 - d);
        var prixNet = calculateurArrondir2(prixNetBrut);
        var montantRemise = calculateurArrondir2(p * d);
        // Commission réellement gagnée : taux x prix NET après remise
        // (base « chiffre d'affaire restaurant » du moteur).
        var commission = calculateurArrondir2((taux / 100) * prixNetBrut);
        // Max proposé % = taux de commission contractuel : au max, participation
        // = commission et net plateforme = 0. Le montant reste plafonné
        // à la remise (part restaurant jamais négative) ; le % CHOISI
        // affiché est donc le % EFFECTIF après plafond, la demande
        // d'origine étant conservée dans participationDemandeePct.
        var participationMaxPct = calculateurArrondir2(taux);
        var participationDemandeePct = manuelle === null ? participationMaxPct : calculateurArrondir2(manuelle);
        var plafondPct = prixNetBrut > 0 ? (montantRemise / prixNetBrut) * 100 : 0;
        var participationPct = calculateurArrondir2(Math.min(participationDemandeePct, plafondPct));
        var partPlateforme = calculateurArrondir2(
          Math.min((participationDemandeePct / 100) * prixNetBrut, montantRemise)
        );
        var partRestaurant = calculateurArrondir2(montantRemise - partPlateforme);
        // Restaurant reçoit = prix net - commission + participation
        // = prix net x (1 - commission % + participation %) hors plafond.
        var restoRecoit = calculateurArrondir2(prixNetBrut - commission + partPlateforme);
        // Peut être négatif si le choix manuel dépasse le max : affiché
        // honnêtement (rouge), jamais bloqué.
        var plateformeNet = calculateurArrondir2(commission - partPlateforme);

        // Bogof : article payé au prix plein, 2ème offert. La plateforme
        // participe au FOOD COST du 2ème article (pas à son prix plein) :
        // participation = % choisi x food cost, plafonnée au food cost.
        // Max proposé % = commission Bogof / food cost (net plateforme 0).
        // Food cost nul : max indéfini (null, affiché « — »), participation
        // nulle quelle que soit la saisie.
        var commissionBogofBrute = (taux / 100) * p;
        var commissionBogof = calculateurArrondir2(commissionBogofBrute);
        var bogofMaxPct = foodCostBrut > 0
          ? calculateurArrondir2((commissionBogofBrute / foodCostBrut) * 100)
          : null;
        var bogofDemandeePct = manuelle === null
          ? (bogofMaxPct === null ? 100 : bogofMaxPct)
          : calculateurArrondir2(manuelle);
        var bogofPct = calculateurArrondir2(Math.min(bogofDemandeePct, 100));
        var partPlateformeBogof = calculateurArrondir2(
          Math.min((bogofDemandeePct / 100) * foodCostBrut, foodCost)
        );
        var partRestaurantBogof = calculateurArrondir2(foodCost - partPlateformeBogof);
        var restoRecoitBogof = calculateurArrondir2(p - commissionBogof + partPlateformeBogof);
        var plateformeNetBogof = calculateurArrondir2(commissionBogof - partPlateformeBogof);

        return {
          prix: calculateurArrondir2(p),
          prixNet: prixNet,
          tauxCommission: taux,
          remisePct: remise,
          montantRemise: montantRemise,
          commission: commission,
          foodCostPct: foodPct,
          foodCost: foodCost,
          participationMaxPct: participationMaxPct,
          participationDemandeePct: participationDemandeePct,
          participationPct: participationPct,
          // Part restaurant en % du prix NET (même base que la
          // participation choisie %).
          partRestaurantPct: prixNetBrut > 0
            ? calculateurArrondir2((partRestaurant / prixNetBrut) * 100)
            : 0,
          partPlateforme: partPlateforme,
          partRestaurant: partRestaurant,
          restoRecoit: restoRecoit,
          plateformeNet: plateformeNet,
          bogof: {
            commission: commissionBogof,
            foodCostPct: foodPct,
            foodCost: foodCost,
            participationMaxPct: bogofMaxPct,
            participationDemandeePct: bogofDemandeePct,
            participationPct: bogofPct,
            // Part restaurant en % du food cost du 2ème article.
            partRestaurantPct: foodCost > 0
              ? calculateurArrondir2((partRestaurantBogof / foodCost) * 100)
              : 0,
            partPlateforme: partPlateformeBogof,
            partRestaurant: partRestaurantBogof,
            restoRecoit: restoRecoitBogof,
            plateformeNet: plateformeNetBogof
          }
        };
      }


      // Modes Discount Flat / Tout à X (décision proprio 2026-12-07) :
      // participation en DT. Net = prix propre - remise (plancher 0) ;
      // commission = taux contractuel % x net ; max proposé DT =
      // commission plafonnée à la remise ; manuelle DT globale vide =
      // max/article, sinon appliquée plafonnée à la remise, net
      // plateforme négatif rouge si > commission, jamais bloqué.
      function calculateurParticipationDt(prix, tauxCommission, remiseDt, participationDtManuelle, uniteParticipation, participationPctManuelle) {
        var p = Number(prix);
        var taux = Number(tauxCommission);
        var remise = Number(remiseDt);
        if (!isFinite(p) || p <= 0) return null;
        if (tauxCommission === null || tauxCommission === undefined || !isFinite(taux) || taux < 0) return null;
        if (!isFinite(remise) || remise < 0) return null;
        remise = calculateurArrondir2(Math.min(remise, p));
        var prixNet = calculateurArrondir2(Math.max(0, p - remise));
        var commission = calculateurArrondir2((taux / 100) * prixNet);
        var maxDt = calculateurArrondir2(Math.min(commission, remise));
        var manuelle = null;
        if (participationDtManuelle !== null && participationDtManuelle !== undefined && participationDtManuelle !== '') {
          var mn = Number(participationDtManuelle);
          if (isFinite(mn)) manuelle = Math.max(0, mn);
        }
        var demandee = manuelle === null ? maxDt : calculateurArrondir2(manuelle);
        var partPlateforme = calculateurArrondir2(Math.min(demandee, remise));
        // Unité % (Flat/Tout à, décision proprio 2026-12-07 soir) :
        // participation % du prix NET, max proposé % = commission
        // contractuelle %, montant plafonné à la remise. Manuelle %
        // vide = max/article.
        var maxPct = calculateurArrondir2(taux);
        var demandeePct = null;
        if (uniteParticipation === 'pct') {
          var mp = null;
          if (participationPctManuelle !== null && participationPctManuelle !== undefined && participationPctManuelle !== '') {
            var mpn = Number(participationPctManuelle);
            if (isFinite(mpn)) mp = Math.max(0, Math.min(100, mpn));
          }
          demandeePct = mp === null ? maxPct : calculateurArrondir2(mp);
          demandee = calculateurArrondir2((demandeePct / 100) * prixNet);
          partPlateforme = mp === null ? maxDt : calculateurArrondir2(Math.min(demandee, remise));
        }
        var partRestaurant = calculateurArrondir2(remise - partPlateforme);
        return {
          prix: calculateurArrondir2(p), prixNet: prixNet, tauxCommission: taux,
          montantRemise: remise, commission: commission,
          participationMaxDt: maxDt, participationDemandeeDt: demandee,
          participationDt: partPlateforme, partPlateforme: partPlateforme,
          participationMaxPct: maxPct, participationDemandeePct: demandeePct,
          participationPct: prixNet > 0 ? calculateurArrondir2((partPlateforme / prixNet) * 100) : 0,
          partRestaurant: partRestaurant,
          restoRecoit: calculateurArrondir2(prixNet - commission + partPlateforme),
          plateformeNet: calculateurArrondir2(commission - partPlateforme)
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

      // Top 10 best sellers (quantité décroissante, nom en départage)
      // avec prix propre résolu (null si aucune observation = « — »,
      // jamais inventé ; rangs 6-10 plus souvent sans prix). Moins de
      // 10 articles vendus = on montre ce qu'il y a, sans remplissage.
      function calculateurTop10(articles) {
        return (Array.isArray(articles) ? articles : [])
          .filter(function (a) { return a && a.quantite > 0; })
          .slice()
          .sort(function (a, b) {
            if (b.quantite !== a.quantite) return b.quantite - a.quantite;
            return String(a.nom).toLowerCase().localeCompare(String(b.nom).toLowerCase(), 'fr');
          })
          .slice(0, CALCULATEUR_TOP_N)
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
      window.yassirCalcParticipationDt = calculateurParticipationDt;
      window.yassirCalcFoodCost = calculateurFoodCost;
      window.yassirCalcAgregerYassir = calculateurAgregerYassir;
      window.yassirCalcAgregerKool = calculateurAgregerKool;
      window.yassirCalcTop10 = calculateurTop10;
      window.yassirCalcTauxDerive = calculateurTauxDerive;
      window.yassirCalcResoudreTauxCommission = calculateurResoudreTauxCommission;

      /* ========================================================================
         Adaptateur état du site -> données du calculateur
         ======================================================================== */
      var _calculateurCache = { key: '', restos: [], note: '' };
      var calcRemisePct = 30;
      // Participation % manuelle globale : null = max proposé par article.
      var calcPartManuellePct = null;
      // Food cost global : % du prix propre (défaut 40 %, ajustable).
      var calcFoodCostPct = CALCULATEUR_FOOD_COST_PCT_DEFAUT;
      // Bogof derrière un switcher (Yassir + Kool), modes EXCLUSIFS :
      // OFF = offre article uniquement (défaut), ON = Bogof uniquement.
      var calcBogofActif = false;
      // Modes exclusifs : 'pct' | 'flat' | 'tout' | 'bogof'.
      var calcMode = 'pct';
      var calcRemiseFlatDt = 6;
      var calcToutX = 9.9;
      // Champ libre Tout à (2026-12-07 soir) : prix fixe manuel,
      // prioritaire sur les boutons 9.9/10 quand rempli.
      var calcToutLibreDt = null;
      var calcPartManuelleDt = null;
      // Unité participation Flat/Tout à : 'dt' (défaut) ou 'pct'.
      var calcPartUnite = 'dt';
      function calculateurToutPrixEffectif() {
        return calcToutLibreDt !== null ? calcToutLibreDt : calcToutX;
      }
      function calculateurEstKool() {
        return (typeof currentBrand !== 'undefined' && currentBrand === 'kool');
      }
      var calcViewMode = 'recherche';
      var calcSelectedRestoCle = '';
      var calcFilterQuery = '';
      var calcPage = 1;
      var _calcFilterTimer = null;
      // Commission manuelle ÉPHÉMÈRE par restaurant : clé
      // « marque|cle restaurant » -> saisie brute (texte, pour ne pas
      // casser la frappe des décimales). Mémoire de session UNIQUEMENT :
      // aucune persistance (localStorage / IndexedDB / KV / feuille /
      // Worker interdits par décision proprio 2026-12-06). Recharger
      // la page ou vider le champ = retour au taux automatique.
      var calcCommissionManuelleParResto = {};

      // Valeur % d'une saisie manuelle : virgule décimale acceptée,
      // bornée 0..100, invalide/vide = null (aucun override, jamais
      // de NaN ni de commission négative).
      function calculateurCommissionManuelleValeur(saisie) {
        var txt = String(saisie === null || saisie === undefined ? '' : saisie).trim().replace(',', '.');
        if (!txt) return null;
        var num = Number(txt);
        if (!isFinite(num)) return null;
        return Math.max(0, Math.min(100, num));
      }

      function calculateurCleCommissionManuelle(restoCle) {
        return (calculateurEstKool() ? 'kool' : 'yassir') + '|' + String(restoCle || '');
      }

      // Commission EFFECTIVE d'un restaurant dans le calculateur :
      // saisie manuelle éphémère si présente (source « manuelle »),
      // sinon taux automatique (feuille / dérivé / Market / inconnu).
      function calculateurCommissionEffective(resto) {
        // Kool : jamais d'override manuel (taux feuille uniquement).
        if (calculateurEstKool()) return resto.commission || { taux: null, source: null };
        var cle = calculateurCleCommissionManuelle(resto.cle);
        if (Object.prototype.hasOwnProperty.call(calcCommissionManuelleParResto, cle)) {
          var manuelle = calculateurCommissionManuelleValeur(calcCommissionManuelleParResto[cle]);
          if (manuelle !== null) return { taux: manuelle, source: 'manuelle' };
        }
        return resto.commission || { taux: null, source: null };
      }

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
        // Empreinte du CONTENU de la carte commissions (pas seulement sa
        // taille) : une carte remplacée à taille égale — ex. carte Yassir
        // restaurée en contexte Kool puis carte Kool relue — doit
        // invalider le cache (correctif 2026-12-05).
        var commMap = state.customCommissions || {};
        var commEmpreinte = Object.keys(commMap).length + ':';
        var commHash = 0;
        Object.keys(commMap).forEach(function (k) {
          var s = k + '=' + commMap[k];
          for (var i = 0; i < s.length; i++) commHash = ((commHash * 31) + s.charCodeAt(i)) | 0;
        });
        commEmpreinte += commHash;
        // Préfixe versionné top10 : invalide toute agrégation top 5
        // encore en cache mémoire (passage top 10 du 2026-12-05).
        var cacheKey = 'top' + CALCULATEUR_TOP_N + '|' + String(state._calcRevision || 0) + '|' + (isKool ? 'kool' : 'yassir') + '|' +
          getEffectiveAmFilter() + '|' + getPolygonFilterKey() + '|' +
          state.marketRows.length + '|' + state.foodRows.length + '|' +
          commEmpreinte + '|' +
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
          resto.top10 = calculateurTop10(resto.articles);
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
        var commission = calculateurCommissionEffective(resto);
        if (!commission || commission.taux === null) return '—';
        var libelle = Number(commission.taux).toFixed(2) + ' %';
        if (commission.source === 'manuelle') libelle += ' (manuelle)';
        else if (commission.source === 'feuille') libelle += ' (feuille)';
        else if (commission.source === 'derive') libelle += ' (dérivé commandes)';
        else if (commission.source === 'market') libelle += ' (Market)';
        return libelle;
      }

      // Champ commission manuelle éphémère, posé DEVANT le nom de
      // chaque restaurant (recherche + tous). Vide = taux automatique
      // (placeholder « auto ») ; valeur tapée = override du moment,
      // jamais enregistré. La saisie brute est réaffichée telle quelle
      // pour ne pas casser la frappe des décimales (ex. « 17, »).
      function fmtCalcChampCommissionManuelleHtml(resto) {
        // Yassir uniquement : en Kool le champ n'est pas affiché du tout.
        if (calculateurEstKool()) return '';
        var cle = calculateurCleCommissionManuelle(resto.cle);
        var saisie = Object.prototype.hasOwnProperty.call(calcCommissionManuelleParResto, cle)
          ? String(calcCommissionManuelleParResto[cle])
          : '';
        return '<label class="inline-flex items-center gap-1 align-middle mr-2" title="Commission manuelle (%) — calculateur uniquement, non enregistrée : recharger la page ou vider le champ revient au taux automatique">' +
          '<span class="text-[10px] font-bold text-[#6C2BD9]">Commission manuelle (%)</span>' +
          '<input type="text" inputmode="decimal" placeholder="auto" value="' + escapeHtml(saisie) + '" ' +
          'data-calc-commission-manuelle="' + escapeHtml(resto.cle) + '" ' +
          'oninput="window.yassirCalcSetCommissionManuelle(this.getAttribute(\'data-calc-commission-manuelle\'), this.value)" ' +
          'class="w-16 px-2 py-0.5 text-xs font-bold bg-white border border-purple-200 rounded-full focus:outline-none focus:ring-2 focus:ring-[#FF2A6D]" />' +
          '</label>';
      }

      // Nombre de colonnes selon le mode exclusif : offre article
      // 13 colonnes, Bogof 12 colonnes (food cost inclus, Bogof seul).
      function calculateurNbColonnes() {
        return calcBogofActif ? 12 : 13;
      }

      // Une ligne article du tableau (partagée recherche / tous),
      // modes EXCLUSIFS. Commun : article, qté, prix propre, commission
      // contractuelle %. Offre article : remise, commission TND, max
      // proposé %, choisie % (effective après plafond), montants,
      // restaurant reçoit, net plateforme — AUCUN food cost. Bogof :
      // food cost 2ème, Bogof max %, choisie % Bogof, montants Bogof —
      // aucune colonne offre article. Net négatif en rouge. Commission
      // contractuelle / food cost affichés dès qu'ils sont connus, même
      // si l'autre donnée manque (jamais de faux 0).

      function calculateurCalcDt(article, taux) {
        if (calcMode === 'flat') return calculateurParticipationDt(article.prix, taux, calcRemiseFlatDt, calcPartManuelleDt, calcPartUnite, calcPartManuellePct);
        if (calcMode === 'tout') {
          var remise = article.prix === null ? 0 : Math.max(0, article.prix - calculateurToutPrixEffectif());
          return calculateurParticipationDt(article.prix, taux, remise, calcPartManuelleDt, calcPartUnite, calcPartManuellePct);
        }
        return null;
      }
      function calculateurLigneArticleHtml(resto, article, rang) {
        var taux = calculateurCommissionEffective(resto).taux;
        var calc = calculateurParticipation(article.prix, taux, calcRemisePct, calcPartManuellePct, calcFoodCostPct);
        var foodCost = calculateurFoodCost(article.prix, calcFoodCostPct);
        var tdNum = 'px-3 py-2 whitespace-nowrap text-right font-mono';
        var tdNumFort = 'px-3 py-2 whitespace-nowrap text-right font-mono font-bold text-[#6C2BD9] bg-[#F3EBFF]/50';
        var tdNumResto = 'px-3 py-2 whitespace-nowrap text-right font-mono font-semibold text-[#00897B]';
        var tdNet = tdNum;
        if (calc && calc.plateformeNet < 0) tdNet = tdNum + ' font-bold text-red-600 bg-red-50';
        var tdNetBogof = tdNum;
        if (calc && calc.bogof.plateformeNet < 0) tdNetBogof = tdNum + ' font-bold text-red-600 bg-red-50';
        var tdChoix = tdNumFort;
        if (calc && calcPartManuellePct !== null) tdChoix = tdNumFort + ' ring-1 ring-inset ring-[#FF2A6D]/40';
        var html = '<tr class="hover:bg-[#F3EBFF]/40 transition-colors">' +
          '<td class="px-3 py-2 text-slate-400 font-mono bg-slate-50 border-r border-slate-100">' + Number(rang) + '</td>' +
          '<td class="px-3 py-2 font-semibold text-[#1A1A2E]">' + escapeHtml(article.nom) + '</td>' +
          '<td class="' + tdNum + '">' + fmtCalcQuantite(article.quantite) + '</td>' +
          '<td class="' + tdNum + ' font-bold">' + fmtCalcMontant(article.prix) + '</td>' +
          '<td class="' + tdNum + '">' + escapeHtml(fmtCalcCommission(resto)) + '</td>';
        if (calcBogofActif) {
          html += '<td class="' + tdNum + '">' + fmtCalcMontant(foodCost) + '</td>' +
            '<td class="' + tdNum + '">' + fmtCalcPct(calc ? calc.bogof.participationMaxPct : null) + '</td>' +
            '<td class="' + tdChoix + '">' + fmtCalcPct(calc ? calc.bogof.participationPct : null) + '</td>' +
            '<td class="' + tdNumFort + '">' + fmtCalcMontant(calc ? calc.bogof.partPlateforme : null) + '</td>' +
            '<td class="' + tdNumResto + '">' + fmtCalcMontant(calc ? calc.bogof.partRestaurant : null) + '</td>' +
            '<td class="' + tdNum + '">' + fmtCalcMontant(calc ? calc.bogof.restoRecoit : null) + '</td>' +
            '<td class="' + tdNetBogof + '">' + fmtCalcMontant(calc ? calc.bogof.plateformeNet : null) + '</td>';
        } else if (calcMode === 'flat' || calcMode === 'tout') {
          var calcDt = calculateurCalcDt(article, taux);
          var tdNetDt = tdNum;
          if (calcDt && calcDt.plateformeNet < 0) tdNetDt = tdNum + ' font-bold text-red-600 bg-red-50';
          var tdChoixDt = tdNumFort;
          var manuelleActive = calcPartUnite === 'pct' ? calcPartManuellePct !== null : calcPartManuelleDt !== null;
          if (calcDt && manuelleActive) tdChoixDt = tdNumFort + ' ring-1 ring-inset ring-[#FF2A6D]/40';
          var dejaBas = calcMode === 'tout' && article.prix !== null && article.prix <= calculateurToutPrixEffectif();
          html += '<td class="' + tdNum + ' text-[#FF2A6D]">' + fmtCalcMontant(calcDt ? calcDt.montantRemise : null) + (dejaBas ? ' (déjà ≤ ' + calculateurToutPrixEffectif() + ')' : '') + '</td>' +
            '<td class="' + tdNum + '">' + fmtCalcMontant(calcDt ? calcDt.commission : null) + '</td>' +
            '<td class="' + tdNum + '">' + (calcPartUnite === 'pct' ? fmtCalcPct(calcDt ? calcDt.participationMaxPct : null) : fmtCalcMontant(calcDt ? calcDt.participationMaxDt : null)) + '</td>' +
            '<td class="' + tdChoixDt + '">' + (calcPartUnite === 'pct' ? fmtCalcPct(calcDt ? calcDt.participationPct : null) : fmtCalcMontant(calcDt ? calcDt.participationDt : null)) + '</td>' +
            '<td class="' + tdNumFort + '">' + fmtCalcMontant(calcDt ? calcDt.partPlateforme : null) + '</td>' +
            '<td class="' + tdNumResto + '">' + fmtCalcMontant(calcDt ? calcDt.partRestaurant : null) + '</td>' +
            '<td class="' + tdNum + '">' + fmtCalcMontant(calcDt ? calcDt.restoRecoit : null) + '</td>' +
            '<td class="' + tdNetDt + '">' + fmtCalcMontant(calcDt ? calcDt.plateformeNet : null) + '</td>';
        } else {
          html += '<td class="' + tdNum + ' text-[#FF2A6D]">' + fmtCalcMontant(calc ? calc.montantRemise : null) + '</td>' +
            '<td class="' + tdNum + '">' + fmtCalcMontant(calc ? calc.commission : null) + '</td>' +
            '<td class="' + tdNum + '">' + fmtCalcPct(calc ? calc.participationMaxPct : null) + '</td>' +
            '<td class="' + tdChoix + '">' + fmtCalcPct(calc ? calc.participationPct : null) + '</td>' +
            '<td class="' + tdNumFort + '">' + fmtCalcMontant(calc ? calc.partPlateforme : null) + '</td>' +
            '<td class="' + tdNumResto + '">' + fmtCalcMontant(calc ? calc.partRestaurant : null) + '</td>' +
            '<td class="' + tdNum + '">' + fmtCalcMontant(calc ? calc.restoRecoit : null) + '</td>' +
            '<td class="' + tdNet + '">' + fmtCalcMontant(calc ? calc.plateformeNet : null) + '</td>';
        }
        return html + '</tr>';
      }

      function calculateurEnteteRestoHtml(resto) {
        var meta = resto.am + (resto.area ? ' • ' + resto.area : '') +
          ' • Commission ' + fmtCalcCommission(resto) +
          ' • ' + fmtCalcQuantite(resto.commandesLivrees) + ' commande(s) livrée(s)';
        return '<tr class="bg-[#F3EBFF]">' +
          '<td colspan="' + Number(calculateurNbColonnes()) + '" class="px-3 py-2">' +
          fmtCalcChampCommissionManuelleHtml(resto) +
          '<span class="font-extrabold text-[#1A1A2E]">' + escapeHtml(resto.nom) + '</span>' +
          '<span class="text-slate-500"> — ' + escapeHtml(meta) + '</span>' +
          '</td></tr>';
      }

      function calculateurBlocRestoHtml(resto) {
        var lignes = resto.top10.map(function (article, idx) {
          return calculateurLigneArticleHtml(resto, article, idx + 1);
        }).join('');
        if (!lignes) {
          lignes = '<tr><td colspan="' + Number(calculateurNbColonnes()) + '" class="px-4 py-6 text-center text-slate-400">Aucun article vendu sur la période.</td></tr>';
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

        // Modes exclusifs (Yassir + Kool) : switch OFF = offre article
        // uniquement (boutons remise visibles, champ food cost
        // masqué) ; switch ON = Bogof uniquement (colonnes offre
        // article + boutons remise masqués, champ food cost visible).
        // Le champ participation manuelle reste visible partout.
        var bogofSwitch = document.getElementById('calcBogofSwitch');
        if (bogofSwitch) bogofSwitch.checked = calcBogofActif;
        document.querySelectorAll('#panelCalculateur .calc-bogof-col').forEach(function (th) {
          th.style.display = calcBogofActif ? '' : 'none';
        });
        document.querySelectorAll('#panelCalculateur .calc-article-col').forEach(function (th) {
          th.style.display = calcBogofActif ? 'none' : '';
        });
        var remiseControls = document.getElementById('calcRemiseControls');
        if (remiseControls) remiseControls.style.display = calcMode === 'pct' ? '' : 'none';
        var flatControls = document.getElementById('calcFlatControls');
        if (flatControls) flatControls.style.display = calcMode === 'flat' ? '' : 'none';
        var toutControls = document.getElementById('calcToutControls');
        if (toutControls) toutControls.style.display = calcMode === 'tout' ? '' : 'none';
        var flatTout = (calcMode === 'flat' || calcMode === 'tout');
        var partPctControls = document.getElementById('calcPartPctControls');
        if (partPctControls) partPctControls.style.display = (!flatTout || calcPartUnite === 'pct') ? '' : 'none';
        var partDtControls = document.getElementById('calcPartDtControls');
        if (partDtControls) partDtControls.style.display = (flatTout && calcPartUnite === 'dt') ? '' : 'none';
        var partUniteControls = document.getElementById('calcPartUniteControls');
        if (partUniteControls) partUniteControls.style.display = flatTout ? '' : 'none';
        document.querySelectorAll('#calcPartUniteButtons button').forEach(function (btn) {
          var actifU = btn.getAttribute('data-unite') === calcPartUnite;
          btn.className = actifU
            ? 'px-3.5 py-1.5 rounded-full text-xs font-extrabold bg-[#FF2A6D] text-white shadow-sm transition cursor-pointer'
            : 'px-3.5 py-1.5 rounded-full text-xs font-bold text-[#6C2BD9] hover:text-[#5521B5] transition cursor-pointer';
        });
        var toutLibreInput = document.getElementById('calcToutLibreInput');
        if (toutLibreInput && document.activeElement !== toutLibreInput) {
          toutLibreInput.value = calcToutLibreDt === null ? '' : String(calcToutLibreDt);
        }
        document.querySelectorAll('#calcModeButtons button').forEach(function (btn) {
          var actif = btn.getAttribute('data-mode') === calcMode;
          btn.className = actif
            ? 'px-3.5 py-1.5 rounded-full text-xs font-extrabold bg-[#FF2A6D] text-white shadow-sm transition cursor-pointer'
            : 'px-3.5 py-1.5 rounded-full text-xs font-bold text-[#6C2BD9] hover:text-[#5521B5] transition cursor-pointer';
        });
        document.querySelectorAll('#calcFlatButtons button').forEach(function (btn) {
          var v = parseFloat(btn.getAttribute('data-flat'));
          btn.className = v === calcRemiseFlatDt
            ? 'px-3 py-1.5 rounded-full text-xs font-extrabold bg-[#FF2A6D] text-white shadow-sm transition cursor-pointer'
            : 'px-3 py-1.5 rounded-full text-xs font-bold bg-white text-[#6C2BD9] border border-purple-200 hover:bg-[#F3EBFF] transition cursor-pointer';
        });
        document.querySelectorAll('#calcToutButtons button').forEach(function (btn) {
          var v = parseFloat(btn.getAttribute('data-tout'));
          btn.className = (calcToutLibreDt === null && v === calcToutX)
            ? 'px-3 py-1.5 rounded-full text-xs font-extrabold bg-[#FF2A6D] text-white shadow-sm transition cursor-pointer'
            : 'px-3 py-1.5 rounded-full text-xs font-bold bg-white text-[#6C2BD9] border border-purple-200 hover:bg-[#F3EBFF] transition cursor-pointer';
        });
        var foodCostControls = document.getElementById('calcFoodCostControls');
        if (foodCostControls) foodCostControls.style.display = calcBogofActif ? '' : 'none';
        var foodCostInput = document.getElementById('calcFoodCostInput');
        if (foodCostInput && document.activeElement !== foodCostInput) {
          foodCostInput.value = String(calcFoodCostPct);
        }

        var libelleRemise = calcMode === 'flat' ? 'Remise Flat -' + calcRemiseFlatDt + ' DT (TND)'
          : calcMode === 'tout' ? 'Remise Tout à ' + calculateurToutPrixEffectif() + ' DT (TND)'
          : 'Remise -' + calcRemisePct + ' % (TND)';
        var thRemise = document.getElementById('calcThRemise');
        if (thRemise) thRemise.textContent = libelleRemise;
        var thRemiseTous = document.getElementById('calcThRemiseTous');
        if (thRemiseTous) thRemiseTous.textContent = libelleRemise;
        var enDt = (calcMode === 'flat' || calcMode === 'tout') && calcPartUnite === 'dt';
        ['calcThPartMax', 'calcThPartMaxTous'].forEach(function (id) {
          var th = document.getElementById(id);
          if (th) th.textContent = enDt ? 'Part. max proposée (DT)' : 'Part. max proposée (%)';
        });
        ['calcThPartChoisie', 'calcThPartChoisieTous'].forEach(function (id) {
          var th = document.getElementById(id);
          if (th) th.textContent = enDt ? 'Part. choisie (DT)' : 'Part. choisie (%)';
        });

        var label = document.getElementById('calcPeriodLabel');
        if (label) {
          var periode = (typeof getParticipationPeriodLabel === 'function') ? getParticipationPeriodLabel() : 'toute la période';
          var filtreAm = getEffectiveAmFilter();
          label.textContent = 'Marque : ' + (isKool ? 'Kool' : 'Yassir') +
            ' • Période : ' + periode +
            ' • Mode : ' + (calcMode === 'bogof' ? 'Bogof uniquement' : calcMode === 'flat' ? 'Discount Flat' : calcMode === 'tout' ? 'Tout à ' + calculateurToutPrixEffectif() + ' DT' : 'Offre article %') +
            (calcBogofActif
              ? ' • Food cost 2ème : ' + Number(calcFoodCostPct).toFixed(2) + ' % du prix propre'
              : calcMode === 'flat' ? ' • Remise Flat : -' + calcRemiseFlatDt + ' DT'
              : calcMode === 'tout' ? ' • Prix affiché : ' + calculateurToutPrixEffectif() + ' DT' + (calcToutLibreDt !== null ? ' (champ libre)' : '')
              : ' • Remise article : -' + calcRemisePct + ' %') +
            ' • Participation : ' + ((calcMode === 'flat' || calcMode === 'tout') && calcPartUnite === 'dt'
              ? (calcPartManuelleDt === null ? 'max proposé DT par article' : 'manuelle ' + Number(calcPartManuelleDt).toFixed(2) + ' DT')
              : (calcPartManuellePct === null ? 'max proposé % par article' : 'manuelle ' + Number(calcPartManuellePct).toFixed(2) + ' %')) +
            ' • Périmètre : ' + (filtreAm === 'ALL' ? 'tous les portefeuilles' : filtreAm);
        }

        // KPI
        var nbCalculables = 0;
        var nbSansPrix = 0;
        var nbSansCommission = 0;
        restos.forEach(function (resto) {
          // KPI sur la commission EFFECTIVE : une saisie manuelle rend
          // le restaurant calculable même sans taux automatique.
          var commissionEffective = calculateurCommissionEffective(resto);
          if (!commissionEffective || commissionEffective.taux === null) nbSansCommission += 1;
          resto.top10.forEach(function (article) {
            if (article.prix === null) nbSansPrix += 1;
            else if (commissionEffective && commissionEffective.taux !== null) nbCalculables += 1;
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
          fmtCalcChampCommissionManuelleHtml(selected) +
          '<h4 class="text-base font-extrabold text-[#1A1A2E]">' + escapeHtml(selected.nom) + '</h4>' +
          '<span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-[#F3EBFF] text-[#6C2BD9]">' + escapeHtml(selected.am) + '</span>' +
          '</div>' +
          '<p class="text-xs text-slate-500 mt-1">' + escapeHtml(meta) + '</p>';

        if (selected.top10.length === 0) {
          tbody.innerHTML = '<tr><td colspan="' + Number(calculateurNbColonnes()) + '" class="px-4 py-8 text-center text-slate-400">Aucun article vendu sur la période.</td></tr>';
          return;
        }
        tbody.innerHTML = selected.top10.map(function (article, idx) {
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
          tbody.innerHTML = '<tr><td colspan="' + Number(calculateurNbColonnes()) + '" class="px-4 py-10 text-center text-slate-400">Aucun restaurant trouvé pour ce filtre.</td></tr>';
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
        var isKool = calculateurEstKool();
        var bogofActif = calcBogofActif;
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

        // Export aligné sur le mode exclusif affiché : offre article
        // SANS food cost ni Bogof ; Bogof avec food cost %/2ème et
        // colonnes Bogof, SANS colonnes offre article. Commission
        // contractuelle + source dans les deux modes.
        var headers = [
          'Portefeuille AM', 'Area', 'Restaurant', 'Commission contractuelle %', 'Source commission',
          'Rang', 'Article',
          'Quantité vendue (période)', 'Prix propre (TND)'
        ];
        if (bogofActif) {
          headers = headers.concat([
            'Food cost %', 'Food cost 2ème (TND)',
            'Bogof commission plateforme (TND)',
            'Bogof participation max proposée %', 'Bogof participation choisie %',
            'Bogof participation plateforme (TND)', 'Bogof part restaurant (% du food cost)',
            'Bogof part restaurant (TND)',
            'Bogof restaurant reçoit (TND)', 'Bogof net plateforme (TND)'
          ]);
        } else if (calcMode === 'flat' || calcMode === 'tout') {
          headers = headers.concat([
            calcMode === 'flat' ? 'Remise Flat (DT)' : 'Tout à (DT)', 'Prix net après remise (TND)',
            'Montant remise (TND)', 'Commission plateforme (TND)',
            'Participation max proposée (' + (calcPartUnite === 'pct' ? '%' : 'DT') + ')', 'Participation choisie (' + (calcPartUnite === 'pct' ? '%' : 'DT') + ')',
            'Participation plateforme (TND)', 'Part restaurant (TND)',
            'Restaurant reçoit (TND)', 'Net plateforme (TND)'
          ]);
        } else {
          headers = headers.concat([
            'Remise %', 'Prix net après remise (TND)',
            'Montant remise (TND)', 'Commission plateforme (TND)',
            'Participation max proposée %', 'Participation choisie %',
            'Participation plateforme (TND)', 'Part restaurant (% du prix net)', 'Part restaurant (TND)',
            'Restaurant reçoit (TND)', 'Net plateforme (TND)'
          ]);
        }
        var sourceLibelle = { feuille: 'feuille', derive: 'dérivé commandes', market: 'Market', manuelle: 'manuelle' };
        var rows = [];
        cible.forEach(function (resto) {
          var commissionEffective = calculateurCommissionEffective(resto);
          var taux = commissionEffective ? commissionEffective.taux : null;
          var source = commissionEffective && commissionEffective.source ? (sourceLibelle[commissionEffective.source] || '') : '';
          resto.top10.forEach(function (article, idx) {
            var calc = calculateurParticipation(article.prix, taux, calcRemisePct, calcPartManuellePct, calcFoodCostPct);
            var foodCost = calculateurFoodCost(article.prix, calcFoodCostPct);
            var row = [
              resto.am,
              resto.area || '',
              resto.nom,
              taux === null ? '' : Number(taux),
              source,
              idx + 1,
              article.nom,
              article.quantite,
              article.prix === null ? '' : article.prix
            ];
            if (bogofActif) {
              row = row.concat([
                article.prix === null ? '' : calcFoodCostPct,
                foodCost === null ? '' : foodCost,
                calc ? calc.bogof.commission : '',
                calc && calc.bogof.participationMaxPct !== null ? calc.bogof.participationMaxPct : '',
                calc ? calc.bogof.participationPct : '',
                calc ? calc.bogof.partPlateforme : '',
                calc ? calc.bogof.partRestaurantPct : '',
                calc ? calc.bogof.partRestaurant : '',
                calc ? calc.bogof.restoRecoit : '',
                calc ? calc.bogof.plateformeNet : ''
              ]);
            } else if (calcMode === 'flat' || calcMode === 'tout') {
              var calcDtExp = calculateurCalcDt(article, taux);
              row = row.concat([
                calcMode === 'flat' ? calcRemiseFlatDt : calculateurToutPrixEffectif(),
                calcDtExp ? calcDtExp.prixNet : '',
                calcDtExp ? calcDtExp.montantRemise : '',
                calcDtExp ? calcDtExp.commission : '',
                calcDtExp ? (calcPartUnite === 'pct' ? calcDtExp.participationMaxPct : calcDtExp.participationMaxDt) : '',
                calcDtExp ? (calcPartUnite === 'pct' ? calcDtExp.participationPct : calcDtExp.participationDt) : '',
                calcDtExp ? calcDtExp.partPlateforme : '',
                calcDtExp ? calcDtExp.partRestaurant : '',
                calcDtExp ? calcDtExp.restoRecoit : '',
                calcDtExp ? calcDtExp.plateformeNet : ''
              ]);
            } else {
              row = row.concat([
                calcRemisePct,
                calc ? calc.prixNet : '',
                calc ? calc.montantRemise : '',
                calc ? calc.commission : '',
                calc ? calc.participationMaxPct : '',
                calc ? calc.participationPct : '',
                calc ? calc.partPlateforme : '',
                calc ? calc.partRestaurantPct : '',
                calc ? calc.partRestaurant : '',
                calc ? calc.restoRecoit : '',
                calc ? calc.plateformeNet : ''
              ]);
            }
            rows.push(row);
          });
        });
        if (rows.length === 0) return null;

        var dateStr = new Date().toISOString().slice(0, 10);
        var fileName = (isKool ? 'KOOL' : 'YASSIR') + '_Calculateur_Participation_' +
          (bogofActif ? 'Bogof' : calcMode === 'flat' ? 'Flat' + calcRemiseFlatDt + 'DT_Part' + (calcPartUnite === 'pct' ? 'Pct' : 'DT') : calcMode === 'tout' ? 'ToutA' + calculateurToutPrixEffectif() + '_Part' + (calcPartUnite === 'pct' ? 'Pct' : 'DT') : calcRemisePct + 'pct') + '_' + suffixe + '_' + dateStr + '.xlsx';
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

      // Participation % manuelle globale (base NETTE ; food cost pour
      // le Bogof). Champ vide / invalide = retour au max proposé par
      // article. Valeur bornée 0..100 (le max Bogof peut dépasser
      // 50 % : commission / food cost) ; les plafonds montant remise /
      // food cost s'appliquent ligne par ligne. Le champ n'est jamais
      // réécrit pendant la saisie ; seul le bouton reset le vide.
      window.yassirCalcSetPartManuelle = function (val) {
        var txt = String(val === null || val === undefined ? '' : val).trim().replace(',', '.');
        if (!txt) {
          calcPartManuellePct = null;
        } else {
          var num = Number(txt);
          calcPartManuellePct = isFinite(num) ? Math.max(0, Math.min(100, num)) : null;
        }
        renderCalculateurPanel();
      };

      // Food cost global : % du prix propre, défaut 40 %, borné 0..100.
      // Champ vide / invalide = retour au défaut 40 %.
      window.yassirCalcSetFoodCost = function (val) {
        var txt = String(val === null || val === undefined ? '' : val).trim().replace(',', '.');
        if (!txt) {
          calcFoodCostPct = CALCULATEUR_FOOD_COST_PCT_DEFAUT;
        } else {
          var num = Number(txt);
          calcFoodCostPct = isFinite(num)
            ? Math.max(0, Math.min(100, num))
            : CALCULATEUR_FOOD_COST_PCT_DEFAUT;
        }
        renderCalculateurPanel();
      };

      // Commission manuelle ÉPHÉMÈRE d'UN restaurant (champ devant son
      // nom) : recalcul immédiat de ses lignes (article + Bogof),
      // autres restaurants inchangés. Champ vidé = retour au taux
      // automatique. Mémoire de session uniquement, jamais enregistré.
      // Le rendu reconstruit le champ : on restaure focus + curseur
      // sur le champ visible du même restaurant pour continuer la
      // frappe (décimales comprises).
      window.yassirCalcSetCommissionManuelle = function (restoCle, val) {
        if (calculateurEstKool()) return;
        var cle = calculateurCleCommissionManuelle(restoCle);
        var txt = String(val === null || val === undefined ? '' : val).trim();
        if (!txt) {
          delete calcCommissionManuelleParResto[cle];
        } else {
          calcCommissionManuelleParResto[cle] = txt;
        }
        renderCalculateurPanel();
        var champs = document.querySelectorAll('[data-calc-commission-manuelle]');
        for (var i = 0; i < champs.length; i++) {
          var champ = champs[i];
          if (champ.getAttribute('data-calc-commission-manuelle') === String(restoCle || '') && champ.offsetParent !== null) {
            champ.focus();
            try {
              var fin = String(champ.value || '').length;
              champ.setSelectionRange(fin, fin);
            } catch (e) { /* curseur non critique */ }
            break;
          }
        }
      };

      // Switch Bogof (Yassir + Kool) : bascule le mode exclusif
      // (OFF offre article uniquement, ON Bogof uniquement) dans les
      // deux vues et l'export ; le food cost n'existe qu'en mode Bogof.
      window.yassirCalcSetBogof = function (actif) {
        calcBogofActif = !!actif;
        calcMode = calcBogofActif ? 'bogof' : 'pct';
        renderCalculateurPanel();
      };
      window.yassirCalcSetMode = function (mode) {
        if (['pct', 'flat', 'tout', 'bogof'].indexOf(mode) === -1) return;
        calcMode = mode;
        calcBogofActif = mode === 'bogof';
        renderCalculateurPanel();
      };
      window.yassirCalcSetFlat = function (dt) {
        var v = parseFloat(dt);
        if (CALCULATEUR_FLAT_DT.indexOf(v) === -1) return;
        calcRemiseFlatDt = v;
        renderCalculateurPanel();
      };
      window.yassirCalcSetTout = function (x) {
        var v = parseFloat(x);
        if (CALCULATEUR_TOUT_X.indexOf(v) === -1) return;
        calcToutX = v;
        calcToutLibreDt = null;
        var inputLibre = document.getElementById('calcToutLibreInput');
        if (inputLibre) inputLibre.value = '';
        renderCalculateurPanel();
      };
      // Champ libre Tout à : prix fixe manuel > 0, prioritaire sur
      // les boutons ; vide/invalide = retour au bouton sélectionné.
      window.yassirCalcSetToutLibre = function (val) {
        var txt = String(val === null || val === undefined ? '' : val).trim().replace(',', '.');
        if (!txt) calcToutLibreDt = null;
        else {
          var num = Number(txt);
          calcToutLibreDt = (isFinite(num) && num > 0) ? calculateurArrondir2(num) : null;
        }
        renderCalculateurPanel();
      };
      window.yassirCalcSetPartUnite = function (unite) {
        if (unite !== 'dt' && unite !== 'pct') return;
        calcPartUnite = unite;
        renderCalculateurPanel();
      };
      window.yassirCalcSetPartManuelleDt = function (val) {
        var txt = String(val === null || val === undefined ? '' : val).trim().replace(',', '.');
        if (!txt) calcPartManuelleDt = null;
        else {
          var num = Number(txt);
          calcPartManuelleDt = isFinite(num) ? Math.max(0, num) : null;
        }
        renderCalculateurPanel();
      };

      window.yassirCalcResetPartManuelle = function () {
        calcPartManuellePct = null;
        calcPartManuelleDt = null;
        var input = document.getElementById('calcPartManuelleInput');
        if (input) input.value = '';
        var inputDt = document.getElementById('calcPartManuelleDtInput');
        if (inputDt) inputDt.value = '';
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
