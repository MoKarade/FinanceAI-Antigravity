// utils/budgetSync.ts
//
// [BUDGET-TX-CATEGORIES] + [BUDGET-PAST-AVG] + [BUDGET-MONTHLY-LEDGER] — fonctions PURES :
//   - syncBudgetWithTransactionCategories : postes ALIGNÉS sur les catégories de dépense
//     observées (verbatim Marc : « seulement et exactement les mêmes catégories que dans
//     transactions ») — ajouts (cible AUTO = moyenne de TOUT le passé, mois pleins), renommages
//     flous (réglages préservés), retraits, refresh des cibles autoTarget. Idempotente.
//   - historicalMonthlyAverage / computeMonthlyActualAverages / fullHistoryMonths : run-rates
//     mensuels sur tout l'historique (mois courant partiel EXCLU).
//   - buildMonthlyLedger : grand livre mensuel (réel REVENUS + DÉPENSES + solde par mois).

import type { BudgetCategory, RecurringItem, Transaction } from '../types';
import { matchTransactionToCategory, matchCategoryToName } from './budget';
import { categoryKey, isUncategorizedCategory, ruleCategorize } from '../services/import/categoryRules';
import { detectRecurringBills, recurringBillKey } from '../services/recurringBills';
import { subscriptionKey } from './subscriptions';
// Règles de dépense PARTAGÉES (module neutre : évite le cycle budgetSync ↔ budget).
import {
    isSpend,
    spendAmountOf,
    isHorsComparaisonBudget,
    isTransferOrVirement,
} from './spendRules';



/**
 * Catégories canoniques de REVENU dans le grand livre :
 * depuis l'adaptation Budget « tous revenus », TOUTE entrée d'argent positive (hors transferts
 * internes et doublons) compte dans le revenu du Budget — salaires, remboursements et autres
 * entrées (revenus divers, retours marchands, dividendes, dépôts non classés…).
 */
const INCOME_CATEGORIES = { salary: 'Salaire', refund: 'Remboursement', other: 'Revenus divers' } as const;

const SALARY_CATEGORY_ALIASES = new Set([
    'salaire',
    'salaires',
    'paie',
    'paye',
    'paies',
    'salary',
    'payroll',
    'paycheck',
    'wages',
    'remuneration',
]);

const REFUND_CATEGORY_ALIASES = new Set([
    'remboursement',
    'remboursements',
    'refund',
    'refunds',
    'reimbursement',
    'retour',
    'retours',
]);

/**
 * Classe toute entrée d'argent positive (hors transferts et doublons) en `'salary'`, `'refund'`
 * ou `'other'`, ou `null` si ce n'est pas une rentrée réelle.
 */
export function classifyIncomeTransaction(t: Transaction): 'salary' | 'refund' | 'other' | null {
    if (!Number.isFinite(t.amount) || t.amount <= 0 || t.isTransfer || isTransferOrVirement(t) || t.isDuplicate) {
        return null;
    }
    const key = categoryKey(t.category ?? '');
    if (SALARY_CATEGORY_ALIASES.has(key)) return 'salary';
    if (REFUND_CATEGORY_ALIASES.has(key)) return 'refund';
    if (isUncategorizedCategory(t.category)) {
        const ruled = ruleCategorize(t.payee ?? '');
        if (ruled === INCOME_CATEGORIES.salary) return 'salary';
        if (ruled === INCOME_CATEGORIES.refund) return 'refund';
        return 'other';
    }
    return 'other';
}

/** Ventilation du revenu réel (positif) d'un ensemble de transactions : salaire, remboursements, autres, total. */
export function computeIncomeBreakdown(transactions: Transaction[]): { salary: number; refunds: number; other: number; total: number } {
    let salary = 0;
    let refunds = 0;
    let other = 0;
    for (const t of transactions) {
        const kind = classifyIncomeTransaction(t);
        if (kind === 'salary') salary += t.amount;
        else if (kind === 'refund') refunds += t.amount;
        else if (kind === 'other') other += t.amount;
    }
    return { salary, refunds, other, total: salary + refunds + other };
}

