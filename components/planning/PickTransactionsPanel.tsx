import React, { useCallback, useMemo, useState } from 'react';
import type { RecurringItem, Transaction } from '../../types';
import { Card } from '../ui/Card';
import { Icon } from '../ui/Icon';
import { PrivateAmount } from '../ui/PrivateAmount';
import { PrivateText } from '../ui/PrivateText';
import { formatCAD } from '../../utils/format';
import { maskPayee } from '../../utils/privacyAria';
import { computeYearlyCost, subscriptionKey, type SubscriptionCadence } from '../../utils/subscriptions';
import {
    listSelectableExpensesForRecurring,
    recurringBillKey,
    type RecurringSuggestion,
} from '../../services/recurringBills';
import { RECURRING_CADENCE_OPTIONS } from './recurringShared';

interface PickTransactionsPanelProps {
    transactions: readonly Transaction[];
    activeBills: readonly RecurringItem[];
    refDate: Date;
    isPrivacyMode: boolean;
    onAddSelected: (items: RecurringItem[]) => void;
    onClose: () => void;
    embedded?: boolean;
}

interface SelectedDraft {
    suggestion: RecurringSuggestion;
    customPayee: string;
    kind: 'fixe' | 'abonnement';
    cadence: SubscriptionCadence;
}

/**
 * Panneau de sélection manuelle des dépenses réelles : permet de cocher n'importe quelle
 * dépense (y compris un virement Interac), la renommer avant ajout et choisir son type.
 */
