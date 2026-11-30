// services/budgetForecast.ts
//
// Moteur pur de prévisions budgétaires mensuelles :
//   - Détecte automatiquement chaque flux salarial réel (fusion des libellés changeants,
//     dédoublonnage le même jour, exclusion stricte des anciens emplois inactifs) et compte
//     exactement les paies reçues vs attendues (hebdo, aux 2 semaines, 2×/mois, mensuel).
//   - Anticipe aussi les revenus récurrents réguliers hors salaire (ex. allocations).
//   - Sépare charges fixes dues ce mois-ci (annuelles exclues hors mois d'échéance), variables
//     régulières et dépenses sporadiques (ex. voyages jamais multipliés par 30/jour).

import type { BudgetCategory, RecurringItem, Transaction } from '../types';
import { isSavingsNature, matchCategoryToName } from '../utils/budget';
import { classifyIncomeTransaction, fullHistoryMonths } from '../utils/budgetSync';
import { isSpend, spendAmountOf } from '../utils/spendRules';
import { categoryKey } from './import/categoryRules';
import { detectRecurringBills, occurrencesInCalendarMonth, type DetectedRecurringBill } from './recurringBills';
import { merchantKey } from './transactions/merchantProfile';

const DAY_MS = 86_400_000;

const KNOWN_FIXED_CATEGORIES = new Set([
    'logement',
    'assurances',
    'assurance',
    'abonnements',
    'abonnement',
    'frais bancaires',
]);

const SALARY_STOPWORDS = new Set([
    'PAIE', 'PAIES', 'SALAIRE', 'SALAIRES', 'PAYROLL', 'PAYCHECK', 'WAGES',
    'DEPOT', 'DIRECT', 'DEPOSIT', 'VIREMENT', 'TRANSFERT', 'TRANSFER',
    'SERVICE', 'SERVICES', 'DE', 'DU', 'LA', 'LE', 'DES', 'EN', 'PAR',
    'INC', 'LTEE', 'LTD', 'CORP', 'CO', 'CANADA', 'QUEBEC', 'QC',
    'EMPLOYEUR', 'REMUNERATION', 'CREDIT', 'FOND', 'FONDS', 'RECU', 'COMPTE',
]);

export type SalaryCadence = 'weekly' | 'biweekly' | 'semimonthly' | 'monthly' | 'irregular';

export interface SalaryTracking {
    hasHistory: boolean;
    receivedCount: number;
    expectedCount: number | null;
    remainingCount: number;
    receivedSalaryAmount: number;
    expectedRemainingSalary: number;
    nextPayDateIso: string | null;
    cadenceLabel: string;
    streamsCount: number;
}

export type ForecastInsight =
    | {
          kind: 'salaries_pending';
          tone: 'info';
          remainingCount: number;
          remainingAmount: number;
          nextPayDateIso: string | null;
      }
    | {
          kind: 'salaries_received';
          tone: 'succes';
          receivedCount: number;
          expectedCount: number;
      }
    | {
          kind: 'fixed_upcoming';
          tone: 'neutre';
          count: number;
          remainingAmount: number;
          topNames: string[];
      }
    | {
          kind: 'accelerating_category';
          tone: 'alerte';
          category: string;
          projected: number;
          baseline: number;
          deltaPct: number;
      }
    | {
          kind: 'surplus_buffer';
          tone: 'succes';
          projectedNet: number;
          dailySafeSpend: number | null;
      }
    | {
          kind: 'deficit_risk';
          tone: 'danger';
          projectedNet: number;
      };

export interface MonthlyBudgetForecast {
    currentDay: number;
    daysInMonth: number;
    remainingDays: number;
    salaryTracking: SalaryTracking;
    receivedIncome: number;
    expectedRemainingIncome: number;
    projectedIncome: number;
    fixedSpent: number;
    fixedRemaining: number;
    variableSpent: number;
    variableRemaining: number;
    projectedExpenses: number;
    projectedNet: number;
    dailySafeSpend: number | null;
    projectedSavingsRatePct: number | null;
    status: 'confortable' | 'equilibre' | 'tension' | 'neutre';
    upcomingFixedCategories: Array<{ name: string; remaining: number }>;
    acceleratingCategories: Array<{ name: string; projected: number; baseline: number; deltaPct: number }>;
    insights: ForecastInsight[];
}

export interface BudgetForecastInput {
    transactions: readonly Transaction[];
    budgetItems: readonly BudgetCategory[];
    avg12ByItem: Readonly<Record<string, number | null | undefined>>;
    actualsMap: Readonly<Record<string, number>>;
    totalSpentCurrentMonth: number;
    currentIncomeBreakdown: { salary: number; refunds: number; other: number; total: number };
    pastAverages: {
        incomeAvg: number;
        salaryAvg: number;
        refundAvg: number;
        otherAvg: number;
        expenseAvgHorsComparaison: number;
        fullMonths: number;
    };
    subscriptions?: readonly RecurringItem[];
    refDate: Date;
}

