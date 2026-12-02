import React, { useCallback, useMemo, useState } from 'react';
import { PrivateText } from './ui/PrivateText';
import { maskPayee } from '../utils/privacyAria';
import { Transaction, RecurringItem } from '../types';
import { Card } from './ui/Card';
import { Icon, type IconName } from './ui/Icon';
import { PrivateAmount } from './ui/PrivateAmount';
import { ConfirmModal } from './ui/ConfirmModal';
import { isGenericBankingChannelKey, merchantKey } from '../services/transactions/merchantProfile';
import {
    billDismissKey,
    buildMonthlyBillTimeline,
    classifyRecurringKind,
    computeRecurringBillMonthSummary,
    detectRecurringBills,
    findInactivePinnedBills,
    inferCadenceFromItem,
    isBillDismissed,
    reconcileRecurringBills,
    recurringBillKey,
    type DetectedRecurringBill,
    type MonthlyBillOccurrence,
    type RecurringCadence,
    type RecurringSuggestion,
} from '../services/recurringBills';
import { showToast } from './ui/Toast';
import { formatCAD, formatPercent } from '../utils/format';
import { computeMonthlyActualAverages } from '../utils/budgetSync';
import { useFinanceStore } from '../store/useFinanceStore';
import { useTodayIsoLocal } from '../hooks/useSimulationParams';
import {
    addSubscription,
    computeYearlyCost,
    dismissSubscription,
    isPinned,
    monthlyEquivalent,
    restoreSubscription,
    subscriptionKey,
    totalYearlyCost,
    upsertSubscription,
} from '../utils/subscriptions';
import { BillRowEditor } from './planning/BillRowEditor';
import { AddRecurringPanel } from './planning/AddRecurringPanel';
import { DiscoverBillsPanel, type DiscoverScanStats } from './planning/DiscoverBillsPanel';
import { PickTransactionsPanel } from './planning/PickTransactionsPanel';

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

