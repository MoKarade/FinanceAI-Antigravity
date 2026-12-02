import { describe, it, expect } from 'vitest';
import { matchTransactionToCategory, matchCategoryToName, computeBudgetParity, resolveTransactionOwner, computeActualByOwner } from '../../utils/budget';
import type { BudgetCategory, Transaction } from '../../types';

const cat = (name: string, nature: BudgetCategory['nature'] = 'Besoin'): BudgetCategory =>
    ({ id: name, name, target: 100, frequency: 'Monthly', nature } as unknown as BudgetCategory);

const tx = (over: Partial<Transaction>): Transaction =>
    ({ id: 1, date: '2026-06-01', payee: 'x', amount: -50, category: '', status: 'processed', ...over } as Transaction);

const ITEMS = [cat('Épicerie'), cat('Restaurants'), cat('Loyer', 'Besoin'), cat('CELI', 'Epargne')];

describe('matchTransactionToCategory — règle unique', () => {
    it('match exact par nom', () => {
        expect(matchTransactionToCategory('Restaurants', ITEMS)?.name).toBe('Restaurants');
    });
    it('match substring (catégorie incluse dans le poste, insensible casse)', () => {
        expect(matchTransactionToCategory('épicerie', ITEMS)?.name).toBe('Épicerie');
        expect(matchTransactionToCategory('resto', [cat('resto & bars')])?.name).toBe('resto & bars');
    });
    it('match substring (poste inclus dans la catégorie)', () => {
        expect(matchTransactionToCategory('Loyer appartement', ITEMS)?.name).toBe('Loyer');
    });
    it('aucun match → undefined (orphelin)', () => {
        expect(matchTransactionToCategory('Crypto', ITEMS)).toBeUndefined();
    });
    it('catégorie vide/nulle → undefined', () => {
        expect(matchTransactionToCategory('', ITEMS)).toBeUndefined();
        expect(matchTransactionToCategory(undefined, ITEMS)).toBeUndefined();
    });
    it('priorise le match EXACT sur le substring', () => {
        const items = [cat('Resto du coin'), cat('Resto')];
        expect(matchTransactionToCategory('Resto', items)?.name).toBe('Resto');
    });
    // [BUDGET-TRANSACTIONS-SYNC-AUDIT] `''.includes(x)` est FAUX mais `x.includes('')` est VRAI :
    // sans garde sur le nom, un poste vidé (bug UI décrit ailleurs) absorbait N'IMPORTE QUELLE
    // catégorie via le fuzzy, au lieu de n'en absorber AUCUNE. Discriminant : `git stash` sur
    // `utils/budget.ts` seul fait échouer ce test (le poste vide matche « Voyages »).
    it('un poste au nom VIDE ne matche JAMAIS (même en présence d\'un match exact ailleurs)', () => {
        const items = [cat(''), cat('Voyages')];
        expect(matchTransactionToCategory('Voyages', items)?.name).toBe('Voyages');
        expect(matchTransactionToCategory('Crypto', items)).toBeUndefined();
    });
});

// [BUDGET-MATCH-UNIFY] Variante noms-seuls : MÊME règle (exact d'abord, sinon premier substring
// bicase), consommée par le ledger pour rapprocher comme le réel.
describe('matchCategoryToName — même règle au niveau noms', () => {
    const NAMES = ['Épicerie', 'Restaurants', 'Loyer'];
    it('exact, substring bicase dans les deux sens, orphelin, vide', () => {
        expect(matchCategoryToName('Restaurants', NAMES)).toBe('Restaurants');
        expect(matchCategoryToName('Restaurant', NAMES)).toBe('Restaurants'); // catégorie ⊂ poste
        expect(matchCategoryToName('Loyer appartement', NAMES)).toBe('Loyer'); // poste ⊂ catégorie
        expect(matchCategoryToName('Crypto', NAMES)).toBeUndefined();
        expect(matchCategoryToName('', NAMES)).toBeUndefined();
        expect(matchCategoryToName(undefined, NAMES)).toBeUndefined();
    });
    it('priorise l\'EXACT sur le substring (parité avec matchTransactionToCategory)', () => {
        expect(matchCategoryToName('Resto', ['Resto du coin', 'Resto'])).toBe('Resto');
    });
    // [BUDGET-TRANSACTIONS-SYNC-AUDIT] Même prédicat partagé (`fuzzyNameMatch`) que
    // matchTransactionToCategory — un nom vide dans la liste ne doit jamais matcher.
    it('un nom VIDE dans la liste ne matche jamais', () => {
        expect(matchCategoryToName('Voyages', ['', 'Voyages'])).toBe('Voyages');
        expect(matchCategoryToName('Crypto', ['', 'Voyages'])).toBeUndefined();
    });
});