export const PickTransactionsPanel: React.FC<PickTransactionsPanelProps> = ({
    transactions,
    activeBills,
    refDate,
    isPrivacyMode,
    onAddSelected,
    onClose,
    embedded = false,
}) => {
    const [query, setQuery] = useState('');
    const [filterMode, setFilterMode] = useState<'unfollowed' | 'all'>('unfollowed');
    const [selectedMap, setSelectedMap] = useState<Record<string, SelectedDraft>>({});

    const activeKeySet = useMemo(() => {
        const set = new Set<string>();
        for (const bill of activeBills) {
            const bKey = recurringBillKey(bill);
            if (bKey) set.add(bKey);
            const sKey = subscriptionKey(bill);
            if (sKey) set.add(sKey);
            if (bill.sourceKey) set.add(bill.sourceKey.trim().toLowerCase());
        }
        return set;
    }, [activeBills]);

    const allExpenses = useMemo(
        () => listSelectableExpensesForRecurring(transactions, query, refDate, 100),
        [transactions, query, refDate],
    );

    const isSuggestionTracked = useCallback((s: RecurringSuggestion): boolean => {
        const bKey = recurringBillKey({ payee: s.payee, averageAmount: s.amount });
        const sKey = subscriptionKey({ payee: s.payee });
        return activeKeySet.has(bKey) || activeKeySet.has(sKey);
    }, [activeKeySet]);

    const visibleExpenses = useMemo(() => {
        if (filterMode === 'all') return allExpenses;
        return allExpenses.filter((s) => !isSuggestionTracked(s) || Boolean(selectedMap[s.id]));
    }, [allExpenses, filterMode, isSuggestionTracked, selectedMap]);

    const selectedDrafts = useMemo(() => Object.values(selectedMap), [selectedMap]);

    const toggleSelect = (s: RecurringSuggestion) => {
        setSelectedMap((prev) => {
            if (prev[s.id]) {
                const next = { ...prev };
                delete next[s.id];
                return next;
            }
            return {
                ...prev,
                [s.id]: {
                    suggestion: s,
                    customPayee: s.payee,
                    kind: s.kind === 'fixe' ? 'fixe' : 'abonnement',
                    cadence: s.cadence,
                },
            };
        });
    };

    const updateDraft = (id: string, patch: Partial<Pick<SelectedDraft, 'customPayee' | 'kind' | 'cadence'>>) => {
        setSelectedMap((prev) => {
            const existing = prev[id];
            if (!existing) return prev;
            return { ...prev, [id]: { ...existing, ...patch } };
        });
    };

    const buildItemFromSuggestion = (
        suggestion: RecurringSuggestion,
        customPayee: string,
        kind: 'fixe' | 'abonnement',
        cadence: SubscriptionCadence,
    ): RecurringItem => {
        const finalName = customPayee.trim() || suggestion.payee;
        const sourceKey = recurringBillKey({ payee: suggestion.payee, averageAmount: suggestion.amount });
        const yearlyCost = computeYearlyCost(suggestion.amount, cadence);
        return {
            payee: finalName,
            averageAmount: suggestion.amount,
            dayOfMonth: suggestion.dayOfMonth || 1,
            category: suggestion.category || (kind === 'fixe' ? 'Logement' : 'Abonnements'),
            lastDate: suggestion.date,
            yearlyCost,
            kind,
            cadence,
            ...(sourceKey ? { sourceKey } : {}),
        };
    };

    const handleConfirmSelection = () => {
        if (selectedDrafts.length === 0) return;
        const items = selectedDrafts.map(({ suggestion, customPayee, kind, cadence }) =>
            buildItemFromSuggestion(suggestion, customPayee, kind, cadence));
        onAddSelected(items);
    };

    const content = (
        <div className="space-y-4">
            {!embedded && (
                <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                        <h2 className="text-body font-bold text-ink-50">
                            Depuis mes dépenses
                        </h2>
                        <p className="text-tiny text-ink-400 mt-0.5">
                            Clique sur « + Suivre » en 1 clic, ou coche plusieurs lignes pour les renommer avant ajout.
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="touch-target min-h-11 inline-flex items-center gap-1.5 px-3 py-1.5 text-tiny font-semibold rounded-full border border-bordure bg-fond hover:bg-surface-douce text-ink-200 focus-ring cursor-pointer"
                    >
                        <Icon name="close" size={14} />
                        <span>Fermer</span>
                    </button>
                </div>
            )}

            <div className="flex flex-col sm:flex-row gap-2.5 sm:items-center">
                <div className="relative flex-1 min-w-0">
                    <label htmlFor="pick-expenses-search" className="sr-only">
                        Filtrer mes dépenses par nom, catégorie ou montant
                    </label>
                    <Icon
                        name="search"
                        size={16}
                        className="text-ink-400 pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2"
                    />
                    <input
                        id="pick-expenses-search"
                        type="search"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="Filtrer par nom, catégorie ou montant (ex. 1600, Interac, Spotify)…"
                        className="w-full touch-target min-h-11 rounded-xl border border-bordure-champ bg-fond pl-10 pr-3.5 py-2 text-body text-ink-50 placeholder:text-ink-400 focus-ring"
                    />
                </div>
                <div className="flex items-center gap-1.5 shrink-0" role="group" aria-label="Filtrer la liste des dépenses">
                    <button
                        type="button"
                        aria-pressed={filterMode === 'unfollowed'}
                        onClick={() => setFilterMode('unfollowed')}
                        className={`touch-target min-h-11 px-3 py-2 rounded-xl border text-tiny font-semibold transition-colors focus-ring ${
                            filterMode === 'unfollowed'
                                ? 'border-bordure-champ bg-surface-douce text-ink-50'
                                : 'border-bordure bg-fond text-ink-400 hover:text-ink-200'
                        }`}
                    >
                        Non suivies
                    </button>
                    <button
                        type="button"
                        aria-pressed={filterMode === 'all'}
                        onClick={() => setFilterMode('all')}
                        className={`touch-target min-h-11 px-3 py-2 rounded-xl border text-tiny font-semibold transition-colors focus-ring ${
                            filterMode === 'all'
                                ? 'border-bordure-champ bg-surface-douce text-ink-50'
                                : 'border-bordure bg-fond text-ink-400 hover:text-ink-200'
                        }`}
                    >
                        Toutes
                    </button>
                </div>
            </div>

            {visibleExpenses.length === 0 ? (
                <p className="text-meta text-ink-400 py-6 text-center rounded-xl border border-bordure bg-fond/60">
                    {transactions.length === 0
                        ? "Aucune transaction importée pour l'instant."
                        : 'Aucune dépense correspondante dans ce filtre.'}
                </p>
            ) : (
                <ul className="max-h-[420px] overflow-y-auto pr-1 space-y-2">
                    {visibleExpenses.map((s) => {
                        const tracked = isSuggestionTracked(s);
                        const draft = selectedMap[s.id];
                        const checked = Boolean(draft);
                        const maskedName = maskPayee(s.payee, isPrivacyMode);

                        return (
                            <li
                                key={s.id}
                                className={`rounded-xl border transition-colors ${
                                    checked
                                        ? 'border-bordure-champ bg-surface-douce'
                                        : 'border-bordure bg-fond/70 hover:border-bordure-champ'
                                }`}
                            >
                                <div className="flex items-center justify-between gap-2 px-3 py-2">
                                    <button
                                        type="button"
                                        role="checkbox"
                                        aria-checked={checked}
                                        disabled={tracked && !checked}
                                        onClick={() => toggleSelect(s)}
                                        aria-label={`Sélectionner ${maskedName}`}
                                        className="touch-target min-h-11 flex-1 min-w-0 flex items-center gap-3 text-left focus-ring rounded-lg disabled:opacity-65 cursor-pointer disabled:cursor-default"
                                    >
                                        <span
                                            aria-hidden="true"
                                            className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 transition-colors ${
                                                checked
                                                    ? 'border-bordure-champ bg-surface text-ink-50'
                                                    : 'border-bordure bg-fond text-transparent'
                                            }`}
                                        >
                                            <Icon name="check" size={13} />
                                        </span>
                                        <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <PrivateText as="span" className="font-semibold text-body text-ink-50 truncate">
                                                    {s.payee}
                                                </PrivateText>
                                                {tracked && (
                                                    <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-succes-fond text-succes-texte">
                                                        Déjà suivi
                                                    </span>
                                                )}
                                            </div>
                                            <div className="text-tiny text-ink-400 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                                <span>{s.date}</span>
                                                <span aria-hidden="true">·</span>
                                                <span>{s.reason}</span>
                                                <span aria-hidden="true">·</span>
                                                <PrivateText quoi="categorie" as="span">{s.category}</PrivateText>
                                            </div>
                                        </div>
                                        <PrivateAmount className="font-mono font-bold text-ink-50 tabular-nums shrink-0 pl-2">
                                            {formatCAD(s.amount)}
                                        </PrivateAmount>
                                    </button>
                                    {!tracked && !checked && (
                                        <button
                                            type="button"
                                            onClick={() => onAddSelected([
                                                buildItemFromSuggestion(
                                                    s,
                                                    s.payee,
                                                    s.kind === 'fixe' ? 'fixe' : 'abonnement',
                                                    s.cadence,
                                                ),
                                            ])}
                                            aria-label={`Suivre ${maskedName}`}
                                            className="touch-target min-h-11 px-3 py-1.5 rounded-full border border-bordure-champ bg-surface hover:bg-fond text-tiny font-semibold text-ink-50 focus-ring shrink-0"
                                        >
                                            + Suivre
                                        </button>
                                    )}
                                </div>

                                {draft && (
                                    <div className="px-3 pb-3 pt-2 border-t border-bordure grid grid-cols-1 sm:grid-cols-3 gap-2">
                                        <div className="flex flex-col gap-1">
                                            <label
                                                htmlFor={`pick-rename-${s.id}`}
                                                className="text-tiny font-medium text-ink-300"
                                            >
                                                Nom affiché
                                            </label>
                                            <input
                                                id={`pick-rename-${s.id}`}
                                                type="text"
                                                value={draft.customPayee}
                                                onChange={(e) => updateDraft(s.id, { customPayee: e.target.value })}
                                                aria-label={`Renommer la sélection ${maskedName}`}
                                                className="touch-target min-h-11 w-full rounded-xl border border-bordure-champ bg-fond px-3 py-1.5 text-body text-ink-50 focus-ring"
                                            />
                                        </div>
                                        <div className="flex flex-col gap-1">
                                            <span className="text-tiny font-medium text-ink-300">Type</span>
                                            <div className="grid grid-cols-2 gap-1.5" role="group" aria-label={`Type pour ${maskedName}`}>
                                                <button
                                                    type="button"
                                                    aria-pressed={draft.kind === 'abonnement'}
                                                    onClick={() => updateDraft(s.id, { kind: 'abonnement' })}
                                                    className={`touch-target min-h-11 px-2 py-1.5 rounded-xl border text-tiny font-semibold transition-colors focus-ring ${
                                                        draft.kind === 'abonnement'
                                                            ? 'border-bordure-champ bg-surface text-ink-50'
                                                            : 'border-bordure bg-fond text-ink-400 hover:text-ink-200'
                                                    }`}
                                                >
                                                    Abonnement
                                                </button>
                                                <button
                                                    type="button"
                                                    aria-pressed={draft.kind === 'fixe'}
                                                    onClick={() => updateDraft(s.id, { kind: 'fixe' })}
                                                    className={`touch-target min-h-11 px-2 py-1.5 rounded-xl border text-tiny font-semibold transition-colors focus-ring ${
                                                        draft.kind === 'fixe'
                                                            ? 'border-bordure-champ bg-surface text-ink-50'
                                                            : 'border-bordure bg-fond text-ink-400 hover:text-ink-200'
                                                    }`}
                                                >
                                                    Charge fixe
                                                </button>
                                            </div>
                                        </div>
                                        <div className="flex flex-col gap-1">
                                            <label
                                                htmlFor={`pick-cadence-${s.id}`}
                                                className="text-tiny font-medium text-ink-300"
                                            >
                                                Fréquence
                                            </label>
                                            <select
                                                id={`pick-cadence-${s.id}`}
                                                value={draft.cadence}
                                                onChange={(e) => updateDraft(s.id, { cadence: e.target.value as SubscriptionCadence })}
                                                aria-label={`Fréquence pour ${maskedName}`}
                                                className="touch-target min-h-11 w-full rounded-xl border border-bordure-champ bg-fond px-3 py-1.5 text-body text-ink-50 focus-ring"
                                            >
                                                {RECURRING_CADENCE_OPTIONS.map((opt) => (
                                                    <option key={opt.value} value={opt.value}>
                                                        {opt.label}
                                                    </option>
                                                ))}
                                            </select>
                                        </div>
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ul>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-bordure">
                <span className="text-tiny text-ink-300">
                    {/* NOMBRE-NON-MONETAIRE : nombre de dépenses cochées */}
                    {selectedDrafts.length} dépense{selectedDrafts.length > 1 ? 's' : ''} sélectionnée{selectedDrafts.length > 1 ? 's' : ''}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        onClick={onClose}
                        className="touch-target min-h-11 px-4 py-2 rounded-full border border-bordure bg-fond text-tiny text-ink-300 hover:text-ink-50 focus-ring"
                    >
                        Annuler
                    </button>
                    <button
                        type="button"
                        disabled={selectedDrafts.length === 0}
                        onClick={handleConfirmSelection}
                        className="touch-target min-h-11 px-5 py-2 rounded-full border border-bordure-champ bg-surface-douce text-tiny font-bold text-ink-50 hover:bg-fond disabled:opacity-50 focus-ring"
                    >
                        {/* NOMBRE-NON-MONETAIRE : compteur sur le bouton de validation */}
                        Ajouter la sélection ({selectedDrafts.length})
                    </button>
                </div>
            </div>
        </div>
    );

    if (embedded) return content;

    return (
        <Card className="gf-terminal-card p-4 sm:p-5 bg-surface border border-bordure-champ">
            {content}
        </Card>
    );
};
