import React, { useId, useMemo, useState } from 'react';
import type { HealthWeights, RecurringItem } from '../../types';
import { useFinanceStore } from '../../store/useFinanceStore';
import { DEFAULT_HEALTH_WEIGHTS, normalizeHealthWeights } from '../../utils/healthWeights';
// [NAV-MERGE-SANTE-FUTUR] Calcul des métriques/score EXTRAIT vers `utils/healthScore.ts` (source
// unique) : le résumé condensé de Futur (`FutureHealthSummary`) doit afficher le MÊME score.
import { computeHealthMetrics, computeHealthTotalScore, colorForHealthScore, HEALTH_SCORE_UNKNOWN_COLORS, healthRawText, type HealthMetricRow } from '../../utils/healthScore';
import { useHasUserData } from '../../utils/useHasUserData';
import { EmptyDataPrompt } from '../ui/EmptyDataPrompt';
import { Icon } from '../ui/Icon';
import { PrivateAmount } from '../ui/PrivateAmount';
import { useAutoritePlacements } from '../../hooks/useEcartAutoritePlacements';
import { useTodayIsoLocal } from '../../hooks/useSimulationParams';
import { useProjectionSelector } from '../../hooks/useProjectionSelector';

/**
 * Phase D.6 — indicateur de santé financière paramétrable.
 *
 * Calcule un score global 0-100 à partir de 4 ratios pondérables, chacun
 * cappé entre 0 et 100. L'utilisateur peut ajuster les poids (somme = 100%)
 * via un dropdown. Affichage : jauge circulaire SVG + détail par métrique.
 *
 * Ratios :
 * 1. **Taux d'épargne** = (revenus mensuels − dépenses mensuelles) / revenus
 *    Target 20%+ → score 100. 0% → score 0. Linéaire.
 *
 * 2. **Couverture coussin** = liquidités / (dépenses mensuelles)
 *    Target 6 mois → score 100. <1 mois → score 0.
 *
 * 3. **Ratio dette/actif** = total dettes / patrimoine brut
 *    Target ≤ 0% → score 100. ≥50% → score 0. Plus c'est bas, mieux c'est.
 *
 * 4. **Progression FIRE** = patrimoine actuel / (dépenses annuelles × 25)
 *    Target 100% → score 100. 0% → score 0.
 */

// Selectors top-level pour stabilité (useProjectionSelector compare la ref).
const selectFireTarget = (chart: ReadonlyArray<{ FireTarget?: number }>): number =>
    chart[0]?.FireTarget ?? 0;

// [PH4D-BUDGET-RATIOS] référence stable pour le fallback abonnements (évite une nouvelle [] par render).
const EMPTY_SUBS: RecurringItem[] = [];

