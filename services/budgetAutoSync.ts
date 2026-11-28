// services/budgetAutoSync.ts
//
// Logique pure partagée pour garder le Budget automatiquement aligné sur les transactions
// réelles, détecter les postes manuels qui ont dérivé de la moyenne réelle et les réaligner en 1 clic.

import type { BudgetCategory, CategorizationRule, Transaction } from '../types';
import { classifyIncomeTransaction, syncBudgetWithTransactionCategories } from '../utils/budgetSync';
import { isSavingsNature } from '../utils/budget';
import { isCreditBack, isTransferOrVirement } from '../utils/spendRules';
import { categoryKey, isUncategorizedCategory } from './import/categoryRules';
import { extractRulePattern } from './transactions/smartCategorize';

const EXCLUDED_TRANSFER_NAMES = new Set(['Transfert', 'Virement', 'Virements']);

export interface BudgetSyncPatchResult {
    changed: boolean;
    items: BudgetCategory[];
    added: string[];
    removed: string[];
    renamed: string[];
    refreshedCount: number;
    removedTransfers: boolean;
}

/**
 * Calcule les postes de budget mis à jour à partir des transactions courantes.
 * - Retire d'emblée tout poste fantôme « Transfert » / « Virement ».
 * - Lorsque `allowRemoval` est vrai (premier passage au chargement), applique ajouts,
 *   renommages flous et retraits des postes absents de l'historique.
 * - Ensuite (`allowRemoval: false`), ajoute les nouvelles catégories apparues et recalcule
 *   les cibles des postes `autoTarget: true` sans supprimer les postes créés à la main.
 */
export function computeBudgetSyncPatch(
    transactions: readonly Transaction[],
    rawBudgetItems: readonly BudgetCategory[],
    options: { allowRemoval: boolean; refDate?: Date },
): BudgetSyncPatchResult {
    const cleaned = rawBudgetItems.filter((i) => !EXCLUDED_TRANSFER_NAMES.has((i.name ?? '').trim()));
    const removedTransfers = cleaned.length !== rawBudgetItems.length;

    if (transactions.length === 0) {
        return {
            changed: removedTransfers,
            items: removedTransfers ? cleaned : (rawBudgetItems as BudgetCategory[]),
            added: [],
            removed: [],
            renamed: [],
            refreshedCount: 0,
            removedTransfers,
        };
    }

    const sync = syncBudgetWithTransactionCategories(
        transactions as Transaction[],
        cleaned,
        options.refDate,
        false,
    );

    if (!sync.changed) {
        return {
            changed: removedTransfers,
            items: removedTransfers ? cleaned : (rawBudgetItems as BudgetCategory[]),
            added: [],
            removed: [],
            renamed: [],
            refreshedCount: 0,
            removedTransfers,
        };
    }

    if (options.allowRemoval) {
        return {
            changed: true,
            items: sync.items,
            added: sync.added,
            removed: sync.removed,
            renamed: sync.renamed,
            refreshedCount: sync.refreshedCount,
            removedTransfers,
        };
    }

    const addedSet = new Set(sync.added);
    const items: BudgetCategory[] = [
        ...cleaned.map((b) => {
            const refreshed = sync.items.find((i) => i.id === b.id && i.name === b.name);
            return b.autoTarget === true && refreshed ? refreshed : b;
        }),
        ...sync.items.filter((i) => addedSet.has(i.name)),
    ];

    const changed = removedTransfers || sync.added.length > 0 || sync.refreshedCount > 0;
    return {
        changed,
        items: changed ? items : (rawBudgetItems as BudgetCategory[]),
        added: sync.added,
        removed: [],
        renamed: [],
        refreshedCount: sync.refreshedCount,
        removedTransfers,
    };
}

export interface DriftedBudgetItem {
    id: string;
    name: string;
    currentMonthly: number;
    avgMonthly: number;
}

function toMonthlyAmount(item: BudgetCategory): number {
    if (item.frequency === 'Yearly') return item.target / 12;
    if (item.frequency === 'Weekly') return item.target * 4.33;
    if (item.frequency === 'Quarterly') return item.target / 3;
    return item.target;
}

/**
 * Repère les postes manuels (hors épargne) dont la cible s'écarte nettement de la moyenne
 * réelle sur les 12 derniers mois pleins (écart relatif >= 20 % ET >= 25 $/mois).
 */
export function findDriftedManualItems(
    budgetItems: readonly BudgetCategory[],
    avg12ByItem: Readonly<Record<string, number | null | undefined>>,
    thresholdRatio = 0.2,
    minDeltaCad = 25,
): DriftedBudgetItem[] {
    const out: DriftedBudgetItem[] = [];
    for (const item of budgetItems) {
        if (!item.id || item.autoTarget === true || isSavingsNature(item.nature)) continue;
        const avg = avg12ByItem[item.name];
        if (typeof avg !== 'number' || !Number.isFinite(avg) || avg <= 0) continue;
        const currentMonthly = toMonthlyAmount(item);
        const diff = Math.abs(currentMonthly - avg);
        if (diff >= minDeltaCad && diff / avg >= thresholdRatio) {
            out.push({
                id: item.id,
                name: item.name,
                currentMonthly: Math.round(currentMonthly),
                avgMonthly: Math.round(avg),
            });
        }
    }
    return out;
}