/** Nature par défaut d'une catégorie créée automatiquement (heuristique QC). */
const NEED_CATEGORIES = new Set([
    'Logement', 'Épicerie', 'Transport', 'Santé', 'Assurances', 'Frais bancaires', 'Impôts',
]);

const SAVINGS_CATEGORIES = new Set([
    'Transfert', 'Virement', 'Virements', 'Épargne', 'Epargne', 'CELI', 'REER', 'REEE', 'CELIAPP', 'Investissement',
]);


/** Clé mois « YYYY-MM » des N derniers mois, du plus ancien au plus récent (mois courant inclus). */
export const lastMonths = (n: number, ref: Date = new Date()): string[] => {
    const out: string[] = [];
    for (let i = n - 1; i >= 0; i--) {
        const d = new Date(ref.getFullYear(), ref.getMonth() - i, 1);
        out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }
    return out;
};

/**
 * Mois PLEINS d'historique : du premier mois où une transaction existe jusqu'au dernier mois
 * RÉVOLU (le mois en cours, partiel, est EXCLU — il tirerait la moyenne vers le bas).
 * Vide si tout l'historique tient dans le mois courant.
 */
export const fullHistoryMonths = (transactions: Transaction[], ref: Date = new Date()): string[] => {
    const current = `${ref.getFullYear()}-${String(ref.getMonth() + 1).padStart(2, '0')}`;
    let first: string | null = null;
    for (const t of transactions) {
        const m = t.date?.slice(0, 7);
        if (m && m < current && (!first || m < first)) first = m;
    }
    if (!first) return [];
    const [fy, fm] = first.split('-').map(Number);
    const out: string[] = [];
    const d = new Date(fy, fm - 1, 1);
    while (true) {
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        if (key >= current) break;
        out.push(key);
        d.setMonth(d.getMonth() + 1);
    }
    return out;
};

export interface AdaptivePaceOptions {
    subscriptions?: readonly RecurringItem[];
    dismissedSubscriptions?: readonly string[];
}

function estimateCurrentMonthlyPace(
    byMonth: ReadonlyMap<string, number>,
    months: readonly string[],
    currentMonth: string,
): number {
    const curVal = Math.max(0, byMonth.get(currentMonth) ?? 0);
    if (months.length === 0) return Math.round(curVal);

    let allTimeTotal = 0;
    for (const m of months) {
        allTimeTotal += byMonth.get(m) ?? 0;
    }
    const allTimeAvg = Math.max(0, allTimeTotal / months.length);
    let basePace = Math.max(0, Math.round(allTimeAvg));
    let recentActive = 0;

    if (months.length >= 2) {
        const recent3 = months.slice(-3);
        const recentVals = recent3.map((m) => Math.max(0, byMonth.get(m) ?? 0));
        const prev1 = recentVals[recentVals.length - 1] ?? 0;
        const prev2 = recentVals.length >= 2 ? recentVals[recentVals.length - 2] : 0;
        const prev3 = recentVals.length >= 3 ? recentVals[recentVals.length - 3] : 0;
        recentActive = recentVals.filter((v) => v > 0).length;

        // Palier récent confirmé sur les 2 derniers mois pleins (même si prev3 > 0 mais plus bas)
        const twoMonthAvg = (prev1 + prev2) / 2;
        if (
            months.length >= 3
            && prev1 > 0
            && prev2 > 0
            && Math.abs(prev1 - prev2) / Math.max(prev1, prev2) <= 0.25
            && (prev3 === 0 || (twoMonthAvg > 0 && Math.abs(prev3 - twoMonthAvg) / twoMonthAvg > 0.35))
        ) {
            basePace = Math.max(0, Math.round(twoMonthAvg));
        } else if (
            // Nouveau palier démarré le mois dernier et confirmé ce mois-ci
            prev1 > 0
            && curVal > 0
            && Math.abs(curVal - prev1) / Math.max(curVal, prev1) <= 0.25
            && (prev2 === 0 || Math.abs(prev2 - prev1) / prev1 > 0.35)
        ) {
            basePace = Math.max(0, Math.round((prev1 + curVal) / 2));
        } else if (months.length >= 4 && recentActive === 3) {
            // Régime régulier : amortit les pics isolés via la médiane 6 mois, sinon pondère vers la récence
            const recent6Active = months
                .slice(-6)
                .map((m) => Math.max(0, byMonth.get(m) ?? 0))
                .filter((v) => v > 0);
            const sorted = [...recent6Active].sort((a, b) => a - b);
            const mid = Math.floor(sorted.length / 2);
            const median = sorted.length === 0
                ? 0
                : sorted.length % 2 === 1
                    ? sorted[mid]
                    : (sorted[mid - 1] + sorted[mid]) / 2;
            if (recent6Active.length >= 4 && median > 0 && Math.max(prev1, prev2, prev3) > median * 2.2) {
                basePace = Math.max(0, Math.round(median));
            } else {
                basePace = Math.max(0, Math.round(prev3 * 0.25 + prev2 * 0.35 + prev1 * 0.4));
            }
        } else if (allTimeTotal <= 0 && curVal > 0) {
            // Dépense apparue uniquement ce mois-ci
            basePace = Math.round(curVal);
        }
    } else if (allTimeTotal <= 0 && curVal > 0) {
        basePace = Math.round(curVal);
    }

    // Adaptation douce à la hausse quand le mois courant dépasse nettement (> 15 %) le rythme établi
    if (recentActive >= 2 && basePace > 0 && curVal > basePace * 1.15) {
        return Math.max(basePace, Math.round(basePace * 0.65 + curVal * 0.35));
    }

    return basePace;
}

