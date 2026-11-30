// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { useFinanceStore } from '../../store/useFinanceStore';
import { Tab, type AppState, type Transaction } from '../../types';
import {
    buildHomeAffordabilityBloc,
    construireBilanComplet,
    evaluerCapaciteAchatMaison,
} from '../../services/assistant/homeAffordability';
import { executerTourLocal } from '../../services/assistant/agentLoop';

const refDate = new Date(2026, 10, 20, 12, 0);

const tx = (id: number, date: string, payee: string, amount: number, category: string): Transaction =>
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

function makeHouseholdState(): AppState {
    const base = useFinanceStore.getState();
    return {
        ...base,
        initialBalances: { checking: 22000 },
        config: {
            ...base.config,
            users: [
                {
                    ...base.config.users[0],
                    name: 'Test Acheteur',
                    age: 31,
                    grossSalary: 8500, // MENSUEL (102 000 $/an)
                    netSalary: 5600,
                    birthYear: 1995,
                },
                {
                    ...base.config.users[1],
                    name: '',
                    grossSalary: 0,
                    netSalary: 0,
                },
            ],
        },
        assets: [
            {
                symbol: 'CASH.TO',
                name: 'CELIAPP',
                quantity: 160,
                currentPrice: 100,
                currency: 'CAD',
                performance: 0,
                dateBought: '2025-01-01',
                accountType: 'CELIAPP',
            },
            {
                symbol: 'VEQT.TO',
                name: 'CELI',
                quantity: 350,
                currentPrice: 100,
                currency: 'CAD',
                performance: 0,
                dateBought: '2025-01-01',
                accountType: 'CELI',
            },
            {
                symbol: 'XEQT.TO',
                name: 'REER',
                quantity: 300,
                currentPrice: 100,
                currency: 'CAD',
                performance: 0,
                dateBought: '2025-01-01',
                accountType: 'REER',
            },
        ],
        debts: [
            {
                id: 'd1',
                name: 'Prêt auto',
                balance: 9000,
                interestRate: 5.9,
                minimumPayment: 320,
                category: 'Car',
            },
        ],
        transactions: [
            tx(1, '2026-09-01', 'Paie employeur', 2800, 'Salaire'),
            tx(2, '2026-09-15', 'Paie employeur', 2800, 'Salaire'),
            tx(3, '2026-09-02', 'Loyer Appart', -1400, 'Logement'),
            tx(4, '2026-09-12', 'Épicerie', -700, 'Alimentation'),
            tx(5, '2026-09-20', 'Loisirs', -900, 'Loisirs'),
            tx(6, '2026-10-01', 'Paie employeur', 2800, 'Salaire'),
            tx(7, '2026-10-15', 'Paie employeur', 2800, 'Salaire'),
            tx(8, '2026-10-02', 'Loyer Appart', -1400, 'Logement'),
            tx(9, '2026-10-12', 'Épicerie', -700, 'Alimentation'),
            tx(10, '2026-10-20', 'Loisirs', -900, 'Loisirs'),
        ],
    };
}

describe('homeAffordability & conseiller IA unifié', () => {
    const initial = useFinanceStore.getState();

    beforeEach(() => {
        useFinanceStore.setState(initial, true);
    });

    it('calcule une capacité d’achat réaliste QC/CA, croissante dans le temps et respectant OSFI B-20', () => {
        const state = makeHouseholdState();
        const rapport = evaluerCapaciteAchatMaison(state, { refDate, prixCibleCad: 450_000 });

        expect(rapport.donneesSuffisantes).toBe(true);
        expect(rapport.situationActuelle.loyerActuelMensuel).toBe(1400);
        expect(rapport.situationActuelle.epargneMensuelleReelle).toBeGreaterThan(2000);
        expect(rapport.capitalAchat.celiapp).toBe(16000);
        expect(rapport.capitalAchat.rapDisponible).toBe(30000);

        const s0 = rapport.scenarios[0]!;
        const s2 = rapport.scenarios[2]!;
        expect(s0.prixConfortable).toBeGreaterThan(250_000);
        expect(s0.prixMaxB20).toBeGreaterThanOrEqual(s0.prixConfortable!);
        expect(s2.prixConfortable!).toBeGreaterThan(s0.prixConfortable!);

        expect(rapport.analysePrixCible).not.toBeNull();
        expect(rapport.analysePrixCible?.faisableMaintenant).toBe(true);
        expect(rapport.analysePrixCible?.fraisDemarrageEstimes).toBeGreaterThan(2000);

        const bloc = buildHomeAffordabilityBloc(rapport);
        expect(bloc.type).toBe('tableau');
    });

    it('respecte no-fake-data quand les revenus manquent', () => {
        const base = useFinanceStore.getState();
        const empty: AppState = {
            ...base,
            config: {
                ...base.config,
                users: [
                    { ...base.config.users[0], name: '', grossSalary: 0, netSalary: 0 },
                    { ...base.config.users[1], name: '', grossSalary: 0, netSalary: 0 },
                ],
            },
            transactions: [],
            budgetItems: [],
        };
        const rapport = evaluerCapaciteAchatMaison(empty, { refDate });

        expect(rapport.donneesSuffisantes).toBe(false);
        expect(rapport.donneesManquantes.length).toBeGreaterThan(0);
        expect(rapport.scenarios).toEqual([]);
        const bloc = buildHomeAffordabilityBloc(rapport);
        expect(bloc.type).toBe('liste');
    });

    it('construireBilanComplet agrège patrimoine, flux réels, charges fixes, dettes et capacité immo', () => {
        const bilan = construireBilanComplet(makeHouseholdState(), refDate);
        expect(bilan.patrimoine.celiapp).toBe(16000);
        expect(bilan.fluxMensuels.loyerActuelMensuel).toBe(1400);
        expect(bilan.fluxMensuels.chargesFixesEtAbonnements.some((c) => /Loyer/i.test(c.marchand))).toBe(true);
        expect(bilan.dettes).toHaveLength(1);
        expect(bilan.capaciteImmobiliereResume.prixConfortableMaintenant).toBeGreaterThan(200_000);
    });

    it('executerTourLocal oriente « acheter une maison et à quel prix » vers le moteur immobilier (et JAMAIS vers la bourse)', async () => {
        const state = makeHouseholdState();
        const res = await executerTourLocal('Quand acheter une maison à 450k et à quel prix ?', false, state);

        expect(res.etapes).toEqual(['evaluer_achat_immobilier']);
        expect(res.navigation).toEqual([Tab.REAL_ESTATE]);
        expect(res.texte).toContain('AVIS HONNÊTE');
        expect(res.blocs.some((b) => b.type === 'tableau' && /Capacité d’achat immobilier/i.test(b.titre ?? ''))).toBe(true);
    });
});
