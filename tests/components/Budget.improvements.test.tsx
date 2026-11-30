import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, screen } from '@testing-library/react';
import { Budget } from '../../components/Budget';
import { useFinanceStore } from '../../store/useFinanceStore';
import type { BudgetCategory, BudgetConfig, Transaction, User } from '../../types';

vi.mock('recharts', async () => {
    const React = await import('react');
    const Passthrough = ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children);
    return {
        ResponsiveContainer: Passthrough,
        PieChart: Passthrough,
        Pie: () => null,
        Cell: () => null,
        Tooltip: () => null,
        Legend: () => null,
        BarChart: Passthrough,
        Bar: () => null,
        XAxis: () => null,
        YAxis: () => null,
        CartesianGrid: () => null,
        ReferenceLine: () => null,
        LineChart: Passthrough,
        Line: () => null,
    };
});

const coupleConfig: BudgetConfig = {
    users: [
        { name: 'Marc', grossSalary: 6000, netSalary: 4500, color: '#10b981', age: 35, birthYear: 1991, canadaArrivalYear: 1991, hasOwnedPropertyLast4Years: false, celiContributed: 0, rrspContributed: 0 } as unknown as User,
        { name: 'Anna', grossSalary: 6000, netSalary: 4500, color: '#3b82f6', age: 33, birthYear: 1993, canadaArrivalYear: 1993, hasOwnedPropertyLast4Years: false, celiContributed: 0, rrspContributed: 0 } as unknown as User,
    ],
    splitMode: '50/50',
};