function activeBillMonthlyFloor(
    transactions: readonly Transaction[],
    ref: Date,
    matcher: (billCategory: string) => string | undefined,
    options?: AdaptivePaceOptions,
): Map<string, number> {
    const out = new Map<string, number>();
    const dismissed = new Set(
        (options?.dismissedSubscriptions ?? [])
            .map((k) => k.trim().toLowerCase())
            .filter(Boolean),
    );
    const countedKeys = new Set<string>();

    if (transactions && transactions.length > 0) {
        const bills = detectRecurringBills(transactions, ref);
        for (const b of bills) {
            const rk = recurringBillKey(b).trim().toLowerCase();
            const sk = subscriptionKey(b).trim().toLowerCase();
            if ((rk && dismissed.has(rk)) || (sk && dismissed.has(sk))) continue;
            if (b.cadence !== 'weekly' && b.cadence !== 'biweekly' && b.cadence !== 'monthly') continue;
            const target = matcher(b.category);
            if (!target) continue;
            const monthlyEq = Number.isFinite(b.yearlyCost) ? b.yearlyCost / 12 : 0;
            if (monthlyEq > 0) {
                out.set(target, (out.get(target) ?? 0) + monthlyEq);
                if (rk) countedKeys.add(rk);
                if (sk) countedKeys.add(sk);
            }
        }
    }

    for (const s of options?.subscriptions ?? []) {
        const rk = recurringBillKey(s).trim().toLowerCase();
        const sk = subscriptionKey(s).trim().toLowerCase();
        if ((rk && dismissed.has(rk)) || (sk && dismissed.has(sk))) continue;
        if ((rk && countedKeys.has(rk)) || (sk && countedKeys.has(sk))) continue;
        const target = matcher(s.category);
        if (!target) continue;
        const monthlyFromYearly = typeof s.yearlyCost === 'number' && Number.isFinite(s.yearlyCost) && s.yearlyCost > 0
            ? s.yearlyCost / 12
            : 0;
        const monthlyFallback = typeof s.averageAmount === 'number' && Number.isFinite(s.averageAmount) && s.averageAmount > 0
            ? s.averageAmount
            : 0;
        const monthlyEq = monthlyFromYearly > 0 ? monthlyFromYearly : monthlyFallback;
        if (monthlyEq > 0) {
            out.set(target, (out.get(target) ?? 0) + monthlyEq);
            if (rk) countedKeys.add(rk);
            if (sk) countedKeys.add(sk);
        }
    }

    return out;
}

/**
 * Rythme mensuel ACTUEL (« en ce moment ») par poste sur tout l'historique : privilégie les
 * changements de palier récents, les 3 derniers mois actifs ou le plancher des charges fixes actives.
 */
