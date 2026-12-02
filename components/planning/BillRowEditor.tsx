import React, { useId, useMemo, useState } from 'react';
import type { RecurringItem, Transaction } from '../../types';
import {
    classifyRecurringKind,
    findMatchingBillHistory,
    inferCadenceFromItem,
    recurringBillKey,
    type DetectedRecurringBill,
} from '../../services/recurringBills';
import { computeYearlyCost, monthlyEquivalent, type SubscriptionCadence } from '../../utils/subscriptions';
import { formatCAD } from '../../utils/format';
import { PrivateAmount } from '../ui/PrivateAmount';
import { PrivateNumberInput } from '../ui/PrivateNumberInput';
import { PrivateText } from '../ui/PrivateText';
import { RECURRING_CADENCE_OPTIONS, RECURRING_CATEGORY_OPTIONS } from './recurringShared';

interface BillRowEditorProps {
    item: RecurringItem | DetectedRecurringBill;
    transactions: readonly Transaction[];
    onSave: (updated: RecurringItem, previousKey: string) => void;
    onDismiss: (item: RecurringItem | DetectedRecurringBill) => void;
    onClose: () => void;
}

const INPUT_CLASS =
    'touch-target min-h-11 w-full rounded-xl border border-bordure-champ bg-fond px-3 py-2 text-body text-ink-50 focus-ring';

/**
 * Panneau déplié d'édition complète d'une charge ou d'un abonnement + historique réel.
 */
