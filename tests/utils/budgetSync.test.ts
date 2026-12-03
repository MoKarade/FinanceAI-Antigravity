// tests/utils/budgetSync.test.ts
// [BUDGET-TX-CATEGORIES] — le Budget = seulement et exactement les catégories des transactions
// (verbatim Marc 2026-07-15). Sync idempotente + historique mensuel par catégorie.

import { describe, it, expect } from 'vitest';
import { syncBudgetWithTransactionCategories, buildMonthlyLedger, computeMonthlyActualAverages, computeIncomeBreakdown, classifyIncomeTransaction, computeAvgByItem, computeCurrentMonthlyPaceByCategory, fullHistoryMonths, historicalMonthlyAverage, lastMonths } from '../../utils/budgetSync';
import type { BudgetCategory, Transaction } from '../../types';

const REF = new Date(2026, 6, 15); // 15 juillet 2026 (mois 6 = juillet)

let seq = 1;
const tx = (over: Partial<Transaction>): Transaction => ({
    id: seq++, date: '2026-07-02', payee: 'X', amount: -50, category: 'Épicerie',
    status: 'processed', isTransfer: false, isDuplicate: false,
    ...over,
} as Transaction);

const item = (name: string, target = 100): BudgetCategory => ({
    id: `cat_${name}`, name, target, frequency: 'Monthly', type: 'Commun', nature: 'Besoin',
});

