// services/transactions/budgetCategoryResolver.ts
// Résout une catégorie canonique vers le nom EXACT du poste correspondant dans le budget de
// l'utilisateur (ex. « Épicerie » -> « Épicerie & Alimentation », « Assurances » -> « Assurance auto »),
// sans faux positifs de sous-chaînes.

import type { BudgetCategory } from '../../types';
import { isSavingsNature } from '../../utils/budget';
import { findBestMatchingCategoryItem, stripCategoryKey } from '../../utils/categoryMatching';

const SYSTEM_CATEGORIES_NO_REMAP = new Set([
    'salaire',
    'revenus divers',
    'remboursement',
    'transfert',
    'virement',
    'virements',
    'impots',
    'investissement',
    'non categorise',
    'uncategorized',
    'autre',
    'inconnu',
    'unknown',
    '',
]);

/**
 * Résout une catégorie canonique vers le nom exact du poste de budget correspondant, s'il existe.
 * Les catégories système (Salaire, Remboursement, Transfert, Impôts, Autre, etc.) ne sont jamais remappées.
 */
export function resolveToBudgetCategory(
    canonicalCategory: string,
    budgetItems: readonly BudgetCategory[] = [],
): string {
    const trimmed = (canonicalCategory ?? '').trim();
    if (!trimmed) return trimmed;

    const targetKey = stripCategoryKey(trimmed);
    if (SYSTEM_CATEGORIES_NO_REMAP.has(targetKey)) return trimmed;

    const eligibleItems = budgetItems.filter((item) => {
        const name = (item?.name ?? '').trim();
        return name.length > 0 && !isSavingsNature(item.nature ?? '');
    });
    if (eligibleItems.length === 0) return trimmed;

    return findBestMatchingCategoryItem(trimmed, eligibleItems, (item) => item.name)?.name ?? trimmed;
}