export const historicalMonthlyAverage = (
    transactions: Transaction[],
    category: string,
    ref: Date = new Date(),
    _includeTransfers = false,
    options?: AdaptivePaceOptions,
): number => {
    const months = fullHistoryMonths(transactions, ref);
    const inWindow = new Set(months);
    const current = `${ref.getFullYear()}-${String(ref.getMonth() + 1).padStart(2, '0')}`;
    const byMonth = new Map<string, number>();
    for (const t of transactions) {
        if (!isSpend(t, false)) continue;
        if (!matchCategoryToName(t.category, [category])) continue;
        const m = t.date?.slice(0, 7) ?? '';
        if (!m) continue;
        if (m === current || inWindow.has(m)) {
            byMonth.set(m, (byMonth.get(m) ?? 0) + spendAmountOf(t));
        }
    }
    const pace = estimateCurrentMonthlyPace(byMonth, months, current);
    const floor = activeBillMonthlyFloor(
        transactions,
        ref,
        (c) => (matchCategoryToName(c, [category]) ? category : undefined),
        options,
    ).get(category) ?? 0;
    return Math.max(pace, Math.round(floor));
};

/**
 * Calcule le rythme mensuel actuel pour chaque nom de poste de budget (rapprochement fuzzy
 * partagé avec le réel et le grand livre) + plancher des charges fixes actives.
 */
export function computeCurrentMonthlyPaceByCategory(
    transactions: readonly Transaction[],
    categoryNames: readonly string[],
    ref: Date = new Date(),
    options?: AdaptivePaceOptions,
): Record<string, number> {
    const out: Record<string, number> = {};
    if (categoryNames.length === 0) return out;
    const months = fullHistoryMonths(transactions as Transaction[], ref);
    const inWindow = new Set(months);
    const current = `${ref.getFullYear()}-${String(ref.getMonth() + 1).padStart(2, '0')}`;

    const resolved = new Map<string, string | undefined>();
    const byCat = new Map<string, Map<string, number>>();
    for (const name of categoryNames) byCat.set(name, new Map());

    for (const t of transactions) {
        if (!isSpend(t, false)) continue;
        const m = t.date?.slice(0, 7) ?? '';
        if (m !== current && !inWindow.has(m)) continue;
        const rawCat = t.category ?? '';
        if (!resolved.has(rawCat)) resolved.set(rawCat, matchCategoryToName(rawCat, categoryNames));
        const targetName = resolved.get(rawCat);
        if (!targetName) continue;
        const perMonth = byCat.get(targetName)!;
        perMonth.set(m, (perMonth.get(m) ?? 0) + spendAmountOf(t));
    }

    const floors = activeBillMonthlyFloor(
        transactions,
        ref,
        (rawCat) => matchCategoryToName(rawCat, categoryNames),
        options,
    );
    for (const name of categoryNames) {
        const pace = estimateCurrentMonthlyPace(byCat.get(name)!, months, current);
        const floor = floors.get(name) ?? 0;
        out[name] = Math.max(pace, Math.round(floor));
    }
    return out;
}

/**
 * Moyennes mensuelles GLOBALES sur tout le passé (mois pleins) : dépenses + revenu VENTILÉ (salaire /
 * remboursements / autres). `incomeAvg = salaryAvg + refundAvg + otherAvg`. Toute entrée positive
 * (hors transferts internes et doublons) entre dans le revenu, sans double-déduction sur les dépenses.
 */