describe('syncBudgetWithTransactionCategories', () => {
    it('AJOUTE les catégories observées manquantes (cible = MOYENNE sur fenêtre 6 mois, zéros inclus) et RETIRE les postes sans transaction', () => {
        const transactions = [
            tx({ category: 'Épicerie', amount: -100, date: '2026-05-10' }),
            tx({ category: 'Épicerie', amount: -300, date: '2026-06-10' }),
            tx({ category: 'Épicerie', amount: -200, date: '2026-07-02' }),
            tx({ category: 'Restaurants', amount: -80, date: '2026-07-03' }),
        ];
        const existing = [item('Restaurants', 250), item('Loisirs', 400)]; // Loisirs : aucune tx
        const r = syncBudgetWithTransactionCategories(transactions, existing, REF);
        expect(r.changed).toBe(true);
        expect(r.added).toEqual(['Épicerie']);
        expect(r.removed).toEqual(['Loisirs']);
        const names = r.items.map(i => i.name).sort();
        expect(names).toEqual(['Restaurants', 'Épicerie'].sort());
        // Poste conservé INTACT (cible utilisateur préservée — autoTarget absent = manuel)
        expect(r.items.find(i => i.name === 'Restaurants')!.target).toBe(250);
        // Cible auto = MOYENNE DE TOUT LE PASSÉ (mois PLEINS : mai + juin = 2 mois ;
        // juillet EN COURS exclu) : (100+300)/2 = 200. Marqué autoTarget.
        const epicerie = r.items.find(i => i.name === 'Épicerie')!;
        expect(epicerie.target).toBe(200);
        expect(epicerie.nature).toBe('Besoin');
        expect(epicerie.autoTarget).toBe(true);
    });

    it('cible run-rate : un poste PONCTUEL (Voyages 2400 $ un seul mois sur 6 pleins) ne devient PAS 2400 $/mois (finding F1)', () => {
        const transactions = [
            tx({ category: 'Voyages', amount: -2400, date: '2026-01-15' }),
            tx({ category: 'Épicerie', amount: -50, date: '2026-01-02' }), // ancre le début d'historique
        ];
        const r = syncBudgetWithTransactionCategories(transactions, [], REF);
        // Historique plein = janv→juin 2026 (6 mois) → 2400/6 = 400
        expect(r.items.find(i => i.name === 'Voyages')!.target).toBe(400);
    });

    it('un poste AUTO renommé (fuzzy) voit sa cible recalculée SOUS LE NOUVEAU NOM dès cette passe (finding panel)', () => {
        const transactions = [
            tx({ category: 'Restaurants', amount: -80, date: '2026-05-03' }),
            tx({ category: 'Restaurants', amount: -120, date: '2026-06-03' }),
        ];
        const existing = [{ ...item('Restaurant', 999), autoTarget: true }];
        const r = syncBudgetWithTransactionCategories(transactions, existing, REF);
        const it0 = r.items.find(i => i.name === 'Restaurants')!;
        expect(it0.target).toBe(100); // (80+120)/2 mois pleins — pas 999 (une passe de retard)
        expect(it0.autoTarget).toBe(true);
    });

    it('une cible AUTO se recalcule à la sync (moyenne de tout le passé) ; une cible MANUELLE jamais', () => {
        const transactions = [
            tx({ category: 'Épicerie', amount: -100, date: '2026-05-10' }),
            tx({ category: 'Épicerie', amount: -300, date: '2026-06-10' }),
        ];
        const auto = { ...item('Épicerie', 999), autoTarget: true };
        const manual = { ...item('Restaurants', 555) };
        const withRestoTx = [...transactions, tx({ category: 'Restaurants', amount: -80, date: '2026-06-03' })];
        const r = syncBudgetWithTransactionCategories(withRestoTx, [auto, manual], REF);
        expect(r.changed).toBe(true);
        expect(r.items.find(i => i.name === 'Épicerie')!.target).toBe(200);   // (100+300)/2 — recalculée
        expect(r.items.find(i => i.name === 'Restaurants')!.target).toBe(555); // manuelle intacte
    });

    it('RENOMME (réglages préservés) un poste flou-rapprochable au lieu de le supprimer/recréer (finding F2)', () => {
        const transactions = [tx({ category: 'Restaurants', amount: -80, date: '2026-07-03' })];
        const existing = [{ ...item('Restaurant', 350), nature: 'Envie' as const, type: 'Perso 1' as const }];
        const r = syncBudgetWithTransactionCategories(transactions, existing, REF);
        expect(r.changed).toBe(true);
        expect(r.renamed).toEqual(['Restaurant → Restaurants']);
        expect(r.removed).toEqual([]);
        expect(r.added).toEqual([]);
        const it0 = r.items.find(i => i.name === 'Restaurants')!;
        expect(it0.target).toBe(350);      // cible UTILISATEUR préservée (pas la moyenne suggérée)
        expect(it0.nature).toBe('Envie');
        expect(it0.type).toBe('Perso 1');
    });

    it('Impôts n\'est JAMAIS un poste de budget (revenu net déjà après impôt — finding F3)', () => {
        const transactions = [tx({ category: 'Impôts', amount: -475.96, date: '2026-04-30' })];
        const r = syncBudgetWithTransactionCategories(transactions, [], REF);
        expect(r.changed).toBe(false);
        expect(r.items).toEqual([]);
    });

    it('IDEMPOTENTE : un 2e passage sur le résultat → zéro dérive (même référence)', () => {
        const transactions = [tx({ category: 'Épicerie' }), tx({ category: 'Transport' })];
        const first = syncBudgetWithTransactionCategories(transactions, [], REF);
        expect(first.changed).toBe(true);
        const second = syncBudgetWithTransactionCategories(transactions, first.items, REF);
        expect(second.changed).toBe(false);
        expect(second.items).toBe(first.items);
    });

    it('IGNORE revenus, transferts, doublons, statuts « à classer » — jamais des postes de budget', () => {
        const transactions = [
            tx({ category: 'Salaire', amount: 3000 }),               // revenu (positif)
            tx({ category: 'Salaire', amount: -10 }),                // même classé dépense : revenu exclu
            tx({ category: 'Transfert', amount: -500 }),
            tx({ category: 'Épicerie', amount: -50, isTransfer: true }),
            tx({ category: 'Épicerie', amount: -50, isDuplicate: true }),
            tx({ category: 'Uncategorized', amount: -50 }),
            tx({ category: 'Non catégorisé', amount: -50 }),
        ];
        const r = syncBudgetWithTransactionCategories(transactions, [], REF);
        expect(r.changed).toBe(false);
        expect(r.items).toEqual([]);
    });

    it('NO-OP sur transactions vides (ne vide JAMAIS le budget sur un état pas hydraté)', () => {
        const existing = [item('Épicerie')];
        const r = syncBudgetWithTransactionCategories([], existing, REF);
        expect(r.changed).toBe(false);
        expect(r.items).toBe(existing);
    });
});

