import React from 'react';
import type { ForecastInsight, MonthlyBudgetForecast } from '../../services/budgetForecast';
import { formatCAD, formatSigned, formatNumber } from '../../utils/format';
import { PrivateAmount } from '../ui/PrivateAmount';
import { PrivateText } from '../ui/PrivateText';

interface BudgetForecastCardProps {
    forecast: MonthlyBudgetForecast;
    isPrivacyMode: boolean;
    compact?: boolean;
}

const STATUS_BADGE: Record<MonthlyBudgetForecast['status'], { label: string; className: string }> = {
    confortable: {
        label: 'Confortable',
        className: 'border-succes-texte/30 bg-succes-fond text-succes-texte',
    },
    equilibre: {
        label: "À l'équilibre",
        className: 'border-bordure-champ bg-surface-douce text-ink-100',
    },
    tension: {
        label: 'Tension prévue',
        className: 'border-erreur-texte/30 bg-erreur-fond text-erreur-texte',
    },
    neutre: {
        label: 'En cours',
        className: 'border-bordure bg-surface-douce text-ink-300',
    },
};

const INSIGHT_DOT: Record<ForecastInsight['tone'], string> = {
    info: 'bg-repere',
    succes: 'bg-succes-texte',
    alerte: 'bg-alerte-texte',
    danger: 'bg-erreur-texte',
    neutre: 'bg-ink-400',
};

function formatShortIsoFr(iso: string): string {
    const [y, m, d] = iso.split('-').map(Number);
    if (!y || !m || !d) return iso;
    return new Date(y, m - 1, d).toLocaleDateString('fr-CA', { day: 'numeric', month: 'short' });
}

