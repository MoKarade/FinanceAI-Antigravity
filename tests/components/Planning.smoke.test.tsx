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

describe('Planning — Charges fixes et abonnements épurés', () => {
    it('se rend épuré sans transactions (Chercher mes charges, + Ajouter, Échéancier du mois, zéro Scan IA ni bandeau superflu)', () => {
        const { container } = render(<Planning transactions={[]} />);
        expect(container.firstChild).toBeTruthy();
        expect(screen.getByRole('heading', { name: 'Charges fixes et abonnements', level: 2 })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Chercher mes charges' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '+ Ajouter' })).toBeInTheDocument();
        expect(screen.getByText('Échéancier du mois')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Scan IA/i })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Calendrier' })).toBeNull();
        expect(screen.queryByText(/Hausses et pistes/i)).toBeNull();
    });

    it('« Chercher mes charges » détecte les vraies charges actives et supprime celles qui n’ont plus lieu', () => {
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

        // Le bandeau proactif signale ANCIEN GYM comme n'ayant plus lieu
        expect(screen.getByRole('button', { name: /Supprimer les inactives \(1\)/i })).toBeInTheDocument();

        // Cliquer sur Chercher mes charges supprime ANCIEN GYM et enregistre Netflix + Loyer
        fireEvent.click(screen.getByRole('button', { name: 'Chercher mes charges' }));

        const saved = useFinanceStore.getState().subscriptions ?? [];
        expect(saved.some((s) => s.payee === 'ANCIEN GYM')).toBe(false);
        expect(saved.some((s) => s.payee === 'Netflix')).toBe(true);
        expect(saved.some((s) => s.payee === 'Virement Interac Loyer' && s.kind === 'fixe')).toBe(true);
        expect(screen.queryByRole('button', { name: /Supprimer les inactives/i })).toBeNull();
    });

    it('permet de supprimer les inactives en 1 clic, de Tout effacer via confirmation, et d’ajouter/éditer manuellement', () => {
        const oldSub: RecurringItem = {
            payee: 'VIEIL ABO',
            averageAmount: 20,
            dayOfMonth: 8,
            category: 'Abonnements',
            lastDate: '2025-02-08',
            yearlyCost: 240,
            kind: 'abonnement',
            cadence: 'monthly',
        };
        act(() => {
            useFinanceStore.getState().setAppState({ subscriptions: [oldSub], dismissedSubscriptions: [] });
        });

        const transactions: Transaction[] = [
            recentTx(1, 35, 'SPOTIFY CA', -12, 'Abonnements'),
            recentTx(2, 5, 'SPOTIFY CA', -12, 'Abonnements'),
        ];

        render(<Planning transactions={transactions} />);

        fireEvent.click(screen.getByRole('button', { name: /Supprimer les inactives \(1\)/i }));
        expect((useFinanceStore.getState().subscriptions ?? []).some((s) => s.payee === 'VIEIL ABO')).toBe(false);

        // Ajout manuel
        fireEvent.click(screen.getByRole('button', { name: '+ Ajouter' }));
        fireEvent.change(screen.getByLabelText('Nom de la nouvelle charge'), { target: { value: 'Loyer Appart' } });
        fireEvent.change(screen.getByLabelText('Montant de la nouvelle charge'), { target: { value: '1600' } });
        fireEvent.click(screen.getByRole('button', { name: 'Enregistrer la charge' }));

        expect((useFinanceStore.getState().subscriptions ?? []).some((s) => s.payee === 'Loyer Appart')).toBe(true);

        // Déplier SPOTIFY CA et renommer sans doublon
        const spotifyBtn = screen.getAllByRole('button').find((b) => (b.textContent ?? '').includes('SPOTIFY CA') && b.hasAttribute('aria-expanded'))!;
        fireEvent.click(spotifyBtn);
        expect(screen.getByText('Derniers paiements réels')).toBeInTheDocument();

        fireEvent.change(screen.getByLabelText('Nom de la charge'), { target: { value: 'Spotify Duo' } });
        fireEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));
        expect(screen.getAllByText('Spotify Duo').length).toBeGreaterThanOrEqual(1);

        // Tout effacer via confirmation
        fireEvent.click(screen.getByRole('button', { name: 'Tout effacer' }));
        const confirmBtns = screen.getAllByRole('button', { name: 'Tout effacer' });
        fireEvent.click(confirmBtns[confirmBtns.length - 1]);
        expect(useFinanceStore.getState().subscriptions).toEqual([]);
        expect(useFinanceStore.getState().dismissedSubscriptions).toEqual([]);
    });

    it('ouvre le panneau « Chercher et récupérer mes charges », trouve une dépense par montant et restaure une charge écartée', () => {
        act(() => {
            useFinanceStore.getState().setAppState({
                subscriptions: [],
                dismissedSubscriptions: ['spotify'],
            });
        });

        const transactions: Transaction[] = [
            recentTx(1, 3, 'BELL FIBRE', -85, 'Logement'),
            { ...recentTx(2, 4, 'Virement Interac', -1600, 'Logement'), isTransfer: true },
        ];

        render(<Planning transactions={transactions} />);

        fireEvent.click(screen.getByRole('button', { name: 'Chercher mes charges' }));
        expect(screen.getByText('Chercher et récupérer mes charges')).toBeInTheDocument();

        // Recherche directe par montant 1600 et suivi en 1 clic
        const searchInput = screen.getByLabelText(/Chercher une transaction par marchand/i);
        fireEvent.change(searchInput, { target: { value: '1600' } });
        fireEvent.click(screen.getAllByRole('button', { name: /Suivre Virement Interac/i })[0]);
        expect((useFinanceStore.getState().subscriptions ?? []).some((s) => s.averageAmount === 1600)).toBe(true);

        // Restaure toutes les charges écartées
        fireEvent.click(screen.getByRole('button', { name: 'Tout restaurer' }));
        expect(useFinanceStore.getState().dismissedSubscriptions).toEqual([]);
    });

    it('« Choisir dans mes dépenses » permet de sélectionner un virement Interac, de le renommer avant ajout, de renommer en inline puis de retirer', () => {
        const transactions: Transaction[] = [
            { ...recentTx(1, 5, 'Virement Interac', -1600, 'Autre'), isTransfer: true },
            recentTx(2, 6, 'CRUNCH FITNESS', -29.99, 'Loisirs'),
        ];

        render(<Planning transactions={transactions} />);

        // Ouvrir le sélecteur manuel de dépenses
        fireEvent.click(screen.getByRole('button', { name: 'Choisir dans mes dépenses' }));
        expect(screen.getByRole('heading', { name: 'Choisir dans mes dépenses', level: 2 })).toBeInTheDocument();

        // Cocher le virement Interac 1600 $ et le renommer « Loyer Appartement » en Charge fixe avant ajout
        fireEvent.click(screen.getByRole('checkbox', { name: /Sélectionner Virement Interac/i }));
        fireEvent.change(screen.getByLabelText(/Renommer la sélection Virement Interac/i), { target: { value: 'Loyer Appartement' } });
        fireEvent.click(screen.getByRole('button', { name: 'Charge fixe' }));

        // Cocher CRUNCH FITNESS en parallèle et garder Abonnement
        fireEvent.click(screen.getByRole('checkbox', { name: /Sélectionner CRUNCH FITNESS/i }));

        // Ajouter la sélection
        fireEvent.click(screen.getByRole('button', { name: /Ajouter la sélection \(2\)/i }));

        let saved = useFinanceStore.getState().subscriptions ?? [];
        expect(saved.some((s) => s.payee === 'Loyer Appartement' && s.averageAmount === 1600 && s.kind === 'fixe')).toBe(true);
        expect(saved.some((s) => s.payee === 'CRUNCH FITNESS')).toBe(true);

        // Renommage rapide direct via bouton « Renommer » visible sur la ligne
        fireEvent.click(screen.getByRole('button', { name: /Renommer Loyer Appartement/i }));
        fireEvent.change(screen.getByLabelText(/Nouveau nom pour Loyer Appartement/i), { target: { value: 'Loyer Plateau' } });
        fireEvent.click(screen.getByRole('button', { name: 'Valider' }));

        saved = useFinanceStore.getState().subscriptions ?? [];
        expect(saved.some((s) => s.payee === 'Loyer Plateau')).toBe(true);
        expect(saved.some((s) => s.payee === 'Loyer Appartement')).toBe(false);

        // Suppression directe via bouton visible « Retirer »
        fireEvent.click(screen.getByRole('button', { name: /Loyer Plateau n'est pas un abonnement/i }));
        expect((useFinanceStore.getState().subscriptions ?? []).some((s) => s.payee === 'Loyer Plateau')).toBe(false);
    });
});