export function computeMonthlyActualAverages(
    transactions: Transaction[],
    ref: Date = new Date(),
    _includeTransfers = false,
): {
    /** Moyenne de TOUTES les sorties (impôts inclus) — assiette complète, celle de `TaxCenter`. */
    expenseAvg: number;
    /** [BUDGET-IMPOTS-HORS-COMPARAISON] La même moyenne SANS `HORS_COMPARAISON_BUDGET` — l'assiette
     *  du « prévu » des tuiles de l'écran Budget, alignée sur ses cibles (qui n'ont jamais eu de
     *  poste Impôts). `expenseAvg` reste entier : un écran qui affirme « impôts inclus » ne doit
     *  pas changer de chiffre parce qu'un autre écran change de règle. */
    expenseAvgHorsComparaison: number;
    /** Moyenne mensuelle de ce qui est exclu (pour le DIRE à l'écran). */
    horsComparaisonAvg: number;
    incomeAvg: number; salaryAvg: number; refundAvg: number; otherAvg: number; fullMonths: number;
} {
    const months = fullHistoryMonths(transactions, ref);
    if (months.length === 0) return { expenseAvg: 0, expenseAvgHorsComparaison: 0, horsComparaisonAvg: 0, incomeAvg: 0, salaryAvg: 0, refundAvg: 0, otherAvg: 0, fullMonths: 0 };
    const inWindow = new Set(months);
    let expense = 0;
    let horsComparaison = 0;
    let salary = 0;
    let refunds = 0;
    let other = 0;
    for (const t of transactions) {
        if (t.isTransfer || isTransferOrVirement(t) || t.isDuplicate) continue;
        const m = t.date?.slice(0, 7) ?? '';
        if (!inWindow.has(m)) continue;
        if (t.amount < 0) {
            expense += Math.abs(t.amount);
            // [BUDGET-IMPOTS-HORS-COMPARAISON] Comptée dans `expense` (assiette complète) ET à part,
            // pour dériver l'assiette « hors comparaison » de la MÊME boucle — jamais deux lectures.
            if (isHorsComparaisonBudget(t)) horsComparaison += Math.abs(t.amount);
            continue;
        }
        const incomeKind = classifyIncomeTransaction(t);
        if (incomeKind === 'salary') salary += t.amount;
        else if (incomeKind === 'refund') refunds += t.amount;
        else if (incomeKind === 'other') other += t.amount;
    }
    const salaryAvg = Math.round(salary / months.length);
    const refundAvg = Math.round(refunds / months.length);
    const otherAvg = Math.round(other / months.length);
    const horsComparaisonAvg = Math.round(horsComparaison / months.length);
    return {
        expenseAvg: Math.max(0, Math.round(expense / months.length)),
        expenseAvgHorsComparaison: Math.max(0, Math.round((expense - horsComparaison) / months.length)),
        horsComparaisonAvg,
        incomeAvg: salaryAvg + refundAvg + otherAvg,
        salaryAvg,
        refundAvg,
        otherAvg,
        fullMonths: months.length,
    };
}

interface BudgetSyncResult {
    items: BudgetCategory[];
    added: string[];
    removed: string[];
    /** Postes RENOMMÉS vers le nom canonique (réglages préservés) : « ancien → nouveau ». */
    renamed: string[];
    /** Nombre de cibles AUTO rafraîchies (moyenne de tout le passé) parmi les postes conservés. */
    refreshedCount: number;
    /** true si `items` diffère des postes fournis (sinon rendre la MÊME référence en amont). */
    changed: boolean;
}

/**
 * Aligne les postes de budget sur les catégories de dépense OBSERVÉES dans les transactions.
 * - Ajoute un poste (cible = médiane mensuelle suggérée, modifiable après) par catégorie absente.
 * - Retire tout poste dont AUCUNE transaction (tout l'historique) ne porte la catégorie.
 * - Préserve intégralement les postes conservés (cibles/nature/type édités par l'utilisateur).
 * Transactions vides → no-op (jamais vider le budget sur un état pas encore hydraté).
 */
