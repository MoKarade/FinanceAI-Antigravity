import React, { useRef, useState } from 'react';
import { CHART_TOOLTIP_STYLE } from '../../utils/chartTooltip';
import { BudgetCategory } from '../../types';
import { PrivateAmount } from '../ui/PrivateAmount';
import { PrivateNumberInput } from '../ui/PrivateNumberInput';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip } from 'recharts';
import { LineChart, Line, YAxis as LYAxis } from 'recharts';
import { formatCAD, formatSigned, formatPercent, formatNumber } from '../../utils/format';
import { MASKED_AMOUNT_LABEL } from '../../utils/privacyAria';
import { maskedTick } from '../../utils/chartPrivacy';
import { isSavingsNature } from '../../utils/budget';
import { ChartDataTable } from '../ui/ChartDataTable';
import { useFinanceStore } from '../../store/useFinanceStore';
import { useViewportBelowLg } from '../../hooks/useViewportBelowLg';
import type { TimeView } from './pilotage';


/**
 * [A11Y-BUDGETGROUP-CHART-NOALT] Alternative TEXTUELLE d'un sparkline (WCAG 1.1.1).
 *
 * ⚠️ Pas de `ChartDataTable` ici, et c'est un choix : il y a UN sparkline PAR LIGNE de budget.
 * Annoncer six mois chiffrés pour chacun noierait le lecteur d'écran sous des dizaines de tableaux
 * pour une information de FORME. Un sparkline se résume : sens et ampleur.
 *
 * ⚠️ Et il se résume SANS montant. [PRIVACY-RATIOS-DUREES-UNIFORMES] Le pourcentage de variation, lui,
 * est un ratio perso : décision de Marc (2026-09-29), il est RETIRÉ en mode discret (`masquer`), et
 * seul le SENS reste annoncé. L'ancienne règle « un ratio n'est pas un montant » est abandonnée.
 *
 * Rend `null` quand la série ne permet AUCUNE description honnête (moins de deux points finis) :
 * l'appelant marque alors le graphe `aria-hidden`, plutôt que d'annoncer une tendance inventée.
 */
export function tendanceSparkline(data: readonly number[], masquer = false): string | null {
    const finis = data.filter((v) => Number.isFinite(v));
    if (finis.length < 2) return null;
    const debut = finis[0];
    const fin = finis[finis.length - 1];
    const ecart = fin - debut;
    // Seuil au cent près : deux mois qui ne diffèrent que d'arrondis sont « stables », pas « en hausse ».
    // NOMBRE-NON-MONETAIRE : nombre de mois d'historique, le sens et le % restent masqués plus bas
    if (Math.abs(ecart) < 0.01) return `${finis.length} mois, stable`;
    const sens = ecart > 0 ? 'en hausse' : 'en baisse';
    // Un point de départ nul rend la variation relative infinie : on annonce le SENS seul plutôt
    // qu'un pourcentage fabriqué (no-fake-data vaut aussi pour un nom accessible).
    if (debut === 0 || masquer) return `${finis.length} mois, ${sens}`;
    // MONTANT-MASQUE-AILLEURS : en mode discret, `masquer` (lu par l'appelant) a déjà rendu la phrase SANS le %.
    return `${finis.length} mois, ${sens} de ${formatPercent(Math.abs(ecart / debut) * 100, 0)}`;
}

const Sparkline = ({ data, color, poste }: { data: number[]; color: string; poste: string }) => {
    const chartData = data.map((val, i) => ({ i, val }));
    const isPrivacyMode = useFinanceStore(s => s.isPrivacyMode);
    const tendance = tendanceSparkline(data, isPrivacyMode);
    const alternative = tendance
        ? { role: 'img' as const, 'aria-label': `Tendance de ${poste} sur ${tendance}` }
        : { 'aria-hidden': true };
    return (
        <div style={{ width: '80px', height: '32px' }} {...alternative}>
            <LineChart width={80} height={32} data={chartData}>
                <Line type="monotone" dataKey="val" stroke={color} strokeWidth={1.5} dot={false} isAnimationActive={false} />
                <LYAxis domain={['dataMin', 'dataMax']} hide />
            </LineChart>
        </div>
    );
};

/** [S5-REFONTE-BUDGET] Titres des groupes (maquettes E/M-budget). */
const TITRES: Record<'Besoin' | 'Envie' | 'Epargne', string> = { Besoin: 'Besoins', Envie: 'Envies', Epargne: 'Épargne' };
const COULEUR_GROUPE: Record<'Besoin' | 'Envie' | 'Epargne', string> = {
    Besoin: 'gf-alloc-celi',
    Envie: 'gf-alloc-immo',
    Epargne: 'gf-alloc-reer',
};

