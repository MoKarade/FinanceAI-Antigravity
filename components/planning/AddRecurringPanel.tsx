import React, { useId, useState } from 'react';
import type { RecurringItem } from '../../types';
import { computeYearlyCost, type SubscriptionCadence } from '../../utils/subscriptions';
import { PrivateNumberInput } from '../ui/PrivateNumberInput';
import { RECURRING_CADENCE_OPTIONS, RECURRING_CATEGORY_OPTIONS } from './recurringShared';

interface AddRecurringPanelProps {
    todayIso: string;
    onAdd: (item: RecurringItem) => void;
    onCancel: () => void;
    embedded?: boolean;
}

const INPUT_CLASS =
    'touch-target min-h-11 w-full rounded-xl border border-bordure-champ bg-fond px-3 py-2 text-body text-ink-50 focus-ring';

/**
 * Formulaire rapide d'ajout manuel d'une charge fixe ou d'un abonnement.
 */
export const AddRecurringPanel: React.FC<AddRecurringPanelProps> = ({
    todayIso,
    onAdd,
    onCancel,
    embedded = false,
}) => {
    const idPrefix = useId();
    const [payee, setPayee] = useState('');
    const [kind, setKind] = useState<'fixe' | 'abonnement'>('fixe');
    const [amountText, setAmountText] = useState('');
    const [cadence, setCadence] = useState<SubscriptionCadence>('monthly');
    const [dayOfMonth, setDayOfMonth] = useState<number>(1);
    const [category, setCategory] = useState<string>('Logement');

    const parsedAmount = Number(amountText);
    const validAmount = Number.isFinite(parsedAmount) && parsedAmount > 0 ? parsedAmount : 0;

    const handleKindChange = (nextKind: 'fixe' | 'abonnement') => {
        setKind(nextKind);
        if (nextKind === 'fixe' && category === 'Abonnements') setCategory('Logement');
        if (nextKind === 'abonnement' && category === 'Logement') setCategory('Abonnements');
    };

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        const trimmed = payee.trim();
        if (!trimmed || validAmount <= 0) return;

        const clampedDay = Math.max(1, Math.min(31, Math.round(Number(dayOfMonth) || 1)));
        const yearlyCost = computeYearlyCost(validAmount, cadence);
        onAdd({
            payee: trimmed,
            averageAmount: Math.round(validAmount * 100) / 100,
            dayOfMonth: clampedDay,
            category: category.trim() || (kind === 'fixe' ? 'Logement' : 'Abonnements'),
            lastDate: todayIso,
            yearlyCost,
            kind,
            cadence,
            manual: true,
        });
    };

    return (
        <form
            onSubmit={handleSubmit}
            aria-label="Ajouter une charge fixe ou un abonnement"
            className={embedded
                ? 'flex flex-col gap-3'
                : 'gf-terminal-card rounded-2xl border border-bordure-champ bg-surface p-4 sm:p-5 flex flex-col gap-3'}
        >
            {!embedded && (
                <div className="flex items-center justify-between gap-2">
                    <h2 className="text-[16px] font-semibold text-ink-50">
                        Nouvelle charge fixe ou abonnement
                    </h2>
                    <button
                        type="button"
                        onClick={onCancel}
                        className="touch-target min-h-11 px-3 py-1.5 rounded-xl border border-bordure bg-fond text-tiny text-ink-300 hover:text-ink-50 focus-ring"
                    >
                        Fermer
                    </button>
                </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                <div className="flex flex-col gap-1">
                    <label htmlFor={`${idPrefix}-payee`} className="text-tiny font-medium text-ink-300">
                        Nom (ex. Loyer, Bell, Spotify)
                    </label>
                    <input
                        id={`${idPrefix}-payee`}
                        type="text"
                        placeholder="Loyer, Hydro-Québec, Netflix…"
                        value={payee}
                        onChange={(e) => setPayee(e.target.value)}
                        aria-label="Nom de la nouvelle charge"
                        required
                        className={INPUT_CLASS}
                    />
                </div>

                <div className="flex flex-col gap-1">
                    <span className="text-tiny font-medium text-ink-300">Type</span>
                    <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Type de la nouvelle charge">
                        <button
                            type="button"
                            aria-pressed={kind === 'fixe'}
                            onClick={() => handleKindChange('fixe')}
                            className={`touch-target min-h-11 px-3 py-2 rounded-xl border text-tiny font-semibold transition-colors focus-ring ${
                                kind === 'fixe'
                                    ? 'border-bordure-champ bg-surface-douce text-ink-50'
                                    : 'border-bordure bg-fond text-ink-400 hover:text-ink-200'
                            }`}
                        >
                            Charge fixe
                        </button>
                        <button
                            type="button"
                            aria-pressed={kind === 'abonnement'}
                            onClick={() => handleKindChange('abonnement')}
                            className={`touch-target min-h-11 px-3 py-2 rounded-xl border text-tiny font-semibold transition-colors focus-ring ${
                                kind === 'abonnement'
                                    ? 'border-bordure-champ bg-surface-douce text-ink-50'
                                    : 'border-bordure bg-fond text-ink-400 hover:text-ink-200'
                            }`}
                        >
                            Abonnement
                        </button>
                    </div>
                </div>

                <div className="flex flex-col gap-1">
                    <label htmlFor={`${idPrefix}-amount`} className="text-tiny font-medium text-ink-300">
                        Montant ($)
                    </label>
                    <PrivateNumberInput
                        id={`${idPrefix}-amount`}
                        type="number"
                        min="0.01"
                        step="0.01"
                        placeholder="0.00"
                        value={amountText}
                        onChange={(e) => setAmountText(e.target.value)}
                        aria-label="Montant de la nouvelle charge"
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
                        aria-label="Fréquence de la nouvelle charge"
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
                        Jour de prélèvement
                    </label>
                    <input
                        id={`${idPrefix}-day`}
                        type="number"
                        min={1}
                        max={31}
                        value={dayOfMonth}
                        onChange={(e) => setDayOfMonth(Number(e.target.value))}
                        aria-label="Jour de prélèvement de la nouvelle charge"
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
                        aria-label="Catégorie de la nouvelle charge"
                        className={INPUT_CLASS}
                    >
                        {RECURRING_CATEGORY_OPTIONS.map((opt) => (
                            <option key={opt} value={opt}>
                                {opt}
                            </option>
                        ))}
                    </select>
                </div>
            </div>

            <div className="flex justify-end gap-2 pt-1">
                <button
                    type="button"
                    onClick={onCancel}
                    className="touch-target min-h-11 px-4 py-2 rounded-xl border border-bordure bg-fond text-tiny text-ink-300 hover:text-ink-50 focus-ring"
                >
                    Annuler
                </button>
                <button
                    type="submit"
                    disabled={!payee.trim() || validAmount <= 0}
                    className="touch-target min-h-11 px-5 py-2 rounded-xl border border-bordure-champ bg-surface-douce text-tiny font-bold text-ink-50 hover:bg-fond disabled:opacity-50 focus-ring"
                >
                    Enregistrer la charge
                </button>
            </div>
        </form>
    );
};