export function syncBudgetWithTransactionCategories(
    transactions: Transaction[],
    budgetItems: BudgetCategory[],
    ref: Date = new Date(),
    _includeTransfers = false,
    options?: AdaptivePaceOptions,
): BudgetSyncResult {
    if (!transactions || transactions.length === 0) {
        return { items: budgetItems, added: [], removed: [], renamed: [], refreshedCount: 0, changed: false };
    }
    const observed = new Set<string>();
    for (const t of transactions) {
        if (isSpend(t, false)) {
            const cat = (t.category ?? '').trim();
            if (cat && cat !== 'Transfert' && cat !== 'Virement' && cat !== 'Virements') {
                observed.add(cat);
            }
        }
    }

    // Cibles AUTO-gérées : recalculées à CHAQUE sync complète (moyenne de tout le passé —
    // demande Marc). Une cible éditée à la main (autoTarget false/absent sur un poste
    // pré-existant non créé par la sync) n'est JAMAIS touchée.
    let refreshedCount = 0;
    const kept = budgetItems
        .filter(item => observed.has(item.name))
        .map(item => {
            if (item.autoTarget !== true && item.target !== 0) return item;
            const target = historicalMonthlyAverage(transactions, item.name, ref, false, options);
            if (target === item.target) return item;
            refreshedCount++;
            return { ...item, target };
        });
    // Candidats au retrait : nom sans correspondance EXACTE. Avant de retirer, on tente un
    // RAPPROCHEMENT FLOU vers une catégorie observée manquante (règle unique
    // matchTransactionToCategory : « Loyer »↔« Logement » non, mais « Restaurant »↔« Restaurants »
    // oui) : le poste est alors RENOMMÉ vers le nom canonique en PRÉSERVANT la cible/nature/type
    // édités par l'utilisateur (finding financial-integrity F2 2026-07-15 : supprimer+recréer
    // écrasait des réglages curatés par une suggestion — et budgetItems pilote la projection).
    const removalCandidates = budgetItems.filter(item => !observed.has(item.name));
    const existingNames = new Set(kept.map(i => i.name));
    const missing = [...observed]
        .filter(cat => !existingNames.has(cat))
        .sort((a, b) => a.localeCompare(b, 'fr'));

    const added: string[] = [];
    const renamed: BudgetCategory[] = [];
    const renamedLabels: string[] = [];
    const consumedIds = new Set<BudgetCategory['id']>();
    const newItems: BudgetCategory[] = [];
    let seq = 0;
    for (const cat of missing) {
        const carrier = matchTransactionToCategory(
            cat,
            removalCandidates.filter(i => !consumedIds.has(i.id)),
        );
        if (carrier) {
            consumedIds.add(carrier.id);
            // Réglages préservés, nom canonique ; une cible AUTO est recalculée SOUS LE NOUVEAU
            // nom dès cette passe (finding panel : sinon elle garde une passe de retard).
            const renamedItem = carrier.autoTarget === true
                ? { ...carrier, name: cat, target: historicalMonthlyAverage(transactions, cat, ref, false, options) }
                : { ...carrier, name: cat };
            renamed.push(renamedItem);
            renamedLabels.push(`${carrier.name} → ${cat}`);
            continue;
        }
        added.push(cat);
        newItems.push({
            id: `cat_${Date.now()}_${seq++}`,
            name: cat,
            target: historicalMonthlyAverage(transactions, cat, ref, false, options),
            frequency: 'Monthly',
            type: 'Commun',
            nature: SAVINGS_CATEGORIES.has(cat) ? 'Epargne' : NEED_CATEGORIES.has(cat) ? 'Besoin' : 'Envie',
            autoTarget: true,
        });
    }
    const removed = removalCandidates.filter(i => !consumedIds.has(i.id)).map(i => i.name);

    const changed = added.length > 0 || removed.length > 0 || renamed.length > 0 || refreshedCount > 0;
    return {
        items: changed ? [...kept, ...renamed, ...newItems] : budgetItems,
        added,
        removed,
        renamed: renamedLabels,
        refreshedCount,
        changed,
    };
}

interface LedgerRow {
    category: string;
    byMonth: number[];
    total: number;
    /** Moyenne sur les mois PLEINS de la fenêtre (le mois courant, partiel, est exclu). */
    monthlyAverage: number;
}

