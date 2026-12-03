import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { BudgetOptimizeModal } from '../../components/budget/BudgetOptimizeModal';
import { MESSAGE_DIAGNOSTIC_MODE_DISCRET } from '../../components/budget/BudgetAiModal';
import { useFinanceStore } from '../../store/useFinanceStore';
import type { BudgetCategory } from '../../types';

const chatStream = vi.fn();
vi.mock('../../services/gemini', async () => {
    const reel = await vi.importActual<typeof import('../../services/gemini')>('../../services/gemini');
    return {
        ...reel,
        chatStream: (...args: unknown[]) => chatStream(...args),
    };
});

const budgetItems: BudgetCategory[] = [
    { id: 'c1', name: 'Épicerie', target: 500, frequency: 'Monthly', type: 'Commun', nature: 'Besoin', autoTarget: false },
    { id: 'c2', name: 'Restaurants', target: 300, frequency: 'Monthly', type: 'Commun', nature: 'Envie', autoTarget: false },
    { id: 'c3', name: 'CELI', target: 400, frequency: 'Monthly', type: 'Commun', nature: 'Epargne', autoTarget: false },
];

const baseProps = {
    isOpen: true,
    onClose: vi.fn(),
    apiKey: 'sk-test-key',
    monthlyNetIncome: 5200,
    budgetItems,
    spendingPaceByName: { Épicerie: 650, Restaurants: 210, CELI: 0 },
    currentSpentByName: { Épicerie: 590, Restaurants: 180, CELI: 0 },
    onApplyProposals: vi.fn(),
};

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    act(() => {
        useFinanceStore.setState({ isPrivacyMode: false } as never);
    });
});

describe('BudgetOptimizeModal — optimiseur IA du budget prévu', () => {
    it('mode discret : refuse strictement d’appeler Gemini et affiche le message dédié', () => {
        act(() => {
            useFinanceStore.setState({ isPrivacyMode: true } as never);
        });
        render(<BudgetOptimizeModal {...baseProps} />);
        expect(screen.getByText(MESSAGE_DIAGNOSTIC_MODE_DISCRET)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Lancer l'optimisation IA/i })).toBeNull();
        expect(chatStream).not.toHaveBeenCalled();
    });

    it('appelle gemini-4-neon, affiche les ajustements proposés et n’applique que ceux cochés', async () => {
        chatStream.mockImplementation(async function* () {
            yield JSON.stringify({
                summary: 'Réajuste Épicerie au rythme réel et réduis Restaurants pour renforcer ton épargne.',
                proposals: [
                    { category: 'Épicerie', proposedMonthlyTarget: 650, reason: 'Ton train de vie réel tourne autour de 650 $.' },
                    { category: 'Restaurants', proposedMonthlyTarget: 180, reason: 'Couper 120 $/mois libère du coussin.' },
                ],
            });
        });

        const onApply = vi.fn();
        const onClose = vi.fn();
        render(<BudgetOptimizeModal {...baseProps} onApplyProposals={onApply} onClose={onClose} />);

        fireEvent.click(screen.getByRole('radio', { name: /Maximiser l'épargne/i }));
        fireEvent.click(screen.getByRole('button', { name: /Lancer l'optimisation IA/i }));

        await waitFor(() => {
            expect(screen.getByText(/Réajuste Épicerie au rythme réel/i)).toBeInTheDocument();
        });

        expect(chatStream).toHaveBeenCalledTimes(1);
        const callArgs = chatStream.mock.calls[0];
        expect(callArgs[2]?.model).toBe('gemini-4-neon');
        expect(callArgs[2]?.maxTokens).toBeGreaterThanOrEqual(4096);

        // Décoche Restaurants → seul Épicerie doit être appliqué
        const chkResto = screen.getByLabelText("Appliquer l'ajustement pour Restaurants") as HTMLInputElement;
        expect(chkResto.checked).toBe(true);
        fireEvent.click(chkResto);
        expect(chkResto.checked).toBe(false);

        fireEvent.click(screen.getByRole('button', { name: /Appliquer \(1\)/i }));
        expect(onApply).toHaveBeenCalledWith([{ id: 'c1', monthlyTarget: 650 }]);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('accepte des alias de clés JSON / nombres en chaîne et propose d’enregistrer une clé absente', async () => {
        chatStream.mockImplementation(async function* () {
            yield JSON.stringify({
                resume: 'Plan ajusté.',
                propositions: [
                    { poste: 'Epicerie', montant: '640', raison: 'Plus proche du réel.' },
                ],
            });
        });

        render(<BudgetOptimizeModal {...baseProps} apiKey="" />);
        const keyInput = screen.getByLabelText('Clé API Google Gemini') as HTMLInputElement;
        fireEvent.change(keyInput, { target: { value: 'AIzaSyTestInlineKey123' } });
        fireEvent.click(screen.getByRole('button', { name: 'Enregistrer' }));

        await waitFor(() => {
            expect(screen.queryByLabelText('Clé API Google Gemini')).toBeNull();
        });

        fireEvent.click(screen.getByRole('button', { name: /Lancer l'optimisation IA/i }));
        await waitFor(() => {
            expect(screen.getByText('Plan ajusté.')).toBeInTheDocument();
            expect(screen.getByText(/Plus proche du réel/i)).toBeInTheDocument();
        });
    });
});