function toUtcDayMs(iso: string): number | null {
    const parts = iso.split('-').map(Number);
    if (parts.length !== 3) return null;
    const [y, m, d] = parts;
    if (!y || !m || !d) return null;
    const ms = Date.UTC(y, m - 1, d);
    return Number.isFinite(ms) ? ms : null;
}

function utcDayMsToIso(utcMs: number): string {
    return new Date(utcMs).toISOString().slice(0, 10);
}

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

function median(values: readonly number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 0
        ? (sorted[mid - 1] + sorted[mid]) / 2
        : sorted[mid];
}

function toMonthlyTarget(item: BudgetCategory): number {
    if (!Number.isFinite(item.target) || item.target <= 0) return 0;
    if (item.frequency === 'Yearly') return item.target / 12;
    if (item.frequency === 'Weekly') return item.target * 4.33;
    if (item.frequency === 'Quarterly') return item.target / 3;
    return item.target;
}

/**
 * Normalise le libellé d'un employeur en ignorant les mots bancaires génériques (« PAIE »,
 * « DEPOT DIRECT », « INC »…) pour éviter qu'un changement de banque/CSV ne crée 2 employeurs
 * et double le nombre de paies attendues.
 */
export function salarySourceKey(payee: string): string {
    const norm = (payee ?? '')
        .normalize('NFD')
        .replace(/\p{Diacritic}/gu, '')
        .toUpperCase()
        .replace(/[^A-Z]+/g, ' ')
        .trim();
    if (!norm) return 'salaire';
    const words = norm
        .split(/\s+/)
        .filter((w) => w.length >= 2 && !SALARY_STOPWORDS.has(w));
    if (words.length === 0) return 'salaire';
    return words.slice(0, 2).join(' ').toLowerCase();
}

function cadenceLabelOf(cadence: SalaryCadence): string {
    switch (cadence) {
        case 'weekly': return 'Hebdomadaire';
        case 'biweekly': return 'Aux 2 semaines';
        case 'semimonthly': return '2 fois / mois';
        case 'monthly': return 'Mensuelle';
        default: return 'Variable';
    }
}

function maxInactiveDaysForCadence(cadence: SalaryCadence): number {
    switch (cadence) {
        case 'weekly': return 21;
        case 'biweekly': return 35;
        case 'semimonthly': return 38;
        case 'monthly': return 48;
        default: return 45;
    }
}

function detectStreamCadence(distinctDates: readonly string[]): SalaryCadence {
    if (distinctDates.length < 2) return 'irregular';
    const recent = distinctDates.slice(-8);
    const gaps: number[] = [];
    for (let i = 1; i < recent.length; i++) {
        const a = toUtcDayMs(recent[i - 1]);
        const b = toUtcDayMs(recent[i]);
        if (a !== null && b !== null) {
            const gap = Math.round((b - a) / DAY_MS);
            if (gap > 0) gaps.push(gap);
        }
    }
    if (gaps.length === 0) return 'irregular';
    const med = median(gaps);
    if (med >= 5 && med <= 9) return 'weekly';
    if (med >= 11 && med <= 16) {
        const exactBiweekly = gaps.filter((g) => g >= 13 && g <= 15).length;
        return exactBiweekly / gaps.length >= 0.7 ? 'biweekly' : 'semimonthly';
    }
    if (med >= 26 && med <= 35) return 'monthly';
    return 'irregular';
}

function projectSteppedDatesInMonth(
    anchorIso: string,
    stepDays: number,
    monthStartUtc: number,
    monthEndUtc: number,
): string[] {
    const anchorUtc = toUtcDayMs(anchorIso);
    if (anchorUtc === null) return [];
    const stepMs = stepDays * DAY_MS;
    let cursor = anchorUtc;
    while (cursor - stepMs >= monthStartUtc) cursor -= stepMs;
    while (cursor < monthStartUtc) cursor += stepMs;
    const dates: string[] = [];
    while (cursor <= monthEndUtc) {
        dates.push(utcDayMsToIso(cursor));
        cursor += stepMs;
    }
    return dates;
}

interface PayEvent {
    date: string;
    amount: number;
}

/** Regroupe plusieurs lignes tombant à ±1 jour sur un même payeur en 1 seul événement de paie. */
function clusterPayEvents(txs: readonly { date: string; amount: number }[]): PayEvent[] {
    const sorted = [...txs].sort((a, b) => a.date.localeCompare(b.date));
    const events: PayEvent[] = [];
    for (const row of sorted) {
        const rowMs = toUtcDayMs(row.date);
        if (rowMs === null || !Number.isFinite(row.amount) || row.amount <= 0) continue;
        const last = events[events.length - 1];
        if (last) {
            const lastMs = toUtcDayMs(last.date)!;
            if (Math.round((rowMs - lastMs) / DAY_MS) <= 1) {
                last.amount += row.amount;
                continue;
            }
        }
        events.push({ date: row.date, amount: row.amount });
    }
    return events;
}

/**
 * Fusionne des flux consécutifs non chevauchants (ex. changement de libellé entre banques/CSV)
 * lorsque la transition est ≤ 35 jours et le montant médian proche (±25 %).
 */