/**
 * Aligne les postes dérivés sur leur moyenne réelle mensuelle et active le suivi automatique.
 */
export function realignItemsToRealAverage(
    budgetItems: readonly BudgetCategory[],
    driftedItems: readonly DriftedBudgetItem[],
): BudgetCategory[] {
    if (driftedItems.length === 0) return budgetItems as BudgetCategory[];
    const byId = new Map(driftedItems.map((d) => [d.id, d.avgMonthly]));
    return budgetItems.map((item) => {
        const avg = item.id ? byId.get(item.id) : undefined;
        if (avg === undefined || !Number.isFinite(avg)) return item;
        return {
            ...item,
            target: Math.max(0, Math.round(avg)),
            frequency: 'Monthly',
            autoTarget: true,
        };
    });
}

export interface UnclassifiedDepositGroup {
    payeeKey: string;
    payeeLabel: string;
    count: number;
    total: number;
    latestDate: string;
}

export interface UnclassifiedDepositsResult {
    scope: 'period' | 'history';
    totalAmount: number;
    totalCount: number;
    groups: UnclassifiedDepositGroup[];
}

function isUnclassifiedPositiveDeposit(t: Transaction): boolean {
    return (
        Number.isFinite(t.amount)
        && t.amount > 0
        && !t.isTransfer
        && !isTransferOrVirement(t)
        && !t.isDuplicate
        && classifyIncomeTransaction(t) === null
        && !isCreditBack(t)
        && isUncategorizedCategory(t.category)
    );
}

/**
 * Repère les entrées d'argent positives non classées (hors transferts et remboursements)
 * d'abord sur la période affichée, puis sur l'historique complet si la période n'en a pas.
 */
export function findUnclassifiedPositiveDeposits(
    transactions: readonly Transaction[],
    options: { startStr?: string; endStr?: string; maxGroups?: number } = {},
): UnclassifiedDepositsResult {
    const candidates = transactions.filter(isUnclassifiedPositiveDeposit);
    if (candidates.length === 0) {
        return { scope: 'period', totalAmount: 0, totalCount: 0, groups: [] };
    }

    const hasBounds = Boolean(options.startStr && options.endStr);
    const inPeriod = hasBounds
        ? candidates.filter((t) => t.date >= options.startStr! && t.date <= options.endStr!)
        : candidates;
    const scope: 'period' | 'history' = hasBounds && inPeriod.length > 0 ? 'period' : 'history';
    const activeList = scope === 'period' ? inPeriod : candidates;

    const byPayee = new Map<string, UnclassifiedDepositGroup>();
    let totalAmount = 0;
    for (const t of activeList) {
        totalAmount += t.amount;
        const payeeKey = (t.payee || '').trim().toLowerCase();
        const existing = byPayee.get(payeeKey);
        if (existing) {
            existing.count += 1;
            existing.total += t.amount;
            if (t.date > existing.latestDate) existing.latestDate = t.date;
        } else {
            byPayee.set(payeeKey, {
                payeeKey,
                payeeLabel: (t.payee || '').trim() || 'Dépôt non libellé',
                count: 1,
                total: t.amount,
                latestDate: t.date,
            });
        }
    }

    const maxGroups = options.maxGroups ?? 4;
    const groups = [...byPayee.values()]
        .sort((a, b) => b.total - a.total)
        .slice(0, maxGroups);

    return {
        scope,
        totalAmount,
        totalCount: activeList.length,
        groups,
    };
}

/**
 * Reclasse en 1 clic tous les dépôts positifs non classés d'un même payeur en `Salaire` ou `Revenus divers`
 * et enregistre une règle permanente (sans doublon) pour les prochains relevés et synchronisations.
 */
export function reclassifyDepositsAsIncome(
    transactions: readonly Transaction[],
    categorizationRules: readonly CategorizationRule[],
    payeeKey: string,
    payeeLabel: string,
    targetCategory: 'Salaire' | 'Revenus divers',
): {
    transactions: Transaction[];
    categorizationRules: CategorizationRule[];
    updatedCount: number;
    ruleAdded: boolean;
} {
    let updatedCount = 0;
    const nextTransactions = transactions.map((t) => {
        if (!Number.isFinite(t.amount) || t.amount <= 0 || t.isDuplicate || t.isTransfer || isTransferOrVirement(t)) {
            return t;
        }
        if (!isUncategorizedCategory(t.category)) return t;
        if ((t.payee || '').trim().toLowerCase() !== payeeKey) return t;
        updatedCount += 1;
        return {
            ...t,
            category: targetCategory,
            status: 'manual' as const,
            isVerified: true,
        };
    });

    const pattern = extractRulePattern(payeeLabel) || payeeLabel.trim();
    const normPattern = categoryKey(pattern);
    const hasRule = normPattern !== '' && categorizationRules.some((r) => categoryKey(r.pattern) === normPattern);

    let ruleAdded = false;
    let nextRules = [...categorizationRules];
    if (normPattern !== '' && !hasRule) {
        nextRules = [
            ...nextRules,
            {
                id: `rule_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
                pattern,
                category: targetCategory,
                createdAt: new Date().toISOString(),
            },
        ];
        ruleAdded = true;
    }

    return {
        transactions: nextTransactions,
        categorizationRules: nextRules,
        updatedCount,
        ruleAdded,
    };
}
