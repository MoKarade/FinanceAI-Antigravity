// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getTabTransitionDirection, runViewTransition } from '../../utils/viewTransition';
import { Tab } from '../../types';

describe('viewTransition', () => {
    const origStartViewTransition = (document as unknown as { startViewTransition?: unknown }).startViewTransition;
    const origMatchMedia = window.matchMedia;
    const origUserAgent = navigator.userAgent;

    beforeEach(() => {
        document.documentElement.classList.remove('vt-tab-switching', 'demarrage');
        delete document.documentElement.dataset.vtDir;
    });

    afterEach(() => {
        if (origStartViewTransition === undefined) {
            delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
        } else {
            (document as unknown as { startViewTransition?: unknown }).startViewTransition = origStartViewTransition;
        }
        window.matchMedia = origMatchMedia;
        Object.defineProperty(navigator, 'userAgent', { value: origUserAgent, configurable: true });
        document.documentElement.classList.remove('vt-tab-switching', 'demarrage');
        delete document.documentElement.dataset.vtDir;
    });

    it('calcule correctement le sens logique forward / backward / fade et les alias', () => {
        expect(getTabTransitionDirection(Tab.DASHBOARD, Tab.FUTURE)).toBe('forward');
        expect(getTabTransitionDirection(Tab.BUDGET, Tab.DASHBOARD)).toBe('backward');
        expect(getTabTransitionDirection(Tab.INVESTMENTS, Tab.VALORIA)).toBe('fade');
        expect(getTabTransitionDirection(Tab.DASHBOARD, Tab.REAL_ESTATE_PROJECTS)).toBe('forward');
        expect(getTabTransitionDirection(Tab.SETTINGS, Tab.REAL_ESTATE_PROJECTS)).toBe('backward');
    });

    it('exécute immédiatement update et onFinished si startViewTransition est absent', () => {
        delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
        const update = vi.fn();
        const onFinished = vi.fn();

        runViewTransition(update, { direction: 'forward', onFinished });

        expect(update).toHaveBeenCalledOnce();
        expect(onFinished).toHaveBeenCalledOnce();
        expect(document.documentElement.classList.contains('vt-tab-switching')).toBe(false);
    });

    it('n’appelle pas startViewTransition si prefers-reduced-motion: reduce est actif', () => {
        Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 Chrome/130.0', configurable: true });
        const startSpy = vi.fn();
        (document as Document & { startViewTransition?: unknown }).startViewTransition = startSpy;
        window.matchMedia = vi.fn().mockImplementation((q: string) => ({
            matches: q.includes('prefers-reduced-motion'),
            media: q,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        })) as unknown as typeof window.matchMedia;

        const update = vi.fn();
        const onFinished = vi.fn();
        runViewTransition(update, { direction: 'forward', onFinished });

        expect(startSpy).not.toHaveBeenCalled();
        expect(update).toHaveBeenCalledOnce();
        expect(onFinished).toHaveBeenCalledOnce();
    });

    it('n’appelle pas startViewTransition tant que html.demarrage est présent', () => {
        Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 Chrome/130.0', configurable: true });
        document.documentElement.classList.add('demarrage');
        const startSpy = vi.fn();
        (document as Document & { startViewTransition?: unknown }).startViewTransition = startSpy;
        const update = vi.fn();

        runViewTransition(update, { direction: 'forward' });

        expect(startSpy).not.toHaveBeenCalled();
        expect(update).toHaveBeenCalledOnce();
    });

    it('gère le cycle complet startViewTransition (classes, prepare, update, nettoyage, clics rapides)', async () => {
        Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 Chrome/130.0', configurable: true });
        window.matchMedia = vi.fn().mockImplementation((q: string) => ({
            matches: false,
            media: q,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        })) as unknown as typeof window.matchMedia;

        let resolveFirstFinished!: () => void;
        let resolveSecondFinished!: () => void;
        const finishedQueue = [
            new Promise<void>((r) => { resolveFirstFinished = r; }),
            new Promise<void>((r) => { resolveSecondFinished = r; }),
        ];
        const skipFirst = vi.fn();
        const skipSecond = vi.fn();
        const skipQueue = [skipFirst, skipSecond];

        const callbacks: Array<() => Promise<void>> = [];
        (document as unknown as { startViewTransition?: unknown }).startViewTransition = vi.fn((cb: () => Promise<void>) => {
            callbacks.push(cb);
            return { finished: finishedQueue.shift()!, skipTransition: skipQueue.shift() };
        });

        const order: string[] = [];
        const onFinished1 = vi.fn();
        const onFinished2 = vi.fn();

        runViewTransition(() => order.push('u1'), {
            direction: 'forward',
            prepare: async () => { order.push('p1'); },
            onFinished: onFinished1,
        });
        expect(document.documentElement.classList.contains('vt-tab-switching')).toBe(true);
        expect(document.documentElement.dataset.vtDir).toBe('forward');

        // Deuxième clic avant la fin du premier : annule l'animation précédente sans bloquer
        runViewTransition(() => order.push('u2'), {
            direction: 'backward',
            prepare: async () => { order.push('p2'); },
            onFinished: onFinished2,
        });
        expect(skipFirst).toHaveBeenCalledOnce();
        expect(skipSecond).not.toHaveBeenCalled();
        expect(document.documentElement.dataset.vtDir).toBe('backward');

        await callbacks[0]();
        await callbacks[1]();
        expect(order).toEqual(['p1', 'u1', 'p2', 'u2']);

        // Quand la première transition finit après avoir été remplacée, elle ne doit PAS nettoyer la seconde
        resolveFirstFinished();
        await Promise.resolve();
        await Promise.resolve();
        expect(onFinished1).toHaveBeenCalledOnce();
        expect(document.documentElement.classList.contains('vt-tab-switching')).toBe(true);
        expect(document.documentElement.dataset.vtDir).toBe('backward');

        // Quand la seconde transition finit, le nettoyage complet s'effectue
        resolveSecondFinished();
        await Promise.resolve();
        await Promise.resolve();
        expect(onFinished2).toHaveBeenCalledOnce();
        expect(document.documentElement.classList.contains('vt-tab-switching')).toBe(false);
        expect(document.documentElement.dataset.vtDir).toBeUndefined();
    });
});