function mergeSequentialStreams(streams: PayEvent[][]): PayEvent[][] {
    if (streams.length <= 1) return streams;
    const ordered = [...streams]
        .filter((s) => s.length > 0)
        .sort((a, b) => a[0].date.localeCompare(b[0].date));

    const merged: PayEvent[][] = [];
    for (const current of ordered) {
        const curFirst = current[0].date;
        const curFirstMs = toUtcDayMs(curFirst)!;
        const curMed = median(current.slice(-6).map((e) => e.amount));

        let targetIdx = -1;
        for (let i = 0; i < merged.length; i++) {
            const prev = merged[i];
            const prevLast = prev[prev.length - 1].date;
            if (prevLast >= curFirst) continue;
            const gapDays = Math.round((curFirstMs - toUtcDayMs(prevLast)!) / DAY_MS);
            if (gapDays > 35) continue;
            const prevMed = median(prev.slice(-6).map((e) => e.amount));
            if (prevMed > 0 && Math.abs(curMed - prevMed) / prevMed <= 0.25) {
                targetIdx = i;
                break;
            }
        }

        if (targetIdx >= 0) {
            merged[targetIdx] = clusterPayEvents([...merged[targetIdx], ...current]);
        } else {
            merged.push([...current]);
        }
    }
    return merged;
}

function analyzeSalaryTracking(
    transactions: readonly Transaction[],
    refDate: Date,
    monthPrefix: string,
    todayIso: string,
    daysInMonth: number,
): SalaryTracking {
    const year = refDate.getFullYear();
    const month = refDate.getMonth();
    const monthStartIso = `${monthPrefix}-01`;
    const monthEndIso = `${monthPrefix}-${pad2(daysInMonth)}`;
    const monthStartUtc = toUtcDayMs(monthStartIso)!;
    const monthEndUtc = toUtcDayMs(monthEndIso)!;
    const todayUtc = toUtcDayMs(todayIso)!;
    const sixMonthsAgoDate = new Date(year, month - 6, 1);
    const sixMonthsAgoIso = `${sixMonthsAgoDate.getFullYear()}-${pad2(sixMonthsAgoDate.getMonth() + 1)}-01`;

    const salaryTxs = transactions
        .filter(
            (t) =>
                typeof t.date === 'string'
                && t.date >= sixMonthsAgoIso
                && t.date <= monthEndIso
                && classifyIncomeTransaction(t) === 'salary',
        )
        .sort((a, b) => a.date.localeCompare(b.date));

    if (salaryTxs.length === 0) {
        return {
            hasHistory: false,
            receivedCount: 0,
            expectedCount: null,
            remainingCount: 0,
            receivedSalaryAmount: 0,
            expectedRemainingSalary: 0,
            nextPayDateIso: null,
            cadenceLabel: 'Aucune paie',
            streamsCount: 0,
        };
    }

    const bySource = new Map<string, Transaction[]>();
    for (const t of salaryTxs) {
        const key = salarySourceKey(t.payee ?? '');
        const list = bySource.get(key);
        if (list) list.push(t);
        else bySource.set(key, [t]);
    }

    const rawStreams = [...bySource.values()].map((txs) => clusterPayEvents(txs));
    const streams = mergeSequentialStreams(rawStreams);

    let totalReceivedCount = 0;
    let totalReceivedAmount = 0;
    let knownExpectedSum = 0;
    let receivedInUnknownStreams = 0;
    let knownStreamsCount = 0;
    let totalRemainingAmount = 0;
    let activeStreamsCount = 0;
    const nextPayDates: string[] = [];
    let lastActiveCadence: SalaryCadence = 'irregular';

    for (const events of streams) {
        if (events.length === 0) continue;
        const distinctDates = events.map((e) => e.date);
        const cadence = detectStreamCadence(distinctDates);
        const recentAmounts = events.slice(-6).map((e) => e.amount);
        const typicalAmount = median(recentAmounts);
        const receivedInMonth = events.filter((e) => e.date.startsWith(monthPrefix));
        const receivedDatesSet = new Set(receivedInMonth.map((e) => e.date));
        const receivedAmount = receivedInMonth.reduce((s, e) => s + e.amount, 0);

        const lastEventIso = distinctDates[distinctDates.length - 1];
        const lastEventUtc = toUtcDayMs(lastEventIso)!;
        const daysSinceLastPay = Math.round((todayUtc - lastEventUtc) / DAY_MS);
        const maxInactiveDays = maxInactiveDaysForCadence(cadence);
        const isStreamActive = receivedInMonth.length > 0 || daysSinceLastPay <= maxInactiveDays;

        totalReceivedCount += receivedInMonth.length;
        totalReceivedAmount += receivedAmount;

        if (!isStreamActive) {
            // Ancien employeur / flux terminé → ne jamais projeter de paies fantômes pour lui.
            continue;
        }

        activeStreamsCount += 1;
        lastActiveCadence = cadence;

        const pastEvents = events.filter((e) => e.date < monthStartIso);
        const activePastMonths = new Set(pastEvents.map((e) => e.date.slice(0, 7))).size;

        let expectedCount: number | null = null;
        let candidateDates: string[] = [];

        if (cadence === 'weekly') {
            candidateDates = projectSteppedDatesInMonth(lastEventIso, 7, monthStartUtc, monthEndUtc).slice(0, 5);
            expectedCount = Math.max(receivedInMonth.length, Math.min(5, candidateDates.length));
        } else if (cadence === 'biweekly') {
            candidateDates = projectSteppedDatesInMonth(lastEventIso, 14, monthStartUtc, monthEndUtc).slice(0, 3);
            expectedCount = Math.max(receivedInMonth.length, Math.min(3, candidateDates.length));
        } else if (cadence === 'semimonthly') {
            expectedCount = Math.max(receivedInMonth.length, 2);
            const earlyDays = distinctDates.map((d) => Number(d.slice(8, 10))).filter((day) => day <= 15);
            const lateDays = distinctDates.map((d) => Number(d.slice(8, 10))).filter((day) => day > 15);
            const day1 = Math.min(daysInMonth, Math.round(earlyDays.length > 0 ? median(earlyDays) : 15));
            const day2 = Math.min(daysInMonth, Math.round(lateDays.length > 0 ? median(lateDays) : Math.min(30, daysInMonth)));
            candidateDates = [`${monthPrefix}-${pad2(day1)}`, `${monthPrefix}-${pad2(day2)}`].sort();
        } else if (cadence === 'monthly') {
            expectedCount = Math.max(receivedInMonth.length, 1);
            const typicalDay = Math.min(
                daysInMonth,
                Math.round(median(distinctDates.map((d) => Number(d.slice(8, 10))))),
            );
            candidateDates = [`${monthPrefix}-${pad2(typicalDay)}`];
        } else if (activePastMonths >= 1) {
            expectedCount = Math.max(
                receivedInMonth.length,
                Math.min(5, Math.round(pastEvents.length / activePastMonths)),
            );
        }

        if (expectedCount !== null) {
            knownStreamsCount += 1;
            knownExpectedSum += expectedCount;
            const remaining = Math.max(0, expectedCount - receivedInMonth.length);
            totalRemainingAmount += remaining * typicalAmount;
            if (remaining > 0 && candidateDates.length > 0) {
                const nextDate = candidateDates.find((d) => d >= todayIso && !receivedDatesSet.has(d))
                    ?? candidateDates.find((d) => d >= todayIso)
                    ?? null;
                if (nextDate) nextPayDates.push(nextDate);
            }
        } else {
            receivedInUnknownStreams += receivedInMonth.length;
        }
    }

    const totalExpectedCount = knownStreamsCount > 0 ? knownExpectedSum + receivedInUnknownStreams : null;
    const remainingCount = totalExpectedCount !== null ? Math.max(0, totalExpectedCount - totalReceivedCount) : 0;
    const nextPayDateIso = nextPayDates.sort()[0] ?? null;

    return {
        hasHistory: salaryTxs.some((t) => t.date < monthStartIso),
        receivedCount: totalReceivedCount,
        expectedCount: totalExpectedCount,
        remainingCount,
        receivedSalaryAmount: Math.round(totalReceivedAmount),
        expectedRemainingSalary: Math.round(totalRemainingAmount),
        nextPayDateIso,
        cadenceLabel: activeStreamsCount > 1
            ? 'Sources multiples'
            : activeStreamsCount === 1
                ? cadenceLabelOf(lastActiveCadence)
                : 'Aucune paie récente',
        streamsCount: activeStreamsCount,
    };
}