export const BudgetForecastCard: React.FC<BudgetForecastCardProps> = ({ forecast, isPrivacyMode, compact = false }) => {
    const badge = STATUS_BADGE[forecast.status];
    const { salaryTracking } = forecast;
    const progressPct = forecast.daysInMonth > 0
        ? Math.min(100, Math.round((forecast.currentDay / forecast.daysInMonth) * 100))
        : 0;

    return (
        <section
            aria-label="Prévision fin de mois"
            className="gf-terminal-card rounded-2xl border border-bordure bg-surface p-3.5 sm:p-4 lg:p-5 flex flex-col gap-3"
        >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <h2 className="text-[15px] sm:text-[16px] font-semibold text-ink-50">
                        Prévision fin de mois
                    </h2>
                    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full border text-tiny font-semibold ${badge.className}`}>
                        {badge.label}
                    </span>
                </div>
                <div className="flex items-center gap-2 text-tiny text-ink-400 font-mono">
                    {/* NOMBRE-NON-MONETAIRE : nombre de jours calendaires restants dans le mois */}
                    <span>{forecast.remainingDays} j restant{forecast.remainingDays > 1 ? 's' : ''}</span>
                    <span
                        className="hidden sm:inline-block w-14 h-1.5 rounded-full bg-surface-douce border border-bordure overflow-hidden"
                        aria-hidden="true"
                    >
                        <span
                            className="block h-full rounded-full bg-repere"
                            style={{ width: `${isPrivacyMode ? 0 : progressPct}%` }}
                        />
                    </span>
                </div>
            </div>

            <div className={`grid grid-cols-1 ${compact ? '' : 'sm:grid-cols-3'} gap-2.5`}>
                <div className="rounded-xl border border-bordure bg-surface-douce/60 px-3 py-2.5 flex flex-col gap-1 min-w-0">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-tiny uppercase tracking-wider font-semibold text-ink-400">
                            Revenus attendus
                        </span>
                        {salaryTracking.expectedCount !== null && (
                            <span className="text-tiny font-mono text-ink-200">
                                {/* NOMBRE-NON-MONETAIRE : nombre de paies reçues sur paies attendues */}
                                Paies : {salaryTracking.receivedCount} / {salaryTracking.expectedCount}
                            </span>
                        )}
                    </div>
                    <PrivateAmount className="font-mono text-[18px] font-bold text-ink-50 tabular-nums">
                        {formatCAD(forecast.projectedIncome)}
                    </PrivateAmount>
                    <p className="text-tiny text-ink-400 leading-snug">
                        {salaryTracking.remainingCount > 0 ? (
                            <>
                                +<PrivateAmount className="text-ink-200 font-medium">{formatCAD(forecast.expectedRemainingIncome)}</PrivateAmount>
                                {/* NOMBRE-NON-MONETAIRE : date calendaire prévue de la prochaine paie */}
                                {salaryTracking.nextPayDateIso ? ` vers le ${formatShortIsoFr(salaryTracking.nextPayDateIso)}` : ' à venir'}
                            </>
                        ) : salaryTracking.expectedCount !== null ? (
                            <>{salaryTracking.cadenceLabel} · reçu au complet</>
                        ) : (
                            <>Selon tes entrées actuelles</>
                        )}
                    </p>
                </div>

                <div className="rounded-xl border border-bordure bg-surface-douce/60 px-3 py-2.5 flex flex-col gap-1 min-w-0">
                    <span className="text-tiny uppercase tracking-wider font-semibold text-ink-400">
                        Dépenses projetées
                    </span>
                    <PrivateAmount className="font-mono text-[18px] font-bold text-ink-50 tabular-nums">
                        {formatCAD(forecast.projectedExpenses)}
                    </PrivateAmount>
                    <p className="text-tiny text-ink-400 leading-snug">
                        Fixes rest. <PrivateAmount className="text-ink-200 font-medium">{formatCAD(forecast.fixedRemaining)}</PrivateAmount>
                        {' · '}
                        Var. <PrivateAmount className="text-ink-200 font-medium">{formatCAD(forecast.variableRemaining)}</PrivateAmount>
                    </p>
                </div>

                <div className="rounded-xl border border-bordure bg-surface-douce/60 px-3 py-2.5 flex flex-col gap-1 min-w-0">
                    <span className="text-tiny uppercase tracking-wider font-semibold text-ink-400">
                        Solde fin de mois
                    </span>
                    <PrivateAmount className={`font-mono text-[18px] font-bold tabular-nums ${forecast.projectedNet >= 0 ? 'text-succes-texte' : 'text-erreur-texte'}`}>
                        {formatSigned(forecast.projectedNet, { withCurrency: true })}
                    </PrivateAmount>
                    <p className="text-tiny text-ink-400 leading-snug">
                        {forecast.dailySafeSpend !== null ? (
                            <>
                                Marge ~<PrivateAmount className="text-ink-200 font-medium">{formatCAD(forecast.dailySafeSpend)}</PrivateAmount>/j
                                {forecast.projectedSavingsRatePct !== null && (
                                    <> · Épargne <PrivateAmount className="text-ink-200 font-medium">{`${formatNumber(forecast.projectedSavingsRatePct, { decimals: 0 })} %`}</PrivateAmount></>
                                )}
                            </>
                        ) : (
                            <>Ajoute des objectifs ou revenus</>
                        )}
                    </p>
                </div>
            </div>

            {forecast.insights.length > 0 && (
                <ul className="flex flex-col gap-1.5 pt-1 border-t border-bordure text-meta text-ink-200">
                    {forecast.insights.map((ins) => (
                        <li key={ins.kind} className="flex items-start gap-2 min-w-0">
                            <span
                                className={`mt-1.5 w-1.5 h-1.5 rounded-full shrink-0 ${INSIGHT_DOT[ins.tone]}`}
                                aria-hidden="true"
                            />
                            <span className="leading-snug min-w-0">
                                {ins.kind === 'salaries_pending' && (
                                    <>
                                        {/* NOMBRE-NON-MONETAIRE : nombre de paies restantes et date prévue */}
                                        {ins.remainingCount} paie{ins.remainingCount > 1 ? 's' : ''} encore attendue{ins.remainingCount > 1 ? 's' : ''} ce mois-ci (<PrivateAmount className="font-mono font-semibold text-ink-100">{formatCAD(ins.remainingAmount)}</PrivateAmount>{ins.nextPayDateIso ? `, prochaine vers le ${formatShortIsoFr(ins.nextPayDateIso)}` : ''}).
                                    </>
                                )}
                                {ins.kind === 'salaries_received' && (
                                    <>
                                        {/* NOMBRE-NON-MONETAIRE : nombre de paies reçues sur attendues */}
                                        Toutes tes paies du mois sont reçues ({ins.receivedCount} / {ins.expectedCount}).
                                    </>
                                )}
                                {ins.kind === 'accelerating_category' && (
                                    <>
                                        <PrivateText quoi="categorie" className="font-semibold text-ink-100">{ins.category}</PrivateText>
                                        {' '}au rythme de <PrivateAmount className="font-mono font-semibold text-ink-100">{formatCAD(ins.projected)}</PrivateAmount>
                                        {' '}vs <PrivateAmount className="font-mono">{formatCAD(ins.baseline)}</PrivateAmount> habituel
                                        {' '}(+<PrivateAmount className="font-mono font-semibold text-alerte-texte">{`${formatNumber(ins.deltaPct, { decimals: 0 })} %`}</PrivateAmount>).
                                    </>
                                )}
                                {ins.kind === 'fixed_upcoming' && (
                                    <>
                                        {/* NOMBRE-NON-MONETAIRE : nombre de charges fixes à passer */}
                                        {ins.count} charge{ins.count > 1 ? 's' : ''} fixe{ins.count > 1 ? 's' : ''} encore à passer (~<PrivateAmount className="font-mono font-semibold text-ink-100">{formatCAD(ins.remainingAmount)}</PrivateAmount>{ins.topNames.length > 0 ? <> : {ins.topNames.map((n, i) => <React.Fragment key={n}>{i > 0 && ', '}<PrivateText quoi="categorie">{n}</PrivateText></React.Fragment>)}</> : ''}).
                                    </>
                                )}
                                {ins.kind === 'surplus_buffer' && (
                                    <>
                                        Surplus projeté de <PrivateAmount className="font-mono font-semibold text-succes-texte">{formatCAD(ins.projectedNet)}</PrivateAmount> en fin de mois.
                                    </>
                                )}
                                {ins.kind === 'deficit_risk' && (
                                    <>
                                        Déficit projeté de <PrivateAmount className="font-mono font-semibold text-erreur-texte">{formatCAD(Math.abs(ins.projectedNet))}</PrivateAmount> au rythme actuel.
                                    </>
                                )}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
};
