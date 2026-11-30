import React, { useCallback, useMemo, useState } from 'react';
import { logError } from '../services/errorLogger';
import { messageErreurIa } from '../services/messageErreurIa';
// [PRIV-PAYEE-MODE-DISCRET] Un nom d'abonnement EST un nom de marchand (décision Marc 2026-08-17).
import { PrivateText } from './ui/PrivateText';
import { maskPayee } from '../utils/privacyAria';
import { Transaction, RecurringItem } from '../types';
import { Card } from './ui/Card';
import { Icon, type IconName } from './ui/Icon';
import { PrivateAmount } from './ui/PrivateAmount';
// Phase 4 A5: bascule sur services/gemini.ts (Gemini 2.5 Flash-Lite)
import { detectSubscriptionsAI } from '../services/gemini';
// [TX-SUBSCRIPTIONS] Abonnements fantômes : hausse de prix silencieuse, service qui a cessé d'être
// débité. Modules PURS et légers (aucune dépendance) — dérivés des profils de récurrence.
import { buildMerchantProfiles, merchantKey } from '../services/transactions/merchantProfile';
import { detectSubscriptionAlerts, type SubscriptionAlertInput } from '../services/transactions/subscriptionAlerts';
import {
    computeRecurringBillMonthSummary,
    detectRecurringBills,
    occurrencesInCalendarMonth,
    recurringBillKey,
    type DetectedRecurringBill,
    type RecurringCadence,
} from '../services/recurringBills';
import { showToast } from './ui/Toast';
import { formatCAD, formatPercent } from '../utils/format';
import { useFinanceStore } from '../store/useFinanceStore';
import { useTodayIsoLocal } from '../hooks/useSimulationParams';
import {
    mergeSubscriptions,
    addSubscription,
    removeSubscription,
    isPinned,
    subscriptionKey,
    dismissSubscription,
    restoreSubscription,
    monthlyEquivalent,
    totalMonthlyCost,
    totalYearlyCost,
    isAnnualSubscription,
} from '../utils/subscriptions';

/** Icône ligne d'un abonnement selon le marchand (sobre, remplace les emoji). */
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

const FIXED_CATEGORY_SET = new Set([
    'logement', 'assurances', 'assurance', 'frais bancaires', 'hydro', 'energir',
    'loyer', 'hypotheque', 'taxes', 'garderie', 'pret',
]);

function inferKind(item: RecurringItem | DetectedRecurringBill): 'fixe' | 'abonnement' {
    if ('kind' in item && item.kind) return item.kind;
    const text = `${item.category ?? ''} ${item.payee ?? ''}`
        .normalize('NFD')
        .replace(/\p{Diacritic}/gu, '')
        .toLowerCase();
    for (const kw of FIXED_CATEGORY_SET) {
        if (text.includes(kw)) return 'fixe';
    }
    return 'abonnement';
}

function cadenceLabelFor(item: RecurringItem | DetectedRecurringBill): string {
    if ('cadence' in item && item.cadence) return CADENCE_LABELS[item.cadence];
    return isAnnualSubscription(item) ? 'Annuel' : 'Mensuel';
}

// [PH4-F] référence stable pour le fallback (évite une nouvelle [] à chaque render → recompute du useMemo).
const EMPTY_SUBS: RecurringItem[] = [];
/** [SUBS-TAB] Référence stable — même raison que EMPTY_SUBS (évite un re-render par tick). */
const EMPTY_DISMISSED: string[] = [];

type FilterKind = 'all' | 'fixe' | 'abonnement';

interface PlanningProps {
    transactions: Transaction[];
    apiKey?: string;
}