/**
 * Anticipe les revenus non-salariaux strictement mensuels et réguliers (ex. allocation) qui
 * apparaissent sur au moins 2 mois récents consécutifs avec un montant stable (±15 %) et ne sont
 * pas encore reçus ce mois-ci. N'anticipe jamais de remboursements ponctuels.
 */
function estimateRemainingRecurringOtherIncome(
    transactions: readonly Transaction[],
    refDate: Date,
    monthPrefix: string,
    todayIso: string,
): number {
    const year = refDate.getFullYear();
    const month = refDate.getMonth();
    const prev1Date = new Date(year, month - 1, 1);
    const prev2Date = new Date(year, month - 2, 1);
    const prev1Prefix = `${prev1Date.getFullYear()}-${pad2(prev1Date.getMonth() + 1)}`;
    const prev2Prefix = `${prev2Date.getFullYear()}-${pad2(prev2Date.getMonth() + 1)}`;
    const sixMonthsAgoDate = new Date(year, month - 6, 1);
    const sixMonthsAgoIso = `${sixMonthsAgoDate.getFullYear()}-${pad2(sixMonthsAgoDate.getMonth() + 1)}-01`;
    const todayUtc = toUtcDayMs(todayIso)!;

    const bySource = new Map<string, { byMonth: Map<string, number>; lastDate: string }>();
    for (const t of transactions) {
        if (typeof t.date !== 'string' || t.date < sixMonthsAgoIso || t.date > `${monthPrefix}-31`) continue;
        if (classifyIncomeTransaction(t) !== 'other') continue;
        const srcKey = salarySourceKey(t.payee ?? '') || merchantKey(t.payee ?? '');
        if (!srcKey || srcKey === 'salaire') continue;

        const m = t.date.slice(0, 7);
        let entry = bySource.get(srcKey);
        if (!entry) {
            entry = { byMonth: new Map(), lastDate: t.date };
            bySource.set(srcKey, entry);
        }
        entry.byMonth.set(m, (entry.byMonth.get(m) ?? 0) + t.amount);
        if (t.date > entry.lastDate) entry.lastDate = t.date;
    }

    let expectedOtherRemaining = 0;
    for (const entry of bySource.values()) {
        if ((entry.byMonth.get(monthPrefix) ?? 0) > 0) continue; // déjà reçu ce mois-ci
        const m1 = entry.byMonth.get(prev1Prefix);
        const m2 = entry.byMonth.get(prev2Prefix);
        if (!m1 || !m2) continue; // doit être régulier sur les 2 derniers mois consécutifs
        const lastUtc = toUtcDayMs(entry.lastDate);
        if (lastUtc === null || Math.round((todayUtc - lastUtc) / DAY_MS) > 45) continue;

        const pastAmounts = [...entry.byMonth.entries()]
            .filter(([k]) => k < monthPrefix)
            .map(([, v]) => v);
        const med = median(pastAmounts);
        if (med <= 0) continue;
        const spreads = pastAmounts.map((v) => Math.abs(v - med) / med);
        if (median(spreads) <= 0.15) {
            expectedOtherRemaining += med;
        }
    }
    return Math.round(expectedOtherRemaining);
}

