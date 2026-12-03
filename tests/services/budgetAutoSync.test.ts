import { describe, it, expect } from 'vitest';
import {
    computeBudgetSyncPatch,
    findDriftedManualItems,
    realignItemsToRealAverage,
    applySpendingBudgetToPlanned,
    findUnclassifiedPositiveDeposits,
    reclassifyDepositsAsIncome,
    autoUpgradeUncategorizedExpenses,
    findUnclassifiedExpenses,
    reclassifyExpensesAsCategory,
} from '../../services/budgetAutoSync';
import type { BudgetCategory, CategorizationRule, Transaction } from '../../types';

const REF = new Date(2026, 8, 15);

const tx = (id: string, date: string, category: string, amount: number): Transaction =>
    ({ id, date, payee: category, category, amount } as unknown as Transaction);

describe('budgetAutoSync', () => {
    it('retire les postes Transfert/Virement et ajoute les catégories manquantes sans écraser les cibles manuelles', () => {
        const transactions: Transaction[] = [
            tx('1', '2026-07-10', 'Épicerie', -600),
            tx('2', '2026-08-10', 'Épicerie', -800),
            tx('3', '2026-08-12', 'Loisirs', -200),
        ];
        const existing: BudgetCategory[] = [
            { id: 'tr1', name: 'Virements', target: 500, frequency: 'Monthly', type: 'Commun', nature: 'Epargne' },
            { id: 'ep1', name: 'Épicerie', target: 950, frequency: 'Monthly', type: 'Commun', nature: 'Besoin', autoTarget: false },
            { id: 'old1', name: 'Ancien poste', target: 100, frequency: 'Monthly', type: 'Commun', nature: 'Envie' },
        ];

        const firstPass = computeBudgetSyncPatch(transactions, existing, { allowRemoval: true, refDate: REF });
        expect(firstPass.changed).toBe(true);
        expect(firstPass.removedTransfers).toBe(true);
        expect(firstPass.removed).toContain('Ancien poste');
        expect(firstPass.added).toContain('Loisirs');
        expect(firstPass.items.find((i) => i.name === 'Épicerie')?.target).toBe(950);
        expect(firstPass.items.find((i) => i.name === 'Loisirs')?.autoTarget).toBe(true);
    });

    it('en mode incrémental (allowRemoval: false), garde les postes manuels vides mais ajoute les nouvelles catégories', () => {
        const transactions: Transaction[] = [
            tx('1', '2026-08-10', 'Restaurants', -300),
        ];
        const existing: BudgetCategory[] = [
            { id: 'm1', name: 'Nouveau projet', target: 150, frequency: 'Monthly', type: 'Commun', nature: 'Envie' },
        ];

        const patch = computeBudgetSyncPatch(transactions, existing, { allowRemoval: false, refDate: REF });
        expect(patch.changed).toBe(true);
        expect(patch.removed).toEqual([]);
        expect(patch.items.map((i) => i.name)).toEqual(['Nouveau projet', 'Restaurants']);
    });

    it('détecte les postes manuels qui dérivent de la moyenne réelle (hors Épargne) et les réaligne en 1 clic', () => {
        const items: BudgetCategory[] = [
            { id: 'b1', name: 'Restaurants', target: 150, frequency: 'Monthly', type: 'Commun', nature: 'Envie', autoTarget: false },
            { id: 'b2', name: 'Épicerie', target: 610, frequency: 'Monthly', type: 'Commun', nature: 'Besoin', autoTarget: false },
            { id: 'b3', name: 'CELI', target: 500, frequency: 'Monthly', type: 'Commun', nature: 'Epargne', autoTarget: false },
            { id: 'b4', name: 'Transport', target: 200, frequency: 'Monthly', type: 'Commun', nature: 'Besoin', autoTarget: true },
        ];
        const avg12 = { Restaurants: 320, Épicerie: 600, CELI: 100, Transport: 400 };

        const drifted = findDriftedManualItems(items, avg12);
        expect(drifted).toHaveLength(1);
        expect(drifted[0]).toEqual({ id: 'b1', name: 'Restaurants', currentMonthly: 150, avgMonthly: 320 });

        const updated = realignItemsToRealAverage(items, drifted);
        const resto = updated.find((i) => i.id === 'b1');
        expect(resto?.target).toBe(320);
        expect(resto?.frequency).toBe('Monthly');
        expect(resto?.autoTarget).toBe(true);
        expect(updated.find((i) => i.id === 'b2')?.autoTarget).toBe(false);
    });

    it('détecte les dépôts positifs non classés (période puis historique) et les reclasse avec règle sans doublon', () => {
        const transactions: Transaction[] = [
            { id: 1, date: '2026-08-15', payee: 'ACME CORP DEPOT', amount: 2600, category: 'Non catégorisé', status: 'processed' },
            { id: 2, date: '2026-08-29', payee: 'ACME CORP DEPOT', amount: 2600, category: 'Uncategorized', status: 'processed' },
            { id: 3, date: '2026-09-02', payee: 'Interac de Alex', amount: 300, category: 'Remboursement', status: 'processed' },
            { id: 4, date: '2026-09-05', payee: 'Virement interne', amount: 1000, category: 'Non catégorisé', status: 'processed', isTransfer: true },
        ] as unknown as Transaction[];

        // Période septembre vide -> repli sur l'historique (août)
        const historyFound = findUnclassifiedPositiveDeposits(transactions, { startStr: '2026-09-01', endStr: '2026-09-30' });
        expect(historyFound.scope).toBe('history');
        expect(historyFound.totalAmount).toBe(5200);
        expect(historyFound.groups).toHaveLength(1);
        expect(historyFound.groups[0].count).toBe(2);

        // Période août couverte -> scope 'period'
        const periodFound = findUnclassifiedPositiveDeposits(transactions, { startStr: '2026-08-01', endStr: '2026-08-31' });
        expect(periodFound.scope).toBe('period');
        expect(periodFound.totalAmount).toBe(5200);

        const existingRules: CategorizationRule[] = [];
        const r1 = reclassifyDepositsAsIncome(
            transactions,
            existingRules,
            periodFound.groups[0].payeeKey,
            periodFound.groups[0].payeeLabel,
            'Salaire',
        );
        expect(r1.updatedCount).toBe(2);
        expect(r1.ruleAdded).toBe(true);
        expect(r1.categorizationRules).toHaveLength(1);
        expect(r1.transactions[0].category).toBe('Salaire');
        expect(r1.transactions[0].status).toBe('manual');
        expect(r1.transactions[0].isVerified).toBe(true);

        // Ajout d'un autre dépôt du même payeur -> la règle existante n'est pas dupliquée
        const moreTx: Transaction[] = [
            ...r1.transactions,
            { id: 5, date: '2026-09-12', payee: 'ACME CORP DEPOT', amount: 2600, category: 'Non catégorisé', status: 'processed' } as unknown as Transaction,
            { id: 6, date: '2026-09-14', payee: 'ASSURANCES RECLAMATION', amount: 220, category: 'Uncategorized', status: 'processed' } as unknown as Transaction,
        ];
        const r2 = reclassifyDepositsAsIncome(moreTx, r1.categorizationRules, 'acme corp depot', 'ACME CORP DEPOT', 'Salaire');
        expect(r2.updatedCount).toBe(1);
        expect(r2.ruleAdded).toBe(false);
        expect(r2.categorizationRules).toHaveLength(1);

        // Permet aussi de reclasser un dépôt non classé en Remboursement
        const r3 = reclassifyDepositsAsIncome(r2.transactions, r2.categorizationRules, 'assurances reclamation', 'ASSURANCES RECLAMATION', 'Remboursement');
        expect(r3.updatedCount).toBe(1);
        expect(r3.ruleAdded).toBe(true);
        expect(r3.transactions.find((t) => t.id === 6)?.category).toBe('Remboursement');
    });

    it('reclasse automatiquement les dépenses non catégorisées connues et isole les dépenses à classer en 1 clic', () => {
        const transactions: Transaction[] = [
            { id: 1, date: '2026-09-01', payee: 'HYDRO-QUEBEC', amount: -120, category: 'Non catégorisé', status: 'processed' },
            { id: 2, date: '2026-09-02', payee: 'Virement Interac', amount: -1600, category: 'Autre', status: 'processed' },
            { id: 3, date: '2026-09-10', payee: 'Virement Interac', amount: -45, category: 'Autre', status: 'processed' },
            { id: 4, date: '2026-09-12', payee: 'DEPOT NON CLASSE', amount: 500, category: 'Non catégorisé', status: 'processed' },
        ] as unknown as Transaction[];

        const upgraded = autoUpgradeUncategorizedExpenses(transactions, [], []);
        expect(upgraded.changed).toBe(true);
        expect(upgraded.upgradedCount).toBe(1);
        expect(upgraded.transactions[0].category).toBe('Logement');
        // Ne touche ni à Autre ni aux entrées positives
        expect(upgraded.transactions[1].category).toBe('Autre');
        expect(upgraded.transactions[3].category).toBe('Non catégorisé');

        const found = findUnclassifiedExpenses(upgraded.transactions, { startStr: '2026-09-01', endStr: '2026-09-30' });
        expect(found.groups).toHaveLength(2);
        expect(found.groups[0].total).toBe(1600);
        expect(found.groups[0].isGenericChannel).toBe(true);

        const reclassified = reclassifyExpensesAsCategory(
            upgraded.transactions,
            [],
            found.groups[0].groupKey,
            found.groups[0].payeeLabel,
            'Logement',
        );
        expect(reclassified.updatedCount).toBe(1);
        // Canal générique : ne crée pas une règle globale écrasant les petits Interac de 45 $
        expect(reclassified.ruleAdded).toBe(false);
        expect(reclassified.transactions.find((t) => t.id === 2)?.category).toBe('Logement');
        expect(reclassified.transactions.find((t) => t.id === 3)?.category).toBe('Autre');
    });

    it('répare un ancien faux positif isTransfer sur un loyer sans contrepartie mais garde un vrai transfert à 2 jambes', () => {
        const transactions: Transaction[] = [
            { id: 10, date: '2026-10-01', payee: 'Virement envoyé à Proprio /Loyer', amount: -1600, category: 'Transfert', status: 'processed', isTransfer: true },
            { id: 11, date: '2026-10-05', payee: 'Virement - AccèsD', amount: -1600, category: 'Transfert', status: 'processed', isTransfer: true },
            { id: 12, date: '2026-10-05', payee: 'Virement - AccèsD', amount: 1600, category: 'Transfert', status: 'processed', isTransfer: true },
        ] as unknown as Transaction[];

        const res = autoUpgradeUncategorizedExpenses(transactions, [], []);
        expect(res.changed).toBe(true);
        const repaired = res.transactions.find((t) => t.id === 10)!;
        expect(repaired.isTransfer).toBe(false);
        expect(repaired.category).toBe('Logement');

        const realTransfer = res.transactions.find((t) => t.id === 11)!;
        expect(realTransfer.isTransfer).toBe(true);
        expect(realTransfer.category).toBe('Transfert');
    });

    it('en mode incrémental (allowRemoval: false), met à jour la cible Assurance existante ou crée le poste Assurances manquant', () => {
        const refOct = new Date(2026, 9, 15);
        // 1. Poste existant « Assurance auto » (autoTarget: true) → se recalcule quand une tx « Assurances » arrive
        const patchExisting = computeBudgetSyncPatch(
            [
                tx('1', '2026-09-10', 'Épicerie', -400),
                tx('2', '2026-10-05', 'Assurances', -140),
            ],
            [
                { id: 'ep1', name: 'Épicerie', target: 400, frequency: 'Monthly', type: 'Commun', nature: 'Besoin', autoTarget: true },
                { id: 'as1', name: 'Assurance auto', target: 0, frequency: 'Monthly', type: 'Commun', nature: 'Besoin', autoTarget: true },
            ],
            { allowRemoval: false, refDate: refOct },
        );
        expect(patchExisting.changed).toBe(true);
        expect(patchExisting.items.find((i) => i.id === 'as1')?.target).toBe(140);
        expect(patchExisting.items.filter((i) => /Assurance/i.test(i.name))).toHaveLength(1);

        // 2. Aucun poste assurance n'existait encore → « Assurances » est créé automatiquement même avec un autre poste manuel vide
        const patchNew = computeBudgetSyncPatch(
            [
                tx('1', '2026-09-10', 'Épicerie', -400),
                tx('2', '2026-10-05', 'Assurances', -140),
            ],
            [
                { id: 'ep1', name: 'Épicerie', target: 400, frequency: 'Monthly', type: 'Commun', nature: 'Besoin', autoTarget: true },
                { id: 'vide', name: 'Projet futur', target: 100, frequency: 'Monthly', type: 'Commun', nature: 'Envie', autoTarget: false },
            ],
            { allowRemoval: false, refDate: refOct },
        );
        expect(patchNew.changed).toBe(true);
        const created = patchNew.items.find((i) => i.name === 'Assurances');
        expect(created).toBeDefined();
        expect(created?.nature).toBe('Besoin');
        expect(created?.target).toBe(140);
    });

    it('applySpendingBudgetToPlanned copie le budget selon dépenses vers Mon budget prévu sans toucher à Épargne', () => {
        const items: BudgetCategory[] = [
            { id: 'b1', name: 'Épicerie', target: 500, frequency: 'Monthly', type: 'Commun', nature: 'Besoin', autoTarget: true },
            { id: 'b2', name: 'Restaurants', target: 150, frequency: 'Monthly', type: 'Commun', nature: 'Envie', autoTarget: false },
            { id: 'b3', name: 'CELI', target: 600, frequency: 'Monthly', type: 'Commun', nature: 'Epargne', autoTarget: false },
        ];
        const res = applySpendingBudgetToPlanned(items, { Épicerie: 680, Restaurants: 240, CELI: 100 });
        expect(res.updatedCount).toBe(2);
        expect(res.items.find((i) => i.id === 'b1')).toMatchObject({ target: 680, frequency: 'Monthly', autoTarget: false });
        expect(res.items.find((i) => i.id === 'b2')).toMatchObject({ target: 240, frequency: 'Monthly', autoTarget: false });
        expect(res.items.find((i) => i.id === 'b3')).toMatchObject({ target: 600, nature: 'Epargne' });
    });

    it('n’écrase jamais un poste manuel (autoTarget: false) mis à 0 $ lors de la synchro incrémentale', () => {
        const transactions: Transaction[] = [
            tx('1', '2026-07-10', 'Épicerie', -600),
            tx('2', '2026-08-10', 'Épicerie', -600),
            tx('3', '2026-08-15', 'Loisirs', -200),
        ];
        const existing: BudgetCategory[] = [
            { id: 'ep1', name: 'Épicerie', target: 0, frequency: 'Monthly', type: 'Commun', nature: 'Besoin', autoTarget: false },
        ];
        const patch = computeBudgetSyncPatch(transactions, existing, { allowRemoval: false, refDate: REF });
        expect(patch.items.find((i) => i.id === 'ep1')?.target).toBe(0);
    });
});