const LIBELLES_PERIODE: Record<TimeView, { cible: string; reel: string }> = {
    MONTH: { cible: 'Cible / mois', reel: 'Réel ce mois' },
    QUARTER: { cible: 'Cible / trim.', reel: 'Réel ce trim.' },
    YEAR: { cible: 'Cible / an', reel: 'Réel cette année' },
    CUSTOM: { cible: 'Cible / période', reel: 'Réel (période)' },
};

function parseDraftNumber(raw: string): number | null {
    const normalized = raw.replace(/[\s\u00A0\u202F]/g, '').replace(',', '.').replace(/[^\d.-]/g, '');
    if (!normalized || normalized === '-' || normalized === '.') return null;
    const n = Number(normalized);
    return Number.isFinite(n) && n >= 0 ? n : null;
}

function fromMonthlyToItemTarget(monthlyValue: number, frequency: BudgetCategory['frequency']): number {
    if (frequency === 'Yearly') return Math.round(monthlyValue * 12);
    if (frequency === 'Quarterly') return Math.round(monthlyValue * 3);
    if (frequency === 'Weekly') return Math.round(monthlyValue / 4.33);
    return Math.round(monthlyValue);
}

interface InlineTargetInputProps {
    item: BudgetCategory;
    displayTarget: number;
    onCommitMonthly: (monthlyValue: number) => void;
    compact?: boolean;
}

const InlineTargetInput: React.FC<InlineTargetInputProps> = ({
    item,
    displayTarget,
    onCommitMonthly,
    compact = false,
}) => {
    const [draft, setDraft] = useState<string | null>(null);
    const cancellingRef = useRef(false);

    const displayedValue = draft !== null ? draft : String(Math.round(displayTarget));

    return (
        <div
            className="inline-flex items-center justify-end gap-1"
            onClick={(e) => e.stopPropagation()}
        >
            <PrivateNumberInput
                type="text"
                inputMode="decimal"
                value={displayedValue}
                aria-label={`Budget prévu — ${item.name || 'poste'}`}
                title="Modifier directement le budget prévu mensuel"
                onFocus={(e) => {
                    e.stopPropagation();
                    cancellingRef.current = false;
                    setDraft(String(Math.round(displayTarget)));
                    e.currentTarget.select();
                }}
                onChange={(e) => {
                    const raw = e.target.value;
                    setDraft(raw);
                    if (raw.trim() === '') return;
                    const parsed = parseDraftNumber(raw);
                    if (parsed !== null) {
                        onCommitMonthly(parsed);
                    }
                }}
                onBlur={() => {
                    if (cancellingRef.current) {
                        cancellingRef.current = false;
                        setDraft(null);
                        return;
                    }
                    if (draft !== null) {
                        const trimmed = draft.trim();
                        if (trimmed === '') {
                            onCommitMonthly(0);
                        } else {
                            const parsed = parseDraftNumber(trimmed);
                            if (parsed !== null) onCommitMonthly(parsed);
                        }
                        setDraft(null);
                    }
                }}
                onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                        e.currentTarget.blur();
                    } else if (e.key === 'Escape') {
                        cancellingRef.current = true;
                        setDraft(null);
                        e.currentTarget.blur();
                    }
                }}
                className={`touch-target min-h-11 ${compact ? 'w-20 px-2 text-meta' : 'w-24 px-2.5 text-body'} rounded-lg border border-bordure bg-fond/70 hover:border-bordure-champ focus:border-bordure-champ font-mono font-medium text-right text-ink-50 transition-colors focus-ring`}
            />
            <span className="text-meta text-ink-400 select-none" aria-hidden="true">$</span>
        </div>
    );
};

