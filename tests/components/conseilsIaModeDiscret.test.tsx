// tests/components/conseilsIaModeDiscret.test.tsx
//
// [AI-PRIVACY-CONSEILS-NON-GATES] (audit 2026-09-07) Décision Marc 2026-09-05 : MASQUER — « en mode
// discret, les montants ne partent pas non plus vers l'assistant ». Appliquée au chat, au diagnostic
// Budget et aux cartes de signaux, elle ne l'était PAS aux trois cartes de CONSEIL, dont le prompt
// porte des montants en clair (`promptCad` dans `services/gemini.ts`) : brut/net des deux conjoints,
// prix / mise de fonds / mensualité / loyer, Δ en dollars de chaque action de rééquilibrage. Cause
// structurelle : `amountPrivacyScan` ne scanne que `components/`, et le prompt se compose au service.
// Même paire de gardes que `budgetAiModalModeDiscret` : le service n'est PAS appelé, et l'écran dit
// pourquoi — chacune avec son contrôle (mode normal → l'appel part), sans quoi « pas appelé » serait
// aussi vrai d'un espion jamais câblé.
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act, waitFor } from '@testing-library/react';
import { CoupleOptimizationCard } from '../../components/tax/CoupleOptimizationCard';
import { RealEstateAdviceCard } from '../../components/realestate/RealEstateAdviceCard';
import { GeminiAssistantModal } from '../../components/aiChat/GeminiAssistantModal';
import { MESSAGE_IA_MODE_DISCRET } from '../../services/messageErreurIa';
import { useFinanceStore } from '../../store/useFinanceStore';
import type { BudgetConfig, User } from '../../types';

const couple = vi.fn(async () => []);
const immo = vi.fn(async () => null);
const execTourMock = vi.fn(async () => ({
    texte: 'Réponse test',
    blocs: [],
    modifications: [],
    navigation: [],
    etapes: [],
    iterations: 1,
    limiteAtteinte: false,
}));
vi.mock('../../services/gemini', async () => {
    const reel = await vi.importActual<typeof import('../../services/gemini')>('../../services/gemini');
    return {
        ...reel,
        getCoupleOptimizationStrategies: (...a: unknown[]) => couple(...(a as [])),
        getRealEstateAdvice: (...a: unknown[]) => immo(...(a as [])),
    };
});
vi.mock('../../services/assistant/agentLoop', async () => {
    const reel = await vi.importActual<typeof import('../../services/assistant/agentLoop')>('../../services/assistant/agentLoop');
    return {
        ...reel,
        executerTour: (...a: unknown[]) => execTourMock(...(a as [])),
    };
});

const config: BudgetConfig = {
    users: [
        { name: 'Marc', grossSalary: 7000, netSalary: 5000, color: '#10b981', age: 35, birthYear: 1991, canadaArrivalYear: 1991, hasOwnedPropertyLast4Years: false } as unknown as User,
        { name: 'Anna', grossSalary: 5500, netSalary: 4000, color: '#3b82f6', age: 33, birthYear: 1993, canadaArrivalYear: 1993, hasOwnedPropertyLast4Years: false } as unknown as User,
    ],
    splitMode: '50/50',
};
const setDiscret = (v: boolean) => act(() => { useFinanceStore.setState({ isPrivacyMode: v } as never); });
const avecCle = () => act(() => { useFinanceStore.setState({ config, apiKeys: { gemini: 'sk-test', anthropic: 'sk-test', finnhub: '' } } as never); });

afterEach(() => {
    cleanup();
    couple.mockClear(); immo.mockClear(); execTourMock.mockClear();
    // `isPrivacyMode` est un état de MODULE : sans remise à zéro, un cas contamine le suivant.
    setDiscret(false);
});

describe('[AI-PRIVACY-CONSEILS-NON-GATES] CoupleOptimizationCard', () => {
    it('mode discret : le service n’est JAMAIS appelé et la carte dit pourquoi', () => {
        avecCle(); setDiscret(true);
        render(<CoupleOptimizationCard />);
        fireEvent.click(screen.getByRole('button', { name: /Générer 3 stratégies IA/ }));
        expect(couple).not.toHaveBeenCalled();
        expect(screen.getByText(MESSAGE_IA_MODE_DISCRET)).toBeTruthy();
    });
    it('contrôle — mode normal : le service est appelé une fois', async () => {
        avecCle();
        render(<CoupleOptimizationCard />);
        fireEvent.click(screen.getByRole('button', { name: /Générer 3 stratégies IA/ }));
        await waitFor(() => expect(couple).toHaveBeenCalledTimes(1));
        expect(screen.queryByText(MESSAGE_IA_MODE_DISCRET)).toBeNull();
    });
});

const contexteImmo = {
    price: 450_000, downPayment: 45_000, mortgageRate: 5, amortizationYears: 25, monthlyMortgagePayment: 2_356,
    propertyTaxesAnnual: 3_800, welcomeTax: 5_200, maintenanceAnnual: 4_500, isPrimaryResidence: true, isFirstTimeBuyer: true,
    currentRent: 1_500,
};

describe('[AI-PRIVACY-CONSEILS-NON-GATES] RealEstateAdviceCard', () => {
    it('mode discret : le service n’est JAMAIS appelé et la carte dit pourquoi', () => {
        avecCle(); setDiscret(true);
        render(<RealEstateAdviceCard context={contexteImmo} />);
        fireEvent.click(screen.getByRole('button', { name: /Conseiller le projet/ }));
        expect(immo).not.toHaveBeenCalled();
        expect(screen.getByText(MESSAGE_IA_MODE_DISCRET)).toBeTruthy();
    });
    it('contrôle — mode normal : le service est appelé une fois', async () => {
        avecCle();
        render(<RealEstateAdviceCard context={contexteImmo} />);
        fireEvent.click(screen.getByRole('button', { name: /Conseiller le projet/ }));
        await waitFor(() => expect(immo).toHaveBeenCalledTimes(1));
        expect(screen.queryByText(MESSAGE_IA_MODE_DISCRET)).toBeNull();
    });
});

describe('[AI-PRIVACY-CONSEILS-NON-GATES] Conseiller IA unifié — mode discret', () => {
    it('mode discret : le fil est masqué, Gemini n’est JAMAIS appelé et l’alerte explique pourquoi', () => {
        avecCle(); setDiscret(true);
        render(<GeminiAssistantModal isOpen onClose={() => {}} />);
        expect(screen.getByText(MESSAGE_IA_MODE_DISCRET)).toBeTruthy();
        expect(screen.queryByTestId('assistant-fil')).toBeNull();
        expect(execTourMock).not.toHaveBeenCalled();
    });
    it('contrôle — mode normal : le fil du Conseiller IA est rendu sans alerte mode discret', () => {
        avecCle();
        render(<GeminiAssistantModal isOpen onClose={() => {}} />);
        expect(screen.getByTestId('assistant-fil')).toBeTruthy();
        expect(screen.queryByText(MESSAGE_IA_MODE_DISCRET)).toBeNull();
    });
});
