// services/budgetForecast.ts
//
// Moteur pur de prévisions budgétaires mensuelles :
//   - Détecte automatiquement les flux de paie (employeurs) et leur cadence (aux 2 semaines,
//     2 fois/mois, mensuelle, hebdomadaire) pour compter les salaires reçus vs prévus ce mois-ci.
//   - Sépare charges fixes (ex. loyer déjà payé en début de mois) et dépenses variables
//     (tendance du mois pondérée avec l'historique) pour une projection fin de mois réaliste.
//   - Produit des constats structurés sans montant en texte brut (compatibles <PrivateAmount>).

import type { BudgetCategory, RecurringItem, Transaction } from '../types';
import { isSavingsNature } from '../utils/budget';
import { classifyIncomeTransaction, fullHistoryMonths } from '../utils/budgetSync';
import { isSpend, spendAmountOf } from '../utils/spendRules';
import { categoryKey } from './import/categoryRules';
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

function cadenceLabelOf(cadence: SalaryCadence): string {
    switch (cadence) {
        case 'weekly': return 'Hebdomadaire';
        case 'biweekly': return 'Aux 2 semaines';
        case 'semimonthly': return '2 fois / mois';
        case 'monthly': return 'Mensuelle';
        default: return 'Variable';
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
    while (cursor - stepMs >= monthStartUtc) {
        cursor -= stepMs;
    }
    while (cursor < monthStartUtc) {
        cursor += stepMs;
    }
    const dates: string[] = [];
    while (cursor <= monthEndUtc) {
        dates.push(utcDayMsToIso(cursor));
        cursor += stepMs;
    }
    return dates;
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
        const key = merchantKey(t.payee) || (t.payee || '').trim().toLowerCase() || 'salaire';
        const list = bySource.get(key);
        if (list) list.push(t);
        else bySource.set(key, [t]);
    }

    let totalReceivedCount = 0;
    let totalReceivedAmount = 0;
    let knownExpectedSum = 0;
    let receivedInUnknownStreams = 0;
    let knownStreamsCount = 0;
    let totalRemainingAmount = 0;
    const nextPayDates: string[] = [];
    let singleCadence: SalaryCadence = 'irregular';

    for (const streamTxs of bySource.values()) {
        const distinctDates = Array.from(new Set(streamTxs.map((t) => t.date))).sort();
        const cadence = detectStreamCadence(distinctDates);
        singleCadence = cadence;

        const recentAmounts = streamTxs.slice(-6).map((t) => t.amount).filter(Number.isFinite);
        const typicalAmount = median(recentAmounts);
        const receivedInMonth = streamTxs.filter((t) => t.date.startsWith(monthPrefix));
        const receivedDatesSet = new Set(receivedInMonth.map((t) => t.date));
        const receivedAmount = receivedInMonth.reduce((s, t) => s + t.amount, 0);

        totalReceivedCount += receivedInMonth.length;
        totalReceivedAmount += receivedAmount;

        const pastTxs = streamTxs.filter((t) => t.date < monthStartIso);
        const activePastMonths = new Set(pastTxs.map((t) => t.date.slice(0, 7))).size;

        let expectedCount: number | null = null;
        let candidateDates: string[] = [];

        if (cadence === 'weekly' || cadence === 'biweekly') {
            const stepDays = cadence === 'weekly' ? 7 : 14;
            const anchorIso = distinctDates[distinctDates.length - 1];
            candidateDates = projectSteppedDatesInMonth(anchorIso, stepDays, monthStartUtc, monthEndUtc);
            expectedCount = Math.max(receivedInMonth.length, candidateDates.length);
        } else if (cadence === 'semimonthly') {
            expectedCount = Math.max(receivedInMonth.length, 2);
            const earlyDays = distinctDates
                .map((d) => Number(d.slice(8, 10)))
                .filter((day) => day <= 15);
            const lateDays = distinctDates
                .map((d) => Number(d.slice(8, 10)))
                .filter((day) => day > 15);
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
            expectedCount = Math.max(receivedInMonth.length, Math.round(pastTxs.length / activePastMonths));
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
        cadenceLabel: bySource.size > 1 ? 'Sources multiples' : cadenceLabelOf(singleCadence),
        streamsCount: bySource.size,
    };
}

function detectFixedCategoryNames(
    transactions: readonly Transaction[],
    budgetItems: readonly BudgetCategory[],
    subscriptions: readonly RecurringItem[],
    refDate: Date,
): Set<string> {
    const fixed = new Set<string>();
    const subCategories = new Set(
        subscriptions
            .map((s) => categoryKey(s.category ?? ''))
            .filter(Boolean),
    );

    const months = fullHistoryMonths(transactions as Transaction[], refDate);
    const inHistory = new Set(months);
    const monthTotalsByCat = new Map<string, Map<string, { total: number; count: number }>>();

    if (months.length >= 2) {
        for (const t of transactions) {
            if (!isSpend(t, false) || t.amount >= 0) continue;
            const m = t.date?.slice(0, 7) ?? '';
            if (!inHistory.has(m)) continue;
            const catKey = categoryKey(t.category ?? '');
            if (!catKey) continue;
            let perMonth = monthTotalsByCat.get(catKey);
            if (!perMonth) {
                perMonth = new Map();
                monthTotalsByCat.set(catKey, perMonth);
            }
            const cur = perMonth.get(m) ?? { total: 0, count: 0 };
            cur.total += spendAmountOf(t);
            cur.count += 1;
            perMonth.set(m, cur);
        }
    }

    for (const item of budgetItems) {
        if (isSavingsNature(item.nature)) continue;
        const key = categoryKey(item.name);
        if (!key) continue;
        if (KNOWN_FIXED_CATEGORIES.has(key) || subCategories.has(key)) {
            fixed.add(item.name);
            continue;
        }
        const perMonth = monthTotalsByCat.get(key);
        if (!perMonth || perMonth.size < 2) continue;
        const entries = [...perMonth.values()];
        const avgTxPerMonth = entries.reduce((s, e) => s + e.count, 0) / entries.length;
        if (avgTxPerMonth > 2) continue;
        const totals = entries.map((e) => e.total);
        const mean = totals.reduce((s, v) => s + v, 0) / totals.length;
        if (mean <= 0) continue;
        const variance = totals.reduce((s, v) => s + (v - mean) ** 2, 0) / totals.length;
        const cv = Math.sqrt(variance) / mean;
        if (cv <= 0.2) fixed.add(item.name);
    }

    return fixed;
}

/**
 * Calcule les prévisions réalistes du mois en cours : suivi des salaires reçus vs prévus,
 * projection des charges fixes restantes et rythme des dépenses variables, marge journalière
 * et constats clés prêts pour l'affichage.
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

    const receivedIncome = Number.isFinite(currentIncomeBreakdown.total) ? currentIncomeBreakdown.total : 0;
    let expectedRemainingIncome = 0;
    if (salaryTracking.expectedCount !== null) {
        expectedRemainingIncome = salaryTracking.expectedRemainingSalary;
    } else if (pastAverages.fullMonths > 0 && pastAverages.salaryAvg > 0) {
        expectedRemainingIncome = Math.max(0, pastAverages.salaryAvg - currentIncomeBreakdown.salary);
    }
    const projectedIncome = Math.round(receivedIncome + expectedRemainingIncome);

    const fixedCategories = detectFixedCategoryNames(transactions, budgetItems, subscriptions, refDate);

    let fixedSpent = 0;
    let fixedRemaining = 0;
    let variableSpent = 0;
    let variableRemaining = 0;
    let totalSpendTargetMonthly = 0;
    const upcomingFixedCategories: Array<{ name: string; remaining: number }> = [];
    const acceleratingCategories: Array<{ name: string; projected: number; baseline: number; deltaPct: number }> = [];

    for (const item of budgetItems) {
        if (isSavingsNature(item.nature)) continue;
        const targetMonthly = toMonthlyTarget(item);
        totalSpendTargetMonthly += targetMonthly;

        const spent = Math.max(0, actualsMap[item.name] || 0);
        const avgVal = avg12ByItem[item.name];
        const baseline = typeof avgVal === 'number' && Number.isFinite(avgVal) && avgVal > 0
            ? avgVal
            : targetMonthly;

        if (fixedCategories.has(item.name)) {
            fixedSpent += spent;
            const remaining = baseline > 0 && spent >= baseline * 0.85
                ? 0
                : Math.max(0, baseline - spent);
            fixedRemaining += remaining;
            if (remaining >= 20) {
                upcomingFixedCategories.push({ name: item.name, remaining: Math.round(remaining) });
            }
        } else {
            variableSpent += spent;
            const weight = currentDay < 4 ? 0.15 : Math.min(0.85, progress);
            const currentDaily = spent / currentDay;
            const histDaily = baseline / daysInMonth;
            const blendedDaily = baseline > 0
                ? weight * currentDaily + (1 - weight) * histDaily
                : currentDaily;
            const remaining = remainingDaysAfterToday * blendedDaily;
            variableRemaining += remaining;

            const projectedItem = spent + remaining;
            if (baseline >= 30 && projectedItem > baseline * 1.15 && projectedItem - baseline >= 25) {
                acceleratingCategories.push({
                    name: item.name,
                    projected: Math.round(projectedItem),
                    baseline: Math.round(baseline),
                    deltaPct: Math.round(((projectedItem - baseline) / baseline) * 100),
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
        expectedRemainingIncome: Math.round(expectedRemainingIncome),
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