export const Planning: React.FC<PlanningProps> = ({ transactions }) => {
    const todayIso = useTodayIsoLocal();
    const refDate = useMemo(() => {
        const [y, m, d] = todayIso.split('-').map(Number);
        return y && m && d ? new Date(y, m - 1, d) : new Date();
    }, [todayIso]);

    const [currentDate, setCurrentDate] = useState(() => new Date(refDate.getFullYear(), refDate.getMonth(), 1));
    const [expandedKey, setExpandedKey] = useState<string | null>(null);
    const [showPickPanel, setShowPickPanel] = useState(false);
    const [showAddPanel, setShowAddPanel] = useState(false);
    const [showDiscoverPanel, setShowDiscoverPanel] = useState(false);
    const [inlineRenameKey, setInlineRenameKey] = useState<string | null>(null);
    const [inlineRenameValue, setInlineRenameValue] = useState('');
    const [lastScanStats, setLastScanStats] = useState<DiscoverScanStats | null>(null);
    const [confirmClearAll, setConfirmClearAll] = useState(false);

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

    const inactivePinnedBills = useMemo(
        () => findInactivePinnedBills(pinnedSubs, transactions, refDate),
        [pinnedSubs, transactions, refDate],
    );

    const inactiveKeySet = useMemo(
        () => new Set(inactivePinnedBills.map((b) => recurringBillKey(b) || subscriptionKey(b))),
        [inactivePinnedBills],
    );

    const activeSubs = useMemo(() => {
        const keptPinned = pinnedSubs.filter((p) => !isBillDismissed(dismissedSubs, p));
        const seen = new Set<string>();
        for (const p of keptPinned) {
            const bKey = recurringBillKey(p);
            if (bKey) seen.add(bKey);
            const src = (p.sourceKey ?? '').trim().toLowerCase();
            if (src) seen.add(src);
            if (!isGenericBankingChannelKey(merchantKey(p.payee))) {
                const sk = subscriptionKey(p);
                if (sk) seen.add(sk);
            }
        }
        const extraDetected = detectedBills.filter((d) => {
            if (isBillDismissed(dismissedSubs, d)) return false;
            const bKey = recurringBillKey(d);
            if (bKey && seen.has(bKey)) return false;
            const src = (d.sourceKey ?? '').trim().toLowerCase();
            if (src && seen.has(src)) return false;
            if (!isGenericBankingChannelKey(merchantKey(d.payee)) && seen.has(subscriptionKey(d))) {
                return false;
            }
            return true;
        });
        const merged = [...keptPinned, ...extraDetected];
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
    }, [pinnedSubs, detectedBills, dismissedSubs, detectedByKey]);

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

    const changeMonth = (delta: number) => {
        setCurrentDate((prev) => new Date(prev.getFullYear(), prev.getMonth() + delta, 1));
    };

    const handleSearchAndReconcile = useCallback(() => {
        setShowPickPanel(false);
        setShowAddPanel(false);
        setShowDiscoverPanel(true);
        if (transactions.length === 0) {
            setLastScanStats(null);
            showToast("Importe d'abord tes transactions pour détecter tes charges réelles.", 'info');
            return;
        }
        const res = reconcileRecurringBills(transactions, pinnedSubs, dismissedSubs, refDate);
        setAppState({ subscriptions: res.nextPinned });
        setLastScanStats({
            found: res.newlyFound.length,
            removed: res.removedInactive.length,
            updated: res.updatedCount,
        });
        setExpandedKey(null);

        const parts: string[] = [];
        /* NOMBRE-NON-MONETAIRE : compteurs de réconciliation */
        if (res.newlyFound.length > 0) parts.push(`${res.newlyFound.length} nouvelle(s) détectée(s)`);
        /* NOMBRE-NON-MONETAIRE : compteurs de réconciliation */
        if (res.removedInactive.length > 0) parts.push(`${res.removedInactive.length} ancienne(s) supprimée(s)`);
        /* NOMBRE-NON-MONETAIRE : compteurs de réconciliation */
        if (res.updatedCount > 0) parts.push(`${res.updatedCount} mise(s) à jour`);

        if (parts.length > 0) {
            showToast(`Charges analysées : ${parts.join(', ')}.`, 'success');
        } else if (res.nextPinned.length > 0) {
            /* NOMBRE-NON-MONETAIRE : nombre de charges actives */
            showToast(`Tout est déjà à jour (${res.nextPinned.length} charge(s) active(s)).`, 'info');
        } else {
            showToast('Utilise la recherche ci-dessous pour retrouver une charge précise.', 'info');
        }
    }, [transactions, pinnedSubs, dismissedSubs, refDate, setAppState]);

    const handleRemoveInactive = useCallback(() => {
        if (inactivePinnedBills.length === 0) return;
        const kept = pinnedSubs.filter((b) => !inactiveKeySet.has(recurringBillKey(b) || subscriptionKey(b)));
        setAppState({ subscriptions: kept });
        setExpandedKey(null);
        /* NOMBRE-NON-MONETAIRE : nombre d'anciennes charges supprimées */
        showToast(`${inactivePinnedBills.length} ancienne(s) charge(s) supprimée(s).`, 'success');
    }, [inactivePinnedBills.length, pinnedSubs, inactiveKeySet, setAppState]);

    const handleClearAll = useCallback(() => {
        setAppState({ subscriptions: [], dismissedSubscriptions: [] });
        setConfirmClearAll(false);
        setExpandedKey(null);
        showToast('Liste nettoyée.', 'info');
    }, [setAppState]);

    const handlePinSub = useCallback((sub: RecurringItem) => {
        if (isPinned(pinnedSubs, sub)) return;
        setAppState({ subscriptions: addSubscription(pinnedSubs, sub) });
        showToast(`« ${maskPayee(sub.payee, isPrivacyMode)} » épinglé — il restera après actualisation.`, 'success');
    }, [pinnedSubs, setAppState, isPrivacyMode]);

    const handleUnpinSub = useCallback((sub: RecurringItem) => {
        const bKey = recurringBillKey(sub);
        const key = subscriptionKey(sub);
        const src = sub.sourceKey?.trim().toLowerCase();
        const mGeneric = isGenericBankingChannelKey(merchantKey(sub.payee));
        const next = pinnedSubs.filter((p) => {
            if (bKey && recurringBillKey(p) === bKey) return false;
            if (!mGeneric && subscriptionKey(p) === key) return false;
            if (src && (p.sourceKey ?? '').trim().toLowerCase() === src) return false;
            return true;
        });
        setAppState({ subscriptions: next });
    }, [pinnedSubs, setAppState]);

    const handleDismissSub = useCallback((sub: RecurringItem) => {
        const dKey = billDismissKey(sub);
        const key = subscriptionKey(sub);
        const bKey = recurringBillKey(sub);
        const src = sub.sourceKey?.trim().toLowerCase();
        const srcSafe = src && !isGenericBankingChannelKey(merchantKey(src)) ? src : '';
        const mGeneric = isGenericBankingChannelKey(merchantKey(sub.payee));
        const nextPinned = pinnedSubs.filter((p) => {
            if (bKey && recurringBillKey(p) === bKey) return false;
            if (!mGeneric && subscriptionKey(p) === key) return false;
            if (src && (p.sourceKey ?? '').trim().toLowerCase() === src) return false;
            return true;
        });
        const isPureManualAbsentFromDetected = Boolean(sub.manual)
            && !detectedByKey.has(bKey)
            && (!src || !detectedByKey.has(src))
            && (!mGeneric ? !detectedByKey.has(key) : true);
        setAppState({
            dismissedSubscriptions: isPureManualAbsentFromDetected
                ? dismissedSubs
                : dismissSubscription(dismissedSubs, {
                    payee: dKey,
                    ...(srcSafe ? { sourceKey: srcSafe } : {}),
                }),
            subscriptions: nextPinned,
        });
        if (inlineRenameKey === stableBillId(sub)) setInlineRenameKey(null);
        setExpandedKey(null);
        showToast(
            isPureManualAbsentFromDetected
                ? `« ${maskPayee(sub.payee, isPrivacyMode)} » supprimé.`
                : `« ${maskPayee(sub.payee, isPrivacyMode)} » retiré de ta liste.`,
            'success',
        );
    }, [dismissedSubs, pinnedSubs, detectedByKey, inlineRenameKey, setAppState, isPrivacyMode]);

    const handleQuickRename = useCallback((sub: RecurringItem, nextNameRaw: string) => {
        const trimmed = nextNameRaw.trim();
        if (!trimmed) return;
        const previousKey = recurringBillKey(sub) || subscriptionKey(sub);
        const sourceKey = sub.sourceKey ?? previousKey;
        const cadence = inferCadenceFromItem(sub);
        const updated: RecurringItem = {
            payee: trimmed,
            averageAmount: sub.averageAmount,
            dayOfMonth: sub.dayOfMonth,
            category: sub.category,
            lastDate: sub.lastDate,
            yearlyCost: sub.yearlyCost,
            kind: classifyRecurringKind(sub),
            cadence,
            ...(sourceKey && sourceKey !== trimmed.toLowerCase() ? { sourceKey } : {}),
            ...(sub.manual ? { manual: true } : {}),
        };
        const next = upsertSubscription(pinnedSubs, updated, previousKey);
        setAppState({ subscriptions: next });
        setInlineRenameKey(null);
        setInlineRenameValue('');
        showToast(`« ${maskPayee(trimmed, isPrivacyMode)} » renommé.`, 'success');
    }, [pinnedSubs, setAppState, isPrivacyMode]);

    const handleAddPickedExpenses = useCallback((items: RecurringItem[]) => {
        if (items.length === 0) return;
        let nextPinned = pinnedSubs;
        let nextDismissed = dismissedSubs;
        for (const item of items) {
            const prevKey = item.sourceKey ?? recurringBillKey(item);
            nextPinned = upsertSubscription(nextPinned, item, prevKey);
            const dKey = billDismissKey(item);
            const sKey = subscriptionKey(item);
            const mGeneric = isGenericBankingChannelKey(merchantKey(item.payee));
            const srcNorm = (item.sourceKey ?? '').trim().toLowerCase();
            nextDismissed = nextDismissed.filter((k) => {
                const norm = k.trim().toLowerCase();
                if (norm === dKey || (srcNorm && norm === srcNorm)) return false;
                if (!mGeneric && norm === sKey) return false;
                return true;
            });
        }
        setAppState({
            subscriptions: nextPinned,
            dismissedSubscriptions: nextDismissed,
        });
        setShowPickPanel(false);
        showToast(
            items.length === 1
                ? `« ${maskPayee(items[0].payee, isPrivacyMode)} » ajouté.`
                /* NOMBRE-NON-MONETAIRE : nombre de dépenses ajoutées en lot */
                : `${items.length} dépenses ajoutées à ton suivi.`,
            'success',
        );
    }, [pinnedSubs, dismissedSubs, setAppState, isPrivacyMode]);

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

    const handleFollowSuggestion = useCallback((s: RecurringSuggestion) => {
        const yearlyCost = s.yearlyCost > 0 ? s.yearlyCost : computeYearlyCost(s.amount, s.cadence);
        const sourceKey = recurringBillKey({ payee: s.payee, averageAmount: s.amount });
        const newItem: RecurringItem = {
            payee: s.payee,
            averageAmount: s.amount,
            yearlyCost,
            category: s.category || 'Autre',
            dayOfMonth: s.dayOfMonth || 1,
            lastDate: s.date,
            kind: s.kind,
            cadence: s.cadence,
            sourceKey,
        };
        const dKey = billDismissKey(newItem);
        const sKey = subscriptionKey(newItem);
        const mGeneric = isGenericBankingChannelKey(merchantKey(s.payee));
        const nextDismissed = dismissedSubs.filter((k) => {
            const norm = k.trim().toLowerCase();
            if (norm === dKey || norm === sourceKey) return false;
            if (!mGeneric && norm === sKey) return false;
            return true;
        });
        setAppState({
            subscriptions: upsertSubscription(pinnedSubs, newItem, sourceKey),
            dismissedSubscriptions: nextDismissed,
        });
        setExpandedKey(stableBillId(newItem));
        showToast(`« ${maskPayee(newItem.payee, isPrivacyMode)} » suivi dans tes charges.`, 'success');
    }, [pinnedSubs, dismissedSubs, setAppState, isPrivacyMode]);

    const handleRestoreSub = useCallback((key: string) => {
        setAppState({ dismissedSubscriptions: restoreSubscription(dismissedSubs, key) });
    }, [dismissedSubs, setAppState]);

    const handleRestoreAllDismissed = useCallback(() => {
        const res = reconcileRecurringBills(transactions, pinnedSubs, [], refDate);
        setAppState({
            dismissedSubscriptions: [],
            subscriptions: res.nextPinned,
        });
        setLastScanStats({
            found: res.newlyFound.length,
            removed: res.removedInactive.length,
            updated: res.updatedCount,
        });
        showToast('Toutes les charges écartées ont été restaurées.', 'success');
    }, [transactions, pinnedSubs, refDate, setAppState]);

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
                        const isInactive = pinned && inactiveKeySet.has(recurringBillKey(sub) || subscriptionKey(sub));
                        const maskedName = maskPayee(sub.payee, isPrivacyMode);

                        return (
                            <li
                                key={rowKey}
                                data-bill-key={rowKey}
                                className={`gf-row group rounded-xl border p-3 transition-colors ${
                                    isExpanded
                                        ? 'border-bordure-champ bg-surface-douce'
                                        : isInactive
                                            ? 'border-alerte-texte/40 bg-alerte-fond/25'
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
                                                {isInactive ? (
                                                    <span className="inline-flex items-center px-2 py-0.5 rounded-full border border-alerte-texte/40 bg-alerte-fond text-[11px] font-semibold text-alerte-texte">
                                                        Plus actif
                                                    </span>
                                                ) : detected && (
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

                                    <div className="flex flex-wrap items-center justify-end gap-1.5 shrink-0">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                if (inlineRenameKey === rowKey) {
                                                    setInlineRenameKey(null);
                                                    setInlineRenameValue('');
                                                } else {
                                                    setInlineRenameKey(rowKey);
                                                    setInlineRenameValue(sub.payee);
                                                }
                                            }}
                                            aria-label={`Renommer ${maskedName}`}
                                            aria-expanded={inlineRenameKey === rowKey}
                                            className="touch-target min-h-11 text-tiny text-ink-200 hover:text-ink-50 px-3 py-1.5 rounded-full border border-bordure bg-fond hover:bg-surface-douce focus-ring"
                                        >
                                            Renommer
                                        </button>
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
                                                className="touch-target min-h-11 text-tiny text-ink-200 hover:text-ink-50 px-3 py-1.5 rounded-full border border-bordure bg-fond hover:bg-surface-douce focus-ring"
                                            >
                                                Épingler
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            onClick={() => handleDismissSub(sub)}
                                            aria-label={`${maskedName} n'est pas un abonnement`}
                                            title="Retirer de la liste"
                                            className="touch-target min-h-11 text-tiny text-ink-300 hover:text-erreur-texte px-3 py-1.5 rounded-full border border-bordure bg-fond hover:bg-erreur-fond focus-ring"
                                        >
                                            Retirer
                                        </button>
                                    </div>
                                </div>

                                {inlineRenameKey === rowKey && (
                                    <form
                                        onSubmit={(e) => {
                                            e.preventDefault();
                                            handleQuickRename(sub, inlineRenameValue);
                                        }}
                                        className="mt-2.5 pt-2.5 border-t border-bordure flex flex-wrap items-center gap-2"
                                    >
                                        <input
                                            type="text"
                                            value={inlineRenameValue}
                                            onChange={(e) => setInlineRenameValue(e.target.value)}
                                            aria-label={`Nouveau nom pour ${maskedName}`}
                                            placeholder="Nouveau nom…"
                                            autoFocus
                                            required
                                            className="touch-target min-h-11 flex-1 min-w-[180px] rounded-xl border border-bordure-champ bg-fond px-3 py-1.5 text-body text-ink-50 focus-ring"
                                        />
                                        <button
                                            type="submit"
                                            disabled={!inlineRenameValue.trim()}
                                            className="touch-target min-h-11 px-4 py-1.5 rounded-full border border-bordure-champ bg-surface text-tiny font-bold text-ink-50 hover:bg-fond disabled:opacity-50 focus-ring"
                                        >
                                            Valider
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setInlineRenameKey(null);
                                                setInlineRenameValue('');
                                            }}
                                            className="touch-target min-h-11 px-3 py-1.5 rounded-full border border-bordure bg-fond text-tiny text-ink-300 hover:text-ink-50 focus-ring"
                                        >
                                            Annuler
                                        </button>
                                    </form>
                                )}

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

    return (
        <div className="space-y-4 sm:space-y-5 animate-fade-in pb-16">
            <ConfirmModal
                isOpen={confirmClearAll}
                onConfirm={handleClearAll}
                onCancel={() => setConfirmClearAll(false)}
                title="Tout effacer ?"
                message="Supprimer toutes les charges enregistrées et réinitialiser les éléments écartés ?"
                confirmLabel="Tout effacer"
            />

            {/* En-tête épuré : détection réelle, ajout manuel, nettoyage des inactives */}
            <section aria-labelledby="planning-synthese-titre" className="gf-terminal-card flex flex-col gap-4 bg-surface p-4 sm:p-5 rounded-card border border-bordure">
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                    <div>
                        <h2 id="planning-synthese-titre" className="text-[17px] lg:text-[18px] font-semibold text-ink-50">
                            Charges fixes et abonnements
                        </h2>
                        <p className="text-tiny text-ink-400">
                            {/* NOMBRE-NON-MONETAIRE : nombre de charges et abonnements */}
                            {fixedBills.length} fixe{fixedBills.length > 1 ? 's' : ''}
                            {' · '}
                            {subscriptionBills.length} abonnement{subscriptionBills.length > 1 ? 's' : ''}
                        </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            aria-expanded={showPickPanel}
                            onClick={() => {
                                setShowPickPanel((v) => !v);
                                setShowDiscoverPanel(false);
                                setShowAddPanel(false);
                            }}
                            className="touch-target min-h-11 px-4 py-2 rounded-full border border-bordure-champ bg-surface-douce hover:bg-fond text-tiny font-semibold text-ink-50 focus-ring"
                        >
                            Choisir dans mes dépenses
                        </button>
                        <button
                            type="button"
                            aria-expanded={showDiscoverPanel}
                            onClick={handleSearchAndReconcile}
                            className="touch-target min-h-11 px-4 py-2 rounded-full border border-bordure bg-fond hover:bg-surface-douce text-tiny font-semibold text-ink-200 focus-ring"
                        >
                            Chercher mes charges
                        </button>
                        <button
                            type="button"
                            aria-expanded={showAddPanel}
                            onClick={() => {
                                setShowAddPanel((v) => !v);
                                setShowPickPanel(false);
                                setShowDiscoverPanel(false);
                            }}
                            className="touch-target min-h-11 px-4 py-2 rounded-full border border-bordure bg-fond hover:bg-surface-douce text-tiny font-semibold text-ink-200 focus-ring"
                        >
                            + Ajouter
                        </button>
                        {(pinnedSubs.length > 0 || dismissedSubs.length > 0) && (
                            <button
                                type="button"
                                onClick={() => setConfirmClearAll(true)}
                                className="touch-target min-h-11 px-3.5 py-2 rounded-full border border-bordure bg-fond hover:bg-erreur-fond text-tiny text-ink-300 hover:text-erreur-texte focus-ring"
                            >
                                Tout effacer
                            </button>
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
            </section>

            {showPickPanel && (
                <PickTransactionsPanel
                    transactions={transactions}
                    activeBills={activeSubs}
                    refDate={refDate}
                    isPrivacyMode={isPrivacyMode}
                    onAddSelected={handleAddPickedExpenses}
                    onClose={() => setShowPickPanel(false)}
                />
            )}

            {showDiscoverPanel && (
                <DiscoverBillsPanel
                    transactions={transactions}
                    activeBills={activeSubs}
                    dismissedKeys={dismissedSubs}
                    refDate={refDate}
                    isPrivacyMode={isPrivacyMode}
                    scanStats={lastScanStats}
                    onFollowSuggestion={handleFollowSuggestion}
                    onRestoreDismissed={handleRestoreSub}
                    onRestoreAllDismissed={handleRestoreAllDismissed}
                    onClose={() => setShowDiscoverPanel(false)}
                />
            )}

            {showAddPanel && (
                <AddRecurringPanel
                    todayIso={todayIso}
                    onAdd={handleAddManualSub}
                    onCancel={() => setShowAddPanel(false)}
                />
            )}

            {/* Alerte ciblée quand d'anciennes charges enregistrées ne passent plus dans les transactions */}
            {inactivePinnedBills.length > 0 && (
                <section aria-label="Charges qui n'ont plus lieu" className="gf-terminal-card rounded-card border border-alerte-texte/40 bg-alerte-fond/40 p-4 flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                        <h3 className="text-body font-semibold text-alerte-texte">
                            {/* NOMBRE-NON-MONETAIRE : nombre d'anciennes charges inactives */}
                            {inactivePinnedBills.length} ancienne{inactivePinnedBills.length > 1 ? 's' : ''} charge{inactivePinnedBills.length > 1 ? 's' : ''} qui n&apos;{inactivePinnedBills.length > 1 ? 'ont' : 'a'} plus lieu
                        </h3>
                        <p className="text-tiny text-ink-300">
                            {inactivePinnedBills.map((b, i) => (
                                <React.Fragment key={stableBillId(b)}>
                                    {i > 0 ? ', ' : ''}
                                    <PrivateText as="span" className="font-medium text-ink-100">{b.payee}</PrivateText>
                                </React.Fragment>
                            ))}
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={handleRemoveInactive}
                        className="touch-target min-h-11 px-4 py-2 rounded-full border border-alerte-texte/40 bg-surface text-tiny font-bold text-alerte-texte hover:bg-fond focus-ring shrink-0"
                    >
                        {/* NOMBRE-NON-MONETAIRE : nombre d'anciennes charges à retirer */}
                        Supprimer les inactives ({inactivePinnedBills.length})
                    </button>
                </section>
            )}

            <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_360px] items-start">
                <div className="space-y-4 min-w-0">
                    {activeSubs.length === 0 ? (
                        <Card className="gf-terminal-card" title="Liste des charges et abonnements">
                            <p className="text-meta text-ink-400 py-8 text-center">
                                Aucune charge fixe ni abonnement détecté pour l&apos;instant. Clique sur « Chercher mes charges » ou « + Ajouter ».
                            </p>
                        </Card>
                    ) : (
                        <>
                            {renderBillListSection(
                                'Charges fixes essentielles',
                                'gf-alloc-celi',
                                fixedBills,
                                fixedMonthly,
                                fixedYearly,
                                'Aucune charge fixe essentielle suivie.',
                            )}
                            {renderBillListSection(
                                'Abonnements',
                                'gf-alloc-immo',
                                subscriptionBills,
                                subsMonthly,
                                subsYearly,
                                'Aucun abonnement suivi.',
                            )}
                        </>
                    )}

                    {!showDiscoverPanel && dismissedSubs.length > 0 && (
                        <details className="gf-terminal-card rounded-card border border-bordure bg-surface px-4 py-2.5 text-tiny text-ink-400">
                            <summary className="cursor-pointer touch-target min-h-11 focus-ring rounded-sm inline-flex items-center">
                                {/* NOMBRE-NON-MONETAIRE : nombre d'éléments écartés */}
                                {dismissedSubs.length} élément(s) écarté(s) ou annulé(s)
                            </summary>
                            <ul className="mt-2 space-y-1.5 pb-1">
                                {dismissedSubs.map((key) => {
                                    const label = (key.split('|')[0] ?? key).trim() || key;
                                    return (
                                        <li key={key} className="gf-row flex items-center justify-between gap-2 px-2 py-1 rounded-lg">
                                            <PrivateText className="text-ink-300 truncate">{label}</PrivateText>
                                            <button
                                                type="button"
                                                onClick={() => handleRestoreSub(key)}
                                                aria-label={`Réafficher ${maskPayee(label, isPrivacyMode)} dans les abonnements détectés`}
                                                className="touch-target min-h-11 text-tiny text-ink-300 hover:text-ink-50 px-3 py-1.5 rounded-full border border-bordure bg-surface-douce focus-ring"
                                            >
                                                Réafficher
                                            </button>
                                        </li>
                                    );
                                })}
                            </ul>
                        </details>
                    )}
                </div>

                {/* Échéancier chronologique du mois (simple et direct) */}
                <div className="space-y-4 min-w-0">
                    <Card className="gf-terminal-card" title="Échéancier du mois">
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

                        {timelineOccurrences.length === 0 ? (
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
                        )}
                    </Card>
                </div>
            </div>
        </div>
    );
};
