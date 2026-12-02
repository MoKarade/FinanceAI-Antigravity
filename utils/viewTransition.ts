import { flushSync } from 'react-dom';
import { Tab } from '../types';
import { ORDERED_NAV_TABS } from './tabPrefetch';

export type TabTransitionDirection = 'forward' | 'backward' | 'fade';

interface ViewTransitionLike {
    finished: Promise<void>;
    skipTransition?: () => void;
}

type DocumentWithViewTransition = Document & {
    startViewTransition?: (updateCallback: () => void | Promise<void>) => ViewTransitionLike;
};

let transitionSeq = 0;
let activeTransition: ViewTransitionLike | null = null;

function normalizeNavTab(tab: Tab): Tab {
    if (tab === Tab.REAL_ESTATE_PROJECTS) return Tab.REAL_ESTATE;
    if (tab === Tab.VALORIA) return Tab.INVESTMENTS;
    return tab;
}

/**
 * Calcule le sens logique d'une transition d'onglet selon l'ordre du menu principal.
 */
export function getTabTransitionDirection(from: Tab, to: Tab): TabTransitionDirection {
    const fromNorm = normalizeNavTab(from);
    const toNorm = normalizeNavTab(to);
    if (fromNorm === toNorm) return 'fade';
    const fromIdx = ORDERED_NAV_TABS.indexOf(fromNorm);
    const toIdx = ORDERED_NAV_TABS.indexOf(toNorm);
    if (fromIdx === -1 || toIdx === -1) return 'fade';
    return toIdx > fromIdx ? 'forward' : 'backward';
}

function shouldSkipViewTransition(): boolean {
    if (typeof document === 'undefined') return true;
    const doc = document as DocumentWithViewTransition;
    if (typeof doc.startViewTransition !== 'function') return true;
    if (document.documentElement.classList.contains('demarrage')) return true;
    if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return true;
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true;
    }
    return false;
}

function clearTransitionClasses(): void {
    if (typeof document === 'undefined') return;
    document.documentElement.classList.remove('vt-tab-switching');
    delete document.documentElement.dataset.vtDir;
}

export interface RunViewTransitionOptions {
    direction?: TabTransitionDirection;
    prepare?: () => Promise<void> | void;
    onFinished?: () => void;
}

/**
 * Enveloppe un changement d'écran dans `document.startViewTransition` avec repli immédiat
 * si l'API est absente, au démarrage initial (`html.demarrage`), ou sous `prefers-reduced-motion: reduce`.
 */
export function runViewTransition(update: () => void, options?: RunViewTransitionOptions): void {
    if (shouldSkipViewTransition()) {
        update();
        options?.onFinished?.();
        return;
    }

    const seq = ++transitionSeq;
    const doc = document as DocumentWithViewTransition;
    const root = document.documentElement;
    root.classList.add('vt-tab-switching');
    root.dataset.vtDir = options?.direction ?? 'fade';

    let applied = false;
    const applyUpdate = () => {
        if (applied) return;
        applied = true;
        flushSync(update);
    };

    try {
        activeTransition?.skipTransition?.();
    } catch {
        /* ignore if transition already skipped */
    }

    try {
        const vt = doc.startViewTransition!(async () => {
            try {
                if (options?.prepare) {
                    await options.prepare();
                }
            } finally {
                applyUpdate();
            }
        });
        activeTransition = vt;

        Promise.resolve(vt?.finished).finally(() => {
            if (seq === transitionSeq) {
                activeTransition = null;
                clearTransitionClasses();
            }
            options?.onFinished?.();
        });
    } catch {
        if (seq === transitionSeq) {
            activeTransition = null;
            clearTransitionClasses();
        }
        if (!applied) {
            applyUpdate();
        }
        options?.onFinished?.();
    }
}
