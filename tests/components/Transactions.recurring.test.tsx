/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { Transactions } from '../../components/Transactions';
import { showToast } from '../../components/ui/Toast';
import { useFinanceStore } from '../../store/useFinanceStore';
import { MASKED_PAYEE_LABEL } from '../../utils/privacyAria';
import type { Transaction } from '../../types';

vi.mock('../../services/gemini', () => ({ categorizeBatch: vi.fn() }));
vi.mock('../../components/ui/Toast', () => ({ showToast: vi.fn() }));

const DESJARDINS_TX: Transaction = {
    id: 501,
    date: '2026-12-01',
    payee: 'Virement Desjardins',
    amount: -165,
    category: 'Autre',
    status: 'processed',
    isTransfer: true,
};

beforeEach(() => {
    act(() => {
        useFinanceStore.getState().setPrivacyMode(false);
        useFinanceStore.getState().setAppState({ subscriptions: [], dismissedSubscriptions: [] });
    });
});

afterEach(() => {
    act(() => {
        useFinanceStore.getState().setPrivacyMode(false);
        useFinanceStore.getState().setAppState({ subscriptions: [], dismissedSubscriptions: [] });
    });
    vi.clearAllMocks();
});

describe('Transactions — marquer une dépense en charge récurrente en 1 clic', () => {
    it('permet de marquer un Virement Desjardins récurrent, de le renommer puis de le retirer en 1 clic', () => {
        render(
            <Transactions
                transactions={[DESJARDINS_TX]}
                setTransactions={vi.fn()}
                apiKey=""
                budgetItems={[]}
            />,
        );

        const markBtn = screen.getAllByRole('button', { name: /Marquer comme charge récurrente.*Virement Desjardins/i })[0];
        expect(markBtn).toHaveAttribute('aria-pressed', 'false');
        fireEvent.click(markBtn);

        // Bandeau rapide pré-rempli : renommage + choix Abonnement / Charge fixe + Enregistrer
        const nameInput = screen.getByLabelText('Nom de la charge récurrente');
        expect((nameInput as HTMLInputElement).value).toBe('Virement Desjardins');
        fireEvent.change(nameInput, { target: { value: 'Assurance Desjardins' } });
        fireEvent.click(screen.getByRole('button', { name: 'Charge fixe' }));
        fireEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));

        const saved = useFinanceStore.getState().subscriptions ?? [];
        expect(saved).toHaveLength(1);
        expect(saved[0].payee).toBe('Assurance Desjardins');
        expect(saved[0].averageAmount).toBe(165);
        expect(saved[0].kind).toBe('fixe');

        // Le bouton passe en état actif « Retirer des charges récurrentes » (aria-pressed="true")
        const removeBtn = screen.getAllByRole('button', { name: /Retirer des charges récurrentes.*Virement Desjardins/i })[0];
        expect(removeBtn).toHaveAttribute('aria-pressed', 'true');

        // Retrait en 1 clic
        fireEvent.click(removeBtn);
        expect(useFinanceStore.getState().subscriptions ?? []).toHaveLength(0);
    });

    it('masque le marchand dans le toast quand le mode discret est actif', () => {
        render(
            <Transactions
                transactions={[DESJARDINS_TX]}
                setTransactions={vi.fn()}
                apiKey=""
                budgetItems={[]}
            />,
        );

        act(() => {
            useFinanceStore.getState().setPrivacyMode(true);
        });

        const markBtn = screen.getAllByRole('button', { name: /Marquer comme charge récurrente/i })[0];
        fireEvent.click(markBtn);
        fireEvent.change(screen.getByLabelText('Nom de la charge récurrente'), { target: { value: 'Assurance Secrete' } });
        fireEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));

        const msg = String(vi.mocked(showToast).mock.calls[0]?.[0] ?? '');
        expect(msg).not.toContain('Assurance Secrete');
        expect(msg).toContain(MASKED_PAYEE_LABEL);
    });
});
