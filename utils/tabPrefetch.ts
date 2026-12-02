import { Tab } from '../types';
import { NAV_GROUPS, PLANNING_SUBTABS, PROFILE_TAB } from '../components/navDestinations';
import { apresPremierAffichage } from './apresPremierAffichage';

const prefetchedTabs = new Set<Tab>();
const prefetchPromises = new Map<Tab, Promise<void>>();

interface NetworkInformationLike {
    saveData?: boolean;
    effectiveType?: string;
}

const TAB_LOADERS: Partial<Record<Tab, () => Promise<unknown>>> = {};

/** Enregistre les chargeurs lazy depuis `TabRouter` afin d'éviter toute dépendance circulaire vers `components/`. */
export function registerTabLoaders(loaders: Partial<Record<Tab, () => Promise<unknown>>>): void {
    Object.assign(TAB_LOADERS, loaders);
}

const CORE_IDLE_PREFETCH_TABS: readonly Tab[] = [
    Tab.FUTURE,
    Tab.TRANSACTIONS,
    Tab.BUDGET,
    Tab.INVESTMENTS,
];

const SECONDARY_IDLE_PREFETCH_TABS: readonly Tab[] = [
    Tab.DEBT,
    Tab.RETIREMENT,
    Tab.REAL_ESTATE,
    Tab.TAX,
    Tab.PROFILE,
    Tab.SETTINGS,
];

function shouldSkipAutoPrefetch(): boolean {
    if (typeof navigator === 'undefined') return false;
    const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
    if (!conn) return false;
    if (conn.saveData === true) return true;
    return conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g';
}

/**
 * Précharge immédiatement le module d'un onglet (au survol, au focus ou à l'appui)
 * afin d'éliminer tout délai de chargement lors du clic.
 */
export function prefetchTab(tab: Tab): Promise<void> {
    const enCours = prefetchPromises.get(tab);
    if (enCours) return enCours;
    if (prefetchedTabs.has(tab)) return Promise.resolve();

    prefetchedTabs.add(tab);
    const loader = TAB_LOADERS[tab];
    if (!loader) return Promise.resolve();

    const promesse = loader()
        .then(() => undefined)
        .catch(() => {
            prefetchedTabs.delete(tab);
            prefetchPromises.delete(tab);
        });
    prefetchPromises.set(tab, promesse);
    return promesse;
}

/**
 * Lance le préchargement d'un onglet et attend au plus `maxWaitMs` avant de continuer,
 * afin d'éviter le flash du squelette sur les transitions sans jamais bloquer un réseau lent.
 */
export function waitForTabPrefetch(tab: Tab, maxWaitMs = 150): Promise<void> {
    const enCours = prefetchTab(tab);
    if (maxWaitMs <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
        let termine = false;
        const timer = setTimeout(() => {
            if (!termine) {
                termine = true;
                resolve();
            }
        }, maxWaitMs);
        void enCours.finally(() => {
            if (!termine) {
                termine = true;
                clearTimeout(timer);
                resolve();
            }
        });
    });
}

/** Liste ordonnée des onglets principaux + Planification + Profil. */
export const ORDERED_NAV_TABS: Tab[] = [
    ...NAV_GROUPS[0].items.map((it) => it.tab),
    ...PLANNING_SUBTABS.map((it) => it.tab),
    ...NAV_GROUPS[1].items.filter((it) => it.tab !== Tab.RETIREMENT).map((it) => it.tab),
    PROFILE_TAB,
];

/** Retourne l'onglet précédent et l'onglet suivant dans l'ordre logique de navigation. */
export function getAdjacentTabs(activeTab: Tab): { prev: Tab; next: Tab } {
    const normalized = activeTab === Tab.REAL_ESTATE_PROJECTS
        ? Tab.REAL_ESTATE
        : activeTab === Tab.VALORIA
            ? Tab.INVESTMENTS
            : activeTab;
    const idx = ORDERED_NAV_TABS.indexOf(normalized);
    if (idx === -1) {
        return { prev: Tab.SETTINGS, next: Tab.TRANSACTIONS };
    }
    const prev = ORDERED_NAV_TABS[(idx - 1 + ORDERED_NAV_TABS.length) % ORDERED_NAV_TABS.length]!;
    const next = ORDERED_NAV_TABS[(idx + 1) % ORDERED_NAV_TABS.length]!;
    return { prev, next };
}

/**
 * Précharge en douceur les 4 onglets principaux en tâche de fond après le premier rendu,
 * tout en respectant le mode économie de données / connexions lentes (2G).
 */
export function scheduleIdleTabPrefetch(): () => void {
    if (shouldSkipAutoPrefetch()) {
        return () => {};
    }
    let cancelled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const idleIds: number[] = [];

    const stopApres = apresPremierAffichage(() => {
        if (cancelled || shouldSkipAutoPrefetch()) return;
        const planifier = (tab: Tab, delayMs: number) => {
            const t = setTimeout(() => {
                if (cancelled || shouldSkipAutoPrefetch()) return;
                if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
                    const id = window.requestIdleCallback(() => {
                        if (!cancelled) void prefetchTab(tab);
                    }, { timeout: 2000 });
                    idleIds.push(id);
                } else {
                    void prefetchTab(tab);
                }
            }, delayMs);
            timers.push(t);
        };

        CORE_IDLE_PREFETCH_TABS.forEach((tab, index) => {
            planifier(tab, 400 + index * 350);
        });

        const baseSecondaire = 400 + CORE_IDLE_PREFETCH_TABS.length * 350 + 400;
        SECONDARY_IDLE_PREFETCH_TABS.forEach((tab, index) => {
            planifier(tab, baseSecondaire + index * 450);
        });
    });

    return () => {
        cancelled = true;
        stopApres();
        timers.forEach(clearTimeout);
        if (typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
            idleIds.forEach((id) => window.cancelIdleCallback(id));
        }
    };
}