describe('buildMonthlyLedger (réel revenus + dépenses par mois)', () => {
    it('dépenses ET revenus par mois, totaux, solde ; mois courant marqué et EXCLU des moyennes', () => {
        const transactions = [
            tx({ category: 'Épicerie', amount: -100, date: '2026-07-02' }),
            tx({ category: 'Épicerie', amount: -200, date: '2026-06-05' }),
            tx({ category: 'Restaurants', amount: -30, date: '2026-06-11' }),
            tx({ category: 'Salaire', amount: 1624.92, date: '2026-06-04' }),
            tx({ category: 'Salaire', amount: 812.46, date: '2026-07-03' }),
            tx({ category: 'Uncategorized', amount: 50, date: '2026-06-20' }), // revenu à classer
            tx({ category: 'Salaire', amount: 999, date: '2026-06-15', isTransfer: true }), // exclu
            tx({ category: 'Épicerie', amount: -999, date: '2025-06-05' }), // hors fenêtre 12 mois
        ];
        const l = buildMonthlyLedger(transactions, ['Épicerie', 'Restaurants'], 12, REF);
        expect(l.months).toHaveLength(12);
        expect(l.months[11]).toBe('2026-07');
        expect(l.currentMonthIndex).toBe(11);
        // Dépenses
        const epicerie = l.expenseRows.find(r => r.category === 'Épicerie')!;
        expect(epicerie.byMonth[11]).toBe(100); // juillet (en cours)
        expect(epicerie.byMonth[10]).toBe(200); // juin
        // Moyenne = RUN-RATE sur les mois pleins de la fenêtre couverts par l'historique
        // (historique depuis 2025-06 → les 11 mois pleins de la fenêtre sont couverts) ;
        // juillet (partiel) EXCLU. Sémantique alignée sur la cible auto (finding panel).
        expect(epicerie.monthlyAverage).toBeCloseTo(200 / 11, 4);
        // Revenus
        const salaire = l.incomeRows.find(r => r.category === 'Salaire')!;
        expect(salaire.byMonth[10]).toBe(1624.92);
        expect(salaire.byMonth[11]).toBe(812.46);
        // INVERSÉ (demande Marc 2026-11-30) : tout positif (hors transfert/doublon) compte désormais
        // dans les revenus du Budget, y compris les entrées non classées (+50 sous « Non classées »).
        expect(l.incomeRows.find(r => r.category === 'Non classées')!.byMonth[10]).toBe(50);
        expect(l.entreesHorsRevenuByMonth[10]).toBe(0);
        // Totaux + solde (juin) : revenus 1674.92 (1624.92 + 50), dépenses 230
        expect(l.totalIncomeByMonth[10]).toBeCloseTo(1674.92, 2);
        expect(l.totalExpenseByMonth[10]).toBe(230);
        expect(l.netByMonth[10]).toBeCloseTo(1444.92, 2);
    });

    // [BUDGET-MATCH-UNIFY] Le ledger rapproche par la MÊME règle que le réel (fuzzy) — avant,
    // match EXACT seul : « Restaurant » (tx) ne comptait PAS dans le poste « Restaurants »
    // (réel 600 $ · moy 0 $, l'historique filait dans « Autres » — finding financial-integrity PR #500).
    it('rapproche en fuzzy comme le réel : « Restaurant » compte dans le poste « Restaurants »', () => {
        const transactions = [
            tx({ category: 'Restaurant', amount: -300, date: '2026-05-10' }),
            tx({ category: 'Restaurant', amount: -300, date: '2026-06-10' }),
            tx({ category: 'Impôts', amount: -100, date: '2026-06-15' }), // aucun poste → Autres
        ];
        const l = buildMonthlyLedger(transactions, ['Restaurants'], 12, REF);
        const resto = l.expenseRows.find(r => r.category === 'Restaurants')!;
        expect(resto.byMonth[10]).toBe(300); // juin
        expect(resto.monthlyAverage).toBeCloseTo(300, 4); // 600 $ / 2 mois pleins (mai-juin)
        // La dépense rapprochée ne fuit PLUS dans « Autres » ; la vraie orpheline y reste.
        const autres = l.expenseRows.find(r => r.category === 'Autres / non classées')!;
        expect(autres.byMonth[10]).toBe(100);
        // L'invariant de visibilité tient toujours : Σ(lignes) == Total dépenses.
        const sum = l.expenseRows.reduce((s, r) => s + r.byMonth[10], 0);
        expect(sum).toBeCloseTo(l.totalExpenseByMonth[10], 2);
    });

    it('une dépense HORS postes tombe dans « Autres / non classées » — Σ(lignes) == Total (finding panel)', () => {
        const transactions = [
            tx({ category: 'Épicerie', amount: -100, date: '2026-06-05' }),
            tx({ category: 'Impôts', amount: -475.96, date: '2026-06-30' }),       // jamais un poste
            tx({ category: 'Uncategorized', amount: -20, date: '2026-06-12' }),
        ];
        const l = buildMonthlyLedger(transactions, ['Épicerie'], 12, REF);
        const autres = l.expenseRows.find(r => r.category === 'Autres / non classées')!;
        expect(autres.byMonth[10]).toBeCloseTo(495.96, 2);
        const sumRows = l.expenseRows.reduce((s, r) => s + r.byMonth[10], 0);
        expect(sumRows).toBeCloseTo(l.totalExpenseByMonth[10], 2); // aucun écart silencieux
    });

    // INVERSÉ (demande Marc 2026-11-30) : tous les positifs (salaire + revenus divers + remboursements
    // + retours + dépôts non classés) entrent dans `incomeRows` et `totalIncomeByMonth`, alignés sur le KPI.
    it('[BUDGET-LEDGER-POSITIFS-EXCLUS-NOMMES] tous les positifs hors transferts comptent dans incomeRows et totalIncomeByMonth === KPI', () => {
        const transactions = [
            tx({ category: 'Salaire', amount: 6000, date: '2026-06-04' }),
            tx({ category: 'Magasinage', amount: 200, date: '2026-06-10' }),      // retour marchand
            tx({ category: 'Uncategorized', amount: 500, date: '2026-06-12' }),   // dépôt non classé
            tx({ category: 'Remboursement', amount: 100, date: '2026-06-15' }),   // remboursement reçu
            tx({ category: 'Revenus divers', amount: 45, date: '2026-06-20' }),   // revenus divers
            tx({ category: 'Épicerie', amount: -300, date: '2026-06-18' }),
        ];
        const l = buildMonthlyLedger(transactions, ['Épicerie'], 12, REF);
        expect(l.totalIncomeByMonth[10]).toBe(6845);
        expect(l.incomeRows.map(r => r.category).sort()).toEqual(['Magasinage', 'Non classées', 'Remboursement', 'Revenus divers', 'Salaire']);
        expect(l.entreesHorsRevenuByMonth[10]).toBe(0);
        expect(l.entreesHorsRevenuRows).toEqual([]);
        expect(l.netByMonth[10]).toBe(6845 - 300);
        const positifs = transactions.filter(t => t.amount > 0).reduce((s, t) => s + t.amount, 0);
        expect(l.totalIncomeByMonth[10]).toBe(positifs);
        // Même revenu que le KPI : source unique préservée.
        expect(l.totalIncomeByMonth[10]).toBe(computeIncomeBreakdown(transactions).total);
    });

    it('lastMonths rend N clés YYYY-MM, ancien → récent', () => {
        expect(lastMonths(3, REF)).toEqual(['2026-05', '2026-06', '2026-07']);
    });

    // [BUDGET-3-VUES] coveredFullMonths exposé — distingue « moyenne = 0 » d'« aucun historique ».
    it('coveredFullMonths = mois pleins de la fenêtre couverts par l\'historique', () => {
        const transactions = [
            tx({ category: 'Épicerie', amount: -200, date: '2026-05-05' }),
            tx({ category: 'Épicerie', amount: -100, date: '2026-07-02' }), // mois courant, partiel
        ];
        const l = buildMonthlyLedger(transactions, ['Épicerie'], 12, REF);
        expect(l.coveredFullMonths).toBe(2); // mai + juin (depuis le 1er mois d'historique), juillet exclu
        const epicerie = l.expenseRows.find(r => r.category === 'Épicerie')!;
        expect(epicerie.monthlyAverage).toBeCloseTo(200 / 2, 4);
    });

    it('coveredFullMonths = 0 quand tout l\'historique tient dans le mois courant (moyenne indisponible)', () => {
        const transactions = [
            tx({ category: 'Épicerie', amount: -100, date: '2026-07-02' }),
        ];
        const l = buildMonthlyLedger(transactions, ['Épicerie'], 12, REF);
        expect(l.coveredFullMonths).toBe(0);
        // La moyenne vaut 0 par CONVENTION dans ce cas — le consommateur DOIT la traiter
        // comme indisponible (« — »), jamais comme un vrai zéro.
        expect(l.expenseRows.find(r => r.category === 'Épicerie')!.monthlyAverage).toBe(0);
    });
});

