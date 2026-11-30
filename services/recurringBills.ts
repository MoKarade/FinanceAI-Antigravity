// services/recurringBills.ts
//
// Moteur pur et unifié de détection des charges fixes et abonnements récurrents :
//   - Analyse 13 mois d'historique de dépenses (hors transferts et doublons).
//   - Reconnaît 5 cadences : hebdomadaire, aux 2 semaines, mensuelle, trimestrielle, annuelle.
//   - Utilise une tolérance relative sur le montant (15 % standard, 35 % services publics/fixes).
//   - Écarte les abonnements inactifs/annulés au-delà de leur fenêtre d'activité.
//   - Suit l'état exact du mois en cours : payé vs à venir, prochaine échéance et coût mensuel équivalent.

import type { RecurringItem, Transaction } from '../types';
import { isTransferOrVirement } from '../utils/spendRules';
import { isAnnualSubscription, subscriptionKey } from '../utils/subscriptions';
import { categoryKey } from './import/categoryRules';
import { merchantKey } from './transactions/merchantProfile';

const DAY_MS = 86_400_000;

export type RecurringCadence = 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'yearly';

export interface DetectedRecurringBill extends RecurringItem {
    kind: 'fixe' | 'abonnement';
    cadence: RecurringCadence;
    occurrencesCount: number;
    paidThisMonth: boolean;
    occurrencesPaidThisMonth: number;
    occurrencesExpectedThisMonth: number;
    remainingThisMonthAmount: number;
    nextDueDateIso: string | null;
    amountTrendPct: number | null;
}

export interface RecurringBillMonthSummary {
    paidThisMonthTotal: number;
    remainingThisMonthTotal: number;
    fixedMonthlyTotal: number;
    subscriptionsMonthlyTotal: number;
}

const EXCLUDED_VARIABLE_CATEGORIES = new Set([
    'epicerie',
    'restaurants',
    'restaurant',
    'voyages',
    'magasinage',
    'transfert',
    'virement',
    'virements',
    'salaire',
    'revenus divers',
    'remboursement',
]);

const VARIABLE_PAYEE_KEYWORDS = [
    'iga', 'metro', 'provigo', 'super c', 'maxi', 'walmart', 'wal-mart', 'costco',
    'dollarama', 'mcdonald', 'tim horton', 'starbucks', 'uber', 'taxi', 'resto',
    'saq', 'petro', 'shell', 'esso', 'ultramar', 'sonic', 'essence',
    'pharmaprix', 'jean coutu', 'uniprix', 'familiprix', 'home depot', 'canadian tire',
    'couche-tard', 'couchetard',
];

const UTILITY_OR_FIXED_KEYWORDS = [
    'logement', 'assurance', 'assurances', 'hydro', 'energir', 'loyer', 'hypotheque',
    'mortgage', 'frais bancaires', 'videotron', 'bell', 'fizz', 'telus', 'rogers',
    'cogeco', 'ebox', 'oxio', 'taxe', 'taxes', 'garderie', 'pret',
];

const FIXED_KIND_KEYWORDS = [
    'logement', 'assurance', 'assurances', 'frais bancaires', 'hydro', 'energir',
    'loyer', 'hypotheque', 'mortgage', 'pret', 'auto', 'garderie', 'taxe', 'taxes',
    'pension', 'electricite',
];

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

function toUtcDayMs(iso: string): number | null {
    const parts = iso.split('-').map(Number);
    if (parts.length !== 3) return null;
    const [y, m, d] = parts;
    if (!y || !m || !d) return null;
    const ms = Date.UTC(y, m - 1, d);
    return Number.isFinite(ms) ? ms : null;
}

