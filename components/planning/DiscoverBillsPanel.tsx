import React, { useMemo, useState } from 'react';
import { Transaction, RecurringItem } from '../../types';
import { Card } from '../ui/Card';
import { Icon } from '../ui/Icon';
import { PrivateAmount } from '../ui/PrivateAmount';
import { PrivateText } from '../ui/PrivateText';
import { maskPayee } from '../../utils/privacyAria';
import { formatCAD } from '../../utils/format';
import {
    findRecurringSuggestions,
    recurringBillKey,
    searchTransactionsForRecurring,
    type RecurringCadence,
    type RecurringSuggestion,
} from '../../services/recurringBills';
import { RECURRING_CADENCE_OPTIONS } from './recurringShared';

export interface DiscoverScanStats {
    found: number;
    removed: number;
    updated: number;
}

interface DiscoverBillsPanelProps {
    transactions: readonly Transaction[];
    activeBills: readonly RecurringItem[];
    dismissedKeys: readonly string[];
    refDate: Date;
    isPrivacyMode: boolean;
    scanStats: DiscoverScanStats | null;
    onFollowSuggestion: (suggestion: RecurringSuggestion) => void;
    onRestoreDismissed: (key: string) => void;
    onRestoreAllDismissed: () => void;
    onClose: () => void;
}

const CADENCE_LABELS: Record<RecurringCadence, string> = Object.fromEntries(
    RECURRING_CADENCE_OPTIONS.map((o) => [o.value, o.label]),
) as Record<RecurringCadence, string>;

function parseDismissedKeyLabel(key: string): { label: string; bandAmount: number | null } {
    const [rawLabel, rawBand] = key.split('|');
    const cleaned = (rawLabel ?? key).trim();
    const parsedBand = rawBand !== undefined ? Number(rawBand) : Number.NaN;
    return {
        label: cleaned || key,
        bandAmount: Number.isFinite(parsedBand) && parsedBand > 0 ? parsedBand : null,
    };
}