describe('computeBudgetParity', () => {
    it('agrège les réels par poste (exact + substring) en valeur absolue', () => {
        const { actualsMap, totalSpent } = computeBudgetParity([
            tx({ category: 'Épicerie', amount: -40 }),
            tx({ category: 'épicerie', amount: -10 }), // substring/casse → même poste
            tx({ category: 'Restaurants', amount: -25 }),
        ], ITEMS);
        expect(actualsMap['Épicerie']).toBe(50);
        expect(actualsMap['Restaurants']).toBe(25);
        expect(totalSpent).toBe(75); // tout rapproché
    });

    it('totalSpent inclut les orphelins (réel = tout l\'argent sorti), actualsMap non', () => {
        const { actualsMap, totalSpent } = computeBudgetParity([
            tx({ category: 'Restaurants', amount: -25 }),
            tx({ category: 'Crypto', amount: -30 }), // orphelin
        ], ITEMS);
        expect(actualsMap['Crypto']).toBeUndefined(); // pas dans les réels par poste
        expect(totalSpent).toBe(55);                  // mais compté dans le total dépensé
    });

    it('catégories orphelines : listées avec total, triées décroissant', () => {
        const { orphanCategories, actualsMap } = computeBudgetParity([
            tx({ category: 'Crypto', amount: -30 }),
            tx({ category: 'Cadeaux', amount: -80 }),
            tx({ category: 'Crypto', amount: -20 }),
        ], ITEMS);
        expect(actualsMap['Crypto']).toBeUndefined(); // pas un poste
        expect(orphanCategories).toEqual([
            { category: 'Cadeaux', total: 80 },
            { category: 'Crypto', total: 50 },
        ]);
    });

    it('catégorie vide → libellé « (sans catégorie) »', () => {
        const { orphanCategories } = computeBudgetParity([tx({ category: '', amount: -12 })], ITEMS);
        expect(orphanCategories).toEqual([{ category: '(sans catégorie)', total: 12 }]);
    });

    it('postes sans dépense : signalés, MAIS les postes Épargne exclus (alimentés par virements)', () => {
        const { itemsWithoutTransactions } = computeBudgetParity([
            tx({ category: 'Épicerie', amount: -40 }),
        ], ITEMS);
        const names = itemsWithoutTransactions.map((i) => i.name);
        expect(names).toContain('Restaurants'); // dépense, aucune tx → signalé
        expect(names).toContain('Loyer');
        expect(names).not.toContain('Épicerie'); // a une dépense
        expect(names).not.toContain('CELI');     // Épargne → jamais signalé
    });

    it('exclut l\'épargne même avec ACCENT (nature « Épargne » ≈ « Epargne »)', () => {
        const items = [cat('Épicerie'), cat('CELI', 'Épargne' as BudgetCategory['nature'])];
        const { itemsWithoutTransactions } = computeBudgetParity([], items);
        expect(itemsWithoutTransactions.map((i) => i.name)).toEqual(['Épicerie']); // CELI (épargne accentuée) exclu
    });

    it('« sans dépense » = sur TOUT l\'historique : un poste rapproché hors fenêtre n\'est PAS signalé', () => {
        const windowSpend: Transaction[] = []; // rien ce mois-ci
        const allSpend = [tx({ category: 'Voyages annuels', amount: -3000, date: '2026-01-15' })];
        const items = [cat('Voyages annuels', 'Loisirs' as BudgetCategory['nature']), cat('Restaurants')];
        const { itemsWithoutTransactions } = computeBudgetParity(windowSpend, items, allSpend);
        const names = itemsWithoutTransactions.map((i) => i.name);
        expect(names).not.toContain('Voyages annuels'); // rapproché dans l'historique
        expect(names).toContain('Restaurants');         // jamais rapproché
    });

    it('vide → réels vides, aucun orphelin, tous les postes dépense signalés', () => {
        const { actualsMap, orphanCategories, itemsWithoutTransactions } = computeBudgetParity([], ITEMS);
        expect(Object.keys(actualsMap)).toHaveLength(0);
        expect(orphanCategories).toHaveLength(0);
        expect(itemsWithoutTransactions.map((i) => i.name)).toEqual(['Épicerie', 'Restaurants', 'Loyer']);
    });
});

