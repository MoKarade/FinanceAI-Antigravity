import React, { useId } from 'react';
import { Tab } from '../../types';

export type LoaderVariant =
    | 'dashboard'
    | 'future'
    | 'transactions'
    | 'budget'
    | 'investments'
    | 'debt'
    | 'timeline'
    | 'profile';

const TAB_VARIANT_MAP: Record<Tab, LoaderVariant> = {
    [Tab.DASHBOARD]: 'dashboard',
    [Tab.FUTURE]: 'future',
    [Tab.TRANSACTIONS]: 'transactions',
    [Tab.BUDGET]: 'budget',
    [Tab.INVESTMENTS]: 'investments',
    [Tab.VALORIA]: 'investments',
    [Tab.DEBT]: 'debt',
    [Tab.RETIREMENT]: 'timeline',
    [Tab.REAL_ESTATE]: 'timeline',
    [Tab.REAL_ESTATE_PROJECTS]: 'timeline',
    [Tab.CHILD]: 'timeline',
    [Tab.LIFE_PROJECTS]: 'timeline',
    [Tab.LIFE_EVENTS]: 'timeline',
    [Tab.TRAVEL]: 'timeline',
    [Tab.TAX]: 'timeline',
    [Tab.PROFILE]: 'profile',
    [Tab.SETTINGS]: 'profile',
};

const VARIANT_SUBTITLES: Record<LoaderVariant, string> = {
    dashboard: 'Actualisation de votre vue patrimoniale…',
    future: 'Modélisation de la trajectoire…',
    transactions: 'Préparation de vos mouvements récents…',
    budget: 'Calcul de vos enveloppes mensuelles…',
    investments: 'Synchronisation du portefeuille…',
    debt: 'Calcul du calendrier de remboursement…',
    timeline: 'Mise en place de vos jalons financiers…',
    profile: 'Chargement de vos préférences…',
};

const BUDGET_BAR_WIDTHS = ['w-4/5', 'w-3/5', 'w-11/12', 'w-2/5', 'w-2/3'] as const;
const ROW_DELAY_CLASSES = ['delay-0', 'delay-75', 'delay-100', 'delay-150', 'delay-200', 'delay-300'] as const;

export function resolveLoaderVariant(tab: Tab): LoaderVariant {
    return TAB_VARIANT_MAP[tab] ?? 'dashboard';
}

interface LoaderStageProps {
    variant: LoaderVariant;
    title: string;
    subtitle?: string;
}