export const DiscoverBillsPanel: React.FC<DiscoverBillsPanelProps> = ({
    transactions,
    activeBills,
    dismissedKeys,
    refDate,
    isPrivacyMode,
    scanStats,
    onFollowSuggestion,
    onRestoreDismissed,
    onRestoreAllDismissed,
    onClose,
}) => {
    const [query, setQuery] = useState('');

    const activeKeySet = useMemo(() => {
        const set = new Set<string>();
        for (const bill of activeBills) {
            set.add(recurringBillKey(bill));
            if (bill.sourceKey) set.add(bill.sourceKey.toLowerCase());
        }
        return set;
    }, [activeBills]);

    const searchResults = useMemo(() => {
        if (!query.trim()) return [];
        return searchTransactionsForRecurring(transactions, query, refDate, 15);
    }, [transactions, query, refDate]);

    const suggestions = useMemo(
        () => findRecurringSuggestions(transactions, activeBills, dismissedKeys, refDate, 10),
        [transactions, activeBills, dismissedKeys, refDate],
    );

    const renderSuggestionRow = (s: RecurringSuggestion, showAlreadyFollowed: boolean) => {
        const billKey = recurringBillKey({ payee: s.payee, averageAmount: s.amount });
        const alreadyFollowed = showAlreadyFollowed && activeKeySet.has(billKey);
        const cadenceLabel = CADENCE_LABELS[s.cadence] ?? 'Mensuel';

        return (
            <div
                key={s.id}
                className="gf-row flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-bordure bg-surface-douce/60 px-3 py-2"
            >
                <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                        <PrivateText as="span" className="font-semibold text-body text-ink-50 truncate">
                            {s.payee}
                        </PrivateText>
                        <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-surface border border-bordure text-ink-300">
                            {s.kind === 'fixe' ? 'Charge fixe' : 'Abonnement'} · {cadenceLabel}
                        </span>
                    </div>
                    <div className="text-tiny text-ink-400 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span>{s.date}</span>
                        <span>·</span>
                        <PrivateText as="span">{s.category}</PrivateText>
                        <span>·</span>
                        <span>{s.reason}</span>
                    </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                    <PrivateAmount className="font-mono font-bold text-ink-50 tabular-nums">
                        {formatCAD(s.amount)}
                    </PrivateAmount>
                    {alreadyFollowed ? (
                        <span className="text-tiny font-semibold px-2.5 py-1.5 rounded-full bg-succes-fond text-succes-texte">
                            Déjà suivie
                        </span>
                    ) : (
                        <button
                            type="button"
                            onClick={() => onFollowSuggestion(s)}
                            aria-label={`Suivre ${maskPayee(s.payee, isPrivacyMode)}`}
                            className="touch-target min-h-11 inline-flex items-center gap-1 px-3 py-1.5 text-tiny font-semibold rounded-full border border-bordure-champ bg-surface hover:bg-fond text-ink-50 focus-ring cursor-pointer"
                        >
                            <Icon name="plus" size={14} />
                            <span>Suivre</span>
                        </button>
                    )}
                </div>
            </div>
        );
    };

    return (
        <Card className="gf-terminal-card p-4 sm:p-5 bg-surface border border-bordure space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h2 className="text-body font-bold text-ink-50">
                        Chercher et récupérer mes charges
                    </h2>
                    <p className="text-tiny text-ink-400 mt-0.5">
                        Recherche directement dans tes transactions par nom ou montant, ou restaure une charge écartée.
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {scanStats && (
                        <span className="text-tiny font-medium px-2.5 py-1 rounded-full bg-surface-douce border border-bordure text-ink-200">
                            {/* NOMBRE-NON-MONETAIRE : bilan du dernier balayage */}
                            {scanStats.found === 0 && scanStats.removed === 0 && scanStats.updated === 0
                                ? 'Liste à jour'
                                : `${scanStats.found} ajoutée(s) · ${scanStats.removed} retirée(s)`}
                        </span>
                    )}
                    <button
                        type="button"
                        onClick={onClose}
                        className="touch-target min-h-11 inline-flex items-center gap-1.5 px-3 py-1.5 text-tiny font-semibold rounded-full border border-bordure bg-fond hover:bg-surface-douce text-ink-200 focus-ring cursor-pointer"
                    >
                        <Icon name="close" size={14} />
                        <span>Fermer</span>
                    </button>
                </div>
            </div>

            <div>
                <label htmlFor="discover-bills-search" className="sr-only">
                    Chercher une transaction par marchand, catégorie ou montant
                </label>
                <div className="relative">
                    <Icon name="search" size={16} className="text-ink-400 pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                        id="discover-bills-search"
                        type="search"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="Chercher par nom, catégorie ou montant (ex. 1600, Hydro, Bell)..."
                        className="w-full touch-target min-h-11 rounded-xl border border-bordure-champ bg-fond pl-10 pr-3.5 py-2 text-body text-ink-50 placeholder:text-ink-400 focus-ring"
                    />
                </div>
                {query.trim().length > 0 && (
                    <div className="mt-3 space-y-2">
                        {searchResults.length > 0 ? (
                            searchResults.map((s) => renderSuggestionRow(s, true))
                        ) : (
                            <p className="text-tiny text-ink-400 py-2">
                                Aucune dépense correspondante trouvée dans tes transactions.
                            </p>
                        )}
                    </div>
                )}
            </div>

            {suggestions.length > 0 && (
                <div className="pt-3 border-t border-bordure space-y-2.5">
                    <h3 className="text-tiny font-semibold uppercase tracking-wider text-ink-400">
                        {/* NOMBRE-NON-MONETAIRE : nombre de suggestions */}
                        Suggestions détectées dans tes transactions ({suggestions.length})
                    </h3>
                    <div className="space-y-2">
                        {suggestions.map((s) => renderSuggestionRow(s, false))}
                    </div>
                </div>
            )}

            {dismissedKeys.length > 0 && (
                <div className="pt-3 border-t border-bordure space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-tiny font-semibold uppercase tracking-wider text-ink-400">
                            {/* NOMBRE-NON-MONETAIRE : nombre de charges écartées */}
                            Charges supprimées ou écartées ({dismissedKeys.length})
                        </h3>
                        <button
                            type="button"
                            onClick={onRestoreAllDismissed}
                            className="touch-target min-h-11 inline-flex items-center gap-1.5 px-3 py-1.5 text-tiny font-semibold rounded-full border border-bordure-champ bg-surface-douce hover:bg-fond text-ink-50 focus-ring cursor-pointer"
                        >
                            <Icon name="refresh" size={14} />
                            <span>Tout restaurer</span>
                        </button>
                    </div>
                    <div className="flex flex-wrap gap-2">
                        {dismissedKeys.map((key) => {
                            const parsed = parseDismissedKeyLabel(key);
                            return (
                                <button
                                    key={key}
                                    type="button"
                                    onClick={() => onRestoreDismissed(key)}
                                    aria-label={`Restaurer ${maskPayee(parsed.label, isPrivacyMode)}`}
                                    className="touch-target min-h-11 inline-flex items-center gap-1.5 px-3 py-1.5 text-tiny rounded-full border border-bordure bg-surface-douce hover:bg-fond text-ink-200 focus-ring cursor-pointer"
                                >
                                    <Icon name="plus" size={14} className="text-succes-texte" />
                                    <PrivateText as="span">{parsed.label}</PrivateText>
                                    {parsed.bandAmount !== null && (
                                        <span className="text-ink-400">
                                            (<PrivateAmount>{formatCAD(parsed.bandAmount)}</PrivateAmount>)
                                        </span>
                                    )}
                                </button>
                            );
                        })}
                    </div>
                </div>
            )}
        </Card>
    );
};
