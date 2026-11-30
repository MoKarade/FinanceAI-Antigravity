import { describe, it, expect } from 'vitest';
import { computeMonthlyBudgetForecast } from '../../services/budgetForecast';
import type { BudgetCategory, Transaction } from '../../types';

const tx = (
    id: number,
    date: string,
    payee: string,
    amount: number,
    category: string,
): Transaction =>
    ({
        id,
        date,
        payee,
        amount,
        category,
        status: 'processed',
        isTransfer: false,
        isDuplicate: false,
    }) as Transaction;

const item = (
    name: string,
    target: number,
    nature: BudgetCategory['nature'] = 'Besoin',
): BudgetCategory => ({
    id: `cat_${name}`,
    name,
    target,
    frequency: 'Monthly',
    type: 'Commun',
    nature,
});

describe('budgetForecast — suivi des salaires et projections fin de mois', () => {
    it('détecte une paie aux 2 semaines dans un mois à 2 paies (1/2 reçue, prochaine date et montant à venir)', () => {
        const txs: Transaction[] = [
            tx(1, '2026-10-02', 'EMPLOYEUR INC PAIE', 2600, 'Salaire'),
            tx(2, '2026-10-16', 'EMPLOYEUR INC PAIE', 2600, 'Salaire'),
            tx(3, '2026-10-30', 'EMPLOYEUR INC PAIE', 2600, 'Salaire'),
            tx(4, '2026-11-13', 'EMPLOYEUR INC PAIE', 2600, 'Salaire'),
        ];

        const forecast = computeMonthlyBudgetForecast({
            transactions: txs,
            budgetItems: [item('Logement', 1500, 'Besoin')],
            avg12ByItem: { Logement: 1500 },
            actualsMap: {},
            totalSpentCurrentMonth: 0,
            currentIncomeBreakdown: { salary: 2600, refunds: 0, other: 0, total: 2600 },
            pastAverages: { incomeAvg: 5200, salaryAvg: 5200, refundAvg: 0, otherAvg: 0, expenseAvgHorsComparaison: 2000, fullMonths: 1 },
            refDate: new Date(2026, 10, 15, 12, 0),
        });

        expect(forecast.salaryTracking.cadenceLabel).toBe('Aux 2 semaines');
        expect(forecast.salaryTracking.receivedCount).toBe(1);
        expect(forecast.salaryTracking.expectedCount).toBe(2);
        expect(forecast.salaryTracking.remainingCount).toBe(1);
        expect(forecast.salaryTracking.nextPayDateIso).toBe('2026-11-27');
        expect(forecast.expectedRemainingIncome).toBe(2600);
        expect(forecast.projectedIncome).toBe(5200);
    });

    it('détecte automatiquement un mois à 3 paies sur une cadence aux 2 semaines (2/3 reçues)', () => {
        const txs: Transaction[] = [
            tx(1, '2026-06-05', 'EMPLOYEUR INC PAIE', 2000, 'Salaire'),
            tx(2, '2026-06-19', 'EMPLOYEUR INC PAIE', 2000, 'Salaire'),
            tx(3, '2026-07-03', 'EMPLOYEUR INC PAIE', 2000, 'Salaire'),
            tx(4, '2026-07-17', 'EMPLOYEUR INC PAIE', 2000, 'Salaire'),
        ];

        const forecast = computeMonthlyBudgetForecast({
            transactions: txs,
            budgetItems: [],
            avg12ByItem: {},
            actualsMap: {},
            totalSpentCurrentMonth: 0,
            currentIncomeBreakdown: { salary: 4000, refunds: 0, other: 0, total: 4000 },
            pastAverages: { incomeAvg: 4000, salaryAvg: 4000, refundAvg: 0, otherAvg: 0, expenseAvgHorsComparaison: 2000, fullMonths: 1 },
            refDate: new Date(2026, 6, 20, 12, 0),
        });

        expect(forecast.salaryTracking.receivedCount).toBe(2);
        expect(forecast.salaryTracking.expectedCount).toBe(3);
        expect(forecast.salaryTracking.remainingCount).toBe(1);
        expect(forecast.salaryTracking.nextPayDateIso).toBe('2026-07-31');
        expect(forecast.projectedIncome).toBe(6000);
    });

    it('agrège un couple avec deux employeurs distincts (2/4 paies reçues)', () => {
        const txs: Transaction[] = [
            tx(1, '2026-10-02', 'EMPLOYEUR ALPHA PAIE', 2500, 'Salaire'),
            tx(2, '2026-10-16', 'EMPLOYEUR ALPHA PAIE', 2500, 'Salaire'),
            tx(3, '2026-10-30', 'EMPLOYEUR ALPHA PAIE', 2500, 'Salaire'),
            tx(4, '2026-11-13', 'EMPLOYEUR ALPHA PAIE', 2500, 'Salaire'),
            tx(5, '2026-10-09', 'EMPLOYEUR BETA PAIE', 2000, 'Salaire'),
            tx(6, '2026-10-23', 'EMPLOYEUR BETA PAIE', 2000, 'Salaire'),
            tx(7, '2026-11-06', 'EMPLOYEUR BETA PAIE', 2000, 'Salaire'),
        ];

        const forecast = computeMonthlyBudgetForecast({
            transactions: txs,
            budgetItems: [],
            avg12ByItem: {},
            actualsMap: {},
            totalSpentCurrentMonth: 0,
            currentIncomeBreakdown: { salary: 4500, refunds: 0, other: 0, total: 4500 },
            pastAverages: { incomeAvg: 9000, salaryAvg: 9000, refundAvg: 0, otherAvg: 0, expenseAvgHorsComparaison: 4000, fullMonths: 1 },
            refDate: new Date(2026, 10, 14, 12, 0),
        });

        expect(forecast.salaryTracking.streamsCount).toBe(2);
        expect(forecast.salaryTracking.cadenceLabel).toBe('Sources multiples');
        expect(forecast.salaryTracking.receivedCount).toBe(2);
        expect(forecast.salaryTracking.expectedCount).toBe(4);
        expect(forecast.salaryTracking.remainingCount).toBe(2);
        expect(forecast.salaryTracking.nextPayDateIso).toBe('2026-11-20');
        expect(forecast.projectedIncome).toBe(9000);
    });

    it('reconnaît les cadences mensuelle et hebdomadaire', () => {
        const monthlyTxs: Transaction[] = [
            tx(1, '2026-09-25', 'FIRME CONSULTING PAIE', 5000, 'Salaire'),
            tx(2, '2026-10-25', 'FIRME CONSULTING PAIE', 5000, 'Salaire'),
        ];
        const monthlyForecast = computeMonthlyBudgetForecast({
            transactions: monthlyTxs,
            budgetItems: [],
            avg12ByItem: {},
            actualsMap: {},
            totalSpentCurrentMonth: 0,
            currentIncomeBreakdown: { salary: 0, refunds: 0, other: 0, total: 0 },
            pastAverages: { incomeAvg: 5000, salaryAvg: 5000, refundAvg: 0, otherAvg: 0, expenseAvgHorsComparaison: 2000, fullMonths: 2 },
            refDate: new Date(2026, 10, 10, 12, 0),
        });
        expect(monthlyForecast.salaryTracking.cadenceLabel).toBe('Mensuelle');
        expect(monthlyForecast.salaryTracking.expectedCount).toBe(1);
        expect(monthlyForecast.salaryTracking.receivedCount).toBe(0);
        expect(monthlyForecast.salaryTracking.nextPayDateIso).toBe('2026-11-25');

        const weeklyTxs: Transaction[] = [
            tx(10, '2026-10-23', 'RESTO SERVICE PAIE', 800, 'Salaire'),
            tx(11, '2026-10-30', 'RESTO SERVICE PAIE', 800, 'Salaire'),
            tx(12, '2026-11-06', 'RESTO SERVICE PAIE', 800, 'Salaire'),
            tx(13, '2026-11-13', 'RESTO SERVICE PAIE', 800, 'Salaire'),
        ];
        const weeklyForecast = computeMonthlyBudgetForecast({
            transactions: weeklyTxs,
            budgetItems: [],
            avg12ByItem: {},
            actualsMap: {},
            totalSpentCurrentMonth: 0,
            currentIncomeBreakdown: { salary: 1600, refunds: 0, other: 0, total: 1600 },
            pastAverages: { incomeAvg: 3200, salaryAvg: 3200, refundAvg: 0, otherAvg: 0, expenseAvgHorsComparaison: 1800, fullMonths: 1 },
            refDate: new Date(2026, 10, 14, 12, 0),
        });
        expect(weeklyForecast.salaryTracking.cadenceLabel).toBe('Hebdomadaire');
        expect(weeklyForecast.salaryTracking.expectedCount).toBe(4);
        expect(weeklyForecast.salaryTracking.receivedCount).toBe(2);
        expect(weeklyForecast.salaryTracking.remainingCount).toBe(2);
        expect(weeklyForecast.salaryTracking.nextPayDateIso).toBe('2026-11-20');
    });

    it('n’extrapole pas une charge fixe déjà payée en début de mois et anticipe celles encore à passer', () => {
        const forecast = computeMonthlyBudgetForecast({
            transactions: [
                tx(1, '2026-11-02', 'PROPRIO LOYER', -1500, 'Logement'),
                tx(2, '2026-10-15', 'ASSURANCE AUTO', -250, 'Assurances'),
            ],
            budgetItems: [
                item('Logement', 1500, 'Besoin'),
                item('Assurances', 250, 'Besoin'),
            ],
            avg12ByItem: { Logement: 1500, Assurances: 250 },
            actualsMap: { Logement: 1500, Assurances: 0 },
            totalSpentCurrentMonth: 1500,
            currentIncomeBreakdown: { salary: 2600, refunds: 0, other: 0, total: 2600 },
            pastAverages: { incomeAvg: 5200, salaryAvg: 5200, refundAvg: 0, otherAvg: 0, expenseAvgHorsComparaison: 1750, fullMonths: 1 },
            refDate: new Date(2026, 10, 2, 12, 0), // 2 novembre : sans séparation fixes/variables, 1500 / (2/30) = 22 500 $ !
        });

        expect(forecast.fixedSpent).toBe(1500);
        expect(forecast.fixedRemaining).toBe(250);
        expect(forecast.projectedExpenses).toBe(1750);
        expect(forecast.upcomingFixedCategories).toEqual([{ name: 'Assurances', remaining: 250 }]);
    });

    it('repère les postes variables qui accélèrent nettement par rapport à la normale', () => {
        const forecast = computeMonthlyBudgetForecast({
            transactions: [
                tx(1, '2026-10-05', 'RESTO A', -200, 'Restaurants'),
                tx(2, '2026-11-04', 'RESTO B', -150, 'Restaurants'),
                tx(3, '2026-11-09', 'RESTO C', -150, 'Restaurants'),
            ],
            budgetItems: [item('Restaurants', 200, 'Envie')],
            avg12ByItem: { Restaurants: 200 },
            actualsMap: { Restaurants: 300 },
            totalSpentCurrentMonth: 300,
            currentIncomeBreakdown: { salary: 3000, refunds: 0, other: 0, total: 3000 },
            pastAverages: { incomeAvg: 3000, salaryAvg: 3000, refundAvg: 0, otherAvg: 0, expenseAvgHorsComparaison: 200, fullMonths: 1 },
            refDate: new Date(2026, 10, 10, 12, 0),
        });

        expect(forecast.acceleratingCategories.length).toBeGreaterThanOrEqual(1);
        expect(forecast.acceleratingCategories[0].name).toBe('Restaurants');
        expect(forecast.acceleratingCategories[0].projected).toBeGreaterThan(200 * 1.15);
        expect(forecast.insights.some((i) => i.kind === 'accelerating_category')).toBe(true);
    });

    it('reste honnête sans données (no-fake-data, aucun NaN)', () => {
        const forecast = computeMonthlyBudgetForecast({
            transactions: [],
            budgetItems: [],
            avg12ByItem: {},
            actualsMap: {},
            totalSpentCurrentMonth: 0,
            currentIncomeBreakdown: { salary: 0, refunds: 0, other: 0, total: 0 },
            pastAverages: { incomeAvg: 0, salaryAvg: 0, refundAvg: 0, otherAvg: 0, expenseAvgHorsComparaison: 0, fullMonths: 0 },
            refDate: new Date(2026, 10, 15, 12, 0),
        });

        expect(forecast.salaryTracking.expectedCount).toBeNull();
        expect(forecast.dailySafeSpend).toBeNull();
        expect(forecast.projectedSavingsRatePct).toBeNull();
        expect(forecast.status).toBe('neutre');
        expect(forecast.projectedIncome).toBe(0);
        expect(forecast.projectedExpenses).toBe(0);
    });

    it('paie hebdomadaire avec changement de libellé + ancien employeur inactif → attend 4 ou 5 paies (jamais 8)', () => {
        // Bug signalé par Marc : plusieurs clés de libellé (« PAIE / EMPLOYEUR INC » puis « DEPOT DIRECT EMPLOYEUR »)
        // + ancien employeur inactif depuis 3 mois ne doivent JAMAIS additionner 4 + 4 = 8 paies.
        const txs: Transaction[] = [
            // Ancien employeur arrêté en août
            tx(1, '2026-07-10', 'ANCIENNE BOITE PAIE', 900, 'Salaire'),
            tx(2, '2026-07-17', 'ANCIENNE BOITE PAIE', 900, 'Salaire'),
            tx(3, '2026-08-07', 'ANCIENNE BOITE PAIE', 900, 'Salaire'),
            tx(4, '2026-08-14', 'ANCIENNE BOITE PAIE', 900, 'Salaire'),
            // Employeur actuel hebdo : libellé CSV puis libellé Fintable
            tx(5, '2026-10-16', 'PAIE / MON EMPLOYEUR INC.', 1200, 'Salaire'),
            tx(6, '2026-10-23', 'PAIE / MON EMPLOYEUR INC.', 1200, 'Salaire'),
            tx(7, '2026-10-30', 'PAIE / MON EMPLOYEUR INC.', 1200, 'Salaire'),
            tx(8, '2026-11-06', 'DEPOT DIRECT EMPLOYEUR MON', 1200, 'Salaire'),
            tx(9, '2026-11-13', 'DEPOT DIRECT EMPLOYEUR MON', 1200, 'Salaire'),
        ];

        const forecast = computeMonthlyBudgetForecast({
            transactions: txs,
            budgetItems: [],
            avg12ByItem: {},
            actualsMap: {},
            totalSpentCurrentMonth: 0,
            currentIncomeBreakdown: { salary: 2400, refunds: 0, other: 0, total: 2400 },
            pastAverages: { incomeAvg: 4800, salaryAvg: 4800, refundAvg: 0, otherAvg: 0, expenseAvgHorsComparaison: 2000, fullMonths: 4 },
            refDate: new Date(2026, 10, 15, 12, 0),
        });

        expect(forecast.salaryTracking.cadenceLabel).toBe('Hebdomadaire');
        expect(forecast.salaryTracking.streamsCount).toBe(1);
        expect(forecast.salaryTracking.receivedCount).toBe(2);
        expect(forecast.salaryTracking.expectedCount).toBe(4);
        expect(forecast.salaryTracking.remainingCount).toBe(2);
        expect(forecast.projectedIncome).toBe(4800);
    });

    it('fusionne 2 dépôts de paie du même jour (salaire + prime) en 1 seul événement et ignore une charge annuelle hors échéance', () => {
        const txs: Transaction[] = [
            tx(1, '2026-09-15', 'ALGO SERVICE DE PAIE', 2500, 'Salaire'),
            tx(2, '2026-10-15', 'ALGO SERVICE DE PAIE', 2500, 'Salaire'),
            tx(3, '2026-11-15', 'ALGO SERVICE DE PAIE', 2500, 'Salaire'),
            tx(4, '2026-11-15', 'ALGO SERVICE DE PAIE', 300, 'Salaire'), // prime le même jour → 1 seule paie
            // Charge annuelle payée en mars (pas due en novembre)
            tx(5, '2026-03-10', 'ASSURANCE ANNUELLE', -1200, 'Assurances'),
            // Dépense sporadique (1 seul mois sur 3 pleins)
            tx(6, '2026-08-12', 'AIR TRANSAT', -1800, 'Voyages'),
        ];

        const items: BudgetCategory[] = [
            { id: 'ass1', name: 'Assurances', target: 1200, frequency: 'Yearly', type: 'Commun', nature: 'Besoin' },
            { id: 'voy1', name: 'Voyages', target: 600, frequency: 'Monthly', type: 'Commun', nature: 'Envie' },
        ];

        const forecast = computeMonthlyBudgetForecast({
            transactions: txs,
            budgetItems: items,
            avg12ByItem: { Assurances: 150, Voyages: 225 },
            actualsMap: { Assurances: 0, Voyages: 0 },
            totalSpentCurrentMonth: 0,
            currentIncomeBreakdown: { salary: 2800, refunds: 0, other: 0, total: 2800 },
            pastAverages: { incomeAvg: 2500, salaryAvg: 2500, refundAvg: 0, otherAvg: 0, expenseAvgHorsComparaison: 500, fullMonths: 8 },
            refDate: new Date(2026, 10, 16, 12, 0),
        });

        expect(forecast.salaryTracking.receivedCount).toBe(1);
        expect(forecast.salaryTracking.expectedCount).toBe(1);
        expect(forecast.fixedRemaining).toBe(0); // Assurance annuelle hors mois d'échéance = 0 $
        expect(forecast.variableRemaining).toBeLessThan(20); // Voyages sporadique fortement amorti
    });

    it('voit un loyer actuel de 1 600 $ même si Hydro est déjà payé dans Logement, et inclut une charge récurrente non rattachée', () => {
        const refDate = new Date(2026, 10, 15, 12, 0); // 15 nov 2026
        const txs: Transaction[] = [
            // Historique ancien (ancre 10 mois)
            tx(1, '2026-02-10', 'EPICERIE A', -400, 'Épicerie'),
            tx(2, '2026-08-10', 'EPICERIE A', -400, 'Épicerie'),
            tx(3, '2026-09-10', 'EPICERIE A', -700, 'Épicerie'),
            tx(4, '2026-10-10', 'EPICERIE A', -700, 'Épicerie'),
            tx(5, '2026-11-05', 'EPICERIE A', -350, 'Épicerie'),
            // Hydro déjà payé le 10 nov dans Logement (moyenne Logement historique ~120 $)
            tx(6, '2026-09-10', 'HYDRO-QUEBEC', -120, 'Logement'),
            tx(7, '2026-10-10', 'HYDRO-QUEBEC', -120, 'Logement'),
            tx(8, '2026-11-10', 'HYDRO-QUEBEC', -120, 'Logement'),
            // Loyer récent 1 600 $ le 25 (pas encore passé en nov)
            tx(9, '2026-09-25', 'PROPRIO LOYER', -1600, 'Logement'),
            tx(10, '2026-10-25', 'PROPRIO LOYER', -1600, 'Logement'),
            // Abonnement/charge récurrente sans poste budget rattaché (ex. Virement Interac non catégorisé 300 $)
            tx(11, '2026-09-20', 'Virement Interac', -300, 'Non catégorisé'),
            tx(12, '2026-10-20', 'Virement Interac', -300, 'Non catégorisé'),
        ];

        const forecast = computeMonthlyBudgetForecast({
            transactions: txs,
            budgetItems: [
                item('Logement', 1720, 'Besoin'),
                item('Épicerie', 700, 'Besoin'),
            ],
            avg12ByItem: { Logement: 395, Épicerie: 245 }, // moyenne 12 mois diluée
            actualsMap: { Logement: 120, Épicerie: 350 },
            totalSpentCurrentMonth: 470,
            currentIncomeBreakdown: { salary: 4000, refunds: 0, other: 0, total: 4000 },
            pastAverages: { incomeAvg: 5000, salaryAvg: 5000, refundAvg: 0, otherAvg: 0, expenseAvgHorsComparaison: 1500, fullMonths: 9 },
            refDate,
        });

        // Loyer 1 600 $ (dans Logement) + charge récurrente orpheline 300 $ = 1 900 $
        expect(forecast.fixedRemaining).toBe(1900);
        // Épicerie suit le rythme actuel ~700 $/m (350 déjà dépensé → ~350 restant), sans fausse alerte +185 % vs 245 $
        expect(forecast.variableRemaining).toBeGreaterThan(250);
        expect(forecast.acceleratingCategories.find((c) => c.name === 'Épicerie')).toBeUndefined();
    });
});