// ---------------------------------------------------------------------------
// [PH4-E] Attribution par conjoint
// ---------------------------------------------------------------------------

const catT = (name: string, type: BudgetCategory['type']): BudgetCategory =>
    ({ id: name, name, target: 100, frequency: 'Monthly', nature: 'Besoin', type } as unknown as BudgetCategory);

const OWNER_ITEMS = [catT('Resto Bob', 'Perso 1'), catT('Coiffeur Alice', 'Perso 2'), catT('Épicerie', 'Commun')];

describe('resolveTransactionOwner — [PH4-E]', () => {
    it('ownerId explicite (0|1) = OVERRIDE manuel, gagne sur le type du poste', () => {
        // catégorie Perso 1 (→0) mais override explicite à 1.
        expect(resolveTransactionOwner({ ownerId: 1, category: 'Resto Bob' }, OWNER_ITEMS)).toBe(1);
        expect(resolveTransactionOwner({ ownerId: 0, category: 'Coiffeur Alice' }, OWNER_ITEMS)).toBe(0);
    });

    it('AUTO : Perso 1 → 0, Perso 2 → 1', () => {
        expect(resolveTransactionOwner({ category: 'Resto Bob' }, OWNER_ITEMS)).toBe(0);
        expect(resolveTransactionOwner({ category: 'Coiffeur Alice' }, OWNER_ITEMS)).toBe(1);
    });

    it('Commun → null (dépense partagée, non imputée à un seul conjoint)', () => {
        expect(resolveTransactionOwner({ category: 'Épicerie' }, OWNER_ITEMS)).toBeNull();
    });

    it('catégorie orpheline (aucun poste) → null', () => {
        expect(resolveTransactionOwner({ category: 'Inconnu' }, OWNER_ITEMS)).toBeNull();
    });
});

describe('computeActualByOwner — [PH4-E]', () => {
    it('agrège le réel par conjoint (valeur absolue) ; Commun/orphelin → commun', () => {
        const txs = [
            tx({ amount: -40, category: 'Resto Bob' }),     // → owner0
            tx({ amount: -10, category: 'Resto Bob' }),     // → owner0
            tx({ amount: -30, category: 'Coiffeur Alice' }),// → owner1
            tx({ amount: -25, category: 'Épicerie' }),      // → commun
            tx({ amount: -15, category: 'Inconnu' }),       // → commun (orphelin)
        ];
        expect(computeActualByOwner(txs, OWNER_ITEMS)).toEqual({ owner0: 50, owner1: 30, commun: 40 });
    });

    it('un override ownerId déplace la dépense vers l\'autre conjoint', () => {
        const txs = [tx({ amount: -100, category: 'Resto Bob', ownerId: 1 })]; // Perso 1 (→0) mais override 1
        expect(computeActualByOwner(txs, OWNER_ITEMS)).toEqual({ owner0: 0, owner1: 100, commun: 0 });
    });

    it('lot vide → tout à zéro (pas de NaN)', () => {
        expect(computeActualByOwner([], OWNER_ITEMS)).toEqual({ owner0: 0, owner1: 0, commun: 0 });
    });
});

// [BUDGET-IMPOTS-HORS-COMPARAISON] (décision Marc 2026-09-05, 3a) Les impôts sortent du total COMPARÉ,
// mais sont NOMMÉS (somme publiée) et restent visibles parmi les orphelins. Discriminant : retirer
// « Impôts » de `HORS_COMPARAISON_BUDGET` rend totalSpent 2 700 et totalHorsComparaison 0.
describe('[BUDGET-IMPOTS-HORS-COMPARAISON] computeBudgetParity — impôts hors du total comparé, jamais en silence', () => {
    const lignes = [
        tx({ id: 1, category: 'Loyer', amount: -1500 }),
        tx({ id: 2, category: 'Impôts', amount: -1000 }),
        tx({ id: 3, category: 'Restaurants', amount: -200 }),
    ];
    it('totalSpent exclut les impôts ; totalHorsComparaison les porte ; les postes ne bougent pas', () => {
        const p = computeBudgetParity(lignes, ITEMS);
        expect(p.totalSpent).toBe(1700);
        expect(p.totalHorsComparaison).toBe(1000);
        expect(p.actualsMap).toEqual({ Loyer: 1500, Restaurants: 200 });
    });
    it('« Impôts » reste listée parmi les catégories sans poste (la parité informe, elle ne compare pas)', () => {
        const p = computeBudgetParity(lignes, ITEMS);
        expect(p.orphanCategories).toEqual([{ category: 'Impôts', total: 1000 }]);
    });
    it('sans impôts : totalHorsComparaison vaut 0 (jamais undefined) et totalSpent est inchangé', () => {
        const p = computeBudgetParity(lignes.filter(t => t.category !== 'Impôts'), ITEMS);
        expect(p.totalHorsComparaison).toBe(0);
        expect(p.totalSpent).toBe(1700);
    });
});