export const Planning: React.FC<PlanningProps> = ({ transactions, apiKey }) => {
    const [currentDate, setCurrentDate] = useState(new Date());
    const [filterKind, setFilterKind] = useState<FilterKind>('all');
    const [isAnalyzing, setIsAnalyzing] = useState(false);
    const [aiSubs, setAiSubs] = useState<RecurringItem[] | null>(null);
    // [PH4-F] abonnements ÉPINGLÉS (persistés dans le store) — survivent au reload sans re-détection IA.
    const isPrivacyMode = useFinanceStore(s => s.isPrivacyMode);
    const pinnedSubs = useFinanceStore(s => s.subscriptions) ?? EMPTY_SUBS;
    // [SUBS-TAB] Marchands explicitement écartés (« pas un abonnement ») — choix Marc : « ne plus
    // jamais le proposer ». Sans ça, un faux positif revenait à CHAQUE actualisation.
    const dismissedSubs = useFinanceStore(s => s.dismissedSubscriptions) ?? EMPTY_DISMISSED;
    const setAppState = useFinanceStore(s => s.setAppState);
    const todayIso = useTodayIsoLocal();

    const refDate = useMemo(() => {
        const [y, m, d] = todayIso.split('-').map(Number);
        return y && m && d ? new Date(y, m - 1, d) : new Date();
    }, [todayIso]);

    const detectedBills = useMemo(
        () => detectRecurringBills(transactions, refDate),
        [transactions, refDate],
    );

    const detectedByKey = useMemo(() => {
        const map = new Map<string, DetectedRecurringBill>();
        for (const b of detectedBills) {
            map.set(recurringBillKey(b), b);
            const subK = subscriptionKey(b);
            if (!map.has(subK)) map.set(subK, b);
        }
        return map;
    }, [detectedBills]);

    // [TX-SUBSCRIPTIONS] Alertes sur les abonnements RECONNUS (profil de récurrence) : prix qui monte
    // sans qu'on l'ait vu passer, service qui a cessé d'être débité. Ce sont des invitations à
    // regarder, pas des verdicts — un « arrêté » peut être un simple retard de prélèvement.
    const subscriptionAlerts = useMemo(() => {
        const spends = transactions
            .filter(t => t.amount < 0 && !t.isTransfer && !t.isDuplicate)
            .map(t => ({ payee: t.payee, amount: t.amount, date: t.date }));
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

    // [PH4-F] liste affichée = abos ÉPINGLÉS (persistés) + DÉTECTÉS non déjà épinglés (dédup par marchand),
    // enrichis des métadonnées détectées (statut payé ce mois-ci, cadence, prochaine échéance).
    const activeSubs = useMemo(() => {
        const merged = mergeSubscriptions(pinnedSubs, aiSubs || detectedBills, dismissedSubs);
        return merged.map((sub) => {
            const enriched = detectedByKey.get(recurringBillKey(sub)) ?? detectedByKey.get(subscriptionKey(sub));
            if ('cadence' in sub && (sub as DetectedRecurringBill).cadence) {
                return sub as DetectedRecurringBill;
            }
            if (enriched) {
                return {
                    ...enriched,
                    payee: sub.payee,
                    averageAmount: sub.averageAmount,
                    yearlyCost: sub.yearlyCost,
                    category: sub.category || enriched.category,
                    dayOfMonth: sub.dayOfMonth || enriched.dayOfMonth,
                };
            }
            return sub;
        });
    }, [pinnedSubs, aiSubs, detectedBills, dismissedSubs, detectedByKey]);

    const filteredSubs = useMemo(() => {
        if (filterKind === 'all') return activeSubs;
        return activeSubs.filter((sub) => inferKind(sub) === filterKind);
    }, [activeSubs, filterKind]);

    const monthSummary = useMemo(
        () => computeRecurringBillMonthSummary(activeSubs, transactions, refDate),
        [activeSubs, transactions, refDate],
    );

    const handlePinSub = useCallback((sub: RecurringItem) => {
        if (isPinned(pinnedSubs, sub)) return;
        setAppState({ subscriptions: addSubscription(pinnedSubs, sub) });
        showToast(`« ${maskPayee(sub.payee, isPrivacyMode)} » épinglé — il restera après actualisation.`, 'success');
    }, [pinnedSubs, setAppState, isPrivacyMode]);

    const handleUnpinSub = useCallback((sub: RecurringItem) => {
        setAppState({ subscriptions: removeSubscription(pinnedSubs, subscriptionKey(sub)) });
    }, [pinnedSubs, setAppState]);

    // [SUBS-TAB] « Ce n'est pas un abonnement » — définitif, mais RÉVERSIBLE. On désépingle EN MÊME TEMPS.
    const handleDismissSub = useCallback((sub: RecurringItem) => {
        setAppState({
            dismissedSubscriptions: dismissSubscription(dismissedSubs, sub),
            subscriptions: removeSubscription(pinnedSubs, subscriptionKey(sub)),
        });
        showToast(`« ${maskPayee(sub.payee, isPrivacyMode)} » ne sera plus proposé comme abonnement.`, 'success');
    }, [dismissedSubs, pinnedSubs, setAppState, isPrivacyMode]);

    const handleRestoreSub = useCallback((key: string) => {
        setAppState({ dismissedSubscriptions: restoreSubscription(dismissedSubs, key) });
    }, [dismissedSubs, setAppState]);

    // [PLANNING-ANNUAL-SUB-12X] Totaux dérivés de `yearlyCost` (source de vérité annualisée).
    const { totalMonthly, totalYearly } = useMemo(() => ({
        totalMonthly: totalMonthlyCost(activeSubs),
        totalYearly: totalYearlyCost(activeSubs),
    }), [activeSubs]);

    const calendarDays = useMemo(() => {
        const year = currentDate.getFullYear();
        const month = currentDate.getMonth();
        const firstDay = new Date(year, month, 1);
        const lastDay = new Date(year, month + 1, 0);
        const days: Array<Date | null> = [];
        const startPadding = firstDay.getDay() === 0 ? 6 : firstDay.getDay() - 1;
        for (let i = 0; i < startPadding; i++) days.push(null);
        for (let d = 1; d <= lastDay.getDate(); d++) days.push(new Date(year, month, d));
        return days;
    }, [currentDate]);

    const billsByDay = useMemo(() => {
        const year = currentDate.getFullYear();
        const month = currentDate.getMonth();
        const map = new Map<number, Array<RecurringItem | DetectedRecurringBill>>();
        for (const sub of activeSubs) {
            const days = occurrencesInCalendarMonth(sub, year, month);
            for (const d of days) {
                const list = map.get(d);
                if (list) list.push(sub);
                else map.set(d, [sub]);
            }
        }
        return map;
    }, [activeSubs, currentDate]);

    const changeMonth = (delta: number) => {
        const newDate = new Date(currentDate);
        newDate.setMonth(newDate.getMonth() + delta);
        setCurrentDate(newDate);
    };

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

    return (
        <div className="space-y-4 sm:space-y-5 animate-fade-in pb-16">
            <div className="gf-terminal-card flex flex-col gap-4 bg-surface p-4 sm:p-5 rounded-card border border-bordure">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-[17px] lg:text-[18px] font-semibold text-ink-50">Charges fixes et abonnements</h2>
                    <span className="text-tiny text-ink-400">
                        {/* NOMBRE-NON-MONETAIRE : nombre de récurrences suivies */}
                        {activeSubs.length} élément{activeSubs.length > 1 ? 's' : ''} suivi{activeSubs.length > 1 ? 's' : ''}
                    </span>
                </div>
                <div className="gf-quote-strip grid grid-cols-2 lg:grid-cols-4 rounded-xl border border-bordure bg-fond">
                    <div className="gf-quote-cell text-right px-3.5 py-2.5">
                        <div className="text-tiny uppercase text-ink-400 font-bold">Fixe mensuel</div>
                        <PrivateAmount as="div" className="font-mono text-lg sm:text-xl font-bold text-ink-50 tabular-nums">{formatCAD(totalMonthly)}</PrivateAmount>
                    </div>
                    <div className="gf-quote-cell text-right px-3.5 py-2.5">
                        <div className="text-tiny uppercase text-ink-400 font-bold">Payé ce mois</div>
                        <PrivateAmount as="div" className="font-mono text-lg sm:text-xl font-bold text-succes-texte tabular-nums">{formatCAD(monthSummary.paidThisMonthTotal)}</PrivateAmount>
                    </div>
                    <div className="gf-quote-cell text-right px-3.5 py-2.5">
                        <div className="text-tiny uppercase text-ink-400 font-bold">Reste ce mois</div>
                        <PrivateAmount as="div" className="font-mono text-lg sm:text-xl font-bold text-alerte-texte tabular-nums">{formatCAD(monthSummary.remainingThisMonthTotal)}</PrivateAmount>
                    </div>
                    <div className="gf-quote-cell text-right px-3.5 py-2.5">
                        <div className="text-tiny uppercase text-ink-400 font-bold">Coût annuel</div>
                        <PrivateAmount as="div" className="font-mono text-lg sm:text-xl font-bold text-ink-200 tabular-nums">{formatCAD(totalYearly)}</PrivateAmount>
                    </div>
                </div>
            </div>

            {dismissedSubs.length > 0 && (
                <details className="gf-terminal-card px-4 py-2.5 text-tiny text-ink-400">
                    <summary className="cursor-pointer touch-target min-h-11 focus-ring rounded-sm inline-flex items-center">
                        {/* NOMBRE-NON-MONETAIRE : nombre de marchands écartés */}
                        {dismissedSubs.length} marchand(s) écarté(s) — « pas un abonnement »
                    </summary>
                    <ul className="mt-2 space-y-1">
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

            <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
                <div className="xl:col-span-1 space-y-5">
                    <Card
                        className="gf-terminal-card"
                        title="Abonnements & Récurrents"
                        action={
                            <div className="flex items-center gap-2">
                                {!aiSubs ? (
                                    <button
                                        type="button"
                                        onClick={handleAiAnalysis}
                                        disabled={isAnalyzing}
                                        className="touch-target min-h-11 gf-chip gf-chip-active text-tiny px-3.5 py-1.5 rounded-full font-bold disabled:opacity-50 focus-ring"
                                    >
                                        {isAnalyzing ? '...' : 'IA'}
                                    </button>
                                ) : (
                                    <button
                                        type="button"
                                        onClick={() => setAiSubs(null)}
                                        className="touch-target min-h-11 gf-chip text-tiny bg-surface-douce border border-bordure px-3.5 py-1.5 rounded-full text-ink-300 hover:text-ink-50 focus-ring"
                                    >
                                        Reset
                                    </button>
                                )}
                            </div>
                        }
                    >
                        <div className="flex flex-wrap items-center gap-1.5 mb-3" role="group" aria-label="Filtrer par type">
                            {(
                                [
                                    { id: 'all', label: 'Tous' },
                                    { id: 'fixe', label: 'Charges fixes' },
                                    { id: 'abonnement', label: 'Abonnements' },
                                ] as const
                            ).map((tab) => (
                                <button
                                    key={tab.id}
                                    type="button"
                                    aria-pressed={filterKind === tab.id}
                                    onClick={() => setFilterKind(tab.id)}
                                    className={`touch-target min-h-11 px-3 py-1.5 rounded-xl border text-tiny font-semibold transition-colors focus-ring ${
                                        filterKind === tab.id
                                            ? 'border-bordure-champ bg-surface-douce text-ink-50'
                                            : 'border-bordure bg-fond text-ink-300 hover:bg-surface-douce'
                                    }`}
                                >
                                    {tab.label}
                                </button>
                            ))}
                        </div>

                        {subscriptionAlerts.length > 0 && (
                            <ul className="space-y-2 mb-3">
                                {subscriptionAlerts.map((a) => (
                                    <li
                                        key={`${a.kind}-${a.merchantKey}`}
                                        className={`rounded-xl border p-2.5 text-meta ${a.kind === 'price_rise' ? 'gf-delta-amber border-alerte-texte/35 bg-alerte-fond/60' : 'border-repere/35 bg-surface-douce'}`}
                                    >
                                        <PrivateText className="font-bold text-ink-100 truncate">{a.label}</PrivateText>
                                        {a.kind === 'price_rise' ? (
                                            <div className="text-ink-300">
                                                Le prix a monté de <PrivateAmount>{formatPercent((a.risePct ?? 0) * 100, 0)}</PrivateAmount> —{' '}
                                                <PrivateAmount>{formatCAD(a.baselineAmount)}</PrivateAmount> puis{' '}
                                                <PrivateAmount>{formatCAD(a.latestAmount)}</PrivateAmount>.{' '}
                                                <span className="text-ink-400">
                                                    Soit <PrivateAmount>{formatCAD(a.yearlyCostAtLatest)}</PrivateAmount> par an au tarif actuel.
                                                </span>
                                            </div>
                                        ) : (
                                            <div className="text-ink-300">
                                                {/* NOMBRE-NON-MONETAIRE : jours depuis dernier débit */}
                                                Plus débité depuis {a.daysSinceLast} jours — arrêté, ou prélèvement en retard ?{' '}
                                                <span className="text-ink-400">
                                                    <PrivateAmount>{formatCAD(a.yearlyCostAtLatest)}</PrivateAmount> par an s&apos;il reprend.
                                                </span>
                                            </div>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        )}

                        <div className="space-y-2 max-h-[520px] overflow-y-auto pr-1 custom-scrollbar">
                            {filteredSubs.map((sub, idx) => {
                                const detected = 'paidThisMonth' in sub ? (sub as DetectedRecurringBill) : undefined;
                                const isPaid = detected?.paidThisMonth ?? false;
                                const hasRemaining = (detected?.remainingThisMonthAmount ?? 0) > 0;
                                const cadenceTxt = cadenceLabelFor(sub);
                                return (
                                    <div
                                        key={recurringBillKey(sub) || idx}
                                        className="gf-row group flex flex-wrap sm:flex-nowrap justify-between items-center gap-2.5 p-3 bg-surface-douce rounded-xl border border-bordure hover:border-bordure-champ transition-colors"
                                    >
                                        <div className="flex items-center gap-3 min-w-0 flex-1">
                                            <div className="w-8 h-8 rounded-lg bg-fond border border-bordure flex items-center justify-center shrink-0">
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
                                                                isPaid && !hasRemaining
                                                                    ? 'border-succes-texte/30 bg-succes-fond text-succes-texte'
                                                                    : hasRemaining
                                                                        ? 'border-bordure bg-fond text-ink-300'
                                                                        : 'border-bordure bg-fond text-ink-400'
                                                            }`}
                                                        >
                                                            {isPaid && !hasRemaining ? 'Payé' : hasRemaining ? 'À venir' : cadenceTxt}
                                                        </span>
                                                    )}
                                                </div>
                                                <div className="text-tiny text-ink-400 mt-0.5">
                                                    {/* NOMBRE-NON-MONETAIRE : jour du mois et cadence */}
                                                    {cadenceTxt} · le {sub.dayOfMonth}
                                                </div>
                                            </div>
                                        </div>

                                        <div className="flex items-center gap-1.5 shrink-0 ml-auto">
                                            {isPinned(pinnedSubs, sub) ? (
                                                <button
                                                    type="button"
                                                    onClick={() => handleUnpinSub(sub)}
                                                    aria-label={`Désépingler ${maskPayee(sub.payee, isPrivacyMode)}`}
                                                    title="Épinglé — cliquer pour retirer"
                                                    className="touch-target min-h-11 text-tiny font-semibold text-ink-50 hover:text-erreur-texte px-2.5 py-1.5 rounded-full border border-bordure bg-fond transition-colors focus-ring"
                                                >
                                                    Épinglé
                                                </button>
                                            ) : (
                                                <button
                                                    type="button"
                                                    onClick={() => handlePinSub(sub)}
                                                    aria-label={`Épingler ${maskPayee(sub.payee, isPrivacyMode)}`}
                                                    title="Épingler — le garder après actualisation"
                                                    className="touch-target min-h-11 text-tiny text-ink-300 hover:text-ink-50 px-2.5 py-1.5 rounded-full border border-bordure/60 bg-fond/60 transition-all md:opacity-0 md:group-hover:opacity-100 focus:opacity-100 focus-ring"
                                                >
                                                    Épingler
                                                </button>
                                            )}
                                            <button
                                                type="button"
                                                onClick={() => handleDismissSub(sub)}
                                                aria-label={`${maskPayee(sub.payee, isPrivacyMode)} n'est pas un abonnement`}
                                                title="Ce n'est pas un abonnement — ne plus le proposer"
                                                className="touch-target min-h-11 text-tiny text-ink-400 hover:text-erreur-texte px-2.5 py-1.5 rounded-full transition-all md:opacity-0 md:group-hover:opacity-100 focus:opacity-100 focus-ring"
                                            >
                                                Pas un abo
                                            </button>
                                            <div className="text-right min-w-[68px]">
                                                <PrivateAmount as="div" className="font-mono font-bold text-ink-50 tabular-nums">
                                                    {formatCAD(monthlyEquivalent(sub))}
                                                </PrivateAmount>
                                                <div className="text-tiny text-ink-400">/mois</div>
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                            {activeSubs.length === 0 && (
                                <div className="text-center text-ink-400 py-10">Aucun abonnement détecté.</div>
                            )}
                            {activeSubs.length > 0 && filteredSubs.length === 0 && (
                                <div className="text-center text-ink-400 py-8">Aucun élément dans ce filtre.</div>
                            )}
                        </div>
                    </Card>
                </div>

                <div className="xl:col-span-1 space-y-5">
                    <Card className="gf-terminal-card" title="Calendrier des Factures">
                        <div className="flex justify-between items-center mb-4 bg-surface-douce border border-bordure p-1.5 rounded-xl">
                            <button
                                type="button"
                                onClick={() => changeMonth(-1)}
                                aria-label="Mois précédent"
                                className="touch-target min-h-11 min-w-11 flex items-center justify-center hover:bg-fond rounded-lg text-ink-300 focus-ring"
                            >
                                ◀
                            </button>
                            <h2 className="text-body font-bold text-ink-50 capitalize">
                                {currentDate.toLocaleString('fr-CA', { month: 'long', year: 'numeric' })}
                            </h2>
                            <button
                                type="button"
                                onClick={() => changeMonth(1)}
                                aria-label="Mois suivant"
                                className="touch-target min-h-11 min-w-11 flex items-center justify-center hover:bg-fond rounded-lg text-ink-300 focus-ring"
                            >
                                ▶
                            </button>
                        </div>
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
                                const dailyTotal = bills.reduce((s, b) => s + b.averageAmount, 0);
                                return (
                                    <div
                                        key={`day-${day}`}
                                        className={`aspect-square rounded-lg border flex flex-col items-center justify-center relative transition-colors ${
                                            isToday
                                                ? 'border-bordure-champ bg-surface-douce'
                                                : hasBills
                                                    ? 'border-erreur-texte/35 bg-erreur-fond/40'
                                                    : 'bg-fond/60 border-bordure'
                                        }`}
                                    >
                                        {/* NOMBRE-NON-MONETAIRE : numéro du jour dans le calendrier */}
                                        <span className={`text-meta font-bold ${isToday ? 'text-ink-50' : 'text-ink-400'}`}>{day}</span>
                                        {hasBills && (
                                            <div className="mt-1 text-center">
                                                <div className="text-tiny font-mono font-bold text-ink-50 leading-none tabular-nums">
                                                    <PrivateAmount>{formatCAD(dailyTotal)}</PrivateAmount>
                                                </div>
                                                <div className="flex gap-0.5 justify-center mt-0.5">
                                                    {bills.slice(0, 3).map((b, bi) => (
                                                        <div key={bi} className="w-1 h-1 rounded-full bg-erreur-texte" title={maskPayee(b.payee, isPrivacyMode)} />
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </Card>
                </div>
            </div>
        </div>
    );
};