function median(values: readonly number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function isAmazonSubscription(payeeUpper: string): boolean {
    return /AMAZON PRIME|PRIME VIDEO/.test(payeeUpper);
}

function isExcludedVariableSpend(payee: string, category: string): boolean {
    const catKey = categoryKey(category);
    const payeeUpper = (payee ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toUpperCase();
    if (isAmazonSubscription(payeeUpper)) return false;
    if (catKey && EXCLUDED_VARIABLE_CATEGORIES.has(catKey)) return true;
    const payeeLower = (payee ?? '').toLowerCase();
    if (/\bamazon\b|\bamzn\b/.test(payeeLower)) return true;
    return VARIABLE_PAYEE_KEYWORDS.some((kw) => payeeLower.includes(kw));
}

function hasAnyKeyword(text: string, keywords: readonly string[]): boolean {
    const norm = categoryKey(text);
    if (!norm) return false;
    return keywords.some((kw) => norm.includes(kw));
}

function cadenceParams(cadence: RecurringCadence): { yearlyMultiplier: number; maxAgeDays: number } {
    switch (cadence) {
        case 'weekly': return { yearlyMultiplier: 52, maxAgeDays: 28 };
        case 'biweekly': return { yearlyMultiplier: 26, maxAgeDays: 45 };
        case 'monthly': return { yearlyMultiplier: 12, maxAgeDays: 65 };
        case 'quarterly': return { yearlyMultiplier: 4, maxAgeDays: 135 };
        case 'yearly': return { yearlyMultiplier: 1, maxAgeDays: 410 };
    }
}

function inferCadence(medianGapDays: number, count: number): RecurringCadence | null {
    if (medianGapDays >= 5 && medianGapDays <= 9 && count >= 3) return 'weekly';
    if (medianGapDays >= 11 && medianGapDays <= 16 && count >= 3) return 'biweekly';
    if (medianGapDays >= 24 && medianGapDays <= 37 && count >= 2) return 'monthly';
    if (medianGapDays >= 78 && medianGapDays <= 105 && count >= 2) return 'quarterly';
    if (medianGapDays >= 340 && medianGapDays <= 390 && count >= 2) return 'yearly';
    return null;
}

function steppedDaysInMonth(anchorIso: string, stepDays: number, year: number, month: number): number[] {
    const anchorUtc = toUtcDayMs(anchorIso);
    if (anchorUtc === null) return [];
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const startUtc = Date.UTC(year, month, 1);
    const endUtc = Date.UTC(year, month, daysInMonth);
    const stepMs = stepDays * DAY_MS;

    let cursor = anchorUtc;
    while (cursor - stepMs >= startUtc) cursor -= stepMs;
    while (cursor < startUtc) cursor += stepMs;

    const days: number[] = [];
    while (cursor <= endUtc) {
        days.push(new Date(cursor).getUTCDate());
        cursor += stepMs;
    }
    return days;
}

/**
 * Retourne les jours du mois civil (`1..31`) où cette facture récurrente tombe selon sa cadence.
 */
export function occurrencesInCalendarMonth(
    bill: RecurringItem | DetectedRecurringBill,
    year: number,
    month: number,
): number[] {
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const clampDay = Math.max(1, Math.min(daysInMonth, Number(bill.dayOfMonth) || 1));

    if ('cadence' in bill && bill.cadence) {
        if (bill.cadence === 'weekly') return steppedDaysInMonth(bill.lastDate, 7, year, month);
        if (bill.cadence === 'biweekly') return steppedDaysInMonth(bill.lastDate, 14, year, month);
        if (bill.cadence === 'quarterly') {
            const lastMs = toUtcDayMs(bill.lastDate);
            if (lastMs === null) return [];
            const d = new Date(lastMs);
            const diffMonths = (year - d.getUTCFullYear()) * 12 + (month - d.getUTCMonth());
            return ((diffMonths % 3) + 3) % 3 === 0 ? [clampDay] : [];
        }
        if (bill.cadence === 'yearly') {
            const lastMs = toUtcDayMs(bill.lastDate);
            if (lastMs === null) return [];
            return new Date(lastMs).getUTCMonth() === month ? [clampDay] : [];
        }
        return [clampDay];
    }

    if (isAnnualSubscription(bill)) {
        const lastMs = toUtcDayMs(bill.lastDate);
        if (lastMs === null) return [];
        return new Date(lastMs).getUTCMonth() === month ? [clampDay] : [];
    }
    return [clampDay];
}

/**
 * Détecte les charges fixes et abonnements récurrents depuis les transactions réelles.
 */
export function detectRecurringBills(
    transactions: readonly Transaction[],
    refDate: Date = new Date(),
): DetectedRecurringBill[] {
    const refYear = refDate.getFullYear();
    const refMonth = refDate.getMonth();
    const refDay = refDate.getDate();
    const daysInMonth = new Date(refYear, refMonth + 1, 0).getDate();
    const monthPrefix = `${refYear}-${pad2(refMonth + 1)}`;
    const todayIso = `${monthPrefix}-${pad2(Math.min(daysInMonth, refDay))}`;
    const monthEndIso = `${monthPrefix}-${pad2(daysInMonth)}`;
    const startDate = new Date(refYear, refMonth - 13, 1);
    const startIso = `${startDate.getFullYear()}-${pad2(startDate.getMonth() + 1)}-01`;
    const refTodayUtc = toUtcDayMs(todayIso)!;

    type BillingEvent = { date: string; amount: number; payee: string; category: string };
    const byMerchant = new Map<string, Map<string, BillingEvent>>();

    for (const t of transactions) {
        if (!Number.isFinite(t.amount) || t.amount >= 0) continue;
        if (t.isDuplicate || t.isTransfer || isTransferOrVirement(t)) continue;
        if (typeof t.date !== 'string' || t.date < startIso || t.date > monthEndIso) continue;
        if (toUtcDayMs(t.date) === null) continue;
        const category = (t.category ?? '').trim();
        if (isExcludedVariableSpend(t.payee ?? '', category)) continue;
        const key = merchantKey(t.payee ?? '');
        if (!key) continue;

        let byDate = byMerchant.get(key);
        if (!byDate) {
            byDate = new Map();
            byMerchant.set(key, byDate);
        }
        const abs = Math.abs(t.amount);
        const existing = byDate.get(t.date);
        if (existing) {
            existing.amount += abs;
            existing.payee = t.payee || existing.payee;
            existing.category = category || existing.category;
        } else {
            byDate.set(t.date, {
                date: t.date,
                amount: abs,
                payee: t.payee || 'Inconnu',
                category: category || 'Autre',
            });
        }
    }

    const detected: DetectedRecurringBill[] = [];

    for (const dateMap of byMerchant.values()) {
        const events = [...dateMap.values()].sort((a, b) => a.date.localeCompare(b.date));
        if (events.length < 2) continue;

        const recent = events.slice(-10);
        const gaps: number[] = [];
        for (let i = 1; i < recent.length; i++) {
            const a = toUtcDayMs(recent[i - 1].date);
            const b = toUtcDayMs(recent[i].date);
            if (a !== null && b !== null) {
                const gap = Math.round((b - a) / DAY_MS);
                if (gap > 0) gaps.push(gap);
            }
        }
        if (gaps.length === 0) continue;

        const medGap = median(gaps);
        const cadence = inferCadence(medGap, events.length);
        if (!cadence) continue;

        const params = cadenceParams(cadence);
        const lastEvent = events[events.length - 1];
        const lastUtc = toUtcDayMs(lastEvent.date);
        if (lastUtc === null) continue;

        const daysSinceLast = Math.round((refTodayUtc - lastUtc) / DAY_MS);
        if (daysSinceLast > params.maxAgeDays) continue;

        const amounts = events.map((e) => e.amount);
        const typicalAmount = median(amounts);
        if (!Number.isFinite(typicalAmount) || typicalAmount <= 0) continue;

        const isUtilityOrFixed =
            hasAnyKeyword(lastEvent.category, UTILITY_OR_FIXED_KEYWORDS)
            || hasAnyKeyword(lastEvent.payee, UTILITY_OR_FIXED_KEYWORDS);
        const tolerance = isUtilityOrFixed ? 0.35 : 0.15;
        const spreads = amounts.map((a) => Math.abs(a - typicalAmount) / typicalAmount);
        if (median(spreads) > tolerance) continue;

        const kind: DetectedRecurringBill['kind'] =
            hasAnyKeyword(lastEvent.category, FIXED_KIND_KEYWORDS)
            || hasAnyKeyword(lastEvent.payee, FIXED_KIND_KEYWORDS)
                ? 'fixe'
                : 'abonnement';

        const lastDay = new Date(lastUtc).getUTCDate();
        const baseBill: DetectedRecurringBill = {
            payee: lastEvent.payee,
            averageAmount: Math.round(typicalAmount * 100) / 100,
            dayOfMonth: lastDay,
            category: lastEvent.category,
            lastDate: lastEvent.date,
            yearlyCost: Math.round(typicalAmount * params.yearlyMultiplier * 100) / 100,
            kind,
            cadence,
            occurrencesCount: events.length,
            paidThisMonth: false,
            occurrencesPaidThisMonth: 0,
            occurrencesExpectedThisMonth: 0,
            remainingThisMonthAmount: 0,
            nextDueDateIso: null,
            amountTrendPct: null,
        };

        const monthPaidEvents = events.filter((e) => e.date.startsWith(monthPrefix));
        const expectedDays = occurrencesInCalendarMonth(baseBill, refYear, refMonth);
        const expectedCount = Math.max(monthPaidEvents.length, expectedDays.length);
        const remainingCount = Math.max(0, expectedCount - monthPaidEvents.length);

        let nextDueDateIso: string | null = null;
        if (remainingCount > 0 && expectedDays.length > 0) {
            const paidDaysSet = new Set(monthPaidEvents.map((e) => Number(e.date.slice(8, 10))));
            const candidateDates = expectedDays
                .filter((d) => !paidDaysSet.has(d))
                .map((d) => `${monthPrefix}-${pad2(d)}`)
                .sort();
            nextDueDateIso = candidateDates.find((d) => d >= todayIso) ?? candidateDates[0] ?? null;
        }

        let amountTrendPct: number | null = null;
        if (events.length >= 3) {
            const prevMed = median(events.slice(0, -1).map((e) => e.amount));
            if (prevMed > 0) {
                const rel = (lastEvent.amount - prevMed) / prevMed;
                if (Math.abs(rel) >= 0.03) {
                    amountTrendPct = Math.round(rel * 100);
                }
            }
        }

        detected.push({
            ...baseBill,
            paidThisMonth: monthPaidEvents.length > 0,
            occurrencesPaidThisMonth: monthPaidEvents.length,
            occurrencesExpectedThisMonth: expectedCount,
            remainingThisMonthAmount: Math.round(remainingCount * typicalAmount * 100) / 100,
            nextDueDateIso,
            amountTrendPct,
        });
    }

    return detected.sort((a, b) => (b.yearlyCost / 12) - (a.yearlyCost / 12));
}

function classifyKindFromItem(item: RecurringItem | DetectedRecurringBill): 'fixe' | 'abonnement' {
    if ('kind' in item && item.kind) return item.kind;
    return hasAnyKeyword(item.category ?? '', FIXED_KIND_KEYWORDS)
        || hasAnyKeyword(item.payee ?? '', FIXED_KIND_KEYWORDS)
        ? 'fixe'
        : 'abonnement';
}

/**
 * Résume ce qui est déjà payé ce mois-ci et ce qu'il reste à passer sur la liste active
 * (épinglés + détectés non écartés).
 */
export function computeRecurringBillMonthSummary(
    bills: readonly (RecurringItem | DetectedRecurringBill)[],
    transactions: readonly Transaction[],
    refDate: Date = new Date(),
): RecurringBillMonthSummary {
    const refYear = refDate.getFullYear();
    const refMonth = refDate.getMonth();
    const monthPrefix = `${refYear}-${pad2(refMonth + 1)}`;

    const paidByMerchantKey = new Map<string, number>();
    const countByMerchantKey = new Map<string, number>();
    for (const t of transactions) {
        if (!Number.isFinite(t.amount) || t.amount >= 0) continue;
        if (t.isDuplicate || t.isTransfer || isTransferOrVirement(t)) continue;
        if (typeof t.date !== 'string' || !t.date.startsWith(monthPrefix)) continue;
        const k = merchantKey(t.payee ?? '') || subscriptionKey({ payee: t.payee });
        if (!k) continue;
        paidByMerchantKey.set(k, (paidByMerchantKey.get(k) ?? 0) + Math.abs(t.amount));
        countByMerchantKey.set(k, (countByMerchantKey.get(k) ?? 0) + 1);
    }

    let paidThisMonthTotal = 0;
    let remainingThisMonthTotal = 0;
    let fixedMonthlyTotal = 0;
    let subscriptionsMonthlyTotal = 0;

    for (const bill of bills) {
        const yearly = Number(bill.yearlyCost);
        const monthlyEq = Number.isFinite(yearly) ? yearly / 12 : 0;
        if (classifyKindFromItem(bill) === 'fixe') fixedMonthlyTotal += monthlyEq;
        else subscriptionsMonthlyTotal += monthlyEq;

        const mKey = merchantKey(bill.payee ?? '') || subscriptionKey(bill);
        const paidInTx = mKey ? (paidByMerchantKey.get(mKey) ?? 0) : 0;
        const countInTx = mKey ? (countByMerchantKey.get(mKey) ?? 0) : 0;

        if ('remainingThisMonthAmount' in bill && typeof bill.remainingThisMonthAmount === 'number') {
            paidThisMonthTotal += paidInTx > 0
                ? paidInTx
                : (bill.paidThisMonth ? bill.averageAmount * bill.occurrencesPaidThisMonth : 0);
            remainingThisMonthTotal += bill.remainingThisMonthAmount;
        } else {
            const expectedDays = occurrencesInCalendarMonth(bill, refYear, refMonth);
            const expectedCount = Math.max(countInTx, expectedDays.length);
            const remainingCount = Math.max(0, expectedCount - countInTx);
            const avg = Number.isFinite(bill.averageAmount) ? bill.averageAmount : 0;
            paidThisMonthTotal += paidInTx > 0 ? paidInTx : 0;
            remainingThisMonthTotal += remainingCount * avg;
        }
    }

    return {
        paidThisMonthTotal: Math.round(paidThisMonthTotal),
        remainingThisMonthTotal: Math.round(remainingThisMonthTotal),
        fixedMonthlyTotal: Math.round(fixedMonthlyTotal),
        subscriptionsMonthlyTotal: Math.round(subscriptionsMonthlyTotal),
    };
}
