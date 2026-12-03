// services/budgetAutoSync.ts
//
// Logique pure partagée pour garder le Budget automatiquement aligné sur les transactions
// réelles, détecter les postes manuels qui ont dérivé de la moyenne réelle et les réaligner en 1 clic.

import type { BudgetCategory, CategorizationRule, Transaction } from '../types';
import { syncBudgetWithTransactionCategories, historicalMonthlyAverage, type AdaptivePaceOptions } from '../utils/budgetSync';
import { isSavingsNature, matchTransactionToCategory } from '../utils/budget';
import { isTransferOrVirement } from '../utils/spendRules';
import { categoryKey, isUncategorizedCategory, ruleCategorize } from './import/categoryRules';
import { isInternalTransferLabel } from '../utils/transactionParser';
import { isGenericBankingChannelKey, merchantKey } from './transactions/merchantProfile';
import { extractRulePattern, smartCategorizeTransactions } from './transactions/smartCategorize';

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
    options: { allowRemoval: boolean; refDate?: Date } & AdaptivePaceOptions,
): BudgetSyncPatchResult {
    const cleaned = rawBudgetItems.filter((i) => !EXCLUDED_TRANSFER_NAMES.has((i.name ?? '').trim()));
    const removedTransfers = cleaned.length !== rawBudgetItems.length;
    const paceOptions: AdaptivePaceOptions | undefined =
        options.subscriptions || options.dismissedSubscriptions
            ? { subscriptions: options.subscriptions, dismissedSubscriptions: options.dismissedSubscriptions }
            : undefined;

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
        paceOptions,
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

    let recomputedCount = 0;
    const updatedCleaned = cleaned.map((b) => {
        if (b.autoTarget !== true && (b.autoTarget === false || b.target !== 0)) return b;
        const refreshed = sync.items.find((i) => i.id === b.id && i.name === b.name);
        if (refreshed) {
            if (refreshed.target !== b.target) recomputedCount++;
            return refreshed;
        }
        const computedTarget = historicalMonthlyAverage(transactions as Transaction[], b.name, options.refDate, false, paceOptions);
        if (computedTarget !== b.target) {
            recomputedCount++;
            return { ...b, target: computedTarget };
        }
        return b;
    });

    const addedItems = sync.items.filter((i) => {
        const alreadyInCleaned = Boolean(matchTransactionToCategory(i.name, cleaned));
        return !alreadyInCleaned && !cleaned.some((b) => b.name === i.name);
    });
    const addedNames = addedItems.map((i) => i.name);
    const items: BudgetCategory[] = [...updatedCleaned, ...addedItems];

    const changed = removedTransfers || addedNames.length > 0 || recomputedCount > 0;
    return {
        changed,
        items: changed ? items : (rawBudgetItems as BudgetCategory[]),
        added: addedNames,
        removed: [],
        renamed: [],
        refreshedCount: Math.max(sync.refreshedCount, recomputedCount),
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

/**
 * Copie le rythme adaptatif (« selon dépenses ») dans « Mon budget prévu » pour chaque
 * poste de dépense (hors Épargne) ayant un rythme positif fini.
 */
export function applySpendingBudgetToPlanned(
    budgetItems: readonly BudgetCategory[],
    spendingMonthlyByName: Readonly<Record<string, number>>,
): { items: BudgetCategory[]; updatedCount: number } {
    let updatedCount = 0;
    const items = budgetItems.map((item) => {
        if (isSavingsNature(item.nature)) return item;
        const val = spendingMonthlyByName[item.name];
        if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return item;
        const nextTarget = Math.max(0, Math.round(val));
        if (toMonthlyAmount(item) === nextTarget && item.frequency === 'Monthly' && item.autoTarget === false) {
            return item;
        }
        updatedCount++;
        return {
            ...item,
            target: nextTarget,
            frequency: 'Monthly' as const,
            autoTarget: false,
        };
    });
    return { items: updatedCount > 0 ? items : (budgetItems as BudgetCategory[]), updatedCount };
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
        && isUncategorizedCategory(t.category)
        && ruleCategorize(t.payee ?? '') === null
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
 * Reclasse en 1 clic tous les dépôts positifs non classés d'un même payeur en `Salaire`,
 * `Remboursement` ou `Revenus divers` et enregistre une règle permanente (sans doublon).
 */
export function reclassifyDepositsAsIncome(
    transactions: readonly Transaction[],
    categorizationRules: readonly CategorizationRule[],
    payeeKey: string,
    payeeLabel: string,
    targetCategory: 'Salaire' | 'Remboursement' | 'Revenus divers',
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

const STRICT_UNCLASSIFIED_KEYS = new Set(['', 'uncategorized', 'non categorise', 'inconnu', 'unknown']);
const TRANSFER_CATEGORY_KEYS = new Set(['transfert', 'virement', 'virements']);
const DAY_MS = 86_400_000;

function isStrictUnclassifiedExpenseCategory(category: string | undefined | null): boolean {
    return STRICT_UNCLASSIFIED_KEYS.has(categoryKey(category ?? ''));
}

function isoDayNum(iso: string): number | null {
    const t = Date.parse(`${iso}T00:00:00Z`);
    return Number.isFinite(t) ? Math.round(t / DAY_MS) : null;
}

function expenseGroupKeyForTransaction(t: Transaction): string {
    const mKey = merchantKey(t.payee ?? '');
    if (mKey && isGenericBankingChannelKey(mKey)) {
        const band = Math.round(Math.abs(t.amount) / 25) * 25;
        return `${mKey}|${band}`;
    }
    return (t.payee || '').trim().toLowerCase();
}

/**
 * Reclasse automatiquement les dépenses sortantes encore non catégorisées (ou en « Autre »
 * lorsqu'une règle forte matche) et répare les anciens faux positifs marqués `isTransfer: true`
 * alors qu'il s'agit d'un paiement externe (ex. loyer Interac) sans contrepartie interne.
 */
export function autoUpgradeUncategorizedExpenses(
    transactions: readonly Transaction[],
    categorizationRules: readonly CategorizationRule[],
    budgetItems: readonly BudgetCategory[],
): { changed: boolean; transactions: Transaction[]; upgradedCount: number } {
    const positiveDaysByCents = new Map<number, number[]>();
    for (const t of transactions) {
        if (!Number.isFinite(t.amount) || t.amount <= 0 || t.isDuplicate) continue;
        const d = isoDayNum(t.date);
        if (d === null) continue;
        const cents = Math.round(Math.abs(t.amount) * 100);
        const list = positiveDaysByCents.get(cents);
        if (list) list.push(d);
        else positiveDaysByCents.set(cents, [d]);
    }

    const hasOppositeLegWithin3Days = (t: Transaction): boolean => {
        const d = isoDayNum(t.date);
        if (d === null) return false;
        const cents = Math.round(Math.abs(t.amount) * 100);
        const days = positiveDaysByCents.get(cents);
        if (!days) return false;
        return days.some((posDay) => Math.abs(posDay - d) <= 3);
    };

    const strictTargetIds = new Set<number>();
    const autreTargetIds = new Set<number>();
    const repairedTransferIds = new Set<number>();

    const prepared = transactions.map((t): Transaction => {
        if (!Number.isFinite(t.amount) || t.amount >= 0 || t.isDuplicate || t.status === 'manual') {
            return t;
        }
        const catKey = categoryKey(t.category ?? '');
        const flaggedTransfer = Boolean(t.isTransfer || TRANSFER_CATEGORY_KEYS.has(catKey));
        if (flaggedTransfer && !isInternalTransferLabel(t.payee ?? '') && !hasOppositeLegWithin3Days(t)) {
            repairedTransferIds.add(t.id);
            return {
                ...t,
                isTransfer: false,
                category: TRANSFER_CATEGORY_KEYS.has(catKey) ? 'Non catégorisé' : t.category,
            };
        }
        if (flaggedTransfer) return t;
        if (isStrictUnclassifiedExpenseCategory(t.category)) {
            strictTargetIds.add(t.id);
        } else if (catKey === 'autre') {
            autreTargetIds.add(t.id);
        }
        return t;
    });

    const targetIds = new Set<number>([...strictTargetIds, ...autreTargetIds, ...repairedTransferIds]);
    if (targetIds.size === 0) {
        return { changed: false, transactions: transactions as Transaction[], upgradedCount: 0 };
    }

    const res = smartCategorizeTransactions({
        transactions: prepared,
        targetIds,
        categorizationRules,
        budgetItems,
    });

    let upgradedCount = 0;
    const upgradedTxs = transactions.map((orig, idx) => {
        if (!targetIds.has(orig.id)) return orig;
        const prep = prepared[idx];
        const candidate = res.transactions[idx];

        if (repairedTransferIds.has(orig.id)) {
            upgradedCount += 1;
            if (candidate && !candidate.isTransfer && !isStrictUnclassifiedExpenseCategory(candidate.category)) {
                return candidate;
            }
            return prep;
        }

        if (autreTargetIds.has(orig.id)) {
            if (
                !candidate
                || candidate.isTransfer
                || isUncategorizedCategory(candidate.category)
                || (candidate.confidence ?? 0) < 85
            ) {
                return orig;
            }
            upgradedCount += 1;
            return candidate;
        }

        if (
            !candidate
            || candidate.isTransfer
            || isUncategorizedCategory(candidate.category)
            || (candidate.confidence ?? 0) < 75
        ) {
            return orig;
        }
        upgradedCount += 1;
        return candidate;
    });

    return {
        changed: upgradedCount > 0,
        transactions: upgradedCount > 0 ? upgradedTxs : (transactions as Transaction[]),
        upgradedCount,
    };
}

export interface UnclassifiedExpenseGroup {
    groupKey: string;
    payeeLabel: string;
    count: number;
    total: number;
    latestDate: string;
    isGenericChannel: boolean;
}

export interface UnclassifiedExpensesResult {
    scope: 'period' | 'history';
    totalAmount: number;
    totalCount: number;
    groups: UnclassifiedExpenseGroup[];
}

function isUnclassifiedExpenseTx(t: Transaction): boolean {
    return (
        Number.isFinite(t.amount)
        && t.amount < 0
        && !t.isDuplicate
        && !t.isTransfer
        && !isTransferOrVirement(t)
        && isUncategorizedCategory(t.category)
    );
}

/**
 * Repère les dépenses sortantes non classées (ou en « Autre »), en isolant les canaux
 * génériques par tranche de montant (ex. loyer Interac 1 600 $ séparé des petits Interac).
 */
export function findUnclassifiedExpenses(
    transactions: readonly Transaction[],
    options: { startStr?: string; endStr?: string; maxGroups?: number } = {},
): UnclassifiedExpensesResult {
    const candidates = transactions.filter(isUnclassifiedExpenseTx);
    if (candidates.length === 0) {
        return { scope: 'period', totalAmount: 0, totalCount: 0, groups: [] };
    }

    const hasBounds = Boolean(options.startStr && options.endStr);
    const inPeriod = hasBounds
        ? candidates.filter((t) => t.date >= options.startStr! && t.date <= options.endStr!)
        : candidates;
    const scope: 'period' | 'history' = hasBounds && inPeriod.length > 0 ? 'period' : 'history';
    const activeList = scope === 'period' ? inPeriod : candidates;

    const byGroup = new Map<string, UnclassifiedExpenseGroup>();
    let totalAmount = 0;

    for (const t of activeList) {
        const abs = Math.abs(t.amount);
        totalAmount += abs;
        const gKey = expenseGroupKeyForTransaction(t);
        const mKey = merchantKey(t.payee ?? '');
        const existing = byGroup.get(gKey);
        if (existing) {
            existing.count += 1;
            existing.total += abs;
            if (t.date > existing.latestDate) existing.latestDate = t.date;
        } else {
            byGroup.set(gKey, {
                groupKey: gKey,
                payeeLabel: (t.payee || '').trim() || 'Dépense non libellée',
                count: 1,
                total: abs,
                latestDate: t.date,
                isGenericChannel: Boolean(mKey && isGenericBankingChannelKey(mKey)),
            });
        }
    }

    const maxGroups = options.maxGroups ?? 3;
    const groups = [...byGroup.values()]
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
 * Reclasse en 1 clic toutes les dépenses non classées d'un groupe vers une catégorie cible
 * et crée une règle permanente uniquement si le libellé identifie un marchand/destinataire réel.
 */
export function reclassifyExpensesAsCategory(
    transactions: readonly Transaction[],
    categorizationRules: readonly CategorizationRule[],
    groupKey: string,
    payeeLabel: string,
    targetCategory: string,
): {
    transactions: Transaction[];
    categorizationRules: CategorizationRule[];
    updatedCount: number;
    ruleAdded: boolean;
} {
    let updatedCount = 0;
    const nextTransactions = transactions.map((t) => {
        if (!isUnclassifiedExpenseTx(t)) return t;
        if (expenseGroupKeyForTransaction(t) !== groupKey) return t;
        updatedCount += 1;
        return {
            ...t,
            category: targetCategory,
            status: 'manual' as const,
            isVerified: true,
        };
    });

    const mKey = merchantKey(payeeLabel);
    const isGeneric = Boolean(mKey && isGenericBankingChannelKey(mKey));
    const pattern = extractRulePattern(payeeLabel) || payeeLabel.trim();
    const normPattern = categoryKey(pattern);
    const hasRule = normPattern !== '' && categorizationRules.some((r) => categoryKey(r.pattern) === normPattern);

    let ruleAdded = false;
    let nextRules = [...categorizationRules];
    if (!isGeneric && normPattern !== '' && !hasRule) {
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
