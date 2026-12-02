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
import { isInternalTransferLabel } from '../utils/transactionParser';
import { computeYearlyCost, isAnnualSubscription, subscriptionKey } from '../utils/subscriptions';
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

export interface RecurringSuggestion {
    id: string;
    payee: string;
    amount: number;
    date: string;
    dayOfMonth: number;
    category: string;
    kind: 'fixe' | 'abonnement';
    cadence: RecurringCadence;
    yearlyCost: number;
    occurrencesCount: number;
    reason: string;
}

const KNOWN_RECURRING_RX = /AMAZON PRIME|PRIME VIDEO|AUDIBLE|KINDLE|\bAWS\b|UBER\s*(?:ONE|PASS)|DASHPASS|INSTACART|COSTCO\s*MEMBER|HELLOFRESH|GOODFOOD|OPUS|\bSTM\b|NETFLIX|SPOTIFY|DISNEY|CRAVE|TOU\.?TV|APPLE\.?COM|ICLOUD|GOOGLE\s*(?:ONE|STORAGE|PLAY)|OPENAI|CHATGPT|CLAUDE|ANTHROPIC|GITHUB|MICROSOFT|ADOBE|CANVA|DROPBOX|1PASSWORD|NORDVPN|PLAYSTATION|XBOX|NINTENDO|PATREON|SUBSTACK|ECONOFITNESS|NAUTILUS|ANYTIME\s*FITNESS|YMCA|\bCAA\b|HYDRO|ENERGIR|BELL|VIDEOTRON|FIZZ|TELUS|ROGERS|COGECO|EBOX|OXIO|INTACT|BENEVA|BELAIR|SONNET|DESJARDINS\s*ASSUR|LA\s*CAPITALE|AVIVA|MANUVIE|SUN\s*LIFE|LOYER|HYPOTHEQUE|MORTGAGE/;

const KNOWN_EXTERNAL_TRANSFER_BILL_RX = /interac|e-?transfer|\bemt\b|loyer|bail|rent|hypotheque|mortgage|assurance|hydro|energir|videotron|bell|fizz|telus|rogers|pret/;
const EXTERNAL_TRANSFER_BILL_CATS = new Set(['logement', 'assurances', 'assurance', 'abonnements', 'abonnement', 'internet', 'transport', 'garderie', 'energie']);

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

/** Clé d'écartement sûre : évite qu'écarter un petit Interac masque aussi le loyer Interac. */
export function billDismissKey(item: Pick<RecurringItem, 'payee' | 'averageAmount'>): string {
    const mKey = merchantKey(item.payee ?? '');
    if (mKey && isGenericBankingChannelKey(mKey)) {
        return recurringBillKey(item).toLowerCase();
    }
    return subscriptionKey(item);
}

export function isBillDismissed(
    dismissedKeys: readonly string[],
    item: Pick<RecurringItem, 'payee' | 'averageAmount' | 'sourceKey'>,
): boolean {
    if (dismissedKeys.length === 0) return false;
    const dk = billDismissKey(item);
    const sk = subscriptionKey(item);
    const src = (item.sourceKey ?? '').trim().toLowerCase();
    const set = new Set(dismissedKeys);
    if (dk && set.has(dk)) return true;
    const mKey = merchantKey(item.payee ?? '');
    if (!isGenericBankingChannelKey(mKey) && sk && set.has(sk)) return true;
    if (src && set.has(src)) return true;
    return false;
}