describe('[BUDGET-CATEGORY-INCOME-SIGN-GARDE-PERDUE] un CRÉDIT sur un poste se DÉDUIT, il ne s’additionne pas', () => {
    // (audit 2026-09-07) Le correctif #749 (`spendAmountOf`, jamais `Math.abs`) tenait, mais ses tests
    // vivaient dans `PlanningGoals.test.tsx` / `monthlyActuals.test.ts`, supprimés avec les Objectifs
    // (lot 29, #755) : plus aucune assertion ne portait sur un montant POSITIF. Un retour à `Math.abs`
    // aurait donc été vert partout — c'est exactement ce que ce cas interdit.
    it('computeBudgetParity : un remboursement de 20 $ sur Épicerie ramène 50 $ dépensés à 30 $', () => {
        const { actualsMap, totalSpent } = computeBudgetParity([
            tx({ category: 'Épicerie', amount: -50 }),
            tx({ category: 'Épicerie', amount: 20 }),
        ], ITEMS);
        expect(actualsMap['Épicerie']).toBe(30);
        expect(totalSpent).toBe(30);
    });

    it('computeActualByOwner : le crédit se déduit aussi par conjoint (même règle de signe)', () => {
        const items = [cat('Épicerie'), { ...cat('Resto perso'), type: 'Perso 1' } as BudgetCategory];
        const r = computeActualByOwner([
            tx({ category: 'Resto perso', amount: -80 }),
            tx({ category: 'Resto perso', amount: 30 }),
            tx({ category: 'Épicerie', amount: -50 }),
        ], items);
        expect(r.owner0).toBe(50);
        expect(r.commun).toBe(50);
    });
});

describe('rapprochement complet Assurance & toutes catégories sans faux positifs', () => {
    it('Assurances ↔ Assurance / Assurance auto / Assurance habitation + synonymes QC bidirectionnels', () => {
        const budgetItems = [
            cat('Assurance auto'),
            cat('Épicerie & Alimentation'),
            cat('Transport'),
            cat('Santé'),
            cat('Abonnements'),
            cat('Logement'),
        ];
        const parity = computeBudgetParity([
            tx({ id: 1, category: 'Assurances', amount: -145 }),
            tx({ id: 2, category: 'Assurance', amount: -55 }),
            tx({ id: 3, category: 'Epicerie', amount: -200 }),
            tx({ id: 4, category: 'Alimentation', amount: -80 }),
            tx({ id: 5, category: 'Auto', amount: -90 }),
            tx({ id: 6, category: 'Pharmacie', amount: -40 }),
            tx({ id: 7, category: 'Internet', amount: -70 }),
            tx({ id: 8, category: 'Loyer', amount: -1600 }),
        ], budgetItems);

        expect(parity.actualsMap['Assurance auto']).toBe(200);
        expect(parity.actualsMap['Épicerie & Alimentation']).toBe(280);
        expect(parity.actualsMap['Transport']).toBe(90);
        expect(parity.actualsMap['Santé']).toBe(40);
        expect(parity.actualsMap['Abonnements']).toBe(70);
        expect(parity.actualsMap['Logement']).toBe(1600);
        expect(parity.orphanCategories).toEqual([]);
    });

    it('aucun faux positif sous-chaîne : Sport ne matche JAMAIS Transport', () => {
        expect(matchTransactionToCategory('Sport', [cat('Transport')])).toBeUndefined();
        expect(matchCategoryToName('Sport', ['Transport'])).toBeUndefined();
    });
});
