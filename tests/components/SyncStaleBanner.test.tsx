/**
 * @vitest-environment jsdom
 *
 * [FINTABLE-STALE-ALERT] La bannière qui aurait épargné 5 jours d'import gelé à Marc (2026-08-05).
 * Ce qu'on verrouille : elle PARLE quand le flux est figé sans erreur (le cas trompeur), elle se
 * TAIT quand tout va bien ou en mode démo, et elle nomme la cause plutôt qu'un « problème » vague.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SyncStaleBanner } from '../../components/dashboard/SyncStaleBanner';
import { useFinanceStore } from '../../store/useFinanceStore';
import type { FintableSyncReport, Transaction } from '../../types';

const dayMs = 86_400_000;
const iso = (msAgo: number): string => new Date(Date.now() - msAgo).toISOString().slice(0, 10);

const tx = (date: string, id: number): Transaction => ({
    id, date, payee: 'Payroll /EMPLOYEUR INC.', amount: 800.00, category: 'Salaire', status: 'processed',
});

/** Historique quotidien : donne une cadence médiane de 1 jour → seuil de gel à 3 jours. */
const dailyHistory = (fromDaysAgo: number, count: number): Transaction[] =>
    Array.from({ length: count }, (_, i) => tx(iso((fromDaysAgo + i) * dayMs), i + 1));

const report = (over: Partial<FintableSyncReport> = {}): FintableSyncReport => ({
    at: Date.now() - 3_600_000, cutoverDateUsed: '2026-07-01', accountsSeen: 6, accountsWithoutRole: 0,
    transactionsAdded: 0, transfersDetected: 0, cashUpdated: true, debtsUpdated: [],
    investmentReferenceCount: 1, warnings: [], error: null, ...over,
});

beforeEach(() => {
    useFinanceStore.setState({ transactions: [], fintableSyncReport: undefined });
});

describe('SyncStaleBanner', () => {
    it('IMPORT GELÉ sans erreur (le cas de l\'incident) → alerte visible qui nomme la cause', () => {
        useFinanceStore.setState({ transactions: dailyHistory(5, 40), fintableSyncReport: report() });
        render(<SyncStaleBanner />);
        const alert = screen.getByRole('alert', { name: /Fraîcheur de l'import bancaire/i });
        expect(alert).toHaveTextContent(/Import bancaire figé/i);
        // La CAUSE probable, pas un « problème » vague — c'est ce qui rend l'alerte actionnable.
        expect(alert).toHaveTextContent(/abonnement expiré|ré-autoriser/i);
        expect(screen.getByRole('button', { name: /réglages de synchronisation/i })).toBeInTheDocument();
    });

    it('import à jour → AUCUNE bannière (sinon on apprend à l\'ignorer)', () => {
        useFinanceStore.setState({ transactions: dailyHistory(0, 40), fintableSyncReport: report() });
        render(<SyncStaleBanner />);
        // ⚠️ La région live reste MONTÉE (WCAG 4.1.3, CONVENTIONS #245) — elle est simplement VIDE.
        const region = screen.getByRole('alert', { name: /Fraîcheur de l'import bancaire/i });
        expect(region).toBeEmptyDOMElement();
    });

    it('passe en ÉCHEC → alerte distincte, avec le code d\'erreur d\'origine', () => {
        useFinanceStore.setState({
            transactions: dailyHistory(0, 40),
            fintableSyncReport: report({ error: '[AUTH] jeton invalide' }),
        });
        render(<SyncStaleBanner />);
        const alert = screen.getByRole('alert', { name: /Fraîcheur de l'import bancaire/i });
        expect(alert).toHaveTextContent(/Synchronisation bancaire en échec/i);
        expect(alert).toHaveTextContent(/\[AUTH\]/);
    });

    it('connectionIssues côté Fintable → alerte visible même si la passe HTTP a réussi', () => {
        useFinanceStore.setState({
            transactions: dailyHistory(0, 40),
            fintableSyncReport: report({
                error: null,
                connectionIssues: ['« Desjardins » : erreur sur Fintable (login_required)'],
            }),
        });
        render(<SyncStaleBanner />);
        const alert = screen.getByRole('alert', { name: /Fraîcheur de l'import bancaire/i });
        expect(alert).toHaveTextContent(/Synchronisation bancaire en échec/i);
        expect(alert).toHaveTextContent(/Desjardins/);
    });

    it('import JAMAIS configuré → silence (on alerte sur une chute, pas sur une absence)', () => {
        useFinanceStore.setState({ transactions: dailyHistory(5, 40), fintableSyncReport: undefined });
        render(<SyncStaleBanner />);
        // ⚠️ La région live reste MONTÉE (WCAG 4.1.3, CONVENTIONS #245) — elle est simplement VIDE.
        const region = screen.getByRole('alert', { name: /Fraîcheur de l'import bancaire/i });
        expect(region).toBeEmptyDOMElement();
    });
});

describe('SyncStaleBanner — a11y (finding #3 panel #561)', () => {
    it('la région live est montée EN PERMANENCE : elle existe déjà quand tout va bien', () => {
        useFinanceStore.setState({ transactions: dailyHistory(0, 40), fintableSyncReport: report() });
        const { rerender } = render(<SyncStaleBanner />);
        // Présente ET vide au repos — c'est ce qui garantit que le passage à l'alerte est ANNONCÉ
        // (une région insérée avec son texte n'est pas lue de façon fiable).
        const region = screen.getByRole('alert', { name: /Fraîcheur de l'import bancaire/i });
        expect(region).toBeInTheDocument();
        expect(region).toBeEmptyDOMElement();
        // Passage à l'état gelé : MÊME région, contenu qui apparaît (pas un nouveau nœud).
        useFinanceStore.setState({ transactions: dailyHistory(9, 40) });
        rerender(<SyncStaleBanner />);
        expect(screen.getByRole('alert', { name: /Fraîcheur de l'import bancaire/i }))
            .toHaveTextContent(/Import bancaire figé/i);
    });
});