interface BudgetGroupTableProps {
    nature: 'Besoin' | 'Envie' | 'Epargne';
    items: BudgetCategory[];
    allItems: BudgetCategory[];
    actualsMap: Record<string, number>;
    trendMap: Record<string, number[]>;
    monthlyDataMap: Record<string, { name: string; value: number }[]>;
    totalBudgetDisplay: number;
    monthProgress: number;
    expandedId: string | null;
    onExpandToggle: (id: string | null) => void;
    getDisplayTarget: (item: BudgetCategory) => number;
    getDisplayAvg?: (item: BudgetCategory) => number | null;
    isSolo: boolean;
    splitRatio1: number;
    userNames: [string, string];
    timeView: TimeView;
    onUpdateItem: (index: number, field: keyof BudgetCategory, value: BudgetCategory[keyof BudgetCategory]) => void;
    onDeleteItem: (id: string | undefined) => void;
    onAddItem: (nature: 'Besoin' | 'Envie' | 'Epargne') => void;
    /** [REFONTE-NAV-L5] Cross-link « Voir les transactions » d'un poste (catégorie du même nom). */
    onViewTransactions?: (categoryName: string) => void;
    /** Moyenne mensuelle réelle par nom de poste (« Selon dépenses »). */
    avgMonthlyMap?: Readonly<Record<string, number | null | undefined>>;
    /** Passe un poste manuel en suivi automatique calé sur sa moyenne réelle mensuelle. */
    onSwitchToAuto?: (itemId: string, avgMonthly: number) => void;
    /** Montant adaptatif (« selon dépenses ») sur la période affichée. */
    spendingPaceDisplayMap?: Readonly<Record<string, number>>;
    /** Copie le montant « selon dépenses » d'un poste dans « Mon budget prévu ». */
    onApplyAdaptiveTarget?: (itemId: string, monthlyAmount: number) => void;
    /** Indique si la vue est filtrée sur une seule personne du couple. */
    isPersonFiltered?: boolean;
}


