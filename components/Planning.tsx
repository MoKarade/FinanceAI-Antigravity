import React, { useCallback, useMemo, useState } from 'react';
import { logError } from '../services/errorLogger';
import { messageErreurIa } from '../services/messageErreurIa';
import { PrivateText } from './ui/PrivateText';
import { maskPayee } from '../utils/privacyAria';
import { Transaction, RecurringItem } from '../types';
import { Card } from './ui/Card';
import { Icon, type IconName } from './ui/Icon';
import { PrivateAmount } from './ui/PrivateAmount';
import { detectSubscriptionsAI } from '../services/gemini';
import { buildMerchantProfiles, merchantKey } from '../services/transactions/merchantProfile';
import { detectSubscriptionAlerts, type SubscriptionAlertInput } from '../services/transactions/subscriptionAlerts';
import {
    buildMonthlyBillTimeline,
    classifyRecurringKind,
    computeRecurringBillMonthSummary,
    detectRecurringBills,
    inferCadenceFromItem,
    occurrencesInCalendarMonth,
    recurringBillKey,
    type DetectedRecurringBill,
    type MonthlyBillOccurrence,
    type RecurringCadence,
} from '../services/recurringBills';
import { showToast } from './ui/Toast';
import { formatCAD, formatPercent } from '../utils/format';
import { computeMonthlyActualAverages } from '../utils/budgetSync';
import { useFinanceStore } from '../store/useFinanceStore';
import { useTodayIsoLocal } from '../hooks/useSimulationParams';
import {
    addSubscription,
    dismissSubscription,
    isPinned,
    mergeSubscriptions,
    monthlyEquivalent,
    removeSubscription,
    restoreSubscription,
    subscriptionKey,
    totalYearlyCost,
    upsertSubscription,
} from '../utils/subscriptions';
import { BillRowEditor } from './planning/BillRowEditor';
import { AddRecurringPanel } from './planning/AddRecurringPanel';

const subIcon = (payee: string): IconName => {
    const p = (payee || '').toLowerCase();
    if (p.includes('netflix') || p.includes('disney') || p.includes('prime') || p.includes('crave') || p.includes('tou.tv')) return 'tv';
    if (p.includes('spotify') || p.includes('apple music') || p.includes('deezer')) return 'music';
    if (p.includes('hydro') || p.includes('électric') || p.includes('energir')) return 'actions';
    if (p.includes('internet') || p.includes('bell') || p.includes('videotron') || p.includes('telus') || p.includes('fizz')) return 'wifi';
    if (p.includes('loyer') || p.includes('hypoth')) return 'real-estate';
    return 'transactions';
};

const CADENCE_LABELS: Record<RecurringCadence, string> = {
    weekly: 'Hebdo',
    biweekly: 'Aux 2 sem.',
    monthly: 'Mensuel',
    quarterly: 'Trimestriel',
    yearly: 'Annuel',
};

const EMPTY_SUBS: RecurringItem[] = [];
const EMPTY_DISMISSED: string[] = [];

type FilterKind = 'all' | 'fixe' | 'abonnement';
type TimelineMode = 'list' | 'calendar';

interface PlanningProps {
    transactions: Transaction[];
    apiKey?: string;
}

function stableBillId(item: RecurringItem | DetectedRecurringBill): string {
    return recurringBillKey(item) || subscriptionKey(item) || item.payee.toLowerCase();
}

function daysUntilLabel(daysUntilDue: number): string {
    if (daysUntilDue === 0) return "Aujourd'hui";
    if (daysUntilDue === 1) return 'Demain';
    /* NOMBRE-NON-MONETAIRE : nombre de jours avant échéance */
    if (daysUntilDue > 1) return `Dans ${daysUntilDue} j`;
    /* NOMBRE-NON-MONETAIRE : nombre de jours de retard */
    return `Retard ${Math.abs(daysUntilDue)} j`;
}

