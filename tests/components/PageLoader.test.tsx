// tests/components/PageLoader.test.tsx
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PageLoader, BootLoader, resolveLoaderVariant } from '../../components/ui/PageLoader';
import { Tab } from '../../types';

describe('PageLoader & BootLoader — chargements personnalisés par page', () => {
    it('associe chaque onglet principal à sa variante visuelle dédiée', () => {
        expect(resolveLoaderVariant(Tab.DASHBOARD)).toBe('dashboard');
        expect(resolveLoaderVariant(Tab.FUTURE)).toBe('future');
        expect(resolveLoaderVariant(Tab.TRANSACTIONS)).toBe('transactions');
        expect(resolveLoaderVariant(Tab.BUDGET)).toBe('budget');
        expect(resolveLoaderVariant(Tab.INVESTMENTS)).toBe('investments');
        expect(resolveLoaderVariant(Tab.VALORIA)).toBe('investments');
        expect(resolveLoaderVariant(Tab.DEBT)).toBe('debt');
        expect(resolveLoaderVariant(Tab.RETIREMENT)).toBe('timeline');
        expect(resolveLoaderVariant(Tab.SETTINGS)).toBe('profile');
        expect(resolveLoaderVariant(Tab.PROFILE)).toBe('profile');
    });

    it.each([
        [Tab.DASHBOARD, 'dashboard'],
        [Tab.FUTURE, 'future'],
        [Tab.TRANSACTIONS, 'transactions'],
        [Tab.BUDGET, 'budget'],
        [Tab.INVESTMENTS, 'investments'],
        [Tab.DEBT, 'debt'],
        [Tab.RETIREMENT, 'timeline'],
        [Tab.SETTINGS, 'profile'],
    ] as const)('rend %s (%s) avec barre <progress> indéterminée et aria-busy="true"', (tab, expectedVariant) => {
        const { container, unmount } = render(<PageLoader tab={tab} />);
        const root = container.querySelector('[data-loader-variant]');
        expect(root).toHaveAttribute('data-loader-variant', expectedVariant);
        expect(root).toHaveAttribute('aria-busy', 'true');

        const prog = screen.getByRole('progressbar', { name: 'Chargement en cours' });
        expect(prog).toBeInTheDocument();
        expect(prog.hasAttribute('value')).toBe(false);
        unmount();
    });

    it('rend BootLoader avec la variante dashboard et initialisation sécurisée', () => {
        const { container } = render(<BootLoader />);
        expect(container.querySelector('[data-loader-variant]')).toHaveAttribute('data-loader-variant', 'dashboard');
        expect(screen.getByText('Initialisation sécurisée')).toBeInTheDocument();
        expect(screen.getByRole('progressbar', { name: 'Chargement en cours' })).toBeInTheDocument();
    });
});