export const BudgetGroupTable: React.FC<BudgetGroupTableProps> = ({
    nature, items, allItems, actualsMap, trendMap, monthlyDataMap,
    totalBudgetDisplay, monthProgress, expandedId, onExpandToggle,
    getDisplayTarget, isSolo, splitRatio1, userNames, timeView,
    onUpdateItem, onDeleteItem, onAddItem, onViewTransactions,
    avgMonthlyMap, onSwitchToAuto, spendingPaceDisplayMap, onApplyAdaptiveTarget, isPersonFiltered = false,
}) => {
    // NB : on ne masque PLUS les groupes vides. Sinon le bouton « + Ajouter »
    // (ci-dessous) disparaissait avec eux → impossible de créer la 1re catégorie
    // d'un groupe (bloquant total pour un nouvel utilisateur, INITIAL_BUDGET=[]).
    const isEmpty = items.length === 0;
    const etroit = useViewportBelowLg();
    const titre = TITRES[nature];
    const idTitre = `groupe-budget-${nature}`;
    const libelles = LIBELLES_PERIODE[timeView];

    // [AUDIT-SAFETY] Mode discret : le composant masquait ses cellules $ (`PrivateAmount`) mais pas
    // l'axe Y ni l'infobulle du mini-graphique par poste — les $ dépensés y restaient lisibles.
    const isPrivacyMode = useFinanceStore(s => s.isPrivacyMode);

    const groupTotalTarget = items.reduce((sum, i) => sum + getDisplayTarget(i), 0);
    const groupTotalSpent = items.reduce((sum, i) => sum + (actualsMap[i.name] || 0), 0);

    const boutonAjouter = (
        <button
            type="button"
            onClick={() => onAddItem(nature)}
            aria-label={`Ajouter un poste dans ${titre}`}
            className="touch-target self-start min-h-11 px-5 lg:px-5 text-[13px] font-medium text-ink-200 hover:text-ink-50 hover:bg-surface-douce transition-colors focus-ring rounded-sm"
        >
            + Ajouter un poste
        </button>
    );

    // [S5-REFONTE-BUDGET] Épargne sans poste : la carte en pointillés des maquettes, qui invite à
    // créer le premier (au lieu d'un tableau vide).
    if (isEmpty && nature === 'Epargne') {
        return (
            <section aria-labelledby={idTitre} className="gf-terminal-card rounded-2xl border border-dashed border-bordure-champ bg-surface px-4 py-4 lg:px-5 flex items-center justify-between gap-4">
                <div className="flex flex-col gap-1 min-w-0">
                    <h2 id={idTitre} className="text-body font-semibold text-ink-50">{titre} · aucun poste</h2>
                    <p className="text-meta lg:text-[13px] text-ink-400">Crée un poste d'épargne pour suivre ce que tu mets de côté chaque mois.</p>
                </div>
                <button
                    type="button"
                    onClick={() => onAddItem(nature)}
                    aria-label="Créer un poste d'épargne"
                    className="touch-target shrink-0 h-11 px-4 rounded-full border border-bordure-champ bg-surface-douce text-body text-ink-100 hover:bg-fond focus-ring"
                >
                    Créer<span className="hidden lg:inline"> un poste</span>
                </button>
            </section>
        );
    }

    const lignes = items.map((item) => {
        const idx = allItems.findIndex(i => i.id === item.id);
        const displayTarget = getDisplayTarget(item);
        const spent = actualsMap[item.name] || 0;
        const remaining = displayTarget - spent;
        const isOver = spent > displayTarget;
        const percentSpent = displayTarget > 0 ? (spent / displayTarget) * 100 : 0;
        // Barre du poste : rouge si dépassé, ambre si en avance sur le mois (vue Mois), couleur Google Finance du groupe sinon.
        const couleurBarre = isOver
            ? 'bg-danger-400'
            : (timeView === 'MONTH' && percentSpent > monthProgress
                ? 'gf-alloc-immo'
                : nature === 'Epargne'
                    ? 'gf-alloc-reer'
                    : nature === 'Besoin'
                        ? 'gf-alloc-celi'
                        : 'gf-alloc-cash');
        const spendingMonthlyRaw = avgMonthlyMap?.[item.name];
        const spendingMonthly = typeof spendingMonthlyRaw === 'number' && Number.isFinite(spendingMonthlyRaw) && spendingMonthlyRaw > 0
            ? spendingMonthlyRaw
            : null;
        const spendingDisplayCandidate = spendingPaceDisplayMap?.[item.name] ?? (timeView === 'MONTH' ? spendingMonthly : null);
        const showPace =
            typeof spendingDisplayCandidate === 'number'
            && Number.isFinite(spendingDisplayCandidate)
            && spendingDisplayCandidate > 0
            && spendingMonthly !== null
            && !isSavingsNature(item.nature)
            && Math.abs(spendingDisplayCandidate - displayTarget) >= 20
            && Math.abs(spendingDisplayCandidate - displayTarget) / Math.max(1, displayTarget) >= 0.1;
        return {
            item,
            idx,
            displayTarget,
            spendingMonthly,
            spendingPaceDisplay: showPace ? spendingDisplayCandidate : null,
            spent,
            remaining,
            isOver,
            percentSpent,
            couleurBarre,
            isExpanded: expandedId === item.id,
        };
    });
    const basculer = (id: string | undefined, ouvert: boolean) => onExpandToggle(ouvert ? null : (id ?? null));
    const barre = (l: typeof lignes[number], classe: string) => (
        <span className={`block h-1.5 rounded-full bg-surface-douce overflow-hidden gf-bar-grow ${classe}`} aria-hidden="true">
            <span className={`block h-full rounded-full ${l.couleurBarre}`} style={{ width: `${isPrivacyMode ? 0 : Math.min(100, l.percentSpent)}%` }} />
        </span>
    );
    const reste = (l: typeof lignes[number]) => (
        <PrivateAmount className={`font-mono ${l.remaining < 0 ? 'text-danger-400' : 'text-success-400'}`}>
            {formatSigned(l.remaining, { withCurrency: true })}
        </PrivateAmount>
    );
    const editeur = (l: typeof lignes[number]) => (
        <EditeurPoste
            l={l} nature={nature} totalBudgetDisplay={totalBudgetDisplay} trend={trendMap[l.item.name] || []}
            mensuel={monthlyDataMap[l.item.name] || []} isSolo={isSolo} splitRatio1={splitRatio1} userNames={userNames}
            isPrivacyMode={isPrivacyMode} onUpdateItem={onUpdateItem} onDeleteItem={onDeleteItem} onViewTransactions={onViewTransactions}
            monthlyAvg={avgMonthlyMap?.[l.item.name] ?? null}
            onSwitchToAuto={onSwitchToAuto}
        />
    );

    return (
        <section aria-labelledby={idTitre} className="gf-terminal-card rounded-2xl bg-surface border border-bordure overflow-hidden flex flex-col">
            <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-0.5 lg:gap-3 px-4 pt-4 pb-2 lg:px-5 lg:py-3.5 bg-fond/40">
                <h2 id={idTitre} className="text-[17px] lg:text-[16px] font-semibold text-ink-50 inline-flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full shrink-0 ${COULEUR_GROUPE[nature]}`} aria-hidden="true" />
                    <span>{titre}<span className="text-meta lg:text-[13px] font-normal text-ink-400"> · {items.length} poste{items.length > 1 ? 's' : ''}</span></span>
                </h2>
                <div className="text-meta lg:font-mono text-ink-400 lg:text-ink-200" title="Réel / cible">
                    <PrivateAmount className={groupTotalSpent > groupTotalTarget ? 'text-danger-400' : ''}>
                        {formatCAD(groupTotalSpent)}
                    </PrivateAmount>
                    <span className="text-ink-400"> / </span>
                    <PrivateAmount>{formatCAD(groupTotalTarget)}</PrivateAmount>
                </div>
            </div>

            {isEmpty && (
                <p className="px-4 lg:px-5 py-5 border-t border-bordure text-meta text-ink-400">
                    Aucune catégorie dans « {titre} » pour l'instant. Ajoute un premier poste ci-dessous.
                </p>
            )}

            {!isEmpty && etroit && (
                <ul className="px-4">
                    {lignes.map((l) => (
                        <li key={l.item.id} data-focus-section={`poste:${l.item.name}`} className="gf-row border-t border-bordure">
                            <div className="w-full py-3 flex flex-col gap-2">
                                <div className="w-full flex items-center justify-between gap-2">
                                    <button
                                        type="button"
                                        aria-expanded={l.isExpanded}
                                        onClick={() => basculer(l.item.id, l.isExpanded)}
                                        className="touch-target min-h-11 inline-flex items-center text-body font-semibold text-ink-50 hover:underline underline-offset-2 focus-ring rounded-sm text-left truncate min-w-0"
                                    >
                                        {l.item.name || 'Sans nom'}
                                    </button>
                                    <div className="shrink-0 flex items-center gap-1.5 font-mono text-meta text-ink-100">
                                        <PrivateAmount className={l.isOver ? 'text-danger-400' : 'text-ink-200'}>{formatCAD(l.spent)}</PrivateAmount>
                                        <span className="text-ink-400">/</span>
                                        {timeView === 'MONTH' && !isPersonFiltered ? (
                                            <InlineTargetInput
                                                item={l.item}
                                                displayTarget={l.displayTarget}
                                                compact
                                                onCommitMonthly={(monthlyVal) =>
                                                    onUpdateItem(l.idx, 'target', fromMonthlyToItemTarget(monthlyVal, l.item.frequency))
                                                }
                                            />
                                        ) : (
                                            <PrivateAmount>{formatCAD(l.displayTarget)}</PrivateAmount>
                                        )}
                                    </div>
                                </div>
                                {barre(l, 'w-full')}
                                <div className="w-full flex flex-wrap items-center justify-between gap-2 text-meta">
                                    {l.spendingPaceDisplay !== null && l.spendingMonthly !== null && onApplyAdaptiveTarget && l.item.id ? (
                                        <button
                                            type="button"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                onApplyAdaptiveTarget(l.item.id!, Math.round(l.spendingMonthly!));
                                            }}
                                            aria-label={`Aligner ${l.item.name} sur les dépenses réelles`}
                                            title="Copier ce rythme dans mon budget prévu"
                                            className="touch-target min-h-11 inline-flex items-center gap-1 text-tiny font-mono text-repere hover:underline focus-ring rounded-sm cursor-pointer"
                                        >
                                            Selon dép. <PrivateAmount>{formatCAD(l.spendingPaceDisplay)}</PrivateAmount>
                                        </button>
                                    ) : <span />}
                                    <span className="font-mono"><span className={l.remaining < 0 ? 'text-danger-400' : 'text-success-400'}>Reste </span>{reste(l)}</span>
                                </div>
                            </div>
                            {l.isExpanded && <div className="pb-4 gf-accordion-panel">{editeur(l)}</div>}
                        </li>
                    ))}
                </ul>
            )}

            {!isEmpty && !etroit && (
                <table className="w-full text-left border-collapse text-body">
                    <thead>
                        <tr className="text-[11px] font-semibold tracking-[0.06em] uppercase text-ink-400 border-t border-bordure bg-surface-douce/60">
                            <th scope="col" className="px-5 h-10 font-semibold">Poste</th>
                            <th scope="col" className="px-3 font-semibold text-right">{libelles.cible}</th>
                            <th scope="col" className="px-3 font-semibold text-right">{libelles.reel}</th>
                            <th scope="col" className="px-5 font-semibold text-right">Reste</th>
                        </tr>
                    </thead>
                    <tbody>
                        {lignes.map((l) => (
                            <React.Fragment key={l.item.id}>
                                <tr
                                    // [REFONTE-NAV-L5] Ancre du deep-link Transactions → Budget (« Voir au budget »
                                    // sur une catégorie) : usePendingFocus scrolle vers `poste:<nom>`.
                                    data-focus-section={`poste:${l.item.name}`}
                                    className={`gf-row border-t border-bordure ${l.isExpanded ? 'bg-surface-douce' : ''}`}
                                >
                                    <th scope="row" className="px-5 py-3 font-normal w-[42%]">
                                        {/* Le nom est le bouton qui déplie l'édition du poste (cible, fréquence,
                                            attribution, historique) — absente des maquettes, gardée repliée. */}
                                        <button
                                            type="button"
                                            aria-expanded={l.isExpanded}
                                            onClick={() => basculer(l.item.id, l.isExpanded)}
                                            className="touch-target inline-flex items-center text-ink-50 font-medium hover:underline underline-offset-2 focus-ring rounded-sm text-left"
                                        >
                                            {l.item.name || 'Sans nom'}
                                        </button>
                                        {barre(l, 'mt-2 max-w-[285px]')}
                                    </th>
                                    <td className="px-3 py-2 text-right align-middle">
                                        <div className="inline-flex flex-col items-end">
                                            {timeView === 'MONTH' && !isPersonFiltered ? (
                                                <InlineTargetInput
                                                    item={l.item}
                                                    displayTarget={l.displayTarget}
                                                    onCommitMonthly={(monthlyVal) =>
                                                        onUpdateItem(l.idx, 'target', fromMonthlyToItemTarget(monthlyVal, l.item.frequency))
                                                    }
                                                />
                                            ) : (
                                                <PrivateAmount className="font-mono text-ink-50">{formatCAD(l.displayTarget)}</PrivateAmount>
                                            )}
                                            {l.spendingPaceDisplay !== null && l.spendingMonthly !== null && onApplyAdaptiveTarget && l.item.id && (
                                                <button
                                                    type="button"
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        onApplyAdaptiveTarget(l.item.id!, Math.round(l.spendingMonthly!));
                                                    }}
                                                    aria-label={`Aligner ${l.item.name} sur les dépenses réelles`}
                                                    title="Copier ce rythme dans mon budget prévu"
                                                    className="touch-target mt-1 inline-flex items-center gap-1 text-[11px] font-mono text-repere hover:underline focus-ring rounded-sm cursor-pointer"
                                                >
                                                    Selon dép. <PrivateAmount>{formatCAD(l.spendingPaceDisplay)}</PrivateAmount>
                                                </button>
                                            )}
                                        </div>
                                    </td>
                                    <td className="px-3 text-right"><PrivateAmount className={`font-mono ${l.isOver ? 'text-danger-400' : 'text-ink-50'}`}>{formatCAD(l.spent)}</PrivateAmount></td>
                                    <td className="px-5 text-right">{reste(l)}</td>
                                </tr>
                                {l.isExpanded && (
                                    <tr className="bg-surface-douce/60 gf-accordion-panel">
                                        <td colSpan={4} className="px-5 pb-5 pt-1">{editeur(l)}</td>
                                    </tr>
                                )}
                            </React.Fragment>
                        ))}
                    </tbody>
                </table>
            )}
            <div className="border-t border-bordure bg-fond/40 flex">{boutonAjouter}</div>
        </section>
    );
};