// [BUDGET-3-VUES] computeAvgByItem — la conversion « convention 0 → null » testée sur un VRAI
// ledger (finding panel : le garde vivait inline dans Budget.tsx, exercé par aucun test).
describe('computeAvgByItem (moyenne par poste prête pour l\'UI)', () => {
    it('rend la moyenne quand l\'historique couvre des mois pleins, un vrai 0 pour un poste sans dépense', () => {
        const transactions = [
            tx({ category: 'Épicerie', amount: -200, date: '2026-05-05' }),
            tx({ category: 'Épicerie', amount: -100, date: '2026-06-05' }),
        ];
        const l = buildMonthlyLedger(transactions, ['Épicerie', 'Loyer'], 12, REF);
        const map = computeAvgByItem(l);
        expect(map['Épicerie']).toBeCloseTo(150, 4);
        // Poste fourni SANS transaction : ligne pré-seedée à 0 → VRAI zéro (pas « — »).
        expect(map['Loyer']).toBe(0);
    });

    it('rend null pour TOUS les postes quand aucun mois plein (tout-ou-rien, jamais un faux 0)', () => {
        const transactions = [tx({ category: 'Épicerie', amount: -100, date: '2026-07-02' })];
        const l = buildMonthlyLedger(transactions, ['Épicerie', 'Loyer'], 12, REF);
        const map = computeAvgByItem(l);
        expect(map['Épicerie']).toBeNull();
        expect(map['Loyer']).toBeNull();
    });

    it('rabat une moyenne NON FINIE sur null ET la signale (jamais un « — » muet sur corruption)', () => {
        // NB : un `amount: NaN` ne TRAVERSE pas le gate `t.amount < 0` (NaN < 0 === false → tx
        // ignorée, moyenne 0) — le vecteur non-fini qui passe le gate est -Infinity.
        const transactions = [
            tx({ category: 'Épicerie', amount: Number.NEGATIVE_INFINITY, date: '2026-06-05' }),
            tx({ category: 'Restaurants', amount: -50, date: '2026-06-05' }),
        ];
        const l = buildMonthlyLedger(transactions, ['Épicerie', 'Restaurants'], 12, REF);
        // Pré-condition : la corruption produit bien une moyenne BRUTE non finie (sinon test vacant).
        expect(Number.isFinite(l.expenseRows.find(r => r.category === 'Épicerie')!.monthlyAverage)).toBe(false);
        const flagged: string[] = [];
        const map = computeAvgByItem(l, c => flagged.push(c));
        expect(map['Épicerie']).toBeNull();
        expect(flagged).toEqual(['Épicerie']);
        expect(map['Restaurants']).toBeCloseTo(50, 4); // le poste sain n'est pas affecté
    });
});