export const BillRowEditor: React.FC<BillRowEditorProps> = ({
    item,
    transactions,
    onSave,
    onDismiss,
    onClose,
}) => {
    const idPrefix = useId();
    const initialKind = classifyRecurringKind(item);
    const initialCadence = inferCadenceFromItem(item);

    const [payee, setPayee] = useState(item.payee);
    const [kind, setKind] = useState<'fixe' | 'abonnement'>(initialKind);
    const [amountText, setAmountText] = useState(
        Number.isFinite(item.averageAmount) && item.averageAmount > 0 ? String(item.averageAmount) : '',
    );
    const [cadence, setCadence] = useState<SubscriptionCadence>(initialCadence);
    const [dayOfMonth, setDayOfMonth] = useState<number>(Math.max(1, Math.min(31, Number(item.dayOfMonth) || 1)));
    const [category, setCategory] = useState<string>(item.category || (initialKind === 'fixe' ? 'Logement' : 'Abonnements'));

    const parsedAmount = Number(amountText);
    const validAmount = Number.isFinite(parsedAmount) && parsedAmount > 0 ? parsedAmount : 0;
    const previewYearly = computeYearlyCost(validAmount, cadence);
    const previewMonthly = monthlyEquivalent({ yearlyCost: previewYearly });

    const history = useMemo(
        () => findMatchingBillHistory(item, transactions, 6),
        [item, transactions],
    );

    const categoryOptions = useMemo(() => {
        if (category && !RECURRING_CATEGORY_OPTIONS.includes(category)) {
            return [category, ...RECURRING_CATEGORY_OPTIONS];
        }
        return RECURRING_CATEGORY_OPTIONS;
    }, [category]);

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const trimmed = payee.trim();
        if (!trimmed || validAmount <= 0) return;

        const clampedDay = Math.max(1, Math.min(31, Math.round(Number(dayOfMonth) || 1)));
        const fallbackKey = recurringBillKey(item) || item.payee.trim().toLowerCase();
        const sourceKey = item.sourceKey ?? fallbackKey;
        const updated: RecurringItem = {
            payee: trimmed,
            averageAmount: Math.round(validAmount * 100) / 100,
            dayOfMonth: clampedDay,
            category: category.trim() || (kind === 'fixe' ? 'Logement' : 'Abonnements'),
            lastDate: item.lastDate,
            yearlyCost: previewYearly,
            kind,
            cadence,
            ...(sourceKey && sourceKey !== trimmed.toLowerCase() ? { sourceKey } : {}),
            ...(item.manual ? { manual: true } : {}),
        };
        onSave(updated, fallbackKey);
    };

    return (
        <form
            onSubmit={handleSubmit}
            className="mt-3 pt-3 border-t border-bordure flex flex-col gap-3"
        >
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                <div className="flex flex-col gap-1 sm:col-span-2 lg:col-span-1">
                    <label htmlFor={`${idPrefix}-name`} className="text-tiny font-medium text-ink-300">
                        Nom affiché
                    </label>
                    <input
                        id={`${idPrefix}-name`}
                        type="text"
                        value={payee}
                        onChange={(e) => setPayee(e.target.value)}
                        aria-label="Nom de la charge"
                        required
                        className={INPUT_CLASS}
                    />
                </div>

                <div className="flex flex-col gap-1">
                    <span className="text-tiny font-medium text-ink-300">Type</span>
                    <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Type de dépense récurrente">
                        <button
                            type="button"
                            aria-pressed={kind === 'fixe'}
                            onClick={() => setKind('fixe')}
                            className={`touch-target min-h-11 px-2.5 py-2 rounded-xl border text-tiny font-semibold transition-colors focus-ring ${
                                kind === 'fixe'
                                    ? 'border-bordure-champ bg-surface text-ink-50'
                                    : 'border-bordure bg-fond text-ink-400 hover:text-ink-200'
                            }`}
                        >
                            Charge fixe
                        </button>
                        <button
                            type="button"
                            aria-pressed={kind === 'abonnement'}
                            onClick={() => setKind('abonnement')}
                            className={`touch-target min-h-11 px-2.5 py-2 rounded-xl border text-tiny font-semibold transition-colors focus-ring ${
                                kind === 'abonnement'
                                    ? 'border-bordure-champ bg-surface text-ink-50'
                                    : 'border-bordure bg-fond text-ink-400 hover:text-ink-200'
                            }`}
                        >
                            Abonnement
                        </button>
                    </div>
                </div>

                <div className="flex flex-col gap-1">
                    <label htmlFor={`${idPrefix}-amount`} className="text-tiny font-medium text-ink-300">
                        Montant par prélèvement
                    </label>
                    <PrivateNumberInput
                        id={`${idPrefix}-amount`}
                        type="number"
                        min="0.01"
                        step="0.01"
                        value={amountText}
                        onChange={(e) => setAmountText(e.target.value)}
                        aria-label="Montant par prélèvement"
                        required
                        className={INPUT_CLASS}
                    />
                </div>

                <div className="flex flex-col gap-1">
                    <label htmlFor={`${idPrefix}-cadence`} className="text-tiny font-medium text-ink-300">
                        Fréquence
                    </label>
                    <select
                        id={`${idPrefix}-cadence`}
                        value={cadence}
                        onChange={(e) => setCadence(e.target.value as SubscriptionCadence)}
                        aria-label="Fréquence"
                        className={INPUT_CLASS}
                    >
                        {RECURRING_CADENCE_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                                {opt.label}
                            </option>
                        ))}
                    </select>
                </div>

                <div className="flex flex-col gap-1">
                    <label htmlFor={`${idPrefix}-day`} className="text-tiny font-medium text-ink-300">
                        Jour du prélèvement (1–31)
                    </label>
                    <input
                        id={`${idPrefix}-day`}
                        type="number"
                        min={1}
                        max={31}
                        value={dayOfMonth}
                        onChange={(e) => setDayOfMonth(Number(e.target.value))}
                        aria-label="Jour de prélèvement"
                        className={INPUT_CLASS}
                    />
                </div>

                <div className="flex flex-col gap-1">
                    <label htmlFor={`${idPrefix}-cat`} className="text-tiny font-medium text-ink-300">
                        Catégorie
                    </label>
                    <select
                        id={`${idPrefix}-cat`}
                        value={category}
                        onChange={(e) => setCategory(e.target.value)}
                        aria-label="Catégorie"
                        className={INPUT_CLASS}
                    >
                        {categoryOptions.map((opt) => (
                            <option key={opt} value={opt}>
                                {opt}
                            </option>
                        ))}
                    </select>
                </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-bordure bg-fond/70 px-3 py-2 text-tiny text-ink-300">
                <span>
                    Impact estimé :{' '}
                    <PrivateAmount className="font-mono font-semibold text-ink-50">{formatCAD(previewMonthly)}</PrivateAmount>
                    /mois ·{' '}
                    <PrivateAmount className="font-mono font-semibold text-ink-100">{formatCAD(previewYearly)}</PrivateAmount>
                    /an
                </span>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="submit"
                        disabled={!payee.trim() || validAmount <= 0}
                        className="touch-target min-h-11 px-4 py-2 rounded-xl border border-bordure-champ bg-surface text-tiny font-bold text-ink-50 hover:bg-surface-douce disabled:opacity-50 focus-ring"
                    >
                        Enregistrer
                    </button>
                    <button
                        type="button"
                        onClick={() => onDismiss(item)}
                        className="touch-target min-h-11 px-3 py-2 rounded-xl border border-bordure bg-fond text-tiny font-semibold text-erreur-texte hover:bg-erreur-fond focus-ring"
                    >
                        Marquer comme annulé
                    </button>
                    <button
                        type="button"
                        onClick={onClose}
                        className="touch-target min-h-11 px-3 py-2 rounded-xl border border-bordure bg-fond text-tiny text-ink-300 hover:text-ink-50 focus-ring"
                    >
                        Fermer
                    </button>
                </div>
            </div>

            <div className="rounded-xl border border-bordure bg-fond/60 p-3">
                <div className="text-tiny font-semibold text-ink-200 mb-2">
                    Derniers paiements réels
                </div>
                {history.length === 0 ? (
                    <p className="text-meta text-ink-400">
                        Aucun paiement réel rapproché pour l&apos;instant.
                    </p>
                ) : (
                    <ul className="space-y-1.5">
                        {history.map((h, idx) => (
                            <li
                                key={`${h.date}-${idx}`}
                                className="flex items-center justify-between gap-2 text-meta"
                            >
                                <span className="font-mono text-ink-400 shrink-0">{h.date}</span>
                                <PrivateText as="span" className="text-ink-200 truncate flex-1">
                                    {h.payee}
                                </PrivateText>
                                <PrivateAmount className="font-mono font-semibold text-ink-50 shrink-0">
                                    {formatCAD(h.amount)}
                                </PrivateAmount>
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </form>
    );
};