describe('Budget — améliorations ergonomie, filtre personne et parité en 1 clic', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    afterEach(() => {
        useFinanceStore.setState({ transactions: [], categorizationRules: [] });
    });

    it('filtre les postes par conjoint via personFilter (part du commun + perso du conjoint seulement)', () => {
        const items: BudgetCategory[] = [
            { id: 'c1', name: 'Loyer', target: 2000, frequency: 'Monthly', type: 'Commun', nature: 'Besoin' },
            { id: 'c2', name: 'Sport Marc', target: 120, frequency: 'Monthly', type: 'Perso 1', nature: 'Envie' },
            { id: 'c3', name: 'Loisirs Anna', target: 150, frequency: 'Monthly', type: 'Perso 2', nature: 'Envie' },
        ];
        const setBudgetItems = vi.fn();
        render(
            <Budget
                transactions={[]}
                config={coupleConfig}
                budgetItems={items}
                setBudgetItems={setBudgetItems}
                apiKey=""
            />,
        );

        expect(screen.getByRole('button', { name: 'Sport Marc' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Loisirs Anna' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('radio', { name: 'Marc' }));

        expect(screen.getByRole('button', { name: 'Sport Marc' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Loisirs Anna' })).toBeNull();
        expect(screen.getByText(/Vue : Marc/)).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /Voir le couple/i }));
        expect(screen.getByRole('button', { name: 'Loisirs Anna' })).toBeInTheDocument();
    });

    it('maintient le budget synchronisé, aligne les postes manuels qui dérivent et nettoie les postes vides en 1 clic', () => {
        const now = new Date();
        const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 12).toISOString().slice(0, 10);
        const curMonth = new Date(now.getFullYear(), now.getMonth(), 5).toISOString().slice(0, 10);
        const txs: Transaction[] = [
            { id: '1', date: prevMonth, payee: 'Resto', category: 'Restaurants', amount: -400 } as unknown as Transaction,
            { id: '2', date: curMonth, payee: 'Taxi', category: 'Transport', amount: -90 } as unknown as Transaction,
            { id: '3', date: curMonth, payee: 'RQ', category: 'Impôts', amount: -500 } as unknown as Transaction,
        ];
        const initial: BudgetCategory[] = [
            { id: 'r1', name: 'Restaurants', target: 100, frequency: 'Monthly', type: 'Commun', nature: 'Envie', autoTarget: false },
            { id: 'u1', name: 'Poste inutilisé', target: 80, frequency: 'Monthly', type: 'Commun', nature: 'Envie', autoTarget: false },
        ];

        const Wrapper = () => {
            const [items, setItems] = useState(initial);
            return <Budget transactions={txs} config={coupleConfig} budgetItems={items} setBudgetItems={setItems} apiKey="" />;
        };

        render(<Wrapper />);

        // Sync automatique au montage : Transport ajouté automatiquement, Impôts exclu du bouton + Ajouter
        expect(screen.getByRole('button', { name: 'Transport' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Ajouter Impôts au budget' })).toBeNull();

        // Le bouton « Aligner sur le réel » ne s'affiche plus (interface épurée)
        expect(screen.queryByRole('button', { name: /Aligner sur le réel/i })).toBeNull();

        // Ajouter un poste manuel vide puis le nettoyer d'un seul clic via Parité
        fireEvent.click(screen.getByRole('button', { name: 'Ajouter un poste dans Besoins' }));
        expect(screen.getByRole('button', { name: 'Nouvelle Catégorie' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /Nettoyer \(1\)/i }));
        expect(screen.queryByRole('button', { name: 'Nouvelle Catégorie' })).toBeNull();
    });

    it('inclut immédiatement salaires, remboursements et entrées non classées dans Revenus et permet de préciser un dépôt en 1 clic', () => {
        const now = new Date();
        const curDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-05`;
        const initialTxs: Transaction[] = [
            { id: 100, date: curDate, payee: 'PAIE EMPLOYEUR', amount: 2600, category: 'Salaire', status: 'processed' } as unknown as Transaction,
            { id: 101, date: curDate, payee: 'INTERAC AMI', amount: 300, category: 'Remboursement', status: 'processed' } as unknown as Transaction,
            { id: 102, date: curDate, payee: 'ENTREPRISE ABC DEPOT', amount: 200, category: 'Non catégorisé', status: 'processed' } as unknown as Transaction,
        ];
        useFinanceStore.setState({ transactions: initialTxs, categorizationRules: [] });

        const StoreConnectedBudget = () => {
            const txs = useFinanceStore((s) => s.transactions);
            return (
                <Budget
                    transactions={txs}
                    config={coupleConfig}
                    budgetItems={[{ id: 'l1', name: 'Loyer', target: 1200, frequency: 'Monthly', type: 'Commun', nature: 'Besoin' }]}
                    setBudgetItems={() => {}}
                    apiKey=""
                />
            );
        };

        const { container } = render(<StoreConnectedBudget />);
        const revenusTile = () => container.querySelector('[data-kpi="Revenus"]') as HTMLElement;
        expect((revenusTile().querySelector('[data-kpi-reel]')?.textContent ?? '').replace(/[^\d]/g, '')).toBe('3100');
        expect(revenusTile().textContent).toMatch(/Salaire/);
        expect(revenusTile().textContent).toMatch(/Remb\./);
        expect(revenusTile().textContent).toMatch(/Autres/);

        expect(screen.getByText(/Entrées à préciser/i)).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Remboursement' }));

        expect((revenusTile().querySelector('[data-kpi-reel]')?.textContent ?? '').replace(/[^\d]/g, '')).toBe('3100');
        expect(useFinanceStore.getState().transactions.find((t) => t.id === 102)?.category).toBe('Remboursement');
        expect(useFinanceStore.getState().categorizationRules).toHaveLength(1);
        expect(useFinanceStore.getState().categorizationRules[0].category).toBe('Remboursement');
        expect(screen.queryByText(/Entrées à préciser/i)).toBeNull();
    });

    it('affiche la note profil honnête si 0 entrée et netSalary saisi sans fabriquer d’objectif', () => {
        const netOnlyConfig: BudgetConfig = {
            ...coupleConfig,
            users: [
                { ...coupleConfig.users[0], grossSalary: 0, netSalary: 4500 },
                { ...coupleConfig.users[1], grossSalary: 0, netSalary: 0 },
            ],
        };
        const { container } = render(
            <Budget
                transactions={[]}
                config={netOnlyConfig}
                budgetItems={[{ id: 'l1', name: 'Loyer', target: 1200, frequency: 'Monthly', type: 'Commun', nature: 'Besoin' }]}
                setBudgetItems={() => {}}
                apiKey=""
            />,
        );
        const tile = container.querySelector('[data-kpi="Revenus"]') as HTMLElement;
        expect(tile.querySelector('[data-kpi-objectif]')).toBeNull();
        expect(tile.textContent).toContain('Aucune entrée dans les transactions · Profil');
    });

    describe('Prévision fin de mois et suivi des salaires dans Budget', () => {
        afterEach(() => {
            vi.useRealTimers();
            useFinanceStore.setState({ isPrivacyMode: false });
        });

        it('affiche la carte Prévision fin de mois avec suivi des paies (1/2) et masque tout en mode discret', () => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date(2026, 10, 15, 12, 0));

            const txs: Transaction[] = [
                { id: 1, date: '2026-10-02', payee: 'EMPLOYEUR PAIE', amount: 2600, category: 'Salaire' },
                { id: 2, date: '2026-10-16', payee: 'EMPLOYEUR PAIE', amount: 2600, category: 'Salaire' },
                { id: 3, date: '2026-10-30', payee: 'EMPLOYEUR PAIE', amount: 2600, category: 'Salaire' },
                { id: 4, date: '2026-11-13', payee: 'EMPLOYEUR PAIE', amount: 2600, category: 'Salaire' },
                { id: 5, date: '2026-11-02', payee: 'PROPRIO LOYER', amount: -1500, category: 'Logement' },
            ] as unknown as Transaction[];

            const items: BudgetCategory[] = [
                { id: 'log1', name: 'Logement', target: 1500, frequency: 'Monthly', type: 'Commun', nature: 'Besoin' },
            ];

            const { container, rerender } = render(
                <Budget
                    transactions={txs}
                    config={coupleConfig}
                    budgetItems={items}
                    setBudgetItems={() => {}}
                    apiKey=""
                />,
            );

            const forecastRegion = screen.getByRole('region', { name: 'Prévision fin de mois' });
            expect(forecastRegion.textContent).toContain('Paies : 1 / 2');
            expect(forecastRegion.textContent?.replace(/\u00a0/g, ' ')).toContain('5 200');
            // Le loyer (1 500 $) payé le 2 n'est pas extrapolé à 3 000 $ ou 22 500 $
            const projTile = container.querySelector('[data-kpi="Fin de mois (projection)"]') as HTMLElement;
            expect((projTile.querySelector('[data-kpi-reel]')?.textContent ?? '').replace(/[^\d]/g, '')).toBe('1500');

            // Masquage mode discret
            useFinanceStore.setState({ isPrivacyMode: true });
            rerender(
                <Budget
                    transactions={txs}
                    config={coupleConfig}
                    budgetItems={items}
                    setBudgetItems={() => {}}
                    apiKey=""
                />,
            );
            expect(screen.getByRole('region', { name: 'Prévision fin de mois' }).textContent?.replace(/\u00a0/g, ' ')).not.toContain('5 200');

            // Naviguer au mois précédent masque la carte de prévision du mois en cours
            fireEvent.click(screen.getByRole('button', { name: 'Période précédente' }));
            expect(screen.queryByRole('region', { name: 'Prévision fin de mois' })).toBeNull();
        });

        it('n’affiche plus les boutons inutiles Synchroniser, Dépassés ni le bandeau Budget à jour', () => {
            useFinanceStore.setState({ apiKeys: { gemini: '', finnhub: '', fintable: 'tok-test' } });
            const items: BudgetCategory[] = [
                { id: 'r1', name: 'Restaurants', target: 100, frequency: 'Monthly', type: 'Commun', nature: 'Envie' },
            ];
            const txs: Transaction[] = [
                { id: 1, date: new Date().toISOString().slice(0, 10), payee: 'Resto', amount: -300, category: 'Restaurants' } as unknown as Transaction,
            ];
            render(<Budget transactions={txs} config={coupleConfig} budgetItems={items} setBudgetItems={() => {}} apiKey="" />);

            expect(screen.queryByRole('button', { name: /Synchroniser/i })).toBeNull();
            expect(screen.queryByRole('button', { name: /Dépassés/i })).toBeNull();
            expect(screen.queryByText('Budget à jour')).toBeNull();
            expect(screen.queryByText(/Moy\. 12 mois/i)).toBeNull();
            expect(screen.queryByText(/Outils du budget/i)).toBeNull();
        });

        it('aligne Revenus et impôts et Épargne possible sur le salaire réel en mode solo sans boîte en double ni couleur verte sur un déficit', () => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date(2026, 10, 20, 12, 0));

            const soloStaleConfig: BudgetConfig = {
                ...coupleConfig,
                users: [
                    { ...coupleConfig.users[0], name: 'Marc', grossSalary: 5000, netSalary: 3695 },
                    { ...coupleConfig.users[1], name: '', grossSalary: 0, netSalary: 0 },
                ],
            };

            const txs: Transaction[] = [
                { id: 1, date: '2026-10-01', payee: 'EMPLOYEUR PAIE', amount: 1300, category: 'Salaire' },
                { id: 2, date: '2026-10-08', payee: 'EMPLOYEUR PAIE', amount: 1300, category: 'Salaire' },
                { id: 3, date: '2026-10-15', payee: 'EMPLOYEUR PAIE', amount: 1300, category: 'Salaire' },
                { id: 4, date: '2026-10-22', payee: 'EMPLOYEUR PAIE', amount: 1300, category: 'Salaire' },
                { id: 5, date: '2026-10-29', payee: 'EMPLOYEUR PAIE', amount: 1300, category: 'Salaire' },
                { id: 6, date: '2026-11-05', payee: 'EMPLOYEUR PAIE', amount: 1300, category: 'Salaire' },
                { id: 7, date: '2026-11-12', payee: 'EMPLOYEUR PAIE', amount: 1300, category: 'Salaire' },
                { id: 8, date: '2026-11-19', payee: 'EMPLOYEUR PAIE', amount: 1300, category: 'Salaire' },
                { id: 9, date: '2026-11-02', payee: 'LOYER', amount: -1600, category: 'Logement' },
            ] as unknown as Transaction[];

            const items: BudgetCategory[] = [
                { id: 'log1', name: 'Logement', target: 6000, frequency: 'Monthly', type: 'Commun', nature: 'Besoin' },
            ];

            render(<Budget transactions={txs} config={soloStaleConfig} budgetItems={items} setBudgetItems={() => {}} apiKey="" />);

            const taxSection = screen.getByRole('region', { name: 'Revenus et impôts' });
            expect(taxSection.textContent).toContain('Estimation fiscale sur ta paie réelle');
            // 1 300 $/semaine ≈ 5 633 $/mois net (≠ 3 695 $ du profil)
            const taxText = taxSection.textContent?.replace(/\u00a0/g, ' ') ?? '';
            expect(taxText).not.toContain('3 695');
            expect(taxText).toMatch(/5 63[0-9]/);

            const savingsSection = screen.getByRole('region', { name: 'Épargne possible' });
            expect(savingsSection.textContent).toContain('Revenu réel');
            expect(savingsSection.textContent).toContain('Dépenses prévues');
            expect(screen.queryByRole('button', { name: /Détail par personne/i })).toBeNull();
            // Déficit (5 633 - 6 000 = -367 $) : classe d'erreur présente, jamais text-success-400
            expect(savingsSection.innerHTML).toContain('text-erreur-texte');
            expect(savingsSection.innerHTML).not.toContain('text-success-400');

            expect(screen.queryByRole('button', { name: /Aligner sur le réel/i })).toBeNull();
            expect(screen.queryByText(/Moy\. 12 mois/i)).toBeNull();
            expect(screen.queryByText(/Outils du budget/i)).toBeNull();
        });
    });
});