describe('moyennes de TOUT le passé (mois pleins)', () => {
    it('fullHistoryMonths : du 1er mois de transaction au dernier mois RÉVOLU (courant exclu)', () => {
        const transactions = [
            tx({ category: 'Épicerie', amount: -10, date: '2026-03-15' }),
            tx({ category: 'Épicerie', amount: -10, date: '2026-07-02' }), // mois courant
        ];
        expect(fullHistoryMonths(transactions, REF)).toEqual(['2026-03', '2026-04', '2026-05', '2026-06']);
        expect(fullHistoryMonths([tx({ date: '2026-07-02' })], REF)).toEqual([]); // tout est courant
    });

    it('computeMonthlyActualAverages : dépenses ET revenus moyens (transferts/doublons exclus)', () => {
        const transactions = [
            tx({ category: 'Salaire', amount: 2000, date: '2026-05-04' }),
            tx({ category: 'Salaire', amount: 2000, date: '2026-06-04' }),
            tx({ category: 'Épicerie', amount: -400, date: '2026-05-10' }),
            tx({ category: 'Épicerie', amount: -600, date: '2026-06-10' }),
            tx({ category: 'Transfert', amount: -5000, date: '2026-06-15', isTransfer: true }), // exclu
            tx({ category: 'Salaire', amount: 812, date: '2026-07-03' }), // mois courant : exclu
        ];
        const a = computeMonthlyActualAverages(transactions, REF);
        expect(a.fullMonths).toBe(2);
        expect(a.incomeAvg).toBe(2000);
        expect(a.expenseAvg).toBe(500);
    });

    it('[BUDGET-INCOME-REAL] computeMonthlyActualAverages ventile salaire, remboursements et autres', () => {
        const transactions = [
            tx({ category: 'Salaire', amount: 1600, date: '2026-05-04' }),
            tx({ category: 'Salaire', amount: 1600, date: '2026-06-04' }),
            tx({ category: 'Revenus divers', amount: 745, date: '2026-05-25' }),
            tx({ category: 'Remboursement', amount: 500, date: '2026-06-10' }), // inclus dans refundAvg
            tx({ category: 'Épicerie', amount: -400, date: '2026-05-10' }),
        ];
        const a = computeMonthlyActualAverages(transactions, REF);
        expect(a.fullMonths).toBe(2);
        expect(a.salaryAvg).toBe(1600);                 // 3200 / 2
        expect(a.refundAvg).toBe(250);                  // 500 / 2
        expect(a.otherAvg).toBe(Math.round(745 / 2));   // 373 (Revenus divers, mai seulement)
        expect(a.incomeAvg).toBe(a.salaryAvg + a.refundAvg + a.otherAvg);
    });
});