interface MonthlyLedger {
    months: string[]; // « YYYY-MM », ancien → récent (dernier = mois COURANT, partiel)
    /** Lignes de DÉPENSES (catégories fournies = postes du budget), tri par total décroissant. */
    expenseRows: LedgerRow[];
    /** Lignes de REVENUS (catégories observées sur les transactions positives), tri décroissant. */
    incomeRows: LedgerRow[];
    totalExpenseByMonth: number[];
    totalIncomeByMonth: number[];
    /** Solde du mois = revenus − dépenses (hors transferts/doublons). */
    netByMonth: number[];
    /** Index de la colonne « mois courant » (toujours la dernière). */
    currentMonthIndex: number;
    /**
     * Mois PLEINS de la fenêtre couverts par l'historique (diviseur des `monthlyAverage`).
     * 0 = aucun historique révolu → toute moyenne vaut 0 par CONVENTION, à afficher « — »
     * (indisponible), jamais comme un vrai zéro ([BUDGET-3-VUES]).
     */
    coveredFullMonths: number;
    /** [BUDGET-LEDGER-POSITIFS-EXCLUS-NOMMES] (décision Marc 2026-09-05, réponse 2b) Entrées POSITIVES
     *  hors `INCOME_CATEGORIES` (retour marchand, remboursement d'impôt, dépôt non classé,
     *  remboursement reçu…) : EXCLUES de `incomeRows`/`totalIncomeByMonth`/`netByMonth` — le grand
     *  livre dit désormais le MÊME revenu que le KPI Revenus — mais jamais perdues : listées ici
     *  par catégorie (« Non classées » pour les statuts à classer), tri par total décroissant. */
    entreesHorsRevenuRows: LedgerRow[];
    /** Total mensuel des entrées hors revenu (à afficher NOMMÉ, jamais fondu dans un total). */
    entreesHorsRevenuByMonth: number[];
}

/** Statuts « à classer » (partagés : dénominateur commun de NON_BUDGET_CATEGORIES). */
const STATUS_CATEGORIES = ['Uncategorized', 'Inconnu', 'Unknown', '', 'Non catégorisé'] as const;
const INCOME_STATUS_CATEGORIES = new Set<string>(STATUS_CATEGORIES);

/**
 * Grand livre mensuel : RÉEL des dépenses ET des revenus par mois (demande Marc 2026-07-15 :
 * « chaque mois, je devrai avoir le réel de dépenses et revenus pour ce mois ci »).
 * Dépenses = catégories fournies (postes) ; revenus = transactions positives non-transfert des
 * SEULES `INCOME_CATEGORIES` (la même règle que le KPI Revenus — avant, TOUT positif comptait ici,
 * d'où deux « soldes du mois » différents côte à côte, écart 11,7 % mesuré) ; tout autre positif
 * part dans `entreesHorsRevenuRows`, nommé. Les moyennes par ligne EXCLUENT le mois courant (partiel).
 */