interface CategoryHistoryStats {
    activeMonths: number;
    avgTxPerActiveMonth: number;
    cv: number;
    monthlyTotals: Map<string, number>;
    lastMonthKey: string;
}

function buildCategoryHistoryStats(
    transactions: readonly Transaction[],
    budgetCategoryNames: readonly string[],
    months: readonly string[],
): Map<string, CategoryHistoryStats> {
    const out = new Map<string, CategoryHistoryStats>();
    if (months.length === 0) return out;
    const inHistory = new Set(months);
    const resolved = new Map<string, string>();
    const rawPerCat = new Map<string, Map<string, { total: number; count: number }>>();

    for (const t of transactions) {
        if (!isSpend(t, false) || t.amount >= 0) continue;
        const m = t.date?.slice(0, 7) ?? '';
        if (!inHistory.has(m)) continue;
        const cat = t.category ?? '';
        let resolvedName = resolved.get(cat);
        if (resolvedName === undefined) {
            resolvedName = matchCategoryToName(cat, budgetCategoryNames) ?? cat;
            resolved.set(cat, resolvedName);
        }
        let perMonth = rawPerCat.get(resolvedName);
        if (!perMonth) {
            perMonth = new Map();
            rawPerCat.set(resolvedName, perMonth);
        }
        const cur = perMonth.get(m) ?? { total: 0, count: 0 };
        cur.total += spendAmountOf(t);
        cur.count += 1;
        perMonth.set(m, cur);
    }

    for (const [name, perMonth] of rawPerCat) {
        const entries = [...perMonth.entries()].sort((a, b) => a[0].localeCompare(b[0]));
        const values = entries.map(([, e]) => e.total);
        const counts = entries.map(([, e]) => e.count);
        const mean = values.reduce((s, v) => s + v, 0) / Math.max(1, values.length);
        const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, values.length);
        const cv = mean > 0 ? Math.sqrt(variance) / mean : 1;
        out.set(name, {
            activeMonths: entries.length,
            avgTxPerActiveMonth: counts.reduce((s, c) => s + c, 0) / Math.max(1, entries.length),
            cv,
            monthlyTotals: new Map(entries.map(([k, e]) => [k, e.total])),
            lastMonthKey: entries[entries.length - 1]?.[0] ?? '',
        });
    }

    return out;
}

/**
 * Calcule les prévisions réalistes du mois en cours : suivi exact des salaires reçus vs prévus,
 * revenus récurrents attendus, séparation charges fixes dues ce mois-ci vs dépenses variables
 * régulières ou sporadiques, marge journalière et constats clés prêts pour l'affichage.
 */