describe('[BUDGET-IMPOTS-HORS-COMPARAISON] computeMonthlyActualAverages — deux assiettes, nommées', () => {
    it('expenseAvg reste ENTIER (impôts inclus) ; expenseAvgHorsComparaison les retire ; horsComparaisonAvg les nomme', () => {
        const transactions = [
            tx({ category: 'Salaire', amount: 2000, date: '2026-05-04' }),
            tx({ category: 'Salaire', amount: 2000, date: '2026-06-04' }),
            tx({ category: 'Épicerie', amount: -400, date: '2026-05-10' }),
            tx({ category: 'Épicerie', amount: -600, date: '2026-06-10' }),
            tx({ category: 'Impôts', amount: -1500, date: '2026-05-20' }), // solde d'impôt : hors comparaison
            tx({ category: 'Impôts', amount: -100, date: '2026-06-20' }),
        ];
        const a = computeMonthlyActualAverages(transactions, REF);
        expect(a.fullMonths).toBe(2);
        expect(a.expenseAvg).toBe(1300);                 // (400+600+1500+100)/2 — l'assiette complète (TaxCenter)
        expect(a.expenseAvgHorsComparaison).toBe(500);   // (400+600)/2 — l'assiette du Budget
        expect(a.horsComparaisonAvg).toBe(800);          // (1500+100)/2 — ce que le Budget DIT exclure
        expect(a.expenseAvg).toBe(a.expenseAvgHorsComparaison + a.horsComparaisonAvg); // identité des trois
    });
    it('sans impôts, les deux assiettes coïncident et l’exclu vaut 0', () => {
        const a = computeMonthlyActualAverages([
            tx({ category: 'Salaire', amount: 2000, date: '2026-05-04' }),
            tx({ category: 'Épicerie', amount: -400, date: '2026-05-10' }),
        ], REF);
        expect(a.expenseAvgHorsComparaison).toBe(a.expenseAvg);
        expect(a.horsComparaisonAvg).toBe(0);
    });
});

