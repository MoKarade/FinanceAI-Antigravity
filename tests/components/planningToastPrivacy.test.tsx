// tests/components/planningToastPrivacy.test.tsx
//
// [HOOKS-EXHAUSTIVE-DEPS-WARN] Le mode discret doit survivre à une FERMETURE MÉMORISÉE.
//
// Le défaut mesuré avant ce lot : `handlePinSub` et `handleDismissSub` appelaient
// `maskPayee(sub.payee, isPrivacyMode)` sans déclarer `isPrivacyMode` en dépendance. Activer le
// mode discret ne change ni `pinnedSubs` ni `setAppState` — la fonction n'était donc pas recréée et
// gardait l'ancienne valeur. Résultat mesuré : le bouton s'appelait « Épingler Marchand masqué »
// (le JSX, lui, était à jour) et le toast déclenché par ce même clic annonçait « Netflix ».
//
// ⚠️ C'est exactement le correctif de vie privée #645 (« masquer AUSSI les toasts : une
// notification est du texte rendu ») annulé par une fermeture périmée — l'écran était masqué, et
// l'app criait le marchand au moment précis où l'utilisateur interagit devant quelqu'un.
//
// La garde vise le FAIT (ce qui sort du toast), jamais la forme du tableau de dépendances : elle
// resterait juste si le composant cessait d'utiliser `useCallback`.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { Planning } from '../../components/Planning';
import { showToast } from '../../components/ui/Toast';
import { useFinanceStore } from '../../store/useFinanceStore';
import { MASKED_PAYEE_LABEL } from '../../utils/privacyAria';
import type { Transaction } from '../../types';

vi.mock('../../services/gemini', () => ({ detectSubscriptionsAI: vi.fn() }));
vi.mock('../../components/ui/Toast', () => ({ showToast: vi.fn() }));

// 3 débits mensuels stables au même marchand → détecté comme abonnement récurrent.
// ⚠️ Dates RELATIVES (dernier débit il y a 5 jours) : à dates figées, `subscriptionAlerts` finit
// par déclarer l'abo « arrêté » (> 2 cycles sans débit) et rend un DEUXIÈME « Netflix » — les
// `getByText('Netflix')` de ce fichier ont rougi le 2026-09-05 sur un dépôt inchangé (bombe datée).
const TX: Transaction[] = [65, 35, 5].map((jours, i) => {
    const d = new Date();
    d.setDate(d.getDate() - jours);
    return { id: i + 1, date: d.toISOString().slice(0, 10), payee: 'Netflix', amount: -18, category: 'Loisirs', status: 'processed' };
}) as unknown as Transaction[];

// ⚠️ Le store est PARTAGÉ entre les cas de ce fichier : sans remise à zéro, un cas qui active le
// mode discret contamine les suivants, et surtout l'abonnement ÉPINGLÉ par le premier cas survit —
// le bouton devient « Désépingler » et le cas suivant mesure autre chose que ce qu'il annonce.
// (Mesuré : c'est la contre-épreuve qui a rougi, pas les cas qu'elle contrôle.)
afterEach(() => {
    act(() => {
        useFinanceStore.getState().setPrivacyMode(false);
        useFinanceStore.getState().setAppState({ subscriptions: [], dismissedSubscriptions: [] });
    });
    vi.clearAllMocks();
});

// [PRIVACY-SCAN-FORMATNUMBER-DIRECT] Le calendrier des factures affichait le TOTAL du jour
// (`formatCAD(dailyTotal)`) en clair en mode discret. La garde `amountPrivacyScan` ne le voyait pas :
// le `isPrivacyMode` du `maskPayee` de la même ligne lui servait d'alibi.
describe('[PRIVACY-SCAN-FORMATNUMBER-DIRECT] calendrier des factures en mode discret', () => {
    it('aucun montant « 18 $ » ne reste lisible une fois le mode discret activé', () => {
        const { container } = render(<Planning transactions={TX} />);
        // Témoin : hors mode discret, le montant de l'abonnement est affiché (`formatCAD` sans
        // décimales, collé au texte voisin : « …2318$ » dans la case du jour).
        expect(container.textContent ?? '').toMatch(/18\s*\$/);
        act(() => { useFinanceStore.getState().setPrivacyMode(true); });
        expect(container.textContent ?? '').not.toMatch(/18\s*\$/);
    });
});

const boutonPar = (motif: RegExp): HTMLElement => {
    const el = screen.getAllByRole('button').find((b) => motif.test(b.getAttribute('aria-label') ?? ''));
    if (!el) throw new Error(`aucun bouton dont l’aria-label matche ${motif}`);
    return el;
};

describe('[HOOKS-EXHAUSTIVE-DEPS-WARN] le toast des abonnements suit le mode discret COURANT', () => {
    it('mode discret activé APRÈS le montage : « Renommer » ne dit pas le marchand', () => {
        render(<Planning transactions={TX} />);
        // Anti-vacuité : l'abonnement est bien détecté et lisible AVANT le masquage — sans ça, le
        // reste du test pourrait passer sur un écran vide.
        expect(screen.getAllByText('Netflix').length).toBeGreaterThanOrEqual(1);

        act(() => { useFinanceStore.getState().setPrivacyMode(true); });
        // L'écran suit (il n'a jamais eu le défaut) — c'est le contraste qui rendait le bug invisible.
        expect(screen.queryByText('Netflix')).not.toBeInTheDocument();

        fireEvent.click(boutonPar(/Renommer/i));
        fireEvent.click(screen.getByRole('button', { name: 'Valider' }));
        const texte = String(vi.mocked(showToast).mock.calls[0]?.[0] ?? '');
        expect(texte, 'le toast de renommage a gardé le mode discret d’AVANT').not.toContain('Netflix');
        expect(texte).toContain(MASKED_PAYEE_LABEL);
    });

    it('mode discret activé APRÈS le montage : « Supprimer » ne dit pas le marchand', () => {
        render(<Planning transactions={TX} />);
        expect(screen.getAllByText('Netflix').length).toBeGreaterThanOrEqual(1);

        act(() => { useFinanceStore.getState().setPrivacyMode(true); });
        fireEvent.click(boutonPar(/n'est pas un abonnement/i));
        const texte = String(vi.mocked(showToast).mock.calls[0]?.[0] ?? '');
        expect(texte, 'le toast d’écartement a gardé le mode discret d’AVANT').not.toContain('Netflix');
        expect(texte).toContain(MASKED_PAYEE_LABEL);
    });

    // CONTRE-ÉPREUVE : hors mode discret, le marchand doit rester LISIBLE. Sans ce cas, masquer
    // tout inconditionnellement rendrait les deux tests ci-dessus verts.
    it('sans mode discret, le toast nomme bien le marchand', () => {
        render(<Planning transactions={TX} />);
        fireEvent.click(boutonPar(/n'est pas un abonnement/i));
        expect(String(vi.mocked(showToast).mock.calls[0]?.[0] ?? '')).toContain('Netflix');
    });
});
