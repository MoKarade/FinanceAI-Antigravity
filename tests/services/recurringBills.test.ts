import { describe, it, expect } from 'vitest';
import {
    billDismissKey,
    buildMonthlyBillTimeline,
    classifyRecurringKind,
    computeRecurringBillMonthSummary,
    detectRecurringBills,
    findInactivePinnedBills,
    findMatchingBillHistory,
    findRecurringSuggestions,
    isBillDismissed,
    occurrencesInCalendarMonth,
    reconcileRecurringBills,
    recurringBillKey,
    searchTransactionsForRecurring,
} from '../../services/recurringBills';
import type { RecurringItem, Transaction } from '../../types';

const tx = (
    id: number,
    date: string,
    payee: string,
    amount: number,
    category: string,
): Transaction =>
    ({
        id,
        date,
        payee,
        amount,
        category,
        status: 'processed',
        isTransfer: false,
        isDuplicate: false,
    }) as Transaction;

describe('recurringBills — détection précise des charges fixes et abonnements', () => {
    it('détecte les 5 cadences (mensuel, aux 2 semaines, hebdo, trimestriel, annuel)', () => {
        const refDate = new Date(2026, 10, 15, 12, 0); // 15 nov 2026
        const txs: Transaction[] = [
            // Mensuel : Netflix
            tx(1, '2026-09-10', 'NETFLIX.COM', -18.99, 'Abonnements'),
            tx(2, '2026-10-10', 'NETFLIX.COM', -18.99, 'Abonnements'),
            tx(3, '2026-11-10', 'NETFLIX.COM', -18.99, 'Abonnements'),
            // Aux 2 semaines : prêt auto
            tx(4, '2026-10-08', 'FINANCEMENT AUTO', -240, 'Auto'),
            tx(5, '2026-10-22', 'FINANCEMENT AUTO', -240, 'Auto'),
            tx(6, '2026-11-05', 'FINANCEMENT AUTO', -240, 'Auto'),
            // Hebdo : garderie
            tx(7, '2026-10-23', 'GARDERIE SOLEIL', -95, 'Garderie'),
            tx(8, '2026-10-30', 'GARDERIE SOLEIL', -95, 'Garderie'),
            tx(9, '2026-11-06', 'GARDERIE SOLEIL', -95, 'Garderie'),
            tx(10, '2026-11-13', 'GARDERIE SOLEIL', -95, 'Garderie'),
            // Trimestriel : taxes eau (août et nov)
            tx(11, '2026-08-20', 'TAXE MUNICIPALE TRIM', -420, 'Logement'),
            tx(12, '2026-11-20', 'TAXE MUNICIPALE TRIM', -420, 'Logement'),
            // Annuel : CAA
            tx(13, '2025-11-25', 'CAA QUEBEC', -140, 'Assurances'),
            tx(14, '2026-11-25', 'CAA QUEBEC', -140, 'Assurances'),
        ];

        const bills = detectRecurringBills(txs, refDate);
        const byName = (prefix: string) => bills.find((b) => b.payee.startsWith(prefix))!;

        const netflix = byName('NETFLIX');
        expect(netflix.cadence).toBe('monthly');
        expect(netflix.kind).toBe('abonnement');
        expect(netflix.paidThisMonth).toBe(true);
        expect(netflix.yearlyCost).toBeCloseTo(18.99 * 12, 1);

        const auto = byName('FINANCEMENT');
        expect(auto.cadence).toBe('biweekly');
        expect(auto.kind).toBe('fixe');
        expect(auto.occurrencesPaidThisMonth).toBe(1);
        expect(auto.occurrencesExpectedThisMonth).toBe(2);
        expect(auto.remainingThisMonthAmount).toBe(240);
        expect(auto.nextDueDateIso).toBe('2026-11-19');

        const garderie = byName('GARDERIE');
        expect(garderie.cadence).toBe('weekly');
        expect(garderie.kind).toBe('fixe');
        expect(garderie.occurrencesPaidThisMonth).toBe(2);
        expect(garderie.occurrencesExpectedThisMonth).toBe(4);
        expect(garderie.remainingThisMonthAmount).toBe(190);

        const trim = byName('TAXE MUNICIPALE');
        expect(trim.cadence).toBe('quarterly');
        expect(trim.yearlyCost).toBeCloseTo(420 * 4, 1);

        const caa = byName('CAA QUEBEC');
        expect(caa.cadence).toBe('yearly');
        expect(caa.yearlyCost).toBe(140);
        expect(occurrencesInCalendarMonth(caa, 2026, 10)).toEqual([25]); // novembre = index 10
        expect(occurrencesInCalendarMonth(caa, 2026, 9)).toEqual([]);    // octobre : hors échéance
    });

    it('accepte les services publics à montant variable saisonnier (Hydro-Québec ±35 %)', () => {
        const refDate = new Date(2026, 10, 20, 12, 0);
        const txs: Transaction[] = [
            tx(1, '2026-08-25', 'HYDRO-QUEBEC', -90, 'Logement'),
            tx(2, '2026-09-25', 'HYDRO-QUEBEC', -110, 'Logement'),
            tx(3, '2026-10-25', 'HYDRO-QUEBEC', -145, 'Logement'),
        ];

        const bills = detectRecurringBills(txs, refDate);
        expect(bills).toHaveLength(1);
        expect(bills[0].kind).toBe('fixe');
        expect(bills[0].paidThisMonth).toBe(false);
        expect(bills[0].remainingThisMonthAmount).toBe(110);
        expect(bills[0].nextDueDateIso).toBe('2026-11-25');
    });

    it('écarte un abonnement annulé/inactif et résume le payé vs reste du mois', () => {
        const refDate = new Date(2026, 10, 15, 12, 0);
        const txs: Transaction[] = [
            // Annulé (dernier débit en août, > 65 jours avant le 15 nov)
            tx(1, '2026-07-05', 'ANCIEN GYM', -50, 'Santé'),
            tx(2, '2026-08-05', 'ANCIEN GYM', -50, 'Santé'),
            // Actif déjà payé ce mois-ci
            tx(3, '2026-10-02', 'BELL MOBILITE', -75, 'Abonnements'),
            tx(4, '2026-11-02', 'BELL MOBILITE', -75, 'Abonnements'),
            // Actif encore à passer le 28
            tx(5, '2026-09-28', 'ASSURANCE AUTO', -120, 'Assurances'),
            tx(6, '2026-10-28', 'ASSURANCE AUTO', -120, 'Assurances'),
        ];

        const bills = detectRecurringBills(txs, refDate);
        expect(bills.find((b) => b.payee === 'ANCIEN GYM')).toBeUndefined();
        expect(bills).toHaveLength(2);

        const summary = computeRecurringBillMonthSummary(bills, txs, refDate);
        expect(summary.paidThisMonthTotal).toBe(75);
        expect(summary.remainingThisMonthTotal).toBe(120);
        expect(summary.fixedMonthlyTotal).toBe(120);
        expect(summary.subscriptionsMonthlyTotal).toBe(75);
    });

    it('détecte un loyer de 1 600 $ sur Virement Interac nu sans collision avec les petits Interac ni avec un Chèque ou Préautorisé', () => {
        const refDate = new Date(2026, 10, 15, 12, 0); // 15 nov 2026
        const txs: Transaction[] = [
            // Loyer 1 600 $ via Virement Interac nu le 25 (pas encore payé en nov)
            tx(1, '2026-09-25', 'Virement Interac', -1600, 'Autre'),
            tx(2, '2026-10-25', 'Virement Interac', -1600, 'Non catégorisé'),
            // Petits Interac ponctuels + un le 5 nov
            tx(3, '2026-10-03', 'Virement Interac', -45, 'Autre'),
            tx(4, '2026-11-05', 'Virement Interac', -35, 'Autre'),
            // Facture préautorisée Gestion Immobilière payée le 1er
            tx(5, '2026-10-01', 'Paiement préautorisé / Gestion Immobilière', -850, 'Logement'),
            tx(6, '2026-11-01', 'Paiement préautorisé / Gestion Immobilière', -850, 'Logement'),
            // Chèque récurrent (ex. stationnement)
            tx(7, '2026-09-18', 'Chèque #101', -150, 'Transport'),
            tx(8, '2026-10-18', 'Chèque #102', -150, 'Transport'),
        ];

        const bills = detectRecurringBills(txs, refDate);
        const rent = bills.find((b) => Math.round(b.averageAmount) === 1600);
        expect(rent).toBeDefined();
        expect(rent?.kind).toBe('fixe');
        expect(rent?.cadence).toBe('monthly');
        expect(rent?.paidThisMonth).toBe(false);
        expect(rent?.remainingThisMonthAmount).toBe(1600);

        const ppa = bills.find((b) => b.payee.includes('Gestion Immobilière'));
        expect(ppa).toBeDefined();
        expect(ppa?.kind).toBe('fixe');
        expect(ppa?.paidThisMonth).toBe(true);

        const cheque = bills.find((b) => Math.round(b.averageAmount) === 150);
        expect(cheque).toBeDefined();
        expect(cheque?.cadence).toBe('monthly');

        expect(recurringBillKey(rent!)).not.toBe(recurringBillKey({ payee: 'Virement Interac', averageAmount: 35 }));

        const summary = computeRecurringBillMonthSummary(bills, txs, refDate);
        // L'Interac de 35 $ ne marque PAS le loyer de 1 600 $ comme payé
        expect(summary.paidThisMonthTotal).toBe(850);
        expect(summary.remainingThisMonthTotal).toBe(1750); // 1600 + 150
    });

    it('détecte en passe 2 inter-libellés un loyer de 1 600 $ dont le libellé change entre CSV et Fintable', () => {
        const refDate = new Date(2026, 10, 15, 12, 0);
        const txs: Transaction[] = [
            tx(1, '2026-10-01', 'Virement envoyé à M. Tremblay', -1600, 'Non catégorisé'),
            tx(2, '2026-11-01', 'Interac e-Transfer', -1600, 'Autre'),
        ];

        const bills = detectRecurringBills(txs, refDate);
        const rent = bills.find((b) => Math.round(b.averageAmount) === 1600);
        expect(rent).toBeDefined();
        expect(rent?.kind).toBe('fixe');
        expect(rent?.cadence).toBe('monthly');
        expect(rent?.paidThisMonth).toBe(true);
    });

    it('construit l’échéancier du mois (payé / en retard / cette semaine / à venir) et retourne les derniers paiements réels', () => {
        const refDate = new Date(2026, 10, 15, 12, 0); // 15 nov 2026
        const txs: Transaction[] = [
            // Déjà payé le 2 nov
            tx(1, '2026-10-02', 'NETFLIX.COM', -18, 'Abonnements'),
            tx(2, '2026-11-02', 'NETFLIX.COM', -20, 'Abonnements'),
            tx(3, '2026-09-02', 'NETFLIX.COM', -18, 'Abonnements'),
            // En retard (prélèvement habituel le 5, pas encore payé le 15)
            tx(4, '2026-09-05', 'HYDRO-QUEBEC', -95, 'Logement'),
            tx(5, '2026-10-05', 'HYDRO-QUEBEC', -105, 'Logement'),
            // Dans cette semaine (le 18)
            tx(6, '2026-09-18', 'ASSURANCE HABITATION', -85, 'Assurances'),
            tx(7, '2026-10-18', 'ASSURANCE HABITATION', -85, 'Assurances'),
            // Plus tard ce mois-ci (le 28)
            tx(8, '2026-09-28', 'BELL INTERNET', -70, 'Logement'),
            tx(9, '2026-10-28', 'BELL INTERNET', -70, 'Logement'),
        ];

        const bills = detectRecurringBills(txs, refDate);
        const hydro = bills.find((b) => b.payee === 'HYDRO-QUEBEC')!;
        expect(hydro.isOverdueThisMonth).toBe(true);
        expect(classifyRecurringKind(hydro)).toBe('fixe');
        expect(findMatchingBillHistory(hydro, txs)).toHaveLength(2);

        const netflix = bills.find((b) => b.payee === 'NETFLIX.COM')!;
        expect(netflix.lastAmount).toBe(20);
        expect(netflix.previousAmount).toBe(18);
        expect(netflix.recentPayments[0].date).toBe('2026-11-02');

        const timeline = buildMonthlyBillTimeline(bills, txs, 2026, 10, refDate);
        expect(timeline.find((o) => o.payee === 'NETFLIX.COM')?.status).toBe('paid');
        expect(timeline.find((o) => o.payee === 'HYDRO-QUEBEC')?.status).toBe('overdue');
        expect(timeline.find((o) => o.payee === 'ASSURANCE HABITATION')?.status).toBe('upcoming_soon');
        expect(timeline.find((o) => o.payee === 'BELL INTERNET')?.status).toBe('upcoming');
    });

    it('rejette les achats sporadiques irréguliers et détecte le prix actuel après un changement de palier', () => {
        const refDate = new Date(2026, 10, 20, 12, 0);
        const txs: Transaction[] = [
            // Sporadique : intervalles 5 j puis 55 j (médiane 30 j mais < 60 % dans la fenêtre mensuelle)
            tx(1, '2026-09-10', 'BOUTIQUE RANDOM', -45, 'Loisirs'),
            tx(2, '2026-09-15', 'BOUTIQUE RANDOM', -45, 'Loisirs'),
            tx(3, '2026-11-09', 'BOUTIQUE RANDOM', -45, 'Loisirs'),
            // Loyer passé de 1 350 $ à 1 600 $ sur les 2 derniers mois
            tx(4, '2026-06-01', 'LOYER APPART', -1350, 'Logement'),
            tx(5, '2026-07-01', 'LOYER APPART', -1350, 'Logement'),
            tx(6, '2026-08-01', 'LOYER APPART', -1350, 'Logement'),
            tx(7, '2026-09-01', 'LOYER APPART', -1350, 'Logement'),
            tx(8, '2026-10-01', 'LOYER APPART', -1600, 'Logement'),
            tx(9, '2026-11-01', 'LOYER APPART', -1600, 'Logement'),
        ];

        const bills = detectRecurringBills(txs, refDate);
        expect(bills.find((b) => b.payee === 'BOUTIQUE RANDOM')).toBeUndefined();
        const loyer = bills.find((b) => b.payee === 'LOYER APPART');
        expect(loyer).toBeDefined();
        expect(loyer?.averageAmount).toBe(1600);
        expect(loyer?.yearlyCost).toBe(19200);
        expect(loyer?.amountTrendPct).toBe(19);
    });

    it('findInactivePinnedBills et reconcileRecurringBills suppriment les anciennes charges et détectent les nouvelles', () => {
        const refDate = new Date(2026, 10, 20, 12, 0);
        const txs: Transaction[] = [
            tx(1, '2026-10-05', 'SPOTIFY', -14, 'Abonnements'),
            tx(2, '2026-11-05', 'SPOTIFY', -14, 'Abonnements'),
            tx(3, '2026-10-01', 'LOYER', -1600, 'Logement'),
            tx(4, '2026-11-01', 'LOYER', -1600, 'Logement'),
        ];
        const pinned: RecurringItem[] = [
            // Ancien gym arrêté depuis juillet
            { payee: 'ANCIEN GYM', averageAmount: 55, dayOfMonth: 12, category: 'Santé', lastDate: '2026-07-12', yearlyCost: 660, kind: 'abonnement', cadence: 'monthly' },
            // Spotify déjà épinglé mais ancien tarif 11 $
            { payee: 'SPOTIFY', averageAmount: 11, dayOfMonth: 5, category: 'Abonnements', lastDate: '2026-09-05', yearlyCost: 132, kind: 'abonnement', cadence: 'monthly' },
            // Charge manuelle créée il y a 5 jours
            { payee: 'ASSURANCE NEUVE', averageAmount: 90, dayOfMonth: 25, category: 'Assurances', lastDate: '2026-11-15', yearlyCost: 1080, kind: 'fixe', cadence: 'monthly', manual: true },
        ];

        const inactive = findInactivePinnedBills(pinned, txs, refDate);
        expect(inactive.map((b) => b.payee)).toEqual(['ANCIEN GYM']);

        const res = reconcileRecurringBills(txs, pinned, [], refDate);
        expect(res.removedInactive.map((b) => b.payee)).toEqual(['ANCIEN GYM']);
        expect(res.newlyFound.map((b) => b.payee)).toEqual(['LOYER']);
        expect(res.updatedCount).toBe(1);
        expect(res.nextPinned.find((p) => p.payee === 'SPOTIFY')?.averageAmount).toBe(14);
        expect(res.nextPinned.some((p) => p.payee === 'ASSURANCE NEUVE')).toBe(true);
        expect(res.nextPinned.some((p) => p.payee === 'LOYER')).toBe(true);
    });

    it('détecte les libellés QC avec préfixes, dates ISO horodatées, virements de loyer et ancrage sur la dernière transaction', () => {
        // refDate volontairement 45 jours après le dernier relevé importé (test de non-fausse inactivité)
        const refDate = new Date(2026, 11, 20, 12, 0);
        const loyer1 = { ...tx(1, '2026-10-01T10:15:00.000Z', 'Virement Interac', -1600, 'Logement'), isTransfer: true };
        const loyer2 = { ...tx(2, '2026-11-01T09:00:00.000Z', 'Virement Interac', -1600, 'Logement'), isTransfer: true };
        const transfertInterne = { ...tx(3, '2026-10-05', 'VIREMENT ENTRE COMPTES EPARGNE', -500, 'Transfert'), isTransfer: true };
        const transfertInterne2 = { ...tx(4, '2026-11-05', 'VIREMENT ENTRE COMPTES EPARGNE', -500, 'Transfert'), isTransfer: true };
        const hydro1 = tx(5, '2026-10-06T12:00:00Z', 'PRÉLÈVEMENT AUTOMATIQUE HYDRO QUÉBEC', -115, 'Énergie');
        const hydro2 = tx(6, '2026-11-06T12:00:00Z', 'PRÉLÈVEMENT AUTOMATIQUE HYDRO QUÉBEC', -115, 'Énergie');
        const bell1 = tx(7, '2026-10-12', 'PAIEMENT AUTOMATIQUE BELL', -72, 'Abonnements');
        const bell2 = tx(8, '2026-11-12', 'PAIEMENT AUTOMATIQUE BELL', -72, 'Abonnements');

        const bills = detectRecurringBills(
            [loyer1, loyer2, transfertInterne, transfertInterne2, hydro1, hydro2, bell1, bell2],
            refDate,
        );
        expect(bills.some((b) => b.payee === 'Virement Interac' && b.averageAmount === 1600)).toBe(true);
        expect(bills.some((b) => b.payee.includes('HYDRO'))).toBe(true);
        expect(bills.some((b) => b.payee.includes('BELL'))).toBe(true);
        expect(bills.some((b) => b.payee.includes('EPARGNE'))).toBe(false);
    });

    it('isole les canaux génériques par tranche de montant au refus et permet suggestions + recherche directe', () => {
        const refDate = new Date(2026, 10, 20, 12, 0);
        const loyerInterac = { ...tx(1, '2026-11-01', 'Virement Interac', -1600, 'Logement'), isTransfer: true };
        const petitInterac = { ...tx(2, '2026-11-05', 'Virement Interac', -40, 'Autre'), isTransfer: true };
        const bellRecent = tx(3, '2026-11-14', 'BELL INTERNET', -79.99, 'Internet');

        const dismissed = [billDismissKey({ payee: 'Virement Interac', averageAmount: 40 })];
        expect(isBillDismissed(dismissed, { payee: 'Virement Interac', averageAmount: 40 })).toBe(true);
        expect(isBillDismissed(dismissed, { payee: 'Virement Interac', averageAmount: 1600 })).toBe(false);

        const suggestions = findRecurringSuggestions([loyerInterac, petitInterac, bellRecent], [], dismissed, refDate, 10);
        expect(suggestions.some((s) => s.payee === 'BELL INTERNET')).toBe(true);

        const search1600 = searchTransactionsForRecurring([loyerInterac, petitInterac, bellRecent], '1600', refDate, 10);
        expect(search1600.some((s) => s.amount === 1600)).toBe(true);
        const searchBell = searchTransactionsForRecurring([loyerInterac, petitInterac, bellRecent], 'bell', refDate, 10);
        expect(searchBell.some((s) => s.payee === 'BELL INTERNET')).toBe(true);
    });
});