describe('[BUDGET-INCOME-REAL] computeIncomeBreakdown (salaire, remboursements et autres positifs)', () => {
    it('sépare salaire / remboursements / autres ; ignore transferts, doublons et dépenses', () => {
        const b = computeIncomeBreakdown([
            tx({ category: 'Salaire', amount: 820 }),
            tx({ category: 'Salaire', amount: 820 }),
            tx({ category: 'Revenus divers', amount: 745 }),
            tx({ category: 'Salaire', amount: 999, isTransfer: true }),   // transfert → ignoré
            tx({ category: 'Salaire', amount: 999, isDuplicate: true }),  // doublon → ignoré
            tx({ category: 'Remboursement', amount: 500 }),               // remboursement → refunds
            tx({ category: 'Épicerie', amount: -100 }),                   // dépense → ignorée
        ]);
        expect(b.salary).toBe(1640);
        expect(b.refunds).toBe(500);
        expect(b.other).toBe(745);
        expect(b.total).toBe(2885);
    });

    it('classifyIncomeTransaction classe salaires, remboursements et autres positifs tout en excluant transferts/doublons', () => {
        expect(classifyIncomeTransaction(tx({ category: 'Paie', amount: 2100 }))).toBe('salary');
        expect(classifyIncomeTransaction(tx({ category: 'Salary', amount: 2100 }))).toBe('salary');
        expect(classifyIncomeTransaction(tx({ category: 'Revenus', amount: 400 }))).toBe('other');
        expect(classifyIncomeTransaction(tx({ category: 'Direct Deposit', amount: 300 }))).toBe('other');
        expect(classifyIncomeTransaction(tx({ category: 'Non catégorisé', payee: 'ADP PAYROLL', amount: 2500 }))).toBe('salary');
        expect(classifyIncomeTransaction(tx({ category: 'Uncategorized', payee: 'DIRECT DEPOSIT GOV', amount: 250 }))).toBe('other');
        expect(classifyIncomeTransaction(tx({ category: 'Remboursement', payee: 'Interac', amount: 500 }))).toBe('refund');
        expect(classifyIncomeTransaction(tx({ category: 'Magasinage', payee: 'Retour', amount: 120 }))).toBe('other');
        expect(classifyIncomeTransaction(tx({ category: 'Uncategorized', payee: 'X', amount: 500 }))).toBe('other');
        expect(classifyIncomeTransaction(tx({ category: 'Salaire', amount: 2000, isTransfer: true }))).toBeNull();
        expect(classifyIncomeTransaction(tx({ category: 'Remboursement', amount: 200, isDuplicate: true }))).toBeNull();
    });
});