export function computeMonthlyBudgetForecast(input: BudgetForecastInput): MonthlyBudgetForecast {
    const {
        transactions,
        budgetItems,
        avg12ByItem,
        actualsMap,
        totalSpentCurrentMonth,
        currentIncomeBreakdown,
        pastAverages,
        subscriptions = [],
        refDate,
    } = input;

    const year = refDate.getFullYear();
    const month = refDate.getMonth();
    const monthPrefix = `${year}-${pad2(month + 1)}`;
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const currentDay = Math.max(1, Math.min(daysInMonth, refDate.getDate()));
    const todayIso = `${monthPrefix}-${pad2(currentDay)}`;
    const remainingDays = Math.max(1, daysInMonth - currentDay + 1);
    const remainingDaysAfterToday = Math.max(0, daysInMonth - currentDay);
    const progress = currentDay / daysInMonth;

    const salaryTracking = analyzeSalaryTracking(transactions, refDate, monthPrefix, todayIso, daysInMonth);
    const recurringOtherRemaining = estimateRemainingRecurringOtherIncome(transactions, refDate, monthPrefix, todayIso);

    const receivedIncome = Number.isFinite(currentIncomeBreakdown.total) ? currentIncomeBreakdown.total : 0;
    let expectedRemainingSalary = 0;
    if (salaryTracking.expectedCount !== null) {
        expectedRemainingSalary = salaryTracking.expectedRemainingSalary;
    } else if (pastAverages.fullMonths > 0 && pastAverages.salaryAvg > 0) {
        expectedRemainingSalary = Math.max(0, pastAverages.salaryAvg - currentIncomeBreakdown.salary);
    }
    const expectedRemainingIncome = Math.round(expectedRemainingSalary + recurringOtherRemaining);
    const projectedIncome = Math.round(receivedIncome + expectedRemainingIncome);

    const detectedBills = detectRecurringBills(transactions, refDate);
    const nonSavingsItems = budgetItems.filter((item) => !isSavingsNature(item.nature));
    const budgetNames = nonSavingsItems.map((i) => i.name);

    const billsByCategory = new Map<string, DetectedRecurringBill[]>();
    const billDueInMonthByCategory = new Map<string, number>();
    const billExpectedTotalByCategory = new Map<string, number>();
    const billPaidTotalByCategory = new Map<string, number>();
    const matchedBillIndices = new Set<number>();
    const subCategories = new Set<string>();

    for (const s of subscriptions) {
        const k = categoryKey(s.category ?? '');
        if (k) subCategories.add(k);
    }

    for (let idx = 0; idx < detectedBills.length; idx++) {
        const b = detectedBills[idx];
        const matchedCat = matchCategoryToName(b.category, budgetNames);
        if (!matchedCat) continue;
        matchedBillIndices.add(idx);
        const list = billsByCategory.get(matchedCat) ?? [];
        list.push(b);
        billsByCategory.set(matchedCat, list);
        if (occurrencesInCalendarMonth(b, year, month).length > 0) {
            billDueInMonthByCategory.set(matchedCat, (billDueInMonthByCategory.get(matchedCat) ?? 0) + b.remainingThisMonthAmount);
            billExpectedTotalByCategory.set(
                matchedCat,
                (billExpectedTotalByCategory.get(matchedCat) ?? 0) + b.occurrencesExpectedThisMonth * b.averageAmount,
            );
            billPaidTotalByCategory.set(
                matchedCat,
                (billPaidTotalByCategory.get(matchedCat) ?? 0) + b.occurrencesPaidThisMonth * b.averageAmount,
            );
        }
    }

    const months = fullHistoryMonths(transactions as Transaction[], refDate);
    const recent3 = months.slice(-3);
    const catStats = buildCategoryHistoryStats(transactions, budgetNames, months);

    let fixedSpent = 0;
    let fixedRemaining = 0;
    let variableSpent = 0;
    let variableRemaining = 0;
    let totalSpendTargetMonthly = 0;
    const upcomingFixedCategories: Array<{ name: string; remaining: number }> = [];
    const acceleratingCategories: Array<{ name: string; projected: number; baseline: number; deltaPct: number }> = [];

    for (const item of nonSavingsItems) {
        const targetMonthly = toMonthlyTarget(item);
        totalSpendTargetMonthly += targetMonthly;

        const spent = Math.max(0, actualsMap[item.name] || 0);
        const avgVal = avg12ByItem[item.name];
        const baseline = typeof avgVal === 'number' && Number.isFinite(avgVal) && avgVal > 0
            ? avgVal
            : targetMonthly;

        const key = categoryKey(item.name);
        const stats = catStats.get(item.name);
        const catBills = billsByCategory.get(item.name) ?? [];
        const hasFixedStats = Boolean(stats && stats.activeMonths >= 2 && stats.avgTxPerActiveMonth <= 2 && stats.cv <= 0.2);
        const isFixed = KNOWN_FIXED_CATEGORIES.has(key) || subCategories.has(key) || hasFixedStats;

        const recentVals = recent3.map((m) => Math.max(0, stats?.monthlyTotals.get(m) ?? 0));
        const prev1 = recentVals[recentVals.length - 1] ?? 0;
        const prev2 = recentVals.length >= 2 ? recentVals[recentVals.length - 2] : 0;
        const prev3 = recentVals.length >= 3 ? recentVals[recentVals.length - 3] : 0;
        const recentActive = recentVals.filter((v) => v > 0).length;

        const computeStepPace = (currentVal: number, fallbackVal: number): number => {
            if (months.length < 2 || !stats) return fallbackVal;
            const twoMonthAvg = (prev1 + prev2) / 2;
            if (
                months.length >= 3
                && prev1 > 0
                && prev2 > 0
                && Math.abs(prev1 - prev2) / Math.max(prev1, prev2) <= 0.25
                && (prev3 === 0 || (twoMonthAvg > 0 && Math.abs(prev3 - twoMonthAvg) / twoMonthAvg > 0.35))
            ) {
                return twoMonthAvg;
            }
            if (
                prev1 > 0
                && currentVal > 0
                && Math.abs(currentVal - prev1) / Math.max(currentVal, prev1) <= 0.25
                && (prev2 === 0 || Math.abs(prev2 - prev1) / prev1 > 0.35)
            ) {
                return (prev1 + currentVal) / 2;
            }
            if (months.length >= 4 && recentActive === 3) {
                return (prev3 + prev2 + prev1) / 3;
            }
            return fallbackVal;
        };

        if (isFixed) {
            fixedSpent += spent;

            const activeFreq = months.length > 0 && stats ? stats.activeMonths / months.length : 1;
            const hasBillDueThisMonth = catBills.some((b) => occurrencesInCalendarMonth(b, year, month).length > 0);
            const isRecentSteadyFixed = months.length >= 2 && prev1 > 0 && (prev2 > 0 || spent > 0);
            const isMonthlyRecurring = months.length === 0
                || activeFreq >= 0.5
                || item.frequency === 'Monthly'
                || hasBillDueThisMonth
                || isRecentSteadyFixed;

            // Charge annuelle / trimestrielle hors de son mois d'échéance → 0 $ attendu ce mois-ci.
            const nonMonthlyBillsOnly = catBills.length > 0 && catBills.every((b) => b.cadence === 'yearly' || b.cadence === 'quarterly');
            let isDueThisMonth = isMonthlyRecurring;
            if (nonMonthlyBillsOnly && !hasBillDueThisMonth) {
                isDueThisMonth = false;
            } else if ((item.frequency === 'Yearly' || item.frequency === 'Quarterly') && !hasBillDueThisMonth && months.length >= 2 && activeFreq < 0.5 && !isRecentSteadyFixed) {
                isDueThisMonth = false;
            }

            if (!isDueThisMonth) continue;

            const recentPace = computeStepPace(spent, baseline);

            const billsRemaining = billDueInMonthByCategory.get(item.name) ?? 0;
            const billsExpectedTotal = billExpectedTotalByCategory.get(item.name) ?? 0;
            const billsPaidTotal = billPaidTotalByCategory.get(item.name) ?? 0;
            const effectiveBaseline = Math.max(billsExpectedTotal, recentPace || baseline);

            let remaining = 0;
            if (catBills.length > 0) {
                const nonBillBaseline = Math.max(0, effectiveBaseline - billsExpectedTotal);
                const nonBillSpent = Math.max(0, spent - billsPaidTotal);
                const nonBillRemaining = nonBillBaseline > 0 && nonBillSpent < nonBillBaseline * 0.85
                    ? Math.max(0, nonBillBaseline - nonBillSpent)
                    : 0;
                remaining = billsRemaining + nonBillRemaining;
            } else {
                remaining = effectiveBaseline > 0 && spent >= effectiveBaseline * 0.85
                    ? 0
                    : Math.max(0, effectiveBaseline - spent);
            }

            fixedRemaining += remaining;
            if (remaining >= 20) {
                upcomingFixedCategories.push({ name: item.name, remaining: Math.round(remaining) });
            }
        } else {
            variableSpent += spent;
            const activeFreq = months.length >= 2 && stats ? stats.activeMonths / months.length : 1;
            const isDormant = months.length >= 3 && recentActive === 0;
            const isSporadic = months.length >= 2 && stats !== undefined && (isDormant || (activeFreq < 0.5 && recentActive < 2));

            let effectiveBaseline = baseline;
            if (!isSporadic && months.length >= 2 && stats && (recentActive >= 2 || (prev1 > 0 && spent > 0))) {
                const stepPace = computeStepPace(spent, baseline);
                const fallbackRecent = recentVals.reduce((s, v) => s + v, 0) / Math.max(1, recentVals.length);
                const recentAvg = stepPace !== baseline ? stepPace : fallbackRecent;
                if (baseline > 0 && Math.abs(recentAvg - baseline) / baseline >= 0.25) {
                    effectiveBaseline = recentAvg;
                } else if (baseline > 0) {
                    effectiveBaseline = 0.75 * recentAvg + 0.25 * baseline;
                } else {
                    effectiveBaseline = recentAvg;
                }
            }

            const histDaily = effectiveBaseline / daysInMonth;

            let remaining = 0;
            if (isSporadic) {
                // Dépense sporadique (ex. Voyages) : amortie si 0 dépensé, et 0 addition si un achat ponctuel vient d'être fait.
                remaining = spent > 0 ? 0 : remainingDaysAfterToday * histDaily * activeFreq * 0.35;
            } else {
                const weight = currentDay < 4 ? 0.15 : Math.min(0.85, progress);
                const currentDaily = spent / currentDay;
                const blendedDaily = effectiveBaseline > 0
                    ? weight * currentDaily + (1 - weight) * histDaily
                    : currentDaily;
                remaining = remainingDaysAfterToday * blendedDaily;
            }
            variableRemaining += remaining;

            const projectedItem = spent + remaining;
            if (!isSporadic && effectiveBaseline >= 30 && projectedItem > effectiveBaseline * 1.15 && projectedItem - effectiveBaseline >= 25) {
                acceleratingCategories.push({
                    name: item.name,
                    projected: Math.round(projectedItem),
                    baseline: Math.round(effectiveBaseline),
                    deltaPct: Math.round(((projectedItem - effectiveBaseline) / effectiveBaseline) * 100),
                });
            }
        }
    }

    // Charges fixes détectées (ex. loyer Interac 1 600 $ non catégorisé) sans poste budget rattaché
    for (let idx = 0; idx < detectedBills.length; idx++) {
        if (matchedBillIndices.has(idx)) continue;
        const b = detectedBills[idx];
        if (occurrencesInCalendarMonth(b, year, month).length > 0 && b.remainingThisMonthAmount > 0) {
            fixedRemaining += b.remainingThisMonthAmount;
            if (b.remainingThisMonthAmount >= 20) {
                upcomingFixedCategories.push({
                    name: b.payee,
                    remaining: Math.round(b.remainingThisMonthAmount),
                });
            }
        }
    }

    upcomingFixedCategories.sort((a, b) => b.remaining - a.remaining);
    acceleratingCategories.sort((a, b) => (b.projected - b.baseline) - (a.projected - a.baseline));
    const topAccelerating = acceleratingCategories.slice(0, 3);

    const safeTotalSpent = Number.isFinite(totalSpentCurrentMonth) ? totalSpentCurrentMonth : 0;
    const projectedExpenses = Math.round(safeTotalSpent + fixedRemaining + variableRemaining);
    const projectedNet = Math.round(projectedIncome - projectedExpenses);

    const referenceBudget = projectedIncome > 0 ? projectedIncome : totalSpendTargetMonthly;
    const dailySafeSpend = referenceBudget > 0
        ? Math.max(0, Math.round((referenceBudget - safeTotalSpent - fixedRemaining) / remainingDays))
        : null;

    const projectedSavingsRatePct = projectedIncome > 0
        ? Math.round(((projectedIncome - projectedExpenses) / projectedIncome) * 100)
        : null;

    let status: MonthlyBudgetForecast['status'] = 'neutre';
    if (projectedIncome > 0) {
        if (projectedNet >= Math.max(200, projectedIncome * 0.08)) status = 'confortable';
        else if (projectedNet >= 0) status = 'equilibre';
        else status = 'tension';
    } else if (projectedExpenses > 0 && (salaryTracking.hasHistory || pastAverages.incomeAvg > 0)) {
        status = 'tension';
    }

    const insights: ForecastInsight[] = [];
    if (salaryTracking.expectedCount !== null) {
        if (salaryTracking.remainingCount > 0) {
            insights.push({
                kind: 'salaries_pending',
                tone: 'info',
                remainingCount: salaryTracking.remainingCount,
                remainingAmount: salaryTracking.expectedRemainingSalary,
                nextPayDateIso: salaryTracking.nextPayDateIso,
            });
        } else if (salaryTracking.receivedCount > 0) {
            insights.push({
                kind: 'salaries_received',
                tone: 'succes',
                receivedCount: salaryTracking.receivedCount,
                expectedCount: salaryTracking.expectedCount,
            });
        }
    }

    if (topAccelerating.length > 0) {
        const top = topAccelerating[0];
        insights.push({
            kind: 'accelerating_category',
            tone: 'alerte',
            category: top.name,
            projected: top.projected,
            baseline: top.baseline,
            deltaPct: top.deltaPct,
        });
    } else if (upcomingFixedCategories.length > 0) {
        insights.push({
            kind: 'fixed_upcoming',
            tone: 'neutre',
            count: upcomingFixedCategories.length,
            remainingAmount: Math.round(fixedRemaining),
            topNames: upcomingFixedCategories.slice(0, 2).map((c) => c.name),
        });
    }

    if (projectedIncome > 0) {
        if (projectedNet < 0) {
            insights.push({
                kind: 'deficit_risk',
                tone: 'danger',
                projectedNet,
            });
        } else if (insights.length < 3) {
            insights.push({
                kind: 'surplus_buffer',
                tone: 'succes',
                projectedNet,
                dailySafeSpend,
            });
        }
    }

    return {
        currentDay,
        daysInMonth,
        remainingDays,
        salaryTracking,
        receivedIncome: Math.round(receivedIncome),
        expectedRemainingIncome,
        projectedIncome,
        fixedSpent: Math.round(fixedSpent),
        fixedRemaining: Math.round(fixedRemaining),
        variableSpent: Math.round(variableSpent),
        variableRemaining: Math.round(variableRemaining),
        projectedExpenses,
        projectedNet,
        dailySafeSpend,
        projectedSavingsRatePct,
        status,
        upcomingFixedCategories,
        acceleratingCategories: topAccelerating,
        insights: insights.slice(0, 3),
    };
}