const LoaderVisualBody: React.FC<{ variant: LoaderVariant }> = ({ variant }) => {
    const rawId = useId().replace(/:/g, '');
    const gradPrimaryId = `gf-loader-grad-pri-${rawId}`;
    const gradAccentId = `gf-loader-grad-acc-${rawId}`;
    const gradDebtId = `gf-loader-grad-debt-${rawId}`;

    if (variant === 'dashboard') {
        return (
            <div className="space-y-4">
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                    {[0, 1, 2, 3].map((i) => (
                        <div key={i} className="h-20 rounded-xl border border-bordure bg-fond/80 p-3 flex flex-col justify-between">
                            <div className="h-2.5 w-20 rounded-full skeleton-box" />
                            <div className="h-5 w-28 rounded-lg skeleton-box" />
                        </div>
                    ))}
                </div>
                <div className="relative overflow-hidden rounded-xl border border-bordure bg-fond/80 p-4 sm:p-5">
                    <div className="gf-loader-scan" aria-hidden="true" />
                    <div className="flex items-center justify-between mb-3">
                        <div className="h-3 w-36 rounded-full skeleton-box" />
                        <div className="h-3 w-20 rounded-full skeleton-box" />
                    </div>
                    <svg viewBox="0 0 600 180" className="w-full h-44 sm:h-52 overflow-visible" aria-hidden="true">
                        <defs>
                            <linearGradient id={gradPrimaryId} x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stopColor="var(--gf-bleu)" stopOpacity="1" />
                                <stop offset="100%" stopColor="var(--gf-bleu)" stopOpacity="0" />
                            </linearGradient>
                        </defs>
                        <line x1="0" y1="45" x2="600" y2="45" className="gf-loader-stroke-muted" strokeWidth="1" strokeDasharray="3 4" />
                        <line x1="0" y1="95" x2="600" y2="95" className="gf-loader-stroke-muted" strokeWidth="1" strokeDasharray="3 4" />
                        <line x1="0" y1="145" x2="600" y2="145" className="gf-loader-stroke-muted" strokeWidth="1" strokeDasharray="3 4" />
                        <path
                            d="M 8 152 C 95 148, 155 126, 225 112 C 300 96, 355 104, 428 66 C 488 35, 540 30, 592 20 L 592 172 L 8 172 Z"
                            fill={`url(#${gradPrimaryId})`}
                            className="gf-loader-area"
                        />
                        <path
                            pathLength={1}
                            d="M 8 152 C 95 148, 155 126, 225 112 C 300 96, 355 104, 428 66 C 488 35, 540 30, 592 20"
                            fill="none"
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            vectorEffect="non-scaling-stroke"
                            className="gf-loader-stroke-primary gf-loader-curve"
                        />
                        <circle cx="592" cy="20" r="10" className="gf-loader-fill-accent gf-loader-dot-halo" />
                        <circle cx="592" cy="20" r="4.5" className="gf-loader-fill-accent gf-loader-dot" />
                    </svg>
                </div>
            </div>
        );
    }

    if (variant === 'future') {
        return (
            <div className="space-y-4">
                <div className="grid grid-cols-3 gap-3">
                    {[0, 1, 2].map((i) => (
                        <div key={i} className="h-16 rounded-xl border border-bordure bg-fond/80 p-3 flex flex-col justify-between">
                            <div className="h-2.5 w-16 rounded-full skeleton-box" />
                            <div className="h-4 w-24 rounded-lg skeleton-box" />
                        </div>
                    ))}
                </div>
                <div className="relative overflow-hidden rounded-xl border border-bordure bg-fond/80 p-4 sm:p-5">
                    <div className="gf-loader-scan" aria-hidden="true" />
                    <svg viewBox="0 0 600 200" className="w-full h-52 sm:h-60 overflow-visible" aria-hidden="true">
                        <defs>
                            <linearGradient id={gradAccentId} x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stopColor="var(--gf-vert)" stopOpacity="1" />
                                <stop offset="100%" stopColor="var(--gf-bleu)" stopOpacity="0" />
                            </linearGradient>
                        </defs>
                        <line x1="0" y1="100" x2="600" y2="100" className="gf-loader-stroke-muted" strokeWidth="1" strokeDasharray="3 4" />
                        <path
                            d="M 10 165 C 160 132, 320 76, 590 18 L 590 112 C 340 134, 175 152, 10 165 Z"
                            fill={`url(#${gradAccentId})`}
                            className="gf-loader-area"
                        />
                        <path
                            pathLength={1}
                            d="M 10 165 C 160 132, 320 76, 590 18"
                            fill="none"
                            strokeWidth="1.5"
                            strokeDasharray="4 4"
                            vectorEffect="non-scaling-stroke"
                            className="gf-loader-stroke-muted"
                        />
                        <path
                            pathLength={1}
                            d="M 10 165 C 170 140, 340 104, 590 62"
                            fill="none"
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            vectorEffect="non-scaling-stroke"
                            className="gf-loader-stroke-accent gf-loader-curve"
                        />
                        <circle cx="195" cy="133" r="4" className="gf-loader-fill-primary gf-loader-dot" />
                        <circle cx="395" cy="94" r="4" className="gf-loader-fill-primary gf-loader-dot" />
                        <circle cx="590" cy="62" r="10.5" className="gf-loader-fill-accent gf-loader-dot-halo" />
                        <circle cx="590" cy="62" r="5" className="gf-loader-fill-accent gf-loader-dot" />
                    </svg>
                </div>
            </div>
        );
    }

    if (variant === 'transactions') {
        return (
            <div className="rounded-xl border border-bordure bg-fond/80 p-4 space-y-3">
                <div className="flex flex-wrap gap-2 pb-2 border-b border-bordure">
                    <div className="h-9 flex-1 min-w-[180px] rounded-xl skeleton-box" />
                    <div className="h-9 w-28 rounded-full skeleton-box" />
                    <div className="h-9 w-28 rounded-full skeleton-box" />
                </div>
                <div className="space-y-2.5">
                    {ROW_DELAY_CLASSES.map((delayCls, i) => (
                        <div
                            key={i}
                            className={`gf-loader-row ${delayCls} flex items-center justify-between gap-3 rounded-xl border border-bordure/60 bg-surface/60 px-3 py-2.5`}
                        >
                            <div className="flex items-center gap-3 flex-1 min-w-0">
                                <span className="w-2.5 h-2.5 rounded-full bg-surface-douce shrink-0" aria-hidden="true" />
                                <div className="space-y-1.5 flex-1 max-w-xs">
                                    <div className="h-3.5 w-3/4 rounded-md skeleton-box" />
                                    <div className="h-2.5 w-1/2 rounded-md skeleton-box" />
                                </div>
                            </div>
                            <div className="h-4 w-20 rounded-md skeleton-box shrink-0" />
                        </div>
                    ))}
                </div>
            </div>
        );
    }

    if (variant === 'budget') {
        return (
            <div className="space-y-4">
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                    {[0, 1, 2, 3].map((i) => (
                        <div key={i} className="h-20 rounded-xl border border-bordure bg-fond/80 p-3 flex flex-col justify-between">
                            <div className="h-2.5 w-20 rounded-full skeleton-box" />
                            <div className="h-5 w-24 rounded-lg skeleton-box" />
                        </div>
                    ))}
                </div>
                <div className="rounded-xl border border-bordure bg-fond/80 p-4 space-y-3.5">
                    {BUDGET_BAR_WIDTHS.map((widthCls, i) => (
                        <div key={i} className="space-y-1.5">
                            <div className="flex justify-between items-center">
                                <div className="h-3 w-32 rounded-full skeleton-box" />
                                <div className="h-3 w-16 rounded-full skeleton-box" />
                            </div>
                            <div className="h-2.5 w-full rounded-full bg-surface overflow-hidden">
                                <div className={`gf-loader-bar gf-loader-bar-d${i} h-full rounded-full bg-repere/70 ${widthCls}`} />
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        );
    }

    if (variant === 'investments') {
        return (
            <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_280px] gap-4">
                <div className="relative overflow-hidden rounded-xl border border-bordure bg-fond/80 p-4 sm:p-5 flex flex-col justify-between">
                    <div className="gf-loader-scan" aria-hidden="true" />
                    <div className="flex items-center justify-between mb-3">
                        <div className="h-3.5 w-40 rounded-full skeleton-box" />
                        <div className="h-3.5 w-20 rounded-full skeleton-box" />
                    </div>
                    <svg viewBox="0 0 440 160" className="w-full h-44 overflow-visible" aria-hidden="true">
                        <defs>
                            <linearGradient id={`${gradPrimaryId}-inv`} x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stopColor="var(--gf-bleu)" stopOpacity="1" />
                                <stop offset="100%" stopColor="var(--gf-bleu)" stopOpacity="0" />
                            </linearGradient>
                        </defs>
                        <path
                            d="M 6 128 L 70 112 L 125 120 L 185 88 L 245 96 L 310 52 L 372 60 L 432 24 L 432 152 L 6 152 Z"
                            fill={`url(#${gradPrimaryId}-inv)`}
                            className="gf-loader-area"
                        />
                        <path
                            pathLength={1}
                            d="M 6 128 L 70 112 L 125 120 L 185 88 L 245 96 L 310 52 L 372 60 L 432 24"
                            fill="none"
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            vectorEffect="non-scaling-stroke"
                            className="gf-loader-stroke-primary gf-loader-curve"
                        />
                        <circle cx="432" cy="24" r="10" className="gf-loader-fill-accent gf-loader-dot-halo" />
                        <circle cx="432" cy="24" r="4.5" className="gf-loader-fill-accent gf-loader-dot" />
                    </svg>
                </div>
                <div className="rounded-xl border border-bordure bg-fond/80 p-4 flex flex-col items-center justify-center gap-4">
                    <svg viewBox="0 0 120 120" className="w-28 h-28" aria-hidden="true">
                        <circle cx="60" cy="60" r="44" fill="none" strokeWidth="8" className="gf-loader-stroke-muted" />
                        <circle
                            pathLength={1}
                            cx="60"
                            cy="60"
                            r="44"
                            fill="none"
                            strokeWidth="8"
                            strokeLinecap="round"
                            transform="rotate(-90 60 60)"
                            className="gf-loader-stroke-accent gf-loader-ring"
                        />
                    </svg>
                    <div className="w-full space-y-2">
                        <div className="h-3 w-full rounded-full skeleton-box" />
                        <div className="h-3 w-4/5 rounded-full skeleton-box" />
                    </div>
                </div>
            </div>
        );
    }

    if (variant === 'debt') {
        return (
            <div className="space-y-4">
                <div className="relative overflow-hidden rounded-xl border border-bordure bg-fond/80 p-4 sm:p-5">
                    <div className="gf-loader-scan" aria-hidden="true" />
                    <svg viewBox="0 0 600 150" className="w-full h-36 overflow-visible" aria-hidden="true">
                        <defs>
                            <linearGradient id={gradDebtId} x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stopColor="var(--repere)" stopOpacity="0.9" />
                                <stop offset="100%" stopColor="var(--repere)" stopOpacity="0" />
                            </linearGradient>
                        </defs>
                        <line x1="0" y1="132" x2="600" y2="132" className="gf-loader-stroke-muted" strokeWidth="1" strokeDasharray="3 4" />
                        <path
                            d="M 10 22 C 130 34, 240 62, 360 94 C 455 118, 525 128, 590 132 L 590 138 L 10 138 Z"
                            fill={`url(#${gradDebtId})`}
                            className="gf-loader-area"
                        />
                        <path
                            pathLength={1}
                            d="M 10 22 C 130 34, 240 62, 360 94 C 455 118, 525 128, 590 132"
                            fill="none"
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            vectorEffect="non-scaling-stroke"
                            className="gf-loader-stroke-debt gf-loader-curve"
                        />
                        <circle cx="590" cy="132" r="10" className="gf-loader-fill-accent gf-loader-dot-halo" />
                        <circle cx="590" cy="132" r="4.5" className="gf-loader-fill-accent gf-loader-dot" />
                    </svg>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    {[0, 1, 2].map((i) => (
                        <div key={i} className="h-24 rounded-xl border border-bordure bg-fond/80 p-3 flex flex-col justify-between">
                            <div className="h-3 w-28 rounded-full skeleton-box" />
                            <div className="h-4 w-20 rounded-md skeleton-box" />
                        </div>
                    ))}
                </div>
            </div>
        );
    }

    if (variant === 'timeline') {
        return (
            <div className="space-y-4">
                <div className="rounded-xl border border-bordure bg-fond/80 p-5">
                    <svg viewBox="0 0 600 72" className="w-full h-16 overflow-visible" aria-hidden="true">
                        <line x1="30" y1="36" x2="570" y2="36" className="gf-loader-stroke-muted" strokeWidth="2" />
                        <path
                            pathLength={1}
                            d="M 30 36 L 570 36"
                            fill="none"
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            vectorEffect="non-scaling-stroke"
                            className="gf-loader-stroke-primary gf-loader-curve"
                        />
                        <circle cx="48" cy="36" r="6" className="gf-loader-fill-primary gf-loader-dot gf-loader-dot-d0" />
                        <circle cx="215" cy="36" r="6" className="gf-loader-fill-primary gf-loader-dot gf-loader-dot-d1" />
                        <circle cx="385" cy="36" r="6" className="gf-loader-fill-accent gf-loader-dot gf-loader-dot-d2" />
                        <circle cx="552" cy="36" r="6" className="gf-loader-fill-accent gf-loader-dot gf-loader-dot-d3" />
                    </svg>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="h-40 rounded-xl border border-bordure bg-fond/80 p-4 space-y-3">
                        <div className="h-3.5 w-36 rounded-full skeleton-box" />
                        <div className="h-3 w-full rounded-full skeleton-box" />
                        <div className="h-3 w-4/5 rounded-full skeleton-box" />
                    </div>
                    <div className="h-40 rounded-xl border border-bordure bg-fond/80 p-4 space-y-3">
                        <div className="h-3.5 w-32 rounded-full skeleton-box" />
                        <div className="h-3 w-full rounded-full skeleton-box" />
                        <div className="h-3 w-3/4 rounded-full skeleton-box" />
                    </div>
                </div>
            </div>
        );
    }

    // 'profile'
    return (
        <div className="rounded-xl border border-bordure bg-fond/80 p-5 space-y-4">
            <div className="flex items-center gap-3 pb-3 border-b border-bordure">
                <div className="w-11 h-11 rounded-full skeleton-box shrink-0" />
                <div className="space-y-1.5 flex-1 max-w-xs">
                    <div className="h-3.5 w-40 rounded-full skeleton-box" />
                    <div className="h-2.5 w-24 rounded-full skeleton-box" />
                </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {[0, 1, 2, 3].map((i) => (
                    <div key={i} className={`gf-loader-row ${ROW_DELAY_CLASSES[i]} space-y-1.5`}>
                        <div className="h-2.5 w-24 rounded-full skeleton-box" />
                        <div className="h-10 w-full rounded-xl skeleton-box" />
                    </div>
                ))}
            </div>
        </div>
    );
};

const LoaderStage: React.FC<LoaderStageProps> = ({ variant, title, subtitle }) => (
    <div
        data-loader-variant={variant}
        className="gf-loader-stage min-h-[380px] rounded-2xl border border-bordure bg-surface/80 p-4 sm:p-6 space-y-5 animate-fade-in"
        role="status"
        aria-busy="true"
        aria-label={title}
    >
        <progress aria-label="Chargement en cours" className="gf-loader-progress" />
        <div className="flex items-center justify-between gap-4">
            <div className="space-y-1 min-w-0">
                <p className="text-meta font-semibold tracking-wider uppercase text-repere truncate">{title}</p>
                <p className="text-tiny text-ink-400 truncate">{subtitle ?? VARIANT_SUBTITLES[variant]}</p>
            </div>
            <div className="h-8 w-28 rounded-full skeleton-box hidden sm:block shrink-0" />
        </div>
        <LoaderVisualBody variant={variant} />
    </div>
);

interface PageLoaderProps {
    tab: Tab;
}

/**
 * Écran de chargement personnalisé selon l'onglet cible (courbe, éventail, jauges, lignes, anneau…).
 */
export const PageLoader: React.FC<PageLoaderProps> = ({ tab }) => {
    const variant = resolveLoaderVariant(tab);
    return <LoaderStage variant={variant} title="Chargement de la vue" />;
};

/**
 * Écran de chargement initial utilisé au démarrage sécurisé de l'application.
 */
export const BootLoader: React.FC = () => (
    <LoaderStage
        variant="dashboard"
        title="Initialisation sécurisée"
        subtitle="Synchronisation de vos soldes…"
    />
);