describe('rythme mensuel actuel (« en ce moment »)', () => {
    it('reflète un loyer récent de 1 600 $/mois sur 12 mois d’historique sans dilution à 291 $, tout en préservant les dépenses ponctuelles', () => {
        const refNov = new Date(2026, 10, 15, 12, 0);
        const txs: Transaction[] = [
            tx({ category: 'Épicerie', amount: -400, date: '2025-12-10' }),
            tx({ category: 'Épicerie', amount: -400, date: '2026-01-10' }),
            tx({ category: 'Épicerie', amount: -400, date: '2026-08-10' }),
            tx({ category: 'Épicerie', amount: -700, date: '2026-09-10' }),
            tx({ category: 'Épicerie', amount: -740, date: '2026-10-10' }),
            // Loyer démarré en septembre 2026 à 1 600 $/mois
            tx({ category: 'Logement', amount: -1600, date: '2026-09-01' }),
            tx({ category: 'Logement', amount: -1600, date: '2026-10-01' }),
            // Voyage ponctuel unique en janvier
            tx({ category: 'Voyages', amount: -2200, date: '2026-01-20' }),
        ];

        // Logement : Régime B (2 derniers mois pleins actifs à 1 600 $) → 1 600 $ au lieu de 3200/11 = 291 $
        expect(historicalMonthlyAverage(txs, 'Logement', refNov)).toBe(1600);
        // Épicerie : palier récent 700 + 740 (vs 400 auparavant, > 35 %) → 720 $
        expect(historicalMonthlyAverage(txs, 'Épicerie', refNov)).toBe(720);
        // Voyages : 1 seul mois actif → annualisé sur les 11 mois pleins = 200 $
        expect(historicalMonthlyAverage(txs, 'Voyages', refNov)).toBe(200);

        const pace = computeCurrentMonthlyPaceByCategory(txs, ['Logement', 'Épicerie', 'Voyages'], refNov);
        expect(pace.Logement).toBe(1600);
        expect(pace.Épicerie).toBe(720);
        expect(pace.Voyages).toBe(200);
    });

    it('détecte un changement de palier Logement (Hydro 120 $ puis Hydro + Loyer 1 720 $) et initialise un poste à 0 $', () => {
        const refNov = new Date(2026, 10, 15, 12, 0);
        const txs: Transaction[] = [
            tx({ category: 'Logement', payee: 'HYDRO-QUEBEC', amount: -120, date: '2026-01-10' }),
            tx({ category: 'Logement', payee: 'HYDRO-QUEBEC', amount: -120, date: '2026-08-10' }),
            tx({ category: 'Logement', payee: 'HYDRO-QUEBEC', amount: -120, date: '2026-09-10' }),
            tx({ category: 'Logement', payee: 'PROPRIO LOYER', amount: -1600, date: '2026-09-25' }),
            tx({ category: 'Logement', payee: 'HYDRO-QUEBEC', amount: -120, date: '2026-10-10' }),
            tx({ category: 'Logement', payee: 'PROPRIO LOYER', amount: -1600, date: '2026-10-25' }),
        ];

        // Palier récent (sept + oct à 1 720 $) vs août à 120 $ (> 35 % d'écart) → 1 720 $, pas 653 $ ni 1 187 $
        expect(historicalMonthlyAverage(txs, 'Logement', refNov)).toBe(1720);
        expect(computeCurrentMonthlyPaceByCategory(txs, ['Logement'], refNov).Logement).toBe(1720);

        const existingZero = [{ ...item('Logement', 0), autoTarget: false }];
        const synced = syncBudgetWithTransactionCategories(txs, existingZero, refNov);
        expect(synced.changed).toBe(true);
        expect(synced.items[0].target).toBe(1720);
    });

    it('amortit un pic isolé via la médiane 6 mois, suit les hausses progressives et respecte abonnements épinglés / ignorés', () => {
        const refNov = new Date(2026, 10, 15, 12, 0);
        // 1. Épicerie : pic ponctuel (1400 $) au milieu de mois réguliers ~400 $ → médiane (400 $) plutôt que moyenne gonflée
        // 2. Restaurants : hausse graduelle 200 → 260 → 320 → 380 → pondéré vers la récence (> 320) et adapté si mois courant élevé
        // 3. Abonnements : charge épinglée manuellement (45 $/mois) sert de plancher même sans historique récurrent complet
        // 4. Assurances : charge ignorée (dismissedSubscriptions) ne relève PAS le plancher
        const txs: Transaction[] = [
            tx({ category: 'Épicerie', payee: 'IGA', amount: -400, date: '2026-06-10' }),
            tx({ category: 'Épicerie', payee: 'IGA', amount: -400, date: '2026-07-10' }),
            tx({ category: 'Épicerie', payee: 'IGA', amount: -1400, date: '2026-08-10' }),
            tx({ category: 'Épicerie', payee: 'IGA', amount: -400, date: '2026-09-10' }),
            tx({ category: 'Épicerie', payee: 'IGA', amount: -400, date: '2026-10-10' }),

            tx({ category: 'Restaurants', payee: 'BISTRO', amount: -200, date: '2026-07-10' }),
            tx({ category: 'Restaurants', payee: 'BISTRO', amount: -260, date: '2026-08-10' }),
            tx({ category: 'Restaurants', payee: 'BISTRO', amount: -320, date: '2026-09-10' }),
            tx({ category: 'Restaurants', payee: 'BISTRO', amount: -380, date: '2026-10-10' }),

            tx({ category: 'Assurances', payee: 'DESJARDINS ASSUR', amount: -110, date: '2026-08-05' }),
            tx({ category: 'Assurances', payee: 'DESJARDINS ASSUR', amount: -110, date: '2026-09-05' }),
            tx({ category: 'Assurances', payee: 'DESJARDINS ASSUR', amount: -110, date: '2026-10-05' }),
        ];

        const pace = computeCurrentMonthlyPaceByCategory(
            txs,
            ['Épicerie', 'Restaurants', 'Abonnements', 'Assurances'],
            refNov,
            {
                subscriptions: [
                    { payee: 'Salle Sport', averageAmount: 45, yearlyCost: 540, dayOfMonth: 1, category: 'Abonnements', lastDate: '2026-10-01' },
                ],
                dismissedSubscriptions: ['desjardins assur'],
            },
        );

        expect(pace['Épicerie']).toBe(400);
        // 260*0.25 + 320*0.35 + 380*0.40 = 329 (plus réactif qu'une moyenne plate 320)
        expect(pace['Restaurants']).toBe(329);
        expect(pace['Abonnements']).toBe(45);
        expect(pace['Assurances']).toBe(110);

        // Si le mois courant (nov.) dépasse nettement (> +15 %) le rythme 329, adaptation douce à la hausse
        const txsWithCurSurge = [
            ...txs,
            tx({ category: 'Restaurants', payee: 'BISTRO', amount: -520, date: '2026-11-12' }),
        ];
        const surgePace = computeCurrentMonthlyPaceByCategory(txsWithCurSurge, ['Restaurants'], refNov);
        expect(surgePace['Restaurants']).toBe(Math.round(329 * 0.65 + 520 * 0.35));
    });
});
