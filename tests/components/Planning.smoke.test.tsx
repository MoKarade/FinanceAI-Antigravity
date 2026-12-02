// tests/components/Planning.smoke.test.tsx
// Tests de rendu et parcours complets de la page épurée « Charges fixes et abonnements ».

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { Planning } from '../../components/Planning';
import { useFinanceStore } from '../../store/useFinanceStore';
import type { RecurringItem, Transaction } from '../../types';

vi.mock('../../components/ui/Toast', () => ({ showToast: vi.fn() }));

afterEach(() => {
    act(() => {
        useFinanceStore.getState().setPrivacyMode(false);
        useFinanceStore.getState().setAppState({ subscriptions: [], dismissedSubscriptions: [] });
    });
    vi.clearAllMocks();
});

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

describe('Planning — Charges fixes et abonnements simplifiés', () => {
    it('se rend épuré avec 2 boutons seulement (+ Ajouter, Actualiser) et zéro bouton superflu', () => {
        const { container } = render(<Planning transactions={[]} />);
        expect(container.firstChild).toBeTruthy();
        expect(screen.getByRole('heading', { name: 'Charges fixes et abonnements', level: 2 })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '+ Ajouter' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Actualiser' })).toBeInTheDocument();
        expect(screen.getByText('Échéancier du mois')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Chercher mes charges' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Choisir dans mes dépenses' })).toBeNull();
        expect(screen.queryByRole('button', { name: /Scan IA/i })).toBeNull();
    });

    it('« Actualiser » détecte les vraies charges actives et supprime celles qui n’ont plus lieu', () => {
        const oldGym: RecurringItem = {
            payee: 'ANCIEN GYM',
            averageAmount: 55,
            dayOfMonth: 10,
            category: 'Santé',
            lastDate: '2025-01-10',
            yearlyCost: 660,
            kind: 'abonnement',
            cadence: 'monthly',
        };
        act(() => {
            useFinanceStore.getState().setAppState({ subscriptions: [oldGym], dismissedSubscriptions: [] });
        });

        const transactions: Transaction[] = [
            recentTx(1, 35, 'Netflix', -18, 'Abonnements'),
            recentTx(2, 5, 'Netflix', -18, 'Abonnements'),
            recentTx(3, 35, 'Virement Interac Loyer', -1600, 'Logement'),
            recentTx(4, 5, 'Virement Interac Loyer', -1600, 'Logement'),
        ];

        render(<Planning transactions={transactions} />);

        // Zéro bouton Épingler sur les lignes
        expect(screen.queryByRole('button', { name: /Épingler/i })).toBeNull();

        // Le bandeau proactif signale ANCIEN GYM comme n'ayant plus lieu
        expect(screen.getByRole('button', { name: /Supprimer les inactives \(1\)/i })).toBeInTheDocument();

        // Cliquer sur Actualiser supprime ANCIEN GYM et enregistre Netflix + Loyer
        fireEvent.click(screen.getByRole('button', { name: 'Actualiser' }));

        const saved = useFinanceStore.getState().subscriptions ?? [];
        expect(saved.some((s) => s.payee === 'ANCIEN GYM')).toBe(false);
        expect(saved.some((s) => s.payee === 'Netflix')).toBe(true);
        expect(saved.some((s) => s.payee === 'Virement Interac Loyer' && s.kind === 'fixe')).toBe(true);
        expect(screen.queryByRole('button', { name: /Supprimer les inactives/i })).toBeNull();
    });

    it('panneau unifié + Ajouter : permet de choisir un virement Desjardins, saisir à la main, renommer inline, supprimer et tout effacer', () => {
        const transactions: Transaction[] = [
            { ...recentTx(1, 5, 'Virement Desjardins', -165, 'Autre'), isTransfer: true },
            recentTx(2, 6, 'CRUNCH FITNESS', -29.99, 'Loisirs'),
        ];

        render(<Planning transactions={transactions} />);

        // Ouvrir le panneau unifié (+ Ajouter → « Depuis mes dépenses » par défaut)
        fireEvent.click(screen.getByRole('button', { name: '+ Ajouter' }));
        expect(screen.getByRole('tab', { name: 'Depuis mes dépenses' })).toHaveAttribute('aria-selected', 'true');

        // Cocher « Virement Desjardins » (qui était un virement bancaire) et le renommer « Assurance Desjardins »
        fireEvent.click(screen.getByRole('checkbox', { name: /Sélectionner Virement Desjardins/i }));
        fireEvent.change(screen.getByLabelText(/Renommer la sélection Virement Desjardins/i), { target: { value: 'Assurance Desjardins' } });
        fireEvent.click(screen.getByRole('button', { name: 'Charge fixe' }));
        fireEvent.click(screen.getByRole('button', { name: /Ajouter la sélection \(1\)/i }));

        expect((useFinanceStore.getState().subscriptions ?? []).some((s) => s.payee === 'Assurance Desjardins')).toBe(true);
        // Un virement récent sélectionné manuellement ne doit JAMAIS être signalé « n'a plus lieu »
        expect(screen.queryByRole('button', { name: /Supprimer les inactives/i })).toBeNull();

        // Basculer sur « Saisir à la main » pour ajouter Loyer Appart
        fireEvent.click(screen.getByRole('button', { name: '+ Ajouter' }));
        fireEvent.click(screen.getByRole('tab', { name: 'Saisir à la main' }));
        fireEvent.change(screen.getByLabelText('Nom de la nouvelle charge'), { target: { value: 'Loyer Appart' } });
        fireEvent.change(screen.getByLabelText('Montant de la nouvelle charge'), { target: { value: '1600' } });
        fireEvent.click(screen.getByRole('button', { name: 'Enregistrer la charge' }));

        expect((useFinanceStore.getState().subscriptions ?? []).some((s) => s.payee === 'Loyer Appart')).toBe(true);

        // Renommage rapide direct sur la ligne
        fireEvent.click(screen.getByRole('button', { name: /Renommer Assurance Desjardins/i }));
        fireEvent.change(screen.getByLabelText(/Nouveau nom pour Assurance Desjardins/i), { target: { value: 'Assurance Auto Desjardins' } });
        fireEvent.click(screen.getByRole('button', { name: 'Valider' }));

        expect((useFinanceStore.getState().subscriptions ?? []).some((s) => s.payee === 'Assurance Auto Desjardins')).toBe(true);

        // Suppression directe d'une ligne
        fireEvent.click(screen.getByRole('button', { name: /Assurance Auto Desjardins n'est pas un abonnement/i }));
        expect((useFinanceStore.getState().subscriptions ?? []).some((s) => s.payee === 'Assurance Auto Desjardins')).toBe(false);

        // Tout effacer via confirmation
        fireEvent.click(screen.getByRole('button', { name: 'Tout effacer' }));
        const confirmBtns = screen.getAllByRole('button', { name: 'Tout effacer' });
        fireEvent.click(confirmBtns[confirmBtns.length - 1]);
        expect(useFinanceStore.getState().subscriptions).toEqual([]);
        expect(useFinanceStore.getState().dismissedSubscriptions).toEqual([]);
    });
});