interface EditeurPosteProps {
    l: { item: BudgetCategory; idx: number; displayTarget: number; isOver: boolean };
    nature: 'Besoin' | 'Envie' | 'Epargne';
    totalBudgetDisplay: number;
    trend: number[];
    mensuel: { name: string; value: number }[];
    isSolo: boolean;
    splitRatio1: number;
    userNames: [string, string];
    isPrivacyMode: boolean;
    onUpdateItem: BudgetGroupTableProps['onUpdateItem'];
    onDeleteItem: BudgetGroupTableProps['onDeleteItem'];
    onViewTransactions?: BudgetGroupTableProps['onViewTransactions'];
    monthlyAvg?: number | null;
    onSwitchToAuto?: (itemId: string, avgMonthly: number) => void;
}

/** Édition d'un poste (déplié) : nom, montant de base, fréquence, attribution, répartition, historique. */
const EditeurPoste: React.FC<EditeurPosteProps> = ({
    l, nature, totalBudgetDisplay, trend, mensuel, isSolo, splitRatio1, userNames, isPrivacyMode,
    onUpdateItem, onDeleteItem, onViewTransactions, monthlyAvg, onSwitchToAuto,
}) => {
    const { item, idx, displayTarget, isOver } = l;
    const [draftTarget, setDraftTarget] = useState<string | null>(null);
    const percentageOfBudget = totalBudgetDisplay > 0 ? (displayTarget / totalBudgetDisplay) * 100 : 0;
    // [A11Y-PRIVACY-CHAINES-RESTANTES] La répartition était UNE CHAÎNE qui mêlait les prénoms et les
    // montants — donc plus aucun nœud à masquer. Elle est maintenant une LISTE de parts : le nom reste
    // lisible, le montant redevient un nœud. Deux raisons de ne pas simplement envelopper la phrase
    // entière : « ••• » seul ne dirait plus QUI paie quoi, et la répartition ENTRE CONJOINTS est une
    // information relationnelle (`UNE-REGLE-GENERALE-A-UN-DOMAINE-DE-VALIDITE`).
    const parts: Array<{ nom: string; montant: number }> = isSolo
        ? [{ nom: userNames[0], montant: displayTarget }]
        : item.type === 'Commun'
            ? [
                { nom: userNames[0].substring(0, 3), montant: displayTarget * splitRatio1 },
                { nom: userNames[1].substring(0, 3), montant: displayTarget * (1 - splitRatio1) },
            ]
            : item.type === 'Perso 1'
                ? [{ nom: userNames[0], montant: displayTarget }]
                : [{ nom: userNames[1], montant: displayTarget }];
    const champ = 'touch-target h-11 px-3 text-body text-ink-50';
    const etiquette = 'text-meta text-ink-400';

    return (
        <div className="flex flex-col gap-4 rounded-xl border border-bordure bg-fond/80 p-4">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <label className="flex flex-col gap-1 col-span-2 lg:col-span-1">
                    <span className={etiquette}>Nom du poste</span>
                    <input aria-label="Nom du poste" type="text" value={item.name} onChange={(e) => onUpdateItem(idx, 'name', e.target.value)} className={champ} />
                </label>
                <div className="flex flex-col gap-1">
                    <span className={etiquette} aria-hidden="true">Montant de base</span>
                    <div className="flex items-center gap-1.5">
                        {/* [A11Y-PRIVACY-SALAIRE] Le nom porte le POSTE (déjà visible, aucune fuite de
                            montant) : distinguable d'une ligne à l'autre, en mode normal comme discret. */}
                        <PrivateNumberInput
                            type="number"
                            value={draftTarget !== null ? draftTarget : String(item.target)}
                            onFocus={() => setDraftTarget(String(item.target))}
                            onChange={(e) => {
                                const raw = e.target.value;
                                setDraftTarget(raw);
                                if (raw.trim() === '') return;
                                const parsed = parseFloat(raw);
                                if (Number.isFinite(parsed) && parsed >= 0) {
                                    onUpdateItem(idx, 'target', parsed);
                                }
                            }}
                            onBlur={() => {
                                if (draftTarget !== null) {
                                    const parsed = parseFloat(draftTarget);
                                    onUpdateItem(idx, 'target', Number.isFinite(parsed) && parsed >= 0 ? parsed : 0);
                                    setDraftTarget(null);
                                }
                            }}
                            className={`${champ} w-full font-mono text-right`}
                            aria-label={`Montant de base — ${item.name}`}
                            title="Modifier le montant de base"
                        />
                        <span className="text-meta text-ink-400 shrink-0">{item.frequency === 'Monthly' ? '/m' : item.frequency === 'Yearly' ? '/an' : ''}</span>
                    </div>
                </div>
                <label className="flex flex-col gap-1">
                    <span className={etiquette}>Fréquence</span>
                    <select aria-label={`Fréquence — ${item.name || `poste ${idx + 1}`}`} value={item.frequency} onChange={(e) => onUpdateItem(idx, 'frequency', e.target.value)} className={champ}>
                        <option value="Weekly">Hebdo</option>
                        <option value="Monthly">Mensuel</option>
                        <option value="Quarterly">Trimestre</option>
                        <option value="Yearly">Annuel</option>
                    </select>
                </label>
                <label className="flex flex-col gap-1">
                    <span className={etiquette}>Attribution</span>
                    <select aria-label={`Attribution — ${item.name || `poste ${idx + 1}`}`} value={item.type} onChange={(e) => onUpdateItem(idx, 'type', e.target.value)} className={champ}>
                        <option value="Commun">Commun</option>
                        <option value="Perso 1">Perso 1</option>
                        <option value="Perso 2">Perso 2</option>
                    </select>
                </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-meta text-ink-300">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-tiny font-medium border border-bordure bg-surface text-ink-200">
                        {item.autoTarget ? 'Cible auto (moyenne)' : 'Cible manuelle'}
                    </span>
                    {typeof monthlyAvg === 'number' && Number.isFinite(monthlyAvg) && monthlyAvg > 0 && !isSavingsNature(nature) && (
                        <span>
                            Rythme dépenses :{' '}
                            <span className="font-mono text-ink-100">
                                <PrivateAmount>{formatCAD(Math.round(monthlyAvg))}</PrivateAmount>/m
                            </span>
                        </span>
                    )}
                    <span>Part du budget <span className="font-mono text-ink-100"><PrivateAmount>{formatNumber(percentageOfBudget, { decimals: 1 })} %</PrivateAmount></span></span>
                    <span className="font-mono">
                        {parts.map((p, i) => (
                            <React.Fragment key={p.nom}>
                                {i > 0 && ' / '}
                                {p.nom}: <PrivateAmount>{formatCAD(p.montant)}</PrivateAmount>
                            </React.Fragment>
                        ))}
                    </span>
                    <span className="flex items-center gap-2">Tendance (6 mois) <Sparkline data={trend} color={isOver ? 'var(--erreur-texte)' : 'var(--succes-texte)'} poste={item.name} /></span>
                </div>
                {item.autoTarget !== true && typeof monthlyAvg === 'number' && Number.isFinite(monthlyAvg) && monthlyAvg > 0 && onSwitchToAuto && item.id && (
                    <button
                        type="button"
                        onClick={() => onSwitchToAuto(item.id!, Math.round(monthlyAvg))}
                        className="touch-target min-h-11 px-3 py-1.5 rounded-xl border border-bordure-champ bg-surface-douce hover:bg-fond text-tiny font-semibold text-ink-100 focus-ring whitespace-nowrap"
                    >
                        Suivre la moyenne (auto)
                    </button>
                )}
            </div>

            <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                    <div className="text-[11px] font-semibold tracking-[0.06em] uppercase text-ink-400">Historique (6 derniers mois)</div>
                    {/* [REFONTE-NAV-L5] Cross-link sobre vers les transactions de la catégorie. */}
                    {onViewTransactions && (
                        <button
                            type="button"
                            onClick={() => onViewTransactions(item.name)}
                            className="touch-target min-h-11 inline-flex items-center text-meta text-ink-100 underline underline-offset-2 focus-ring rounded-sm px-2 whitespace-nowrap"
                            aria-label={`Voir les transactions de la catégorie ${item.name}`}
                        >
                            Voir les transactions →
                        </button>
                    )}
                </div>
                {/* [A11Y-BUDGETGROUP-CHART-NOALT] `role="img"` + `aria-label` pour le nommer, et
                    `ChartDataTable` pour en LIRE les données. */}
                <div style={{ width: '100%', height: '150px' }} role="img" aria-label={`Dépenses mensuelles de ${item.name} sur les six derniers mois, comparées à la cible du poste.`}>
                    <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={mensuel}>
                            <CartesianGrid stroke="var(--bordure)" vertical={false} />
                            <XAxis dataKey="name" stroke="var(--texte-doux)" tick={{ fontSize: 10 }} tickLine={false} axisLine={false} />
                            <YAxis stroke="var(--texte-doux)" tick={{ fontSize: 10 }} width={36} tickLine={false} axisLine={false} tickFormatter={maskedTick(isPrivacyMode, (v: number) => String(v))} />
                            <Tooltip
                                cursor={{ fill: 'var(--surface-douce)', fillOpacity: 0.45 }}
                                isAnimationActive={true}
                                animationDuration={90}
                                contentStyle={CHART_TOOLTIP_STYLE}
                                formatter={(val) => {
                                    if (isPrivacyMode) return [MASKED_AMOUNT_LABEL, item.name];
                                    const n = Number(val) || 0;
                                    const diff = displayTarget - n;
                                    // MONTANT-MASQUE-AILLEURS : court-circuité par if (isPrivacyMode) ci-dessus
                                    const suffix = displayTarget > 0 ? ` (${diff >= 0 ? 'reste ' : 'dépassement '}${formatCAD(Math.abs(diff))})` : '';
                                    return [`${formatCAD(n)}${suffix}`, item.name];
                                }}
                            />
                            <ReferenceLine y={displayTarget} stroke="var(--texte-doux)" strokeDasharray="3 3" label={{ position: 'right', value: 'Cible', fill: 'var(--texte-doux)', fontSize: 10 }} />
                            <Bar dataKey="value" fill={isOver ? 'var(--erreur-texte)' : 'var(--succes-texte)'} radius={[3, 3, 0, 0]} maxBarSize={36} isAnimationActive={true} animationDuration={300} animationEasing="ease-out" />
                        </BarChart>
                    </ResponsiveContainer>
                </div>
                {/* Les MÊMES données, en table `sr-only` : le formateur gère le mode discret — l'alternative
                    textuelle n'est pas une porte dérobée sur les montants (`DECISION-PRIVACY-UNE-SEULE-SORTIE`). */}
                <ChartDataTable
                    caption={`Dépenses mensuelles de ${item.name} sur les six derniers mois (cible : ${isPrivacyMode ? MASKED_AMOUNT_LABEL : formatCAD(displayTarget)})`}
                    columns={[
                        { key: 'name', label: 'Mois' },
                        { key: 'value', label: 'Dépense réelle', format: (v) => (isPrivacyMode ? MASKED_AMOUNT_LABEL : formatCAD(Number(v))) },
                    ]}
                    rows={mensuel}
                />
            </div>

            <div className="flex justify-end">
                <button
                    type="button"
                    onClick={() => onDeleteItem(item.id)}
                    className="touch-target min-h-11 px-2 text-meta text-danger-400 underline underline-offset-2 focus-ring rounded-sm"
                >
                    Supprimer le poste
                </button>
            </div>
        </div>
    );
};
