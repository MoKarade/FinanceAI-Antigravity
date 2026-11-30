// tests/components/budgetAiModalModeDiscret.test.tsx
//
// [PRIVACY-CONTEXTE-IA] Décision Marc 2026-09-05 : MASQUER — en mode discret, les montants ne partent
// pas non plus vers l'assistant. Le chat l'avait déjà (publisher purgé + chokepoint d'envoi, finding
// #490) ; le diagnostic Budget, lui, construisait un prompt aux montants en clair (`MONTANT-HORS-ECRAN`)
// et l'envoyait, mode discret ou pas. Deux gardes, deux étages, prouvées SÉPARÉMENT :
//   · l'égress (le modal n'appelle pas `chatStream`) — la garde qui vit au SERVICE ;
//   · l'ouvreur (le bouton refuse avec un toast) — l'UX, qui dit pourquoi.
// Chacune a son contrôle (mode normal → le diagnostic part), sans quoi « pas appelé » serait aussi
// vrai d'un espion jamais câblé.
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act, waitFor } from '@testing-library/react';
import { BudgetAiModal, MESSAGE_DIAGNOSTIC_MODE_DISCRET, type BudgetAiPayload } from '../../components/budget/BudgetAiModal';
import { useFinanceStore } from '../../store/useFinanceStore';

const chatStream = vi.fn((..._args: unknown[]) => (async function* () { yield JSON.stringify(['Réduis l’épicerie.', 'Bloque 200 $.', 'Revois les abonnements.']); })());
vi.mock('../../services/gemini', async () => {
    const reel = await vi.importActual<typeof import('../../services/gemini')>('../../services/gemini');
    return { ...reel, MODEL_HAIKU: 'claude-haiku-test', chatStream: (...args: unknown[]) => chatStream(...args) };
});

const payload: BudgetAiPayload = {
    totalNetIncome: 5000, totalBudget: 4000, totalSpent: 3800, alerts: [],
    categories: [{ name: 'Épicerie', nature: 'Besoin', target: 800, spent: 910 }],
};
const setDiscret = (v: boolean) => act(() => { useFinanceStore.setState({ isPrivacyMode: v } as never); });

afterEach(() => {
    cleanup();
    chatStream.mockClear();
    // `isPrivacyMode` est un état de MODULE : sans remise à zéro, un cas contamine le suivant.
    setDiscret(false);
});

describe('[PRIVACY-CONTEXTE-IA] le diagnostic Budget ne part pas en mode discret — garde à l’ÉGRESS', () => {
    it('mode discret : le modal n’appelle JAMAIS le modèle et dit pourquoi', async () => {
        setDiscret(true);
        render(<BudgetAiModal apiKey="sk-test" payload={payload} onClose={() => {}} />);
        await waitFor(() => expect(screen.getByText(MESSAGE_DIAGNOSTIC_MODE_DISCRET)).toBeTruthy());
        expect(chatStream).not.toHaveBeenCalled();
    });

    it('contrôle — mode normal : le modèle est appelé une fois (l’espion est câblé)', async () => {
        render(<BudgetAiModal apiKey="sk-test" payload={payload} onClose={() => {}} />);
        await waitFor(() => expect(chatStream).toHaveBeenCalledTimes(1));
        expect(screen.queryByText(MESSAGE_DIAGNOSTIC_MODE_DISCRET)).toBeNull();
    });
});