export function buildMonthlyLedger(
    transactions: Transaction[],
    expenseCategories: string[],
    monthCount = 12,
    ref: Date = new Date(),
    _includeTransfers = false,
): MonthlyLedger {
    const months = lastMonths(monthCount, ref);
    const index = new Map(months.map((m, i) => [m, i]));
    const currentMonthIndex = months.length - 1;

    const expense = new Map<string, number[]>(expenseCategories.map(c => [c, months.map(() => 0)]));
    const income = new Map<string, number[]>();
    const horsRevenu = new Map<string, number[]>();
    const entreesHorsRevenuByMonth = months.map(() => 0);
    // [BUDGET-MATCH-UNIFY] Cache catégorie→poste résolu (le fuzzy est O(postes) ; ~2000 tx).
    const resolved = new Map<string, string>();
    const totalExpenseByMonth = months.map(() => 0);
    const totalIncomeByMonth = months.map(() => 0);

    for (const t of transactions) {
        if (t.isTransfer || isTransferOrVirement(t) || t.isDuplicate) continue;
        const mi = index.get(t.date?.slice(0, 7) ?? '');
        if (mi === undefined) continue;
        const effectiveCat = t.category;
        if (t.amount < 0) {
            totalExpenseByMonth[mi] += Math.abs(t.amount);
            // [BUDGET-MATCH-UNIFY] Attribution tx→poste par la MÊME règle que le réel
            // (`matchCategoryToName` : exact, sinon substring) — avant, le ledger matchait en
            // EXACT seul → un poste « Restaurants » avec des tx « Restaurant » affichait
            // réel 600 $ · moy 0 $ (l'historique filait dans « Autres »). Toute dépense qui ne
            // rapproche AUCUN poste (Uncategorized, Impôts, poste retiré…) tombe dans un bucket
            // VISIBLE — sinon Σ(lignes) < Total dépenses sans explication (finding panel).
            let cat = resolved.get(effectiveCat);
            if (cat === undefined) {
                cat = matchCategoryToName(effectiveCat, expenseCategories) ?? 'Autres / non classées';
                resolved.set(effectiveCat, cat);
            }
            if (!expense.has(cat)) expense.set(cat, months.map(() => 0));
            expense.get(cat)![mi] += Math.abs(t.amount);
        } else if (t.amount > 0) {
            // Tous les positifs (hors transferts/doublons) comptent dans le revenu du grand livre,
            // alignés à l'identique sur `computeIncomeBreakdown`.
            const incomeKind = classifyIncomeTransaction(t);
            if (incomeKind !== null) {
                const incomeCat = incomeKind === 'salary'
                    ? INCOME_CATEGORIES.salary
                    : incomeKind === 'refund'
                        ? INCOME_CATEGORIES.refund
                        : (INCOME_STATUS_CATEGORIES.has(effectiveCat ?? '') ? 'Non classées' : effectiveCat);
                totalIncomeByMonth[mi] += t.amount;
                if (!income.has(incomeCat)) income.set(incomeCat, months.map(() => 0));
                income.get(incomeCat)![mi] += t.amount;
            }
        }
    }

    // Diviseur de la moyenne = mois PLEINS de la fenêtre COUVERTS par l'historique (un compte
    // de 3 mois dans une fenêtre 12 mois divise par 2-3, pas par 11). Sémantique RUN-RATE,
    // alignée sur la cible auto (finding panel : la moyenne « mois actifs seulement » affichait
    // 2 400 $ pour un voyage ponctuel pendant que la cible disait 400 $ — 6× d'écart à l'écran).
    const histMonths = new Set(fullHistoryMonths(transactions, ref));
    const coveredFullMonths = months.slice(0, currentMonthIndex).filter(m => histMonths.has(m)).length;
    const toRows = (m: Map<string, number[]>): LedgerRow[] =>
        [...m.entries()].map(([category, byMonth]) => {
            const total = byMonth.reduce((s, v) => s + v, 0);
            const fullTotal = byMonth.slice(0, currentMonthIndex).reduce((s, v) => s + v, 0);
            return { category, byMonth, total, monthlyAverage: coveredFullMonths ? fullTotal / coveredFullMonths : 0 };
        }).sort((a, b) => b.total - a.total);

    return {
        months,
        expenseRows: toRows(expense),
        incomeRows: toRows(income),
        entreesHorsRevenuRows: toRows(horsRevenu),
        entreesHorsRevenuByMonth,
        totalExpenseByMonth,
        totalIncomeByMonth,
        netByMonth: months.map((_, i) => totalIncomeByMonth[i] - totalExpenseByMonth[i]),
        currentMonthIndex,
        coveredFullMonths,
    };
}

/**
 * [BUDGET-3-VUES] Moyenne mensuelle PAR POSTE depuis le ledger, prête pour l'UI :
 * - `null` = indisponible (aucun mois plein d'historique) → afficher « — », jamais un faux 0.
 *   TOUT-OU-RIEN : `coveredFullMonths` est GLOBAL au ledger → toutes les lignes sont `null`
 *   ou aucune (pas de somme partielle silencieuse possible en aval).
 * - Une moyenne NON FINIE (transaction corrompue NaN en amont) est rabattue sur `null` ET
 *   signalée via `onNonFinite` — sinon elle s'afficherait « — » indiscernable d'une absence
 *   légitime, sans trace (finding silent-failure-hunter, PR #500).
 */
export function computeAvgByItem(
    ledger: MonthlyLedger,
    onNonFinite?: (category: string) => void,
): Record<string, number | null> {
    const map: Record<string, number | null> = {};
    for (const row of ledger.expenseRows) {
        if (ledger.coveredFullMonths <= 0) {
            map[row.category] = null;
        } else if (!Number.isFinite(row.monthlyAverage)) {
            onNonFinite?.(row.category);
            map[row.category] = null;
        } else {
            map[row.category] = row.monthlyAverage;
        }
    }
    return map;
}