export function normalizeIsoDate(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const s = raw.trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    return toUtcDayMs(s) !== null ? s : null;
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

function isRealExpenseForBills(t: Transaction): boolean {
    if (t.isDuplicate || !Number.isFinite(t.amount) || t.amount >= 0) return false;
    if (!t.isTransfer && !isTransferOrVirement(t)) return true;
    const payeeNorm = (t.payee ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
    if (isInternalTransferLabel(payeeNorm)) return false;
    const catKey = categoryKey(t.category ?? '');
    return KNOWN_EXTERNAL_TRANSFER_BILL_RX.test(payeeNorm) || EXTERNAL_TRANSFER_BILL_CATS.has(catKey);
}

function isExcludedVariableSpend(payee: string, category: string): boolean {
    const catKey = categoryKey(category);
    const payeeUpper = (payee ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toUpperCase();
    if (KNOWN_RECURRING_RX.test(payeeUpper)) return false;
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
    let latestTxUtc: number | null = null;

    for (const t of transactions) {
        if (!isRealExpenseForBills(t)) continue;
        const iso = normalizeIsoDate(t.date);
        if (!iso || iso < startIso || iso > monthEndIso) continue;
        const txUtc = toUtcDayMs(iso);
        if (txUtc === null) continue;
        if (latestTxUtc === null || txUtc > latestTxUtc) latestTxUtc = txUtc;
        const category = (t.category ?? '').trim();
        if (isExcludedVariableSpend(t.payee ?? '', category)) continue;
        const key = merchantKey(t.payee ?? '');
        if (!key) continue;

        const abs = Math.abs(t.amount);
        const event: BillingEvent = {
            date: iso,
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

    const effectiveRefUtc = latestTxUtc !== null && (refTodayUtc - latestTxUtc) > 14 * DAY_MS
        ? Math.min(refTodayUtc, latestTxUtc + 7 * DAY_MS)
        : refTodayUtc;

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
        const amounts = events.map((e) => e.amount);
        const fullMed = median(amounts);
        if (!Number.isFinite(fullMed) || fullMed <= 0) return null;

        const bestCategory = inferBestCategory(events);
        const lastEvent = events[events.length - 1];
        const isUtilityOrFixed =
            hasAnyKeyword(bestCategory, UTILITY_OR_FIXED_KEYWORDS)
            || hasAnyKeyword(lastEvent.payee, UTILITY_OR_FIXED_KEYWORDS);
        const tolerance = isUtilityOrFixed ? 0.35 : 0.15;

        let cadence = inferCadence(medGap, events.length);
        if (cadence) {
            if (!areGapsRegularForCadence(gaps, cadence)) cadence = null;
            if (cadence === 'monthly' && new Set(events.map((e) => e.date.slice(0, 7))).size < 2) cadence = null;
        }
        if (!cadence && events.length === 2) {
            const g0 = gaps[0];
            const diff2 = Math.abs(amounts[1] - amounts[0]) / fullMed;
            const d0 = new Date(toUtcDayMs(events[0].date)!);
            const d1 = new Date(toUtcDayMs(events[1].date)!);
            const diffMonths = (d1.getUTCFullYear() - d0.getUTCFullYear()) * 12 + (d1.getUTCMonth() - d0.getUTCMonth());
            if (diffMonths === 1 && g0 >= 15 && g0 <= 48 && diff2 <= (isUtilityOrFixed ? 0.35 : 0.12)) {
                cadence = 'monthly';
            } else if (g0 >= 12 && g0 <= 16 && diff2 <= 0.03 && fullMed >= 15) {
                cadence = 'biweekly';
            } else if (g0 >= 6 && g0 <= 8 && diff2 <= 0.03 && fullMed >= 15) {
                cadence = 'weekly';
            }
        }
        if (!cadence) return null;

        const params = cadenceParams(cadence);
        const lastUtc = toUtcDayMs(lastEvent.date);
        if (lastUtc === null) return null;

        const daysSinceLast = Math.round((effectiveRefUtc - lastUtc) / DAY_MS);
        if (daysSinceLast > params.maxAgeDays) return null;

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

    const uniqueDetected: DetectedRecurringBill[] = [];
    const seenBillKeys = new Set<string>();
    for (const bill of detected) {
        const dk = billDismissKey(bill);
        if (dk && seenBillKeys.has(dk)) continue;
        if (dk) seenBillKeys.add(dk);
        uniqueDetected.push(bill);
    }

    return uniqueDetected.sort((a, b) => (b.yearlyCost / 12) - (a.yearlyCost / 12));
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
            if (!isSelectableTransactionExpense(t, true)) return false;
            const iso = normalizeIsoDate(t.date);
            if (!iso) return false;
            const tm = merchantKey(t.payee ?? '');
            const ts = subscriptionKey({ payee: t.payee });
            if (!targets.has(tm) && !targets.has(ts)) return false;
            if (isGeneric && Number.isFinite(avg) && avg > 0) {
                return Math.abs(Math.abs(t.amount) - avg) / avg <= 0.35;
            }
            return true;
        })
        .sort((a, b) => (normalizeIsoDate(b.date) ?? '').localeCompare(normalizeIsoDate(a.date) ?? ''))
        .slice(0, maxItems)
        .map((t) => ({
            date: normalizeIsoDate(t.date) ?? t.date,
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
        if (!isSelectableTransactionExpense(t, true)) continue;
        const iso = normalizeIsoDate(t.date);
        if (!iso || !iso.startsWith(monthPrefix)) continue;
        const mKey = merchantKey(t.payee ?? '') || subscriptionKey({ payee: t.payee });
        if (!mKey) continue;
        const list = txInMonth.get(mKey);
        const item = { date: iso, amount: Math.abs(t.amount) };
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
        if (!isSelectableTransactionExpense(t, true)) continue;
        const iso = normalizeIsoDate(t.date);
        if (!iso || !iso.startsWith(monthPrefix)) continue;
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
    let latestTxUtc: number | null = null;
    for (const t of transactions) {
        if (!isRealExpenseForBills(t)) continue;
        const iso = normalizeIsoDate(t.date);
        if (!iso) continue;
        const utc = toUtcDayMs(iso);
        if (utc !== null && utc <= refUtc && (latestTxUtc === null || utc > latestTxUtc)) {
            latestTxUtc = utc;
        }
    }
    const effectiveRefUtc = latestTxUtc !== null && (refUtc - latestTxUtc) > 14 * DAY_MS
        ? Math.min(refUtc, latestTxUtc + 7 * DAY_MS)
        : refUtc;

    const activeDetected = detectRecurringBills(transactions, refDate);
    const inactive: RecurringItem[] = [];

    for (const item of pinnedSubs) {
        if (matchPinnedToDetected(item, activeDetected)) continue;

        const cadence = inferCadenceFromItem(item);
        const maxAge = cadenceParams(cadence).maxAgeDays;
        const latest = findMatchingBillHistory(item, transactions, 1)[0];
        if (latest) {
            const txUtc = toUtcDayMs(normalizeIsoDate(latest.date) ?? latest.date);
            if (txUtc !== null && Math.round((effectiveRefUtc - txUtc) / DAY_MS) <= maxAge) {
                continue;
            }
        }

        if (item.manual) {
            const lastUtc = toUtcDayMs(normalizeIsoDate(item.lastDate ?? '') ?? '');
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
        if (isBillDismissed(dismissedSubs, bill)) continue;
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

const SUGGESTION_CATEGORY_SET = new Set([
    'logement',
    'assurances',
    'assurance',
    'abonnements',
    'abonnement',
    'internet',
    'telecom',
    'energie',
    'garderie',
    'frais bancaires',
]);

function matchesActiveBill(
    candidate: Pick<RecurringItem, 'payee' | 'averageAmount'>,
    activeBills: readonly RecurringItem[],
): boolean {
    const dk = billDismissKey(candidate);
    const sk = subscriptionKey(candidate);
    const mKey = merchantKey(candidate.payee ?? '');
    const isGen = isGenericBankingChannelKey(mKey);
    return activeBills.some((b) => {
        if (billDismissKey(b) === dk) return true;
        if (!isGen && sk && (subscriptionKey(b) === sk || merchantKey(b.payee ?? '') === mKey)) return true;
        const src = (b.sourceKey ?? '').trim().toLowerCase();
        if (src && (src === sk || src === dk || (!isGen && merchantKey(src) === mKey))) return true;
        return false;
    });
}

function buildSuggestionFromGroup(
    rows: readonly { iso: string; amount: number; payee: string; category: string }[],
    reason: string,
): RecurringSuggestion {
    const sorted = [...rows].sort((a, b) => a.iso.localeCompare(b.iso));
    const latest = sorted[sorted.length - 1];
    const amounts = sorted.map((r) => r.amount);
    const typAmount = Math.round(median(amounts) * 100) / 100;
    const utc = toUtcDayMs(latest.iso)!;
    const dayOfMonth = new Date(utc).getUTCDate();
    const catKey = categoryKey(latest.category);
    const payeeUpper = latest.payee.normalize('NFD').replace(/\p{Diacritic}/gu, '').toUpperCase();
    const kind = classifyRecurringKind({
        payee: latest.payee,
        category: latest.category,
        averageAmount: typAmount,
        dayOfMonth,
        lastDate: latest.iso,
        yearlyCost: typAmount * 12,
    });
    const looksAnnual = /CAA|AMAZON PRIME|PRIME VIDEO|ASSURANCE/i.test(payeeUpper) && rows.length === 1 && typAmount >= 60;
    const cadence: RecurringCadence = looksAnnual && catKey !== 'logement' ? 'yearly' : 'monthly';
    const yearlyCost = computeYearlyCost(typAmount, cadence);
    const id = billDismissKey({ payee: latest.payee, averageAmount: typAmount }) || `${latest.payee.toLowerCase()}|${latest.iso}`;

    return {
        id,
        payee: latest.payee,
        amount: typAmount,
        date: latest.iso,
        dayOfMonth,
        category: latest.category || (kind === 'fixe' ? 'Logement' : 'Abonnements'),
        kind,
        cadence,
        yearlyCost,
        occurrencesCount: sorted.length,
        reason,
    };
}

/**
 * Repère des charges probables récentes (même avec 1 seul paiement : nouvel abo, loyer
 * sur un relevé récent, service connu ou catégorie fixe) non encore suivies ni écartées.
 */
export function findRecurringSuggestions(
    transactions: readonly Transaction[],
    activeBills: readonly RecurringItem[],
    dismissedKeys: readonly string[] = [],
    refDate: Date = new Date(),
    limit = 10,
): RecurringSuggestion[] {
    if (transactions.length === 0) return [];
    const refUtc = Date.UTC(refDate.getFullYear(), refDate.getMonth(), refDate.getDate());

    const groups = new Map<string, Array<{ iso: string; amount: number; payee: string; category: string }>>();
    for (const t of transactions) {
        if (!isRealExpenseForBills(t)) continue;
        const iso = normalizeIsoDate(t.date);
        if (!iso) continue;
        const txUtc = toUtcDayMs(iso);
        if (txUtc === null) continue;
        const ageDays = Math.round((refUtc - txUtc) / DAY_MS);
        if (ageDays < -7 || ageDays > 370) continue;

        const category = (t.category ?? '').trim() || 'Autre';
        const payee = (t.payee ?? '').trim() || 'Inconnu';
        if (isExcludedVariableSpend(payee, category)) continue;

        const payeeUpper = payee.normalize('NFD').replace(/\p{Diacritic}/gu, '').toUpperCase();
        const catK = categoryKey(category);
        const mKey = merchantKey(payee);
        const isGeneric = isGenericBankingChannelKey(mKey);
        const abs = Math.abs(t.amount);

        const isKnownService = KNOWN_RECURRING_RX.test(payeeUpper) || hasAnyKeyword(payee, UTILITY_OR_FIXED_KEYWORDS);
        const isFixedOrSubCat = SUGGESTION_CATEGORY_SET.has(catK);
        const isBigGeneric = isGeneric && abs >= 400 && ageDays <= 45;

        if (!isKnownService && !isFixedOrSubCat && !isBigGeneric) continue;
        if (!isKnownService && ageDays > 65) continue;

        const gKey = isGeneric
            ? `${mKey}|${Math.round(abs / 10) * 10}`
            : (mKey || subscriptionKey({ payee }));
        if (!gKey) continue;
        const list = groups.get(gKey);
        const entry = { iso, amount: abs, payee, category };
        if (list) list.push(entry);
        else groups.set(gKey, [entry]);
    }

    const suggestions: RecurringSuggestion[] = [];
    for (const rows of groups.values()) {
        const latest = rows[rows.length - 1];
        const typ = median(rows.map((r) => r.amount));
        const candidate = { payee: latest.payee, averageAmount: typ };
        if (matchesActiveBill(candidate, activeBills)) continue;
        if (isBillDismissed(dismissedKeys, candidate)) continue;

        const catK = categoryKey(latest.category);
        const reason = SUGGESTION_CATEGORY_SET.has(catK)
            ? `${latest.category} (${rows.length} paiement${rows.length > 1 ? 's' : ''})`
            : rows.length > 1
                ? `${rows.length} paiements récents`
                : 'Service reconnu (1 paiement récent)';
        suggestions.push(buildSuggestionFromGroup(rows, reason));
    }

    return suggestions
        .sort((a, b) => (b.kind === 'fixe' ? 1 : 0) - (a.kind === 'fixe' ? 1 : 0) || b.amount - a.amount)
        .slice(0, limit);
}

function isSelectableTransactionExpense(t: Transaction, includeAllOutflows: boolean): boolean {
    if (!includeAllOutflows) return isRealExpenseForBills(t);
    return !t.isDuplicate && Number.isFinite(t.amount) && t.amount < 0;
}

/**
 * Retourne la charge récurrente déjà suivie correspondant à une transaction donnée (même marchand ou même
 * canal générique + tranche de montant), ou `undefined` si aucune ne correspond.
 */
export function findMatchingRecurringForTransaction(
    t: Pick<Transaction, 'payee' | 'amount'>,
    bills: readonly RecurringItem[],
): RecurringItem | undefined {
    if (!Number.isFinite(t.amount) || t.amount >= 0 || bills.length === 0) return undefined;
    const abs = Math.abs(t.amount);
    const txBillKey = recurringBillKey({ payee: t.payee, averageAmount: abs });
    const txMKey = merchantKey(t.payee ?? '');
    const txIsGeneric = isGenericBankingChannelKey(txMKey);

    for (const b of bills) {
        const bKey = recurringBillKey(b);
        const bSrc = (b.sourceKey ?? '').trim().toLowerCase();
        if (txBillKey && (bKey === txBillKey || (bSrc !== '' && bSrc === txBillKey))) {
            return b;
        }
        if (!txIsGeneric && txMKey) {
            const bMKey = merchantKey(b.payee ?? '');
            const bSrcMKey = bSrc ? merchantKey(bSrc) : '';
            if (bMKey === txMKey || (bSrcMKey !== '' && bSrcMKey === txMKey)) {
                return b;
            }
        }
    }
    return undefined;
}

function collectGroupedExpenseSuggestions(
    transactions: readonly Transaction[],
    query: string,
    refDate: Date,
    options: { includeAllNonInternal: boolean; maxResults: number },
): RecurringSuggestion[] {
    const rawQ = (query ?? '').trim();
    const normQ = rawQ.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
    const numericClean = rawQ.replace(/\s+/g, '').replace(',', '.').replace(/[^0-9.]/g, '');
    const targetNum = numericClean.length > 0 && /^\d+(?:\.\d+)?$/.test(numericClean) ? Number(numericClean) : null;

    const refYear = refDate.getFullYear();
    const refMonth = refDate.getMonth();
    const startDate = new Date(refYear, refMonth - 13, 1);
    const startIso = `${startDate.getFullYear()}-${pad2(startDate.getMonth() + 1)}-01`;

    const groups = new Map<string, Array<{ iso: string; amount: number; payee: string; category: string }>>();

    for (const t of transactions) {
        if (!isSelectableTransactionExpense(t, options.includeAllNonInternal)) continue;
        const iso = normalizeIsoDate(t.date);
        if (!iso || iso < startIso) continue;

        const payee = (t.payee ?? '').trim() || 'Inconnu';
        const category = (t.category ?? '').trim() || 'Autre';
        const abs = Math.abs(t.amount);
        const normPayee = payee.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
        const normCat = category.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
        const mKey = merchantKey(payee).toLowerCase();

        if (rawQ) {
            const matchesText = normPayee.includes(normQ) || normCat.includes(normQ) || mKey.includes(normQ);
            const matchesAmount = targetNum !== null && targetNum > 0 && (
                Math.abs(abs - targetNum) <= Math.max(2, targetNum * 0.05)
                || abs.toFixed(2).includes(numericClean)
            );
            if (!matchesText && !matchesAmount) continue;
        }

        const gKey = isGenericBankingChannelKey(merchantKey(payee))
            ? `${merchantKey(payee)}|${Math.round(abs / 10) * 10}`
            : (merchantKey(payee) || `${normPayee}|${Math.round(abs / 10) * 10}`);
        const list = groups.get(gKey);
        const entry = { iso, amount: abs, payee, category };
        if (list) list.push(entry);
        else groups.set(gKey, [entry]);
    }

    const results: RecurringSuggestion[] = [];
    for (const rows of groups.values()) {
        results.push(buildSuggestionFromGroup(
            rows,
            /* NOMBRE-NON-MONETAIRE : nombre d'occurrences trouvées dans les transactions */
            `${rows.length} transaction${rows.length > 1 ? 's' : ''} trouvée${rows.length > 1 ? 's' : ''}`,
        ));
    }

    return results
        .sort((a, b) =>
            (b.occurrencesCount >= 2 ? 1 : 0) - (a.occurrencesCount >= 2 ? 1 : 0)
            || (b.occurrencesCount - a.occurrencesCount)
            || b.date.localeCompare(a.date)
            || (b.amount - a.amount))
        .slice(0, options.maxResults);
}

/**
 * Recherche directe dans les vraies transactions (par nom, catégorie ou montant exact/approché)
 * pour retrouver n'importe quelle charge, y compris celles supprimées par erreur.
 */
export function searchTransactionsForRecurring(
    transactions: readonly Transaction[],
    query: string,
    refDate: Date = new Date(),
    limit = 15,
): RecurringSuggestion[] {
    if (!(query ?? '').trim()) return [];
    return collectGroupedExpenseSuggestions(transactions, query, refDate, {
        includeAllNonInternal: false,
        maxResults: limit,
    });
}

/**
 * Liste toutes les dépenses réelles sélectionnables (hors virements internes compte-à-compte),
 * y compris les virements Interac et dépenses ponctuelles, afin de choisir librement quoi suivre.
 */
export function listSelectableExpensesForRecurring(
    transactions: readonly Transaction[],
    query = '',
    refDate: Date = new Date(),
    limit = 80,
): RecurringSuggestion[] {
    return collectGroupedExpenseSuggestions(transactions, query, refDate, {
        includeAllNonInternal: true,
        maxResults: limit,
    });
}