export const HealthIndicator: React.FC<{ className?: string; compact?: boolean }> = ({ className = '', compact = false }) => {
    // P1 gating — score 0-100 sans données → bogus. On masque tant que pas saisi.
    // IMPORTANT : on lit hasData ici, mais l'early-return est APRÈS tous les
    // hooks (plus bas). Un return avant un hook = React #310 "rendered more
    // hooks than during the previous render" au moment où le store s'hydrate
    // (hasData false → true change le nombre de hooks). Cf. BACKLOG B0.
    const { hasData } = useHasUserData();
    // [PH4D-WEIGHTS-STORE] poids lus/écrits dans le STORE persisté (avant : localStorage local au composant).
    // [PH4D-BUDGET-RATIOS] normalise 4→6 champs (rétrocompat) ; mémorisé sur la réf du store (pas de boucle de rendu).
    const storedWeights = useFinanceStore(s => s.healthWeights);
    const weights = useMemo(() => normalizeHealthWeights(storedWeights), [storedWeights]);
    const setAppState = useFinanceStore(s => s.setAppState);
    const [showSettings, setShowSettings] = useState(false);
    // [HEALTH-CORRUPTION-INDISTINGUABLE-D-UNE-ABSENCE] Préfixe d'`id` UNIQUE par instance :
    // `aria-describedby` pointe vers un `id`, et un `id` dupliqué le casse EN SILENCE (le
    // lecteur d'écran suit la première occurrence). Un seul montage aujourd'hui
    // (`BudgetWorkspace`), mais rien ne l'empêche demain — et la panne serait invisible.
    const detailIdPrefix = useId();

    const config = useFinanceStore(s => s.config);
    const budgetItems = useFinanceStore(s => s.budgetItems);
    const debts = useFinanceStore(s => s.debts);
    const assets = useFinanceStore(s => s.assets);
    const initialBalances = useFinanceStore(s => s.initialBalances);
    const transactions = useFinanceStore(s => s.transactions);
    const subscriptions = useFinanceStore(s => s.subscriptions) ?? EMPTY_SUBS;
    // [ASSET-FX-DISPLAY] prix des actifs en devise NATIVE → conversion CAD pour le patrimoine du score.
    const fxRates = useFinanceStore(s => s.fxRates);
    // [A11Y-PRIVACY-HEALTH-RAW] Le mode discret est lu ICI et pas dans `utils/healthScore.ts`,
    // qui est un util PUR : il formate et marque les montants, le composant décide de les masquer.
    const isPrivacyMode = useFinanceStore(s => s.isPrivacyMode);
    // Centralisation : FireTarget vient de la projection si disponible
    const projectionFireTarget = useProjectionSelector(selectFireTarget, 0);
    // [FINTABLE-AUTORITE-PARTOUT étape 3] Le patrimoine noté ici est celui que Marc voit ailleurs.
    const { ecart: ecartAutoritePlacements } = useAutoritePlacements();
    // [DETTE-SOLDE-INSTANTANE-FIGE] Même jour que l'Accueil : le total dû noté ici est celui affiché.
    const todayIso = useTodayIsoLocal();

    const metrics = useMemo<HealthMetricRow[]>(
        () => computeHealthMetrics({ config, budgetItems, debts, assets, initialBalances, transactions, subscriptions, fxRates, projectionFireTarget, ecartAutoritePlacements, aujourdhuiIso: todayIso }),
        [config, budgetItems, debts, assets, initialBalances, transactions, subscriptions, projectionFireTarget, fxRates, ecartAutoritePlacements, todayIso],
    );

    const totalScore = useMemo(() => computeHealthTotalScore(metrics, weights), [metrics, weights]);

    // Early-return APRÈS tous les hooks (règle des Hooks — voir tête de fonction).
    if (!hasData) {
        return (
            <EmptyDataPrompt
                icon={<Icon name="health" size={24} />}
                title="Score de santé financière indisponible"
                description="Renseigne ton profil (salaire, dépenses) pour calculer ton score 0-100 et tes 4 ratios (épargne, coussin, dette, FIRE)."
                className={className}
            />
        );
    }

    // [Finding silent-failure-hunter, panel PR #756] `null` = aucune métrique mesurable. On peint
    // NEUTRE et on affiche « — » : la palette de `colorForHealthScore(0)` est celle du DANGER, et
    // un anneau rouge à 0/100 dirait « santé critique » au lieu de « rien de mesurable ».
    const colors = totalScore === null ? HEALTH_SCORE_UNKNOWN_COLORS : colorForHealthScore(totalScore);

    const handleWeightChange = (id: keyof HealthWeights, value: number) => {
        setAppState({ healthWeights: { ...weights, [id]: Math.max(0, Math.min(100, value)) } });
    };

    const resetWeights = () => {
        setAppState({ healthWeights: { ...DEFAULT_HEALTH_WEIGHTS } });
    };

    const totalWeight = Object.values(weights).reduce((s, w) => s + w, 0);

    // Géométrie du donut SVG (compact : rayon 30, standard : rayon 56)
    const size = compact ? 76 : 128;
    const center = size / 2;
    const RADIUS = compact ? 30 : 56;
    const strokeWidth = compact ? 7 : 8;
    const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
    // Mode discret : anneau vide (sa longueur trahit le score).
    const dashOffset = totalScore === null || isPrivacyMode ? CIRCUMFERENCE : CIRCUMFERENCE * (1 - totalScore / 100); // null → anneau VIDE
    const statusBadge = totalScore === null
        ? { label: 'En attente', className: 'border-bordure bg-surface-douce text-ink-300' }
        : totalScore >= 70
            ? { label: 'Solide', className: 'border-succes-texte/30 bg-succes-fond text-succes-texte' }
            : totalScore >= 40
                ? { label: 'À surveiller', className: 'border-alerte-texte/30 bg-alerte-fond text-alerte-texte' }
                : { label: 'Critique', className: 'border-erreur-texte/30 bg-erreur-fond text-erreur-texte' };

    return (
        <div className={`gf-terminal-card rounded-2xl border border-bordure bg-surface p-4 lg:p-5 ${className}`}>
            <div className="flex items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2 min-w-0">
                    <Icon name="health" size={16} className="text-ink-300 shrink-0" />
                    <h2 className="text-[16px] font-semibold text-ink-50 truncate">
                        {compact ? 'Score de santé financière' : 'Santé financière'}
                    </h2>
                </div>
                <button
                    type="button"
                    onClick={() => setShowSettings(s => !s)}
                    aria-expanded={showSettings}
                    aria-label="Paramétrer les pondérations"
                    className="touch-target min-h-11 px-2.5 text-tiny text-ink-300 hover:text-ink-50 transition-colors focus-ring rounded-lg shrink-0"
                >
                    {showSettings ? 'Fermer' : 'Paramétrer'}
                </button>
            </div>

            <div className={compact ? 'flex flex-col gap-3.5' : 'flex flex-col sm:flex-row sm:items-center gap-5'}>
                {/* Donut chart SVG */}
                <div className={compact ? 'flex items-center gap-3.5' : 'relative shrink-0 self-start sm:self-center'}>
                    <div className="relative shrink-0">
                        {/* [A11Y-HEALTH-DONUT-ARIA-HIDDEN] (audit 2026-09-07) Le score est déjà en texte à côté :
                            le donut est décoratif pour un lecteur d'écran (1.1.1). */}
                        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="transform -rotate-90" aria-hidden="true">
                            <circle
                                cx={center}
                                cy={center}
                                r={RADIUS}
                                fill="none"
                                stroke="var(--bordure)"
                                strokeWidth={strokeWidth}
                            />
                            <circle
                                cx={center}
                                cy={center}
                                r={RADIUS}
                                fill="none"
                                className={`${colors.ring} ${totalScore !== null && !isPrivacyMode ? 'gf-ring-draw' : ''} transition-[stroke-dashoffset,stroke] duration-700`}
                                strokeWidth={strokeWidth}
                                strokeDasharray={CIRCUMFERENCE}
                                /* MONTANT-MASQUE-AILLEURS : `dashOffset` vaut CIRCUMFERENCE (anneau vide) en mode discret, voir plus haut */
                                strokeDashoffset={dashOffset}
                                style={totalScore !== null && !isPrivacyMode ? ({ '--gf-ring-circ': CIRCUMFERENCE, '--gf-ring-target': dashOffset } as React.CSSProperties) : undefined}
                                strokeLinecap="round"
                            />
                        </svg>
                        <div className="absolute inset-0 flex flex-col items-center justify-center">
                            <div className={`${compact ? 'text-[17px]' : 'text-2xl'} font-black ${colors.text} tabular-nums leading-none`}>
                                {totalScore == null ? '—' : <PrivateAmount>{totalScore}</PrivateAmount>}
                            </div>
                            <div className="text-[10px] text-ink-400 mt-0.5">/ 100</div>
                        </div>
                    </div>
                    {compact && (
                        <div className="flex flex-col gap-1 min-w-0">
                            <span className={`self-start inline-flex items-center px-2.5 py-0.5 rounded-full border text-tiny font-semibold ${statusBadge.className}`}>
                                {statusBadge.label}
                            </span>
                            <p className="text-meta text-ink-300 leading-snug">
                                Synthèse épargne, coussin, endettement et budget.
                            </p>
                        </div>
                    )}
                </div>

                {/* Breakdown */}
                <div className="flex-1 min-w-0 space-y-2">
                    {metrics.map(m => {
                        const mColors = colorForHealthScore(m.value);
                        return (
                            <div key={m.id} className="group">
                                <div className="flex items-center justify-between gap-2 text-meta">
                                    <span className="text-ink-200 font-medium truncate" title={m.help}>{m.label}</span>
                                    {/* [HEALTH-CORRUPTION-INDISTINGUABLE-D-UNE-ABSENCE] */}
                                    <span
                                        className={`font-mono font-bold shrink-0 ${m.available ? mColors.text : 'text-ink-400'}`}
                                        aria-label={m.available ? undefined : `${m.label} : ${healthRawText(m.raw, isPrivacyMode)}`}
                                        aria-describedby={`${detailIdPrefix}-${m.id}`}
                                    >{m.available ? <PrivateAmount>{Math.round(m.value)}</PrivateAmount> : '—'}</span>
                                </div>
                                <div className="flex items-center gap-2 mt-0.5">
                                    <div className="flex-1 h-1.5 bg-surface-douce border border-bordure rounded-full overflow-hidden">
                                        <div
                                            className={`h-full transition-all duration-500 ${m.value >= 70 ? 'bg-succes-texte' : m.value >= 40 ? 'bg-alerte-texte' : 'bg-erreur-texte'}`}
                                            style={{ width: `${m.available && !isPrivacyMode ? m.value : 0}%` }}
                                        />
                                    </div>
                                    {/* NOMBRE-NON-MONETAIRE : poids configuré de la métrique */}
                                    <span className="text-tiny text-ink-400 font-mono shrink-0 tabular-nums">{weights[m.id]}%</span>
                                </div>
                                <div id={`${detailIdPrefix}-${m.id}`} className="text-tiny text-ink-400 mt-0.5 leading-snug">
                                    {/* [A11Y-PRIVACY-HEALTH-RAW] */}
                                    {m.raw.map((part, i) => (part.type !== 'texte'
                                        ? <PrivateAmount key={i}>{part.texte}</PrivateAmount>
                                        : <React.Fragment key={i}>{part.texte}</React.Fragment>
                                    ))}<span className="sr-only"> — {m.help}</span>
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>

            {showSettings && (
                <div className="mt-4 pt-3 border-t border-bordure space-y-2">
                    <div className="flex items-center justify-between gap-2 mb-2">
                        <span className="text-meta font-bold text-ink-200">Pondérations</span>
                        <div className="flex items-center gap-2">
                            {/* NOMBRE-NON-MONETAIRE : somme des pondérations configurées */}
                            <span className={`text-tiny font-mono ${totalWeight === 100 ? 'text-succes-texte' : 'text-alerte-texte'}`}>
                                Total : {totalWeight}%
                            </span>
                            <button
                                type="button"
                                onClick={resetWeights}
                                className="touch-target min-h-11 text-tiny text-ink-300 hover:text-ink-50 px-2.5 py-1 rounded-lg border border-bordure bg-surface-douce transition-colors focus-ring"
                            >
                                Réinitialiser
                            </button>
                        </div>
                    </div>
                    {metrics.map(m => (
                        <div key={m.id} className="flex items-center gap-2.5">
                            <label htmlFor={`hw-${m.id}`} className="text-tiny text-ink-300 w-36 shrink-0">{m.label}</label>
                            <input
                                id={`hw-${m.id}`}
                                type="range"
                                min={0}
                                max={100}
                                step={5}
                                value={weights[m.id]}
                                onChange={e => handleWeightChange(m.id, Number(e.target.value))}
                                className="flex-1 h-1.5 bg-surface-douce rounded-full accent-primary cursor-pointer"
                            />
                            {/* NOMBRE-NON-MONETAIRE : poids configuré de la métrique */}
                            <span className="text-tiny font-mono text-ink-200 w-10 text-right tabular-nums">{weights[m.id]}%</span>
                        </div>
                    ))}
                    {totalWeight !== 100 && (
                        <p className="text-tiny text-alerte-texte italic mt-2">
                            ⓘ La somme des poids n&apos;est pas 100%, mais c&apos;est OK : le score est normalisé automatiquement.
                        </p>
                    )}
                </div>
            )}
        </div>
    );
};
