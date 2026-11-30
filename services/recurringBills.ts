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
import { isAnnualSubscription, isDismissed, subscriptionKey } from '../utils/subscriptions';
import { categoryKey } from './import/categoryRules';
import { isGenericBankingChannelKey, merchantKey } from './transactions/merchantProfile';

const DAY_MS = 86_400_000;

export type RecurringCadence = 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'yearly';

export interface BillPaymentEntry {
    date: string;
    amount: number;
    payee: string;
}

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
    lastAmount: number;
    previousAmount: number | null;
    isOverdueThisMonth: boolean;
    recentPayments: BillPaymentEntry[];
}

export interface MonthlyBillOccurrence {
    id: string;
    billKey: string;
    payee: string;
    category: string;
    kind: 'fixe' | 'abonnement';
    cadence: RecurringCadence;
    dayOfMonth: number;
    dueDateIso: string;
    expectedAmount: number;
    paidAmount: number | null;
    paidDateIso: string | null;
    status: 'paid' | 'overdue' | 'upcoming_soon' | 'upcoming';
    daysUntilDue: number;
    amountTrendPct: number | null;
    bill: RecurringItem | DetectedRecurringBill;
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
    'pension', 'electricite', 'internet', 'cellulaire', 'mobile',
    'videotron', 'bell', 'telus', 'fizz', 'rogers', 'cogeco', 'ebox', 'oxio',
];

const GENERIC_OR_HOUSING_CATEGORIES = new Set([
    'logement',
    'autre',
    'non categorise',
    'uncategorized',
    'inconnu',
    'unknown',
    '',
]);

/**
 * Clé unique d'une charge récurrente : pour un canal générique (Interac, chèque, DPA sans
 * nom de marchand), distingue les montants différents (ex. loyer 1 600 $ vs autre 150 $).
 */
export function recurringBillKey(bill: Pick<RecurringItem, 'payee' | 'averageAmount'>): string {
    const mKey = merchantKey(bill.payee ?? '');
    if (mKey && isGenericBankingChannelKey(mKey)) {
        const band = Math.round((Number(bill.averageAmount) || 0) / 10) * 10;
        return `${mKey}|${band}`;
    }
    return subscriptionKey(bill);
}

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
    if (medianGapDays >= 23 && medianGapDays <= 38 && count >= 2) return 'monthly';
    if (medianGapDays >= 78 && medianGapDays <= 105 && count >= 2) return 'quarterly';
    if (medianGapDays >= 340 && medianGapDays <= 390 && count >= 2) return 'yearly';
    return null;
}

function intervalWindowForCadence(cadence: RecurringCadence): [number, number] {
    switch (cadence) {
        case 'weekly': return [4, 10];
        case 'biweekly': return [10, 18];
        case 'monthly': return [21, 42];
        case 'quarterly': return [70, 115];
        case 'yearly': return [330, 400];
    }
}

