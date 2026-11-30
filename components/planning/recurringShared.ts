import type { SubscriptionCadence } from '../../utils/subscriptions';

export const RECURRING_CADENCE_OPTIONS: ReadonlyArray<{ value: SubscriptionCadence; label: string }> = [
    { value: 'monthly', label: 'Mensuel' },
    { value: 'weekly', label: 'Hebdomadaire' },
    { value: 'biweekly', label: 'Aux 2 semaines' },
    { value: 'quarterly', label: 'Trimestriel' },
    { value: 'yearly', label: 'Annuel' },
];

export const RECURRING_CATEGORY_OPTIONS: readonly string[] = [
    'Logement',
    'Assurances',
    'Internet / Télécom',
    'Énergie',
    'Transport',
    'Abonnements',
    'Santé',
    'Loisirs',
    'Frais bancaires',
    'Autre',
];
