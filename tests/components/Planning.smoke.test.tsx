// tests/components/Planning.smoke.test.tsx
// Tests de rendu et parcours complets de la refonte « Charges fixes et abonnements ».

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { Planning } from '../../components/Planning';
import { useFinanceStore } from '../../store/useFinanceStore';
import type { Transaction } from '../../types';

vi.mock('../../services/gemini', () => ({ detectSubscriptionsAI: vi.fn() }));
vi.mock('../../components/ui/Toast', () => ({ showToast: vi.fn() }));

afterEach(() => {
    act(() => {
        useFinanceStore.getState().setPrivacyMode(false);
        useFinanceStore.getState().setAppState({ subscriptions: [], dismissedSubscriptions: [] });
    });
    vi.clearAllMocks();
});

describe('Planning — refonte Charges fixes et abonnements', () => {
    it('se rend sans crash, sans transactions', () => {
        const { container } = render(<Planning transactions={[]} />);
        expect(container.firstChild).toBeTruthy();
        expect(screen.getByRole('heading', { name: 'Charges fixes et abonnements', level: 2 })).toBeInTheDocument();
        expect(screen.getByText('Échéancier du mois')).toBeInTheDocument();
        expect(screen.getByText(/Aucune charge fixe ni abonnement détecté/)).toBeInTheDocument();
    });

    it('sépare Charges fixes essentielles et Abonnements, affiche l’échéancier et permet de basculer en Calendrier', () => {
        const recentTx = (id: number, daysAgo: number, payee: string, amount: number, category: string): Transaction => {
            const d = new Date();
            d.setDate(d.getDate() - daysAgo);
            return {
                id,
                date: d.toISOString().slice(0, 10),
                payee,
                amount,
                category,
                status: 'processed',
            } as unknown as Transaction;
        };
        const transactions: Transaction[] = [
            recentTx(1, 65, 'Netflix', -18, 'Loisirs'),
            recentTx(2, 35, 'Netflix', -18, 'Loisirs'),
            recentTx(3, 5, 'Netflix', -18, 'Loisirs'),
            recentTx(4, 65, 'Virement Interac Loyer', -1600, 'Logement'),
            recentTx(5, 35, 'Virement Interac Loyer', -1600, 'Logement'),
            recentTx(6, 5, 'Virement Interac Loyer', -1600, 'Logement'),
        ];

        render(<Planning transactions={transactions} />);

        expect(screen.queryByText(/Aucun abonnement détecté/)).not.toBeInTheDocument();
        expect(screen.queryByText(/Plus débité depuis/)).not.toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Charges fixes essentielles' })).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Abonnements' })).toBeInTheDocument();
        expect(screen.getAllByText('Netflix').length).toBeGreaterThanOrEqual(1);
        expect(screen.getAllByText('Virement Interac Loyer').length).toBeGreaterThanOrEqual(1);

        // Bascule vers la vue Calendrier compacte en option
        const calBtn = screen.getByRole('button', { name: 'Calendrier' });
        fireEvent.click(calBtn);
        expect(calBtn).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Liste' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('permet d’ajouter manuellement une charge et d’éditer une ligne avec son historique réel', () => {
        const recentTx = (id: number, daysAgo: number, payee: string, amount: number, category: string): Transaction => {
            const d = new Date();
            d.setDate(d.getDate() - daysAgo);
            return {
                id,
                date: d.toISOString().slice(0, 10),
                payee,
                amount,
                category,
                status: 'processed',
            } as unknown as Transaction;
        };
        const transactions: Transaction[] = [
            recentTx(1, 35, 'SPOTIFY CA', -12, 'Abonnements'),
            recentTx(2, 5, 'SPOTIFY CA', -12, 'Abonnements'),
        ];

        render(<Planning transactions={transactions} />);

        // Ajout manuel
        fireEvent.click(screen.getByRole('button', { name: '+ Ajouter' }));
        fireEvent.change(screen.getByLabelText('Nom de la nouvelle charge'), { target: { value: 'Loyer Appart' } });
        fireEvent.change(screen.getByLabelText('Montant de la nouvelle charge'), { target: { value: '1600' } });
        fireEvent.click(screen.getByRole('button', { name: 'Enregistrer la charge' }));

        expect((useFinanceStore.getState().subscriptions ?? []).some((s) => s.payee === 'Loyer Appart' && s.kind === 'fixe')).toBe(true);
        expect(screen.getAllByText('Loyer Appart').length).toBeGreaterThanOrEqual(1);

        // Déplier SPOTIFY CA dans la liste et vérifier l’historique + renommage sans doublon
        const billButtonsBefore = screen.getAllByRole('button').filter((b) => (b.textContent ?? '').includes('SPOTIFY CA') && b.hasAttribute('aria-expanded'));
        expect(billButtonsBefore).toHaveLength(1);
        fireEvent.click(billButtonsBefore[0]);
        expect(screen.getByText('Derniers paiements réels')).toBeInTheDocument();

        fireEvent.change(screen.getByLabelText('Nom de la charge'), { target: { value: 'Spotify Duo' } });
        fireEvent.change(screen.getByLabelText('Montant par prélèvement'), { target: { value: '15' } });
        fireEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));

        expect(screen.getAllByRole('button').filter((b) => (b.textContent ?? '').includes('SPOTIFY CA') && b.hasAttribute('aria-expanded'))).toHaveLength(0);
        expect(screen.getAllByText('Spotify Duo').length).toBeGreaterThanOrEqual(1);
    });
});