function areGapsRegularForCadence(gaps: readonly number[], cadence: RecurringCadence): boolean {
    if (gaps.length === 0) return false;
    const [minGap, maxGap] = intervalWindowForCadence(cadence);
    const regularCount = gaps.filter((g) => g >= minGap && g <= maxGap).length;
    return regularCount / gaps.length >= 0.6;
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

    type BillingEvent = {
        date: string;
        amount: number;
        payee: string;
        category: string;
        mKey: string;
        rawIndices: number[];
    };
    const allRaw: BillingEvent[] = [];
    const byMerchant = new Map<string, BillingEvent[]>();

    for (const t of transactions) {
        if (!Number.isFinite(t.amount) || t.amount >= 0) continue;
        if (t.isDuplicate || t.isTransfer || isTransferOrVirement(t)) continue;
        if (typeof t.date !== 'string' || t.date < startIso || t.date > monthEndIso) continue;
        if (toUtcDayMs(t.date) === null) continue;
        const category = (t.category ?? '').trim();
        if (isExcludedVariableSpend(t.payee ?? '', category)) continue;
        const key = merchantKey(t.payee ?? '');
        if (!key) continue;

        const abs = Math.abs(t.amount);
        const event: BillingEvent = {
            date: t.date,
            amount: abs,
            payee: t.payee || 'Inconnu',
            category: category || 'Autre',
            mKey: key,
            rawIndices: [allRaw.length],
        };
        allRaw.push(event);
        const list = byMerchant.get(key);
        if (list) list.push(event);
        else byMerchant.set(key, [event]);
    }

    const collapseSameDate = (rows: readonly BillingEvent[]): BillingEvent[] => {
        const byDate = new Map<string, BillingEvent>();
        for (const r of rows) {
            const existing = byDate.get(r.date);
            if (existing) {
                existing.amount += r.amount;
                existing.payee = r.payee || existing.payee;
                existing.category = r.category !== 'Autre' ? r.category : existing.category;
                existing.rawIndices = [...existing.rawIndices, ...r.rawIndices];
            } else {
                byDate.set(r.date, { ...r, rawIndices: [...r.rawIndices] });
            }
        }
        return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
    };

    const clusterEventsByAmount = (rows: readonly BillingEvent[], tolerance: number): BillingEvent[][] => {
        if (rows.length < 2) return [];
        const sorted = [...rows].sort((a, b) => a.amount - b.amount);
        const clusters: BillingEvent[][] = [];
        for (const ev of sorted) {
            const current = clusters[clusters.length - 1];
            if (current) {
                const curMed = median(current.map((e) => e.amount));
                if (curMed > 0 && Math.abs(ev.amount - curMed) / curMed <= tolerance) {
                    current.push(ev);
                    continue;
                }
            }
            clusters.push([ev]);
        }
        return clusters
            .map((c) => collapseSameDate(c))
            .filter((c) => c.length >= 2);
    };

    const inferBestCategory = (events: readonly BillingEvent[]): string => {
        const counts = new Map<string, { raw: string; count: number }>();
        for (let i = events.length - 1; i >= 0; i--) {
            const raw = (events[i].category ?? '').trim();
            const k = categoryKey(raw);
            if (!k || GENERIC_OR_HOUSING_CATEGORIES.has(k) && k !== 'logement') continue;
            const entry = counts.get(k);
            if (entry) entry.count += 1;
            else counts.set(k, { raw, count: 1 });
        }
        if (counts.size > 0) {
            return [...counts.values()].sort((a, b) => b.count - a.count)[0].raw;
        }
        return events[events.length - 1]?.category || 'Autre';
    };

    const evaluateEvents = (key: string, events: readonly BillingEvent[]): DetectedRecurringBill | null => {
        if (events.length < 2) return null;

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
        if (gaps.length === 0) return null;

        const medGap = median(gaps);
        const cadence = inferCadence(medGap, events.length);
        if (!cadence) return null;
        if (!areGapsRegularForCadence(gaps, cadence)) return null;
        if (cadence === 'monthly' && new Set(events.map((e) => e.date.slice(0, 7))).size < 2) return null;

        const params = cadenceParams(cadence);
        const lastEvent = events[events.length - 1];
        const lastUtc = toUtcDayMs(lastEvent.date);
        if (lastUtc === null) return null;

        const daysSinceLast = Math.round((refTodayUtc - lastUtc) / DAY_MS);
        if (daysSinceLast > params.maxAgeDays) return null;

        const amounts = events.map((e) => e.amount);
        const fullMed = median(amounts);
        if (!Number.isFinite(fullMed) || fullMed <= 0) return null;

        const bestCategory = inferBestCategory(events);
        const isUtilityOrFixed =
            hasAnyKeyword(bestCategory, UTILITY_OR_FIXED_KEYWORDS)
            || hasAnyKeyword(lastEvent.payee, UTILITY_OR_FIXED_KEYWORDS);
        const tolerance = isUtilityOrFixed ? 0.35 : 0.15;

        let typicalAmount = fullMed;
        let stepChangeTrendPct: number | null = null;
        let stepChanged = false;
        if (events.length >= 3) {
            const last2 = amounts.slice(-2);
            const recentMed = median(last2);
            const coherentLast2 = recentMed > 0 && Math.max(...last2.map((a) => Math.abs(a - recentMed) / recentMed)) <= 0.08;
            if (coherentLast2 && Math.abs(recentMed - fullMed) / fullMed > 0.08) {
                typicalAmount = recentMed;
                stepChanged = true;
                const priorMed = median(amounts.slice(0, -2));
                if (priorMed > 0) {
                    stepChangeTrendPct = Math.round(((recentMed - priorMed) / priorMed) * 100);
                }
            }
        }

        if (!stepChanged) {
            const spreads = amounts.map((a) => Math.abs(a - typicalAmount) / typicalAmount);
            if (median(spreads) > tolerance) return null;
        }

        const catKey = categoryKey(bestCategory);
        const explicitSubscriptionCat = catKey === 'abonnement' || catKey === 'abonnements';
        const kind: DetectedRecurringBill['kind'] = explicitSubscriptionCat
            ? 'abonnement'
            : (hasAnyKeyword(bestCategory, FIXED_KIND_KEYWORDS)
                || hasAnyKeyword(lastEvent.payee, FIXED_KIND_KEYWORDS)
                || (typicalAmount >= 500 && (isGenericBankingChannelKey(key) || GENERIC_OR_HOUSING_CATEGORIES.has(catKey))))
                ? 'fixe'
                : 'abonnement';

        const lastDay = new Date(lastUtc).getUTCDate();
        const recentPayments: BillPaymentEntry[] = [...events]
            .slice(-6)
            .reverse()
            .map((e) => ({
                date: e.date,
                amount: Math.round(e.amount * 100) / 100,
                payee: e.payee,
            }));
        const lastAmount = Math.round(lastEvent.amount * 100) / 100;
        const previousAmount = events.length >= 2
            ? Math.round(median(events.slice(0, -1).map((e) => e.amount)) * 100) / 100
            : null;

        const baseBill: DetectedRecurringBill = {
            payee: lastEvent.payee,
            averageAmount: Math.round(typicalAmount * 100) / 100,
            dayOfMonth: lastDay,
            category: bestCategory,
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
            lastAmount,
            previousAmount,
            isOverdueThisMonth: false,
            recentPayments,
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

        const nextDueUtc = nextDueDateIso ? toUtcDayMs(nextDueDateIso) : null;
        const isOverdueThisMonth = remainingCount > 0 && nextDueUtc !== null && (refTodayUtc - nextDueUtc) >= 3 * DAY_MS;

        let amountTrendPct: number | null = stepChangeTrendPct;
        if (amountTrendPct === null && events.length >= 3) {
            const prevMed = median(events.slice(0, -1).map((e) => e.amount));
            if (prevMed > 0) {
                const rel = (lastEvent.amount - prevMed) / prevMed;
                if (Math.abs(rel) >= 0.03) {
                    amountTrendPct = Math.round(rel * 100);
                }
            }
        }

        return {
            ...baseBill,
            paidThisMonth: monthPaidEvents.length > 0,
            occurrencesPaidThisMonth: monthPaidEvents.length,
            occurrencesExpectedThisMonth: expectedCount,
            remainingThisMonthAmount: Math.round(remainingCount * typicalAmount * 100) / 100,
            nextDueDateIso,
            amountTrendPct,
            isOverdueThisMonth,
        };
    };

    const detected: DetectedRecurringBill[] = [];
    const coveredRawIndices = new Set<number>();
    const markCovered = (events: readonly BillingEvent[]) => {
        for (const e of events) {
            for (const ri of e.rawIndices) coveredRawIndices.add(ri);
        }
    };

    for (const [key, rawEvents] of byMerchant.entries()) {
        if (rawEvents.length < 2) continue;

        if (isGenericBankingChannelKey(key)) {
            for (const cluster of clusterEventsByAmount(rawEvents, 0.15)) {
                const bill = evaluateEvents(key, cluster);
                if (bill) {
                    detected.push(bill);
                    markCovered(cluster);
                }
            }
            continue;
        }

        const collapsed = collapseSameDate(rawEvents);
        const direct = evaluateEvents(key, collapsed);
        if (direct) {
            detected.push(direct);
            markCovered(collapsed);
            continue;
        }

        const latest = collapsed[collapsed.length - 1];
        const fallbackTolerance =
            hasAnyKeyword(latest?.category ?? '', UTILITY_OR_FIXED_KEYWORDS)
            || hasAnyKeyword(latest?.payee ?? '', UTILITY_OR_FIXED_KEYWORDS)
                ? 0.35
                : 0.15;
        for (const cluster of clusterEventsByAmount(rawEvents, fallbackTolerance)) {
            const bill = evaluateEvents(key, cluster);
            if (bill) {
                detected.push(bill);
                markCovered(cluster);
            }
        }
    }

    // Passe 2 inter-libellés : repère une charge fixe (ex. loyer 1 600 $/mois) dont le libellé
    // change d'un import CSV à Fintable en regroupant les montants quasi-identiques (±2 %).
    const PASS2_EXPLICIT_CATS = new Set(['logement', 'assurances', 'assurance', 'abonnements', 'abonnement']);
    const remainingForPass2 = allRaw.filter(
        (e) => e.amount >= 150 && !e.rawIndices.every((ri) => coveredRawIndices.has(ri)),
    );
    for (const cluster of clusterEventsByAmount(remainingForPass2, 0.02)) {
        const distinctMonths = new Set(cluster.map((e) => e.date.slice(0, 7))).size;
        if (distinctMonths < 2) continue;

        const nonEmptyCats = new Set(cluster.map((e) => categoryKey(e.category)).filter((k) => k !== ''));
        const sameExplicitCat = nonEmptyCats.size === 1 && PASS2_EXPLICIT_CATS.has([...nonEmptyCats][0]);
        const latest = cluster[cluster.length - 1];
        const days = cluster.map((e) => Number(e.date.slice(8, 10))).filter((d) => Number.isFinite(d) && d > 0);
        const anchorDay = days[days.length - 1] ?? 1;
        const coherentDaySpread = median(days.map((d) => {
            const diff = Math.abs(d - anchorDay);
            return Math.min(diff, 31 - diff);
        }));
        const hasGenericHighChannel = latest.amount >= 200
            && cluster.some((e) => isGenericBankingChannelKey(e.mKey))
            && coherentDaySpread <= 6;
        const isHighFixedHousing = latest.amount >= 500 && coherentDaySpread <= 6;

        if (!sameExplicitCat && !hasGenericHighChannel && !isHighFixedHousing) continue;

        const bill = evaluateEvents(latest.mKey, cluster);
        if (bill) {
            detected.push(bill);
            markCovered(cluster);
        }
    }

    return detected.sort((a, b) => (b.yearlyCost / 12) - (a.yearlyCost / 12));
}

export function classifyRecurringKind(item: RecurringItem | DetectedRecurringBill): 'fixe' | 'abonnement' {
    if ('kind' in item && item.kind) return item.kind;
    const catKey = categoryKey(item.category ?? '');
    if (catKey === 'abonnement' || catKey === 'abonnements') return 'abonnement';
    return hasAnyKeyword(item.category ?? '', FIXED_KIND_KEYWORDS)
        || hasAnyKeyword(item.payee ?? '', FIXED_KIND_KEYWORDS)
        ? 'fixe'
        : 'abonnement';
}

export function inferCadenceFromItem(item: RecurringItem | DetectedRecurringBill): RecurringCadence {
    if ('cadence' in item && item.cadence) return item.cadence;
    if (isAnnualSubscription(item)) return 'yearly';
    const avg = Number(item.averageAmount);
    const yr = Number(item.yearlyCost);
    if (Number.isFinite(avg) && Number.isFinite(yr) && avg > 0) {
        const ratio = yr / avg;
        if (ratio >= 45) return 'weekly';
        if (ratio >= 22) return 'biweekly';
        if (ratio >= 3 && ratio <= 5) return 'quarterly';
    }
    return 'monthly';
}

/** Retourne les derniers paiements réels rapprochés à une charge/abonnement (plus récent en premier). */
export function findMatchingBillHistory(
    bill: RecurringItem | DetectedRecurringBill,
    transactions: readonly Transaction[],
    maxItems = 6,
): BillPaymentEntry[] {
    if ('recentPayments' in bill && Array.isArray(bill.recentPayments) && bill.recentPayments.length > 0) {
        return bill.recentPayments.slice(0, maxItems);
    }
    const targets = new Set<string>();
    const mainM = merchantKey(bill.payee ?? '');
    const mainS = subscriptionKey(bill);
    if (mainM) targets.add(mainM);
    if (mainS) targets.add(mainS);
    if (bill.sourceKey) {
        const srcM = merchantKey(bill.sourceKey);
        const srcS = bill.sourceKey.trim().toLowerCase();
        if (srcM) targets.add(srcM);
        if (srcS) targets.add(srcS);
    }
    if (targets.size === 0) return [];

    const avg = Number(bill.averageAmount);
    const isGeneric = (mainM && isGenericBankingChannelKey(mainM))
        || Boolean(bill.sourceKey && isGenericBankingChannelKey(merchantKey(bill.sourceKey)));

    return transactions
        .filter((t) => {
            if (!Number.isFinite(t.amount) || t.amount >= 0) return false;
            if (t.isDuplicate || t.isTransfer || isTransferOrVirement(t)) return false;
            const tm = merchantKey(t.payee ?? '');
            const ts = subscriptionKey({ payee: t.payee });
            if (!targets.has(tm) && !targets.has(ts)) return false;
            if (isGeneric && Number.isFinite(avg) && avg > 0) {
                return Math.abs(Math.abs(t.amount) - avg) / avg <= 0.35;
            }
            return true;
        })
        .sort((a, b) => b.date.localeCompare(a.date))
        .slice(0, maxItems)
        .map((t) => ({
            date: t.date,
            amount: Math.round(Math.abs(t.amount) * 100) / 100,
            payee: t.payee || bill.payee,
        }));
}

/**
 * Construit l'échéancier mensuel complet (payé / en retard / cette semaine / à venir)
 * pour un mois civil donné `(year, month)` à partir des factures actives et des transactions.
 */
export function buildMonthlyBillTimeline(
    bills: readonly (RecurringItem | DetectedRecurringBill)[],
    transactions: readonly Transaction[],
    year: number,
    month: number,
    refDate: Date = new Date(),
): MonthlyBillOccurrence[] {
    const monthPrefix = `${year}-${pad2(month + 1)}`;
    const todayIso = `${refDate.getFullYear()}-${pad2(refDate.getMonth() + 1)}-${pad2(refDate.getDate())}`;
    const todayUtc = toUtcDayMs(todayIso)!;
    const isCurrentMonth = year === refDate.getFullYear() && month === refDate.getMonth();
    const isPastMonth = year < refDate.getFullYear() || (year === refDate.getFullYear() && month < refDate.getMonth());

    const txInMonth = new Map<string, Array<{ date: string; amount: number }>>();
    for (const t of transactions) {
        if (!Number.isFinite(t.amount) || t.amount >= 0) continue;
        if (t.isDuplicate || t.isTransfer || isTransferOrVirement(t)) continue;
        if (typeof t.date !== 'string' || !t.date.startsWith(monthPrefix)) continue;
        const mKey = merchantKey(t.payee ?? '') || subscriptionKey({ payee: t.payee });
        if (!mKey) continue;
        const list = txInMonth.get(mKey);
        const item = { date: t.date, amount: Math.abs(t.amount) };
        if (list) list.push(item);
        else txInMonth.set(mKey, [item]);
    }
    for (const list of txInMonth.values()) {
        list.sort((a, b) => a.date.localeCompare(b.date));
    }

    const billKeyCounts = new Map<string, number>();
    for (const bill of bills) {
        const k = merchantKey(bill.payee ?? '') || subscriptionKey(bill);
        if (k) billKeyCounts.set(k, (billKeyCounts.get(k) ?? 0) + 1);
    }

    const out: MonthlyBillOccurrence[] = [];

    for (const bill of bills) {
        const days = occurrencesInCalendarMonth(bill, year, month);
        if (days.length === 0) continue;

        const keyCandidates = [
            merchantKey(bill.payee ?? '') || subscriptionKey(bill),
            bill.sourceKey ? (merchantKey(bill.sourceKey) || bill.sourceKey.trim().toLowerCase()) : '',
        ].filter(Boolean);

        const rawMatches: Array<{ date: string; amount: number }> = [];
        for (const k of new Set(keyCandidates)) {
            const list = txInMonth.get(k);
            if (list) rawMatches.push(...list);
        }

        const mKey = keyCandidates[0] ?? '';
        const avg = Number.isFinite(bill.averageAmount) ? bill.averageAmount : 0;
        const hasCollision = Boolean(mKey && (isGenericBankingChannelKey(mKey) || (billKeyCounts.get(mKey) ?? 0) > 1));
        const matches = (hasCollision && avg > 0
            ? rawMatches.filter((m) => Math.abs(m.amount - avg) / avg <= 0.35)
            : rawMatches
        ).sort((a, b) => a.date.localeCompare(b.date));

        const billKey = recurringBillKey(bill);
        const kind = classifyRecurringKind(bill);
        const cadence = inferCadenceFromItem(bill);
        const trend = 'amountTrendPct' in bill ? bill.amountTrendPct : null;

        days.forEach((day, idx) => {
            const dueDateIso = `${monthPrefix}-${pad2(day)}`;
            const dueUtc = toUtcDayMs(dueDateIso) ?? todayUtc;
            const daysUntilDue = Math.round((dueUtc - todayUtc) / DAY_MS);
            const matched = matches[idx];

            let status: MonthlyBillOccurrence['status'];
            let paidAmount: number | null = null;
            let paidDateIso: string | null = null;

            if (matched) {
                status = 'paid';
                paidAmount = Math.round(matched.amount * 100) / 100;
                paidDateIso = matched.date;
            } else if (isPastMonth) {
                status = 'overdue';
            } else if (isCurrentMonth) {
                if (daysUntilDue <= -3) status = 'overdue';
                else if (daysUntilDue <= 7) status = 'upcoming_soon';
                else status = 'upcoming';
            } else {
                status = 'upcoming';
            }

            out.push({
                id: `${billKey}:${dueDateIso}:${idx}`,
                billKey,
                payee: bill.payee,
                category: bill.category || 'Autre',
                kind,
                cadence,
                dayOfMonth: day,
                dueDateIso,
                expectedAmount: Math.round((avg > 0 ? avg : 0) * 100) / 100,
                paidAmount,
                paidDateIso,
                status,
                daysUntilDue,
                amountTrendPct: trend,
                bill,
            });
        });
    }

    return out.sort((a, b) => (a.dayOfMonth - b.dayOfMonth) || (b.expectedAmount - a.expectedAmount));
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

    const amountsByMerchantKey = new Map<string, number[]>();
    for (const t of transactions) {
        if (!Number.isFinite(t.amount) || t.amount >= 0) continue;
        if (t.isDuplicate || t.isTransfer || isTransferOrVirement(t)) continue;
        if (typeof t.date !== 'string' || !t.date.startsWith(monthPrefix)) continue;
        const k = merchantKey(t.payee ?? '') || subscriptionKey({ payee: t.payee });
        if (!k) continue;
        const list = amountsByMerchantKey.get(k);
        if (list) list.push(Math.abs(t.amount));
        else amountsByMerchantKey.set(k, [Math.abs(t.amount)]);
    }

    const billKeyCounts = new Map<string, number>();
    for (const bill of bills) {
        const k = merchantKey(bill.payee ?? '') || subscriptionKey(bill);
        if (k) billKeyCounts.set(k, (billKeyCounts.get(k) ?? 0) + 1);
    }

    let paidThisMonthTotal = 0;
    let remainingThisMonthTotal = 0;
    let fixedMonthlyTotal = 0;
    let subscriptionsMonthlyTotal = 0;

    for (const bill of bills) {
        const yearly = Number(bill.yearlyCost);
        const monthlyEq = Number.isFinite(yearly) ? yearly / 12 : 0;
        if (classifyRecurringKind(bill) === 'fixe') fixedMonthlyTotal += monthlyEq;
        else subscriptionsMonthlyTotal += monthlyEq;

        const mKey = merchantKey(bill.payee ?? '') || subscriptionKey(bill);
        const srcKey = bill.sourceKey ? (merchantKey(bill.sourceKey) || bill.sourceKey.trim().toLowerCase()) : '';
        const rawAmounts = mKey && (amountsByMerchantKey.get(mKey)?.length ?? 0) > 0
            ? amountsByMerchantKey.get(mKey)!
            : (srcKey ? (amountsByMerchantKey.get(srcKey) ?? []) : []);
        const avg = Number.isFinite(bill.averageAmount) ? bill.averageAmount : 0;
        const hasCollision = Boolean(mKey && (isGenericBankingChannelKey(mKey) || (billKeyCounts.get(mKey) ?? 0) > 1));
        const matchingAmounts = hasCollision && avg > 0
            ? rawAmounts.filter((a) => Math.abs(a - avg) / avg <= 0.35)
            : rawAmounts;
        const paidInTx = matchingAmounts.reduce((sum, a) => sum + a, 0);
        const countInTx = matchingAmounts.length;

        if ('remainingThisMonthAmount' in bill && typeof bill.remainingThisMonthAmount === 'number') {
            paidThisMonthTotal += paidInTx > 0
                ? paidInTx
                : (bill.paidThisMonth ? bill.averageAmount * bill.occurrencesPaidThisMonth : 0);
            remainingThisMonthTotal += bill.remainingThisMonthAmount;
        } else {
            const expectedDays = occurrencesInCalendarMonth(bill, refYear, refMonth);
            const expectedCount = Math.max(countInTx, expectedDays.length);
            const remainingCount = Math.max(0, expectedCount - countInTx);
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

export interface ReconcileRecurringResult {
    activeDetected: DetectedRecurringBill[];
    nextPinned: RecurringItem[];
    removedInactive: RecurringItem[];
    newlyFound: DetectedRecurringBill[];
    updatedCount: number;
}

function matchPinnedToDetected(
    item: RecurringItem,
    detected: readonly DetectedRecurringBill[],
): DetectedRecurringBill | undefined {
    const rbKey = recurringBillKey(item);
    const subK = subscriptionKey(item);
    const srcRaw = (item.sourceKey ?? '').trim().toLowerCase();
    const mKey = merchantKey(item.payee ?? '');
    const srcMKey = item.sourceKey ? merchantKey(item.sourceKey) : '';
    const isGeneric = isGenericBankingChannelKey(mKey) || (srcMKey !== '' && isGenericBankingChannelKey(srcMKey));

    return detected.find((d) => {
        if (recurringBillKey(d) === rbKey || subscriptionKey(d) === subK) return true;
        if (srcRaw && (subscriptionKey(d) === srcRaw || recurringBillKey(d) === srcRaw)) return true;
        if (!isGeneric) {
            const dm = merchantKey(d.payee ?? '');
            if (mKey && dm === mKey) return true;
            if (srcMKey && dm === srcMKey) return true;
        }
        return false;
    });
}

function toPersistedRecurringItem(b: DetectedRecurringBill): RecurringItem {
    return {
        payee: b.payee,
        averageAmount: b.averageAmount,
        dayOfMonth: b.dayOfMonth,
        category: b.category,
        lastDate: b.lastDate,
        yearlyCost: b.yearlyCost,
        kind: b.kind,
        cadence: b.cadence,
    };
}

/**
 * Identifie les charges enregistrées dans `pinnedSubs` qui n'apparaissent plus dans les
 * transactions récentes (au-delà de la fenêtre attendue pour leur cadence).
 */
export function findInactivePinnedBills(
    pinnedSubs: readonly RecurringItem[],
    transactions: readonly Transaction[],
    refDate: Date = new Date(),
): RecurringItem[] {
    if (pinnedSubs.length === 0 || transactions.length === 0) return [];
    const refUtc = Date.UTC(refDate.getFullYear(), refDate.getMonth(), refDate.getDate());
    const activeDetected = detectRecurringBills(transactions, refDate);
    const inactive: RecurringItem[] = [];

    for (const item of pinnedSubs) {
        if (matchPinnedToDetected(item, activeDetected)) continue;

        const cadence = inferCadenceFromItem(item);
        const maxAge = cadenceParams(cadence).maxAgeDays;
        const latest = findMatchingBillHistory(item, transactions, 1)[0];
        if (latest) {
            const txUtc = toUtcDayMs(latest.date);
            if (txUtc !== null && Math.round((refUtc - txUtc) / DAY_MS) <= maxAge) {
                continue;
            }
        }

        if (item.manual) {
            const lastUtc = toUtcDayMs(item.lastDate ?? '');
            if (lastUtc !== null && Math.round((refUtc - lastUtc) / DAY_MS) <= 35) {
                continue;
            }
        }

        inactive.push(item);
    }

    return inactive;
}

/**
 * Réconcilie la liste enregistrée (`pinnedSubs`) avec les vraies transactions :
 *   - supprime les charges devenues inactives ;
 *   - actualise les montants/dates réels des charges actives ;
 *   - ajoute les nouvelles charges fixes et abonnements détectés (hors écartés).
 */
export function reconcileRecurringBills(
    transactions: readonly Transaction[],
    pinnedSubs: readonly RecurringItem[],
    dismissedSubs: readonly string[] = [],
    refDate: Date = new Date(),
): ReconcileRecurringResult {
    const activeDetected = detectRecurringBills(transactions, refDate);
    const inactive = findInactivePinnedBills(pinnedSubs, transactions, refDate);
    const inactiveSet = new Set(inactive.map((i) => recurringBillKey(i) || subscriptionKey(i)));

    const kept: RecurringItem[] = [];
    let updatedCount = 0;

    for (const item of pinnedSubs) {
        const k = recurringBillKey(item) || subscriptionKey(item);
        if (inactiveSet.has(k)) continue;

        const match = matchPinnedToDetected(item, activeDetected);
        if (!match) {
            kept.push(item);
            continue;
        }

        const nextCadence = match.cadence;
        const changed =
            Math.abs((item.averageAmount ?? 0) - match.averageAmount) >= 0.01
            || item.dayOfMonth !== match.dayOfMonth
            || item.cadence !== nextCadence
            || Math.abs((item.yearlyCost ?? 0) - match.yearlyCost) >= 0.01;

        if (changed) updatedCount++;
        kept.push({
            ...item,
            averageAmount: match.averageAmount,
            dayOfMonth: match.dayOfMonth,
            lastDate: match.lastDate,
            yearlyCost: match.yearlyCost,
            cadence: nextCadence,
            kind: item.kind ?? match.kind,
        });
    }

    const newlyFound: DetectedRecurringBill[] = [];
    for (const bill of activeDetected) {
        const billRbKey = recurringBillKey(bill);
        const billSubKey = subscriptionKey(bill);
        if (isDismissed(dismissedSubs, bill) || dismissedSubs.includes(billRbKey)) continue;
        if (matchPinnedToDetected(bill, kept as DetectedRecurringBill[])
            || kept.some((p) => {
                const prb = recurringBillKey(p);
                const psub = subscriptionKey(p);
                const psrc = (p.sourceKey ?? '').trim().toLowerCase();
                return prb === billRbKey || psub === billSubKey || (psrc !== '' && (psrc === billSubKey || psrc === billRbKey));
            })) {
            continue;
        }
        newlyFound.push(bill);
        kept.push(toPersistedRecurringItem(bill));
    }

    return {
        activeDetected,
        nextPinned: kept,
        removedInactive: inactive,
        newlyFound,
        updatedCount,
    };
}