export const Planning: React.FC<PlanningProps> = ({ transactions, apiKey }) => {
    const todayIso = useTodayIsoLocal();
    const refDate = useMemo(() => {
        const [y, m, d] = todayIso.split('-').map(Number);
        return y && m && d ? new Date(y, m - 1, d) : new Date();
    }, [todayIso]);

    const [currentDate, setCurrentDate] = useState(() => new Date(refDate.getFullYear(), refDate.getMonth(), 1));
    const [filterKind, setFilterKind] = useState<FilterKind>('all');
    const [timelineMode, setTimelineMode] = useState<TimelineMode>('list');
    const [selectedDay, setSelectedDay] = useState<number | null>(null);
    const [expandedKey, setExpandedKey] = useState<string | null>(null);
    const [showAddPanel, setShowAddPanel] = useState(false);
    const [isAnalyzing, setIsAnalyzing] = useState(false);
    const [aiSubs, setAiSubs] = useState<RecurringItem[] | null>(null);

    const isPrivacyMode = useFinanceStore((s) => s.isPrivacyMode);
    const pinnedSubs = useFinanceStore((s) => s.subscriptions) ?? EMPTY_SUBS;
    const dismissedSubs = useFinanceStore((s) => s.dismissedSubscriptions) ?? EMPTY_DISMISSED;
    const config = useFinanceStore((s) => s.config);
    const setAppState = useFinanceStore((s) => s.setAppState);

    const detectedBills = useMemo(
        () => detectRecurringBills(transactions, refDate),
        [transactions, refDate],
    );

    const detectedByKey = useMemo(() => {
        const map = new Map<string, DetectedRecurringBill>();
        for (const b of detectedBills) {
            map.set(recurringBillKey(b), b);
            const subK = subscriptionKey(b);
            if (subK && !map.has(subK)) map.set(subK, b);
            const mK = merchantKey(b.payee);
            if (mK && !map.has(mK)) map.set(mK, b);
        }
        return map;
    }, [detectedBills]);

    const subscriptionAlerts = useMemo(() => {
        const spends = transactions
            .filter((t) => t.amount < 0 && !t.isTransfer && !t.isDuplicate)
            .map((t) => ({ payee: t.payee, amount: t.amount, date: t.date }));
        const profiles = buildMerchantProfiles(spends);
        const byKey = new Map<string, number[]>();
        for (const s of [...spends].sort((a, b) => a.date.localeCompare(b.date))) {
            const k = merchantKey(s.payee);
            if (!k) continue;
            const list = byKey.get(k);
            if (list) list.push(Math.abs(s.amount));
            else byKey.set(k, [Math.abs(s.amount)]);
        }
        const inputs: SubscriptionAlertInput[] = [];
        for (const [key, profile] of profiles) {
            inputs.push({ profile, amounts: byKey.get(key) ?? [] });
        }
        return detectSubscriptionAlerts(inputs, todayIso);
    }, [transactions, todayIso]);

    const activeSubs = useMemo(() => {
        const merged = mergeSubscriptions(pinnedSubs, aiSubs || detectedBills, dismissedSubs);
        return merged.map((sub) => {
            if ('paidThisMonth' in sub && 'cadence' in sub) {
                return sub as DetectedRecurringBill;
            }
            const srcK = sub.sourceKey?.trim().toLowerCase();
            const enriched =
                detectedByKey.get(recurringBillKey(sub))
                ?? detectedByKey.get(subscriptionKey(sub))
                ?? (srcK ? detectedByKey.get(srcK) : undefined)
                ?? (srcK ? detectedByKey.get(merchantKey(srcK)) : undefined);
            if (enriched) {
                return {
                    ...enriched,
                    payee: sub.payee,
                    averageAmount: sub.averageAmount,
                    yearlyCost: sub.yearlyCost,
                    category: sub.category || enriched.category,
                    dayOfMonth: sub.dayOfMonth || enriched.dayOfMonth,
                    kind: sub.kind ?? enriched.kind,
                    cadence: sub.cadence ?? enriched.cadence,
                    ...(sub.sourceKey ? { sourceKey: sub.sourceKey } : {}),
                    ...(sub.manual ? { manual: sub.manual } : {}),
                };
            }
            return sub;
        });
    }, [pinnedSubs, aiSubs, detectedBills, dismissedSubs, detectedByKey]);

    const fixedBills = useMemo(
        () => activeSubs.filter((s) => classifyRecurringKind(s) === 'fixe'),
        [activeSubs],
    );
    const subscriptionBills = useMemo(
        () => activeSubs.filter((s) => classifyRecurringKind(s) === 'abonnement'),
        [activeSubs],
    );

    const monthSummary = useMemo(
        () => computeRecurringBillMonthSummary(activeSubs, transactions, refDate),
        [activeSubs, transactions, refDate],
    );

    const fixedYearly = useMemo(() => Math.round(totalYearlyCost(fixedBills)), [fixedBills]);
    const subsYearly = useMemo(() => Math.round(totalYearlyCost(subscriptionBills)), [subscriptionBills]);
    const fixedMonthly = Math.round(fixedYearly / 12);
    const subsMonthly = Math.round(subsYearly / 12);

    const pastAverages = useMemo(
        () => computeMonthlyActualAverages(transactions, refDate, false),
        [transactions, refDate],
    );
    const monthlyIncomeRef = useMemo(() => {
        if (pastAverages.fullMonths > 0 && pastAverages.incomeAvg > 0) return pastAverages.incomeAvg;
        const declaredNet = (config?.users ?? []).reduce((s, u) => s + (u?.netSalary || u?.salary || 0), 0);
        return declaredNet > 0 ? declaredNet : 0;
    }, [pastAverages.fullMonths, pastAverages.incomeAvg, config?.users]);

    const fixedSharePct = monthlyIncomeRef > 0 ? Math.round((fixedMonthly / monthlyIncomeRef) * 100) : null;
    const subsSharePct = monthlyIncomeRef > 0 ? Math.round((subsMonthly / monthlyIncomeRef) * 100) : null;

    const topCostlySubs = useMemo(
        () => [...subscriptionBills].sort((a, b) => b.yearlyCost - a.yearlyCost).slice(0, 2),
        [subscriptionBills],
    );

    const calendarYear = currentDate.getFullYear();
    const calendarMonth = currentDate.getMonth();

    const timelineOccurrences = useMemo(
        () => buildMonthlyBillTimeline(activeSubs, transactions, calendarYear, calendarMonth, refDate),
        [activeSubs, transactions, calendarYear, calendarMonth, refDate],
    );

    const groupedTimeline = useMemo(() => {
        const overdue: MonthlyBillOccurrence[] = [];
        const soon: MonthlyBillOccurrence[] = [];
        const later: MonthlyBillOccurrence[] = [];
        const paid: MonthlyBillOccurrence[] = [];
        for (const occ of timelineOccurrences) {
            if (occ.status === 'paid') paid.push(occ);
            else if (occ.status === 'overdue') overdue.push(occ);
            else if (occ.status === 'upcoming_soon') soon.push(occ);
            else later.push(occ);
        }
        return { overdue, soon, later, paid };
    }, [timelineOccurrences]);

    const calendarDays = useMemo(() => {
        const firstDay = new Date(calendarYear, calendarMonth, 1);
        const lastDay = new Date(calendarYear, calendarMonth + 1, 0);
        const days: Array<Date | null> = [];
        const startPadding = firstDay.getDay() === 0 ? 6 : firstDay.getDay() - 1;
        for (let i = 0; i < startPadding; i++) days.push(null);
        for (let d = 1; d <= lastDay.getDate(); d++) days.push(new Date(calendarYear, calendarMonth, d));
        return days;
    }, [calendarYear, calendarMonth]);

    const billsByDay = useMemo(() => {
        const map = new Map<number, Array<RecurringItem | DetectedRecurringBill>>();
        for (const sub of activeSubs) {
            const days = occurrencesInCalendarMonth(sub, calendarYear, calendarMonth);
            for (const d of days) {
                const list = map.get(d);
                if (list) list.push(sub);
                else map.set(d, [sub]);
            }
        }
        return map;
    }, [activeSubs, calendarYear, calendarMonth]);

    const changeMonth = (delta: number) => {
        setSelectedDay(null);
        setCurrentDate((prev) => new Date(prev.getFullYear(), prev.getMonth() + delta, 1));
    };

    const handlePinSub = useCallback((sub: RecurringItem) => {
        if (isPinned(pinnedSubs, sub)) return;
        setAppState({ subscriptions: addSubscription(pinnedSubs, sub) });
        showToast(`« ${maskPayee(sub.payee, isPrivacyMode)} » épinglé — il restera après actualisation.`, 'success');
    }, [pinnedSubs, setAppState, isPrivacyMode]);

    const handleUnpinSub = useCallback((sub: RecurringItem) => {
        const key = subscriptionKey(sub);
        const src = sub.sourceKey?.trim().toLowerCase();
        let next = removeSubscription(pinnedSubs, key);
        if (src) next = removeSubscription(next, src);
        setAppState({ subscriptions: next });
    }, [pinnedSubs, setAppState]);

    const handleDismissSub = useCallback((sub: RecurringItem) => {
        const key = subscriptionKey(sub);
        const src = sub.sourceKey?.trim().toLowerCase();
        let nextPinned = removeSubscription(pinnedSubs, key);
        if (src) nextPinned = removeSubscription(nextPinned, src);
        setAppState({
            dismissedSubscriptions: dismissSubscription(dismissedSubs, sub),
            subscriptions: nextPinned,
        });
        setExpandedKey(null);
        showToast(`« ${maskPayee(sub.payee, isPrivacyMode)} » écarté et marqué comme annulé.`, 'success');
    }, [dismissedSubs, pinnedSubs, setAppState, isPrivacyMode]);

    const handleSaveSub = useCallback((updated: RecurringItem, previousKey: string) => {
        const next = upsertSubscription(pinnedSubs, updated, previousKey);
        setAppState({ subscriptions: next });
        setExpandedKey(stableBillId(updated));
        showToast(`« ${maskPayee(updated.payee, isPrivacyMode)} » enregistré.`, 'success');
    }, [pinnedSubs, setAppState, isPrivacyMode]);

    const handleAddManualSub = useCallback((item: RecurringItem) => {
        const next = upsertSubscription(pinnedSubs, item);
        setAppState({
            subscriptions: next,
            dismissedSubscriptions: restoreSubscription(dismissedSubs, subscriptionKey(item)),
        });
        setShowAddPanel(false);
        setExpandedKey(stableBillId(item));
        showToast(`« ${maskPayee(item.payee, isPrivacyMode)} » ajouté.`, 'success');
    }, [pinnedSubs, dismissedSubs, setAppState, isPrivacyMode]);

    const handleRestoreSub = useCallback((key: string) => {
        setAppState({ dismissedSubscriptions: restoreSubscription(dismissedSubs, key) });
    }, [dismissedSubs, setAppState]);

    const handleAiAnalysis = async () => {
        setIsAnalyzing(true);
        try {
            if (!apiKey) {
                showToast(messageErreurIa(null, { cleAbsente: true }) ?? '', 'info');
                return;
            }
            const results = await detectSubscriptionsAI(transactions, apiKey);
            if (results.length > 0) setAiSubs(results);
            else showToast("L'IA n'a rien détecté de plus.", 'info');
        } catch (e) {
            logError({ source: 'ai', severity: 'error', message: 'Détection IA des abonnements échouée', error: e });
            const message = messageErreurIa(e);
            if (message) showToast(message, 'error');
        } finally {
            setIsAnalyzing(false);
        }
    };

    const focusBillFromTimeline = useCallback((billKey: string) => {
        setExpandedKey(billKey);
        const el = typeof document !== 'undefined' ? document.querySelector(`[data-bill-key="${CSS.escape(billKey)}"]`) : null;
        if (el && typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }, []);

    const paidOccCount = groupedTimeline.paid.length;
    const totalOccCount = timelineOccurrences.length;
    const remainingOccCount = totalOccCount - paidOccCount;
    const monthTotalPlanned = monthSummary.paidThisMonthTotal + monthSummary.remainingThisMonthTotal;
    const monthProgressPct = monthTotalPlanned > 0
        ? Math.min(100, Math.round((monthSummary.paidThisMonthTotal / monthTotalPlanned) * 100))
        : 0;

    const renderBillListSection = (
        sectionTitle: string,
        dotClass: string,
        items: ReadonlyArray<RecurringItem | DetectedRecurringBill>,
        monthlySubTotal: number,
        yearlySubTotal: number,
        emptyLabel: string,
    ) => (
        <Card
            className="gf-terminal-card"
            title={sectionTitle}
            action={
                <div className="flex items-center gap-2 text-meta text-ink-300 font-mono">
                    <span className={`w-2 h-2 rounded-full ${dotClass}`} aria-hidden="true" />
                    <PrivateAmount className="font-semibold text-ink-50">{formatCAD(monthlySubTotal)}</PrivateAmount>
                    <span className="text-ink-400">/mois</span>
                    <span className="hidden sm:inline text-ink-400">
                        (<PrivateAmount>{formatCAD(yearlySubTotal)}</PrivateAmount>/an)
                    </span>
                </div>
            }
        >
            {items.length === 0 ? (
                <p className="text-meta text-ink-400 py-4">{emptyLabel}</p>
            ) : (
                <ul className="space-y-2.5">
                    {items.map((sub, idx) => {
                        const rowKey = stableBillId(sub) || `${sectionTitle}-${idx}`;
                        const isExpanded = expandedKey === rowKey;
                        const detected = 'paidThisMonth' in sub ? (sub as DetectedRecurringBill) : undefined;
                        const isPaid = detected?.paidThisMonth ?? false;
                        const hasRemaining = (detected?.remainingThisMonthAmount ?? 0) > 0;
                        const isOverdue = detected?.isOverdueThisMonth ?? false;
                        const trendPct = detected?.amountTrendPct ?? null;
                        const cadenceLabel = CADENCE_LABELS[inferCadenceFromItem(sub)];
                        const pinned = isPinned(pinnedSubs, sub);
                        const maskedName = maskPayee(sub.payee, isPrivacyMode);

                        return (
                            <li
                                key={rowKey}
                                data-bill-key={rowKey}
                                className={`gf-row group rounded-xl border p-3 transition-colors ${
                                    isExpanded
                                        ? 'border-bordure-champ bg-surface-douce'
                                        : 'border-bordure bg-surface-douce/70 hover:border-bordure-champ'
                                }`}
                            >
                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                                    <button
                                        type="button"
                                        aria-expanded={isExpanded}
                                        onClick={() => setExpandedKey(isExpanded ? null : rowKey)}
                                        className="touch-target min-h-11 flex-1 min-w-0 flex items-center gap-3 text-left focus-ring rounded-lg"
                                    >
                                        <div className="w-9 h-9 rounded-lg bg-fond border border-bordure flex items-center justify-center shrink-0">
                                            <Icon name={subIcon(sub.payee)} size={16} className="text-ink-300" />
                                        </div>
                                        <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <PrivateText as="span" className="font-semibold text-ink-50 text-body truncate">
                                                    {sub.payee}
                                                </PrivateText>
                                                {detected && (
                                                    <span
                                                        className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[11px] font-semibold ${
                                                            isOverdue
                                                                ? 'border-erreur-texte/40 bg-erreur-fond text-erreur-texte'
                                                                : isPaid && !hasRemaining
                                                                    ? 'border-succes-texte/30 bg-succes-fond text-succes-texte'
                                                                    : 'border-bordure bg-fond text-ink-300'
                                                        }`}
                                                    >
                                                        {isOverdue ? 'En retard' : isPaid && !hasRemaining ? 'Payé' : 'À venir'}
                                                    </span>
                                                )}
                                                {trendPct !== null && trendPct >= 5 && (
                                                    <span className="inline-flex items-center px-2 py-0.5 rounded-full border border-alerte-texte/40 bg-alerte-fond text-[11px] font-semibold text-alerte-texte">
                                                        +<PrivateAmount>{formatPercent(trendPct, 0)}</PrivateAmount>
                                                    </span>
                                                )}
                                                {sub.manual && (
                                                    <span className="inline-flex items-center px-2 py-0.5 rounded-full border border-bordure bg-fond text-[11px] text-ink-300">
                                                        Manuel
                                                    </span>
                                                )}
                                            </div>
                                            <div className="text-tiny text-ink-400 mt-0.5 flex flex-wrap items-center gap-1">
                                                {/* NOMBRE-NON-MONETAIRE : jour du mois et cadence */}
                                                <span>{cadenceLabel} · le {sub.dayOfMonth}</span>
                                                <span aria-hidden="true">·</span>
                                                <PrivateText quoi="categorie" as="span">{sub.category || 'Autre'}</PrivateText>
                                            </div>
                                        </div>
                                        <div className="text-right shrink-0 ml-2">
                                            <div className="font-mono font-bold text-ink-50 tabular-nums">
                                                <PrivateAmount>{formatCAD(monthlyEquivalent(sub))}</PrivateAmount>
                                                <span className="text-tiny font-normal text-ink-400">/mois</span>
                                            </div>
                                            <div className="text-tiny font-mono text-ink-400 tabular-nums">
                                                <PrivateAmount>{formatCAD(sub.yearlyCost)}</PrivateAmount>/an
                                            </div>
                                        </div>
                                        <span className="text-ink-400 text-tiny pl-1 shrink-0" aria-hidden="true">
                                            {isExpanded ? '▴' : '▾'}
                                        </span>
                                    </button>

                                    <div className="flex items-center justify-end gap-1.5 shrink-0 md:w-0 md:overflow-hidden md:group-hover:w-auto md:focus-within:w-auto">
                                        {pinned ? (
                                            <button
                                                type="button"
                                                onClick={() => handleUnpinSub(sub)}
                                                aria-label={`Désépingler ${maskedName}`}
                                                title="Épinglé — cliquer pour retirer"
                                                className="touch-target min-h-11 text-tiny font-semibold text-ink-50 hover:text-erreur-texte px-3 py-1.5 rounded-full border border-bordure-champ bg-fond focus-ring"
                                            >
                                                Épinglé
                                            </button>
                                        ) : (
                                            <button
                                                type="button"
                                                onClick={() => handlePinSub(sub)}
                                                aria-label={`Épingler ${maskedName}`}
                                                title="Épingler — garder dans ma liste"
                                                className="touch-target min-h-11 text-tiny text-ink-200 hover:text-ink-50 px-3 py-1.5 rounded-full border border-bordure bg-fond transition-all md:opacity-0 md:group-hover:opacity-100 focus:opacity-100 focus-ring"
                                            >
                                                Épingler
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            onClick={() => handleDismissSub(sub)}
                                            aria-label={`${maskedName} n'est pas un abonnement`}
                                            title="Annuler / écarter de la liste"
                                            className="touch-target min-h-11 text-tiny text-ink-300 hover:text-erreur-texte px-3 py-1.5 rounded-full border border-bordure bg-fond transition-all md:opacity-0 md:group-hover:opacity-100 focus:opacity-100 focus-ring"
                                        >
                                            Écarter
                                        </button>
                                    </div>
                                </div>

                                {isExpanded && (
                                    <BillRowEditor
                                        item={sub}
                                        transactions={transactions}
                                        onSave={handleSaveSub}
                                        onDismiss={handleDismissSub}
                                        onClose={() => setExpandedKey(null)}
                                    />
                                )}
                            </li>
                        );
                    })}
                </ul>
            )}
        </Card>
    );

    const renderTimelineGroup = (
        label: string,
        occurrences: readonly MonthlyBillOccurrence[],
        toneClass: string,
        badgeLabel: (occ: MonthlyBillOccurrence) => string,
    ) => {
        if (occurrences.length === 0) return null;
        return (
            <div className="space-y-1.5">
                <div className="text-tiny font-semibold uppercase tracking-wider text-ink-400 px-1">
                    {/* NOMBRE-NON-MONETAIRE : nombre d'échéances dans ce groupe */}
                    {label} ({occurrences.length})
                </div>
                <ul className="space-y-1.5">
                    {occurrences.map((occ) => (
                        <li key={occ.id}>
                            <button
                                type="button"
                                onClick={() => focusBillFromTimeline(occ.billKey)}
                                className={`touch-target min-h-11 w-full flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors focus-ring ${toneClass}`}
                            >
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <PrivateText as="span" className="text-body font-semibold text-ink-50 truncate">
                                            {occ.payee}
                                        </PrivateText>
                                        <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full border border-bordure bg-fond text-ink-300">
                                            {badgeLabel(occ)}
                                        </span>
                                    </div>
                                    <div className="text-tiny text-ink-400 mt-0.5">
                                        {occ.paidDateIso ? `Payé le ${occ.paidDateIso}` : `Prévu le ${occ.dueDateIso}`}
                                        {' · '}
                                        {occ.kind === 'fixe' ? 'Fixe' : 'Abonnement'}
                                    </div>
                                </div>
                                <PrivateAmount className="font-mono font-bold text-ink-50 tabular-nums shrink-0">
                                    {formatCAD(occ.paidAmount ?? occ.expectedAmount)}
                                </PrivateAmount>
                            </button>
                        </li>
                    ))}
                </ul>
            </div>
        );
    };

    const selectedDayBills = selectedDay !== null ? (billsByDay.get(selectedDay) ?? []) : [];

    return (
        <div className="space-y-4 sm:space-y-5 animate-fade-in pb-16">
            {/* Synthèse claire : séparation Charges fixes / Abonnements / Payé / Reste + ajout rapide */}
            <section aria-labelledby="planning-synthese-titre" className="gf-terminal-card flex flex-col gap-4 bg-surface p-4 sm:p-5 rounded-card border border-bordure">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                        <h2 id="planning-synthese-titre" className="text-[17px] lg:text-[18px] font-semibold text-ink-50">
                            Charges fixes et abonnements
                        </h2>
                        <p className="text-tiny text-ink-400">
                            {/* NOMBRE-NON-MONETAIRE : nombre d'éléments suivis */}
                            {activeSubs.length} élément{activeSubs.length > 1 ? 's' : ''} suivi{activeSubs.length > 1 ? 's' : ''}
                            {' · '}
                            {fixedBills.length} fixe{fixedBills.length > 1 ? 's' : ''}
                            {' · '}
                            {subscriptionBills.length} abonnement{subscriptionBills.length > 1 ? 's' : ''}
                        </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            aria-expanded={showAddPanel}
                            onClick={() => setShowAddPanel((v) => !v)}
                            className="touch-target min-h-11 px-4 py-2 rounded-full border border-bordure-champ bg-surface-douce hover:bg-fond text-tiny font-semibold text-ink-50 focus-ring"
                        >
                            + Ajouter
                        </button>
                        {(apiKey || aiSubs) && (
                            !aiSubs ? (
                                <button
                                    type="button"
                                    onClick={handleAiAnalysis}
                                    disabled={isAnalyzing}
                                    className="touch-target min-h-11 gf-chip gf-chip-active text-tiny px-3.5 py-1.5 rounded-full font-bold disabled:opacity-50 focus-ring"
                                >
                                    {isAnalyzing ? '...' : 'Scan IA'}
                                </button>
                            ) : (
                                <button
                                    type="button"
                                    onClick={() => setAiSubs(null)}
                                    className="touch-target min-h-11 gf-chip text-tiny bg-surface-douce border border-bordure px-3.5 py-1.5 rounded-full text-ink-300 hover:text-ink-50 focus-ring"
                                >
                                    Réinitialiser IA
                                </button>
                            )
                        )}
                    </div>
                </div>

                <div className="gf-quote-strip grid grid-cols-2 lg:grid-cols-4 rounded-xl border border-bordure bg-fond">
                    <div className="gf-quote-cell text-right px-3.5 py-2.5">
                        <div className="text-tiny uppercase text-ink-400 font-bold">Charges fixes</div>
                        <PrivateAmount as="div" className="font-mono text-lg sm:text-xl font-bold text-ink-50 tabular-nums">
                            {formatCAD(fixedMonthly)}
                        </PrivateAmount>
                        <div className="text-tiny text-ink-400">
                            <PrivateAmount>{formatCAD(fixedYearly)}</PrivateAmount>/an
                            {fixedSharePct !== null && (
                                <> · <PrivateAmount>{`${fixedSharePct} %`}</PrivateAmount> rev.</>
                            )}
                        </div>
                    </div>
                    <div className="gf-quote-cell text-right px-3.5 py-2.5">
                        <div className="text-tiny uppercase text-ink-400 font-bold">Abonnements</div>
                        <PrivateAmount as="div" className="font-mono text-lg sm:text-xl font-bold text-ink-50 tabular-nums">
                            {formatCAD(subsMonthly)}
                        </PrivateAmount>
                        <div className="text-tiny text-ink-400">
                            <PrivateAmount>{formatCAD(subsYearly)}</PrivateAmount>/an
                            {subsSharePct !== null && (
                                <> · <PrivateAmount>{`${subsSharePct} %`}</PrivateAmount> rev.</>
                            )}
                        </div>
                    </div>
                    <div className="gf-quote-cell text-right px-3.5 py-2.5">
                        <div className="text-tiny uppercase text-ink-400 font-bold">Payé ce mois</div>
                        <PrivateAmount as="div" className="font-mono text-lg sm:text-xl font-bold text-succes-texte tabular-nums">
                            {formatCAD(monthSummary.paidThisMonthTotal)}
                        </PrivateAmount>
                        <div className="text-tiny text-ink-400">
                            {/* NOMBRE-NON-MONETAIRE : nombre d'échéances payées */}
                            {paidOccCount}/{totalOccCount} passées
                        </div>
                    </div>
                    <div className="gf-quote-cell text-right px-3.5 py-2.5">
                        <div className="text-tiny uppercase text-ink-400 font-bold">Reste ce mois</div>
                        <PrivateAmount as="div" className="font-mono text-lg sm:text-xl font-bold text-alerte-texte tabular-nums">
                            {formatCAD(monthSummary.remainingThisMonthTotal)}
                        </PrivateAmount>
                        <div className="text-tiny text-ink-400">
                            {/* NOMBRE-NON-MONETAIRE : nombre d'échéances restantes */}
                            {remainingOccCount > 0 ? `${remainingOccCount} à venir` : 'Tout est payé'}
                        </div>
                    </div>
                </div>

                {!isPrivacyMode && monthTotalPlanned > 0 && (
                    <div className="h-2 w-full rounded-full bg-fond border border-bordure overflow-hidden" aria-hidden="true">
                        <div
                            className="h-full rounded-full bg-succes-texte transition-all"
                            // MONTANT-MASQUE-AILLEURS : bloc entier sous !isPrivacyMode
                            style={{ width: `${monthProgressPct}%` }}
                        />
                    </div>
                )}
            </section>

            {showAddPanel && (
                <AddRecurringPanel
                    todayIso={todayIso}
                    onAdd={handleAddManualSub}
                    onCancel={() => setShowAddPanel(false)}
                />
            )}

            {/* Hausses de tarif & pistes d'économies */}
            {(subscriptionAlerts.length > 0 || subscriptionBills.length > 0) && (
                <section aria-label="Hausses et pistes d'économies" className="gf-terminal-card rounded-card border border-bordure bg-surface p-4 space-y-2.5">
                    {subscriptionAlerts.length > 0 && (
                        <ul className="space-y-2">
                            {subscriptionAlerts.map((a) => (
                                <li
                                    key={`${a.kind}-${a.merchantKey}`}
                                    className={`rounded-xl border p-2.5 text-meta ${
                                        a.kind === 'price_rise'
                                            ? 'border-alerte-texte/35 bg-alerte-fond/60'
                                            : 'border-bordure bg-surface-douce'
                                    }`}
                                >
                                    <PrivateText className="font-bold text-ink-100 truncate">{a.label}</PrivateText>
                                    {a.kind === 'price_rise' ? (
                                        <div className="text-ink-300">
                                            Tarif en hausse de <PrivateAmount>{formatPercent((a.risePct ?? 0) * 100, 0)}</PrivateAmount> —{' '}
                                            <PrivateAmount>{formatCAD(a.baselineAmount)}</PrivateAmount> puis{' '}
                                            <PrivateAmount>{formatCAD(a.latestAmount)}</PrivateAmount>{' '}
                                            (<PrivateAmount>{formatCAD(a.yearlyCostAtLatest)}</PrivateAmount>/an).
                                        </div>
                                    ) : (
                                        <div className="text-ink-300">
                                            {/* NOMBRE-NON-MONETAIRE : jours sans débit */}
                                            Plus débité depuis {a.daysSinceLast} jours — annulé ou en retard ?{' '}
                                            (<PrivateAmount>{formatCAD(a.yearlyCostAtLatest)}</PrivateAmount>/an)
                                        </div>
                                    )}
                                </li>
                            ))}
                        </ul>
                    )}
                    {subscriptionBills.length > 0 && (
                        <div className="flex flex-wrap items-center justify-between gap-2 text-meta text-ink-300">
                            <span>
                                Économie potentielle : couper les abonnements libérerait{' '}
                                <PrivateAmount className="font-mono font-bold text-ink-50">{formatCAD(subsYearly)}</PrivateAmount>/an
                            </span>
                            {subscriptionBills.length >= 2 && topCostlySubs.length > 0 && (
                                <span className="text-tiny text-ink-400">
                                    Plus coûteux :{' '}
                                    {topCostlySubs.map((s, idx) => (
                                        <React.Fragment key={stableBillId(s)}>
                                            {idx > 0 ? ', ' : ''}
                                            <PrivateText as="span" className="text-ink-200 font-medium">{s.payee}</PrivateText>
                                            {' ('}<PrivateAmount>{formatCAD(s.yearlyCost)}</PrivateAmount>/an)
                                        </React.Fragment>
                                    ))}
                                </span>
                            )}
                        </div>
                    )}
                </section>
            )}

            <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_400px] items-start">
                {/* Colonne gauche : Charges fixes essentielles + Abonnements */}
                <div className="space-y-4 min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filtrer par type">
                        {(
                            [
                                { id: 'all', label: `Tous (${activeSubs.length})` },
                                { id: 'fixe', label: `Charges fixes (${fixedBills.length})` },
                                { id: 'abonnement', label: `Abonnements (${subscriptionBills.length})` },
                            ] as const
                        ).map((tab) => (
                            <button
                                key={tab.id}
                                type="button"
                                aria-pressed={filterKind === tab.id}
                                onClick={() => setFilterKind(tab.id)}
                                className={`touch-target min-h-11 px-3.5 py-1.5 rounded-xl border text-tiny font-semibold transition-colors focus-ring ${
                                    filterKind === tab.id
                                        ? 'border-bordure-champ bg-surface-douce text-ink-50'
                                        : 'border-bordure bg-fond text-ink-300 hover:bg-surface-douce'
                                }`}
                            >
                                {tab.label}
                            </button>
                        ))}
                    </div>

                    {activeSubs.length === 0 ? (
                        <Card className="gf-terminal-card" title="Liste des charges et abonnements">
                            <p className="text-meta text-ink-400 py-8 text-center">
                                Aucune charge fixe ni abonnement détecté pour l&apos;instant. Importe tes relevés ou clique sur « + Ajouter ».
                            </p>
                        </Card>
                    ) : (
                        <>
                            {(filterKind === 'all' || filterKind === 'fixe') &&
                                renderBillListSection(
                                    'Charges fixes essentielles',
                                    'gf-alloc-celi',
                                    fixedBills,
                                    fixedMonthly,
                                    fixedYearly,
                                    'Aucune charge fixe essentielle suivie.',
                                )}
                            {(filterKind === 'all' || filterKind === 'abonnement') &&
                                renderBillListSection(
                                    'Abonnements',
                                    'gf-alloc-immo',
                                    subscriptionBills,
                                    subsMonthly,
                                    subsYearly,
                                    'Aucun abonnement suivi.',
                                )}
                        </>
                    )}

                    {dismissedSubs.length > 0 && (
                        <details className="gf-terminal-card rounded-card border border-bordure bg-surface px-4 py-2.5 text-tiny text-ink-400">
                            <summary className="cursor-pointer touch-target min-h-11 focus-ring rounded-sm inline-flex items-center">
                                {/* NOMBRE-NON-MONETAIRE : nombre d'éléments écartés */}
                                {dismissedSubs.length} élément(s) écarté(s) ou annulé(s)
                            </summary>
                            <ul className="mt-2 space-y-1.5 pb-1">
                                {dismissedSubs.map((key) => (
                                    <li key={key} className="gf-row flex items-center justify-between gap-2 px-2 py-1 rounded-lg">
                                        <PrivateText className="text-ink-300 truncate">{key}</PrivateText>
                                        <button
                                            type="button"
                                            onClick={() => handleRestoreSub(key)}
                                            aria-label={`Réafficher ${maskPayee(key, isPrivacyMode)} dans les abonnements détectés`}
                                            className="touch-target min-h-11 text-tiny text-ink-300 hover:text-ink-50 px-3 py-1.5 rounded-full border border-bordure bg-surface-douce focus-ring"
                                        >
                                            Réafficher
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        </details>
                    )}
                </div>

                {/* Colonne droite : Échéancier du mois (Liste chronologique + Calendrier compact en option) */}
                <div className="space-y-4 min-w-0">
                    <Card
                        className="gf-terminal-card"
                        title="Échéancier du mois"
                        action={
                            <div className="flex items-center gap-1" role="group" aria-label="Mode d'affichage de l'échéancier">
                                <button
                                    type="button"
                                    aria-pressed={timelineMode === 'list'}
                                    onClick={() => setTimelineMode('list')}
                                    className={`touch-target min-h-11 px-3 py-1.5 rounded-xl border text-tiny font-semibold focus-ring ${
                                        timelineMode === 'list'
                                            ? 'border-bordure-champ bg-surface-douce text-ink-50'
                                            : 'border-bordure bg-fond text-ink-400 hover:text-ink-200'
                                    }`}
                                >
                                    Liste
                                </button>
                                <button
                                    type="button"
                                    aria-pressed={timelineMode === 'calendar'}
                                    onClick={() => setTimelineMode('calendar')}
                                    className={`touch-target min-h-11 px-3 py-1.5 rounded-xl border text-tiny font-semibold focus-ring ${
                                        timelineMode === 'calendar'
                                            ? 'border-bordure-champ bg-surface-douce text-ink-50'
                                            : 'border-bordure bg-fond text-ink-400 hover:text-ink-200'
                                    }`}
                                >
                                    Calendrier
                                </button>
                            </div>
                        }
                    >
                        <div className="flex justify-between items-center mb-4 bg-surface-douce border border-bordure p-1.5 rounded-xl">
                            <button
                                type="button"
                                onClick={() => changeMonth(-1)}
                                aria-label="Mois précédent"
                                className="touch-target min-h-11 min-w-11 flex items-center justify-center hover:bg-fond rounded-lg text-ink-300 focus-ring"
                            >
                                ◀
                            </button>
                            <h3 className="text-body font-bold text-ink-50 capitalize">
                                {currentDate.toLocaleString('fr-CA', { month: 'long', year: 'numeric' })}
                            </h3>
                            <button
                                type="button"
                                onClick={() => changeMonth(1)}
                                aria-label="Mois suivant"
                                className="touch-target min-h-11 min-w-11 flex items-center justify-center hover:bg-fond rounded-lg text-ink-300 focus-ring"
                            >
                                ▶
                            </button>
                        </div>

                        {timelineMode === 'list' ? (
                            timelineOccurrences.length === 0 ? (
                                <p className="text-meta text-ink-400 py-6 text-center">
                                    Aucune échéance prévue pour ce mois.
                                </p>
                            ) : (
                                <div className="space-y-4">
                                    {renderTimelineGroup(
                                        'En retard',
                                        groupedTimeline.overdue,
                                        'border-erreur-texte/35 bg-erreur-fond/50 hover:border-erreur-texte/60',
                                        (occ) => daysUntilLabel(occ.daysUntilDue),
                                    )}
                                    {renderTimelineGroup(
                                        'Cette semaine',
                                        groupedTimeline.soon,
                                        'border-alerte-texte/35 bg-alerte-fond/40 hover:border-bordure-champ',
                                        (occ) => daysUntilLabel(occ.daysUntilDue),
                                    )}
                                    {renderTimelineGroup(
                                        'À venir ce mois-ci',
                                        groupedTimeline.later,
                                        'border-bordure bg-surface-douce/70 hover:border-bordure-champ',
                                        () => 'Prévu',
                                    )}
                                    {renderTimelineGroup(
                                        'Déjà payé',
                                        groupedTimeline.paid,
                                        'border-succes-texte/25 bg-succes-fond/30 hover:border-bordure-champ',
                                        () => 'Payé',
                                    )}
                                </div>
                            )
                        ) : (
                            <div className="space-y-3">
                                <div className="grid grid-cols-7 gap-1">
                                    {([['lundi', 'L'], ['mardi', 'M'], ['mercredi', 'M'], ['jeudi', 'J'], ['vendredi', 'V'], ['samedi', 'S'], ['dimanche', 'D']] as const)
                                        .map(([jour, lettre]) => (
                                            <div key={jour} className="text-center text-ink-400 text-tiny font-bold uppercase pb-1">
                                                {lettre}
                                            </div>
                                        ))}
                                    {calendarDays.map((date, idx) => {
                                        if (!date) return <div key={`empty-${idx}`} />;
                                        const day = date.getDate();
                                        const isToday = refDate.toDateString() === date.toDateString();
                                        const bills = billsByDay.get(day) ?? [];
                                        const hasBills = bills.length > 0;
                                        const isSelected = selectedDay === day;
                                        const dailyTotal = bills.reduce((s, b) => s + b.averageAmount, 0);
                                        return (
                                            <button
                                                key={`day-${day}`}
                                                type="button"
                                                disabled={!hasBills}
                                                aria-pressed={hasBills ? isSelected : undefined}
                                                /* NOMBRE-NON-MONETAIRE : numéro du jour */
                                                aria-label={hasBills ? `Jour ${day} — ${bills.length} facture(s)` : `Jour ${day}`}
                                                onClick={() => setSelectedDay(isSelected ? null : day)}
                                                className={`touch-target min-h-11 rounded-lg border flex flex-col items-center justify-center py-1 transition-colors focus-ring ${
                                                    isSelected
                                                        ? 'border-bordure-champ bg-surface-douce'
                                                        : isToday
                                                            ? 'border-bordure-champ bg-surface-douce/60'
                                                            : hasBills
                                                                ? 'border-erreur-texte/35 bg-erreur-fond/40 hover:border-bordure-champ'
                                                                : 'bg-fond/60 border-bordure'
                                                }`}
                                            >
                                                {/* NOMBRE-NON-MONETAIRE : numéro du jour dans le calendrier */}
                                                <span className={`text-meta font-bold ${isToday ? 'text-ink-50' : 'text-ink-400'}`}>{day}</span>
                                                {hasBills && (
                                                    <div className="mt-0.5 text-center">
                                                        <div className="text-[10px] font-mono font-bold text-ink-50 leading-none tabular-nums">
                                                            <PrivateAmount>{formatCAD(dailyTotal)}</PrivateAmount>
                                                        </div>
                                                    </div>
                                                )}
                                            </button>
                                        );
                                    })}
                                </div>

                                {selectedDay !== null && selectedDayBills.length > 0 && (
                                    <div className="rounded-xl border border-bordure bg-fond/70 p-3 space-y-1.5">
                                        <div className="text-tiny font-semibold text-ink-200">
                                            {/* NOMBRE-NON-MONETAIRE : jour sélectionné */}
                                            Échéances du {selectedDay}
                                        </div>
                                        {selectedDayBills.map((b, bi) => (
                                            <div key={`${stableBillId(b)}-${bi}`} className="flex items-center justify-between gap-2 text-meta">
                                                <PrivateText as="span" className="text-ink-100 truncate">{b.payee}</PrivateText>
                                                <PrivateAmount className="font-mono font-semibold text-ink-50 shrink-0">
                                                    {formatCAD(b.averageAmount)}
                                                </PrivateAmount>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}
                    </Card>
                </div>
            </div>
        </div>
    );
};
