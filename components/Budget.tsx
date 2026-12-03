import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Transaction, BudgetConfig, BudgetCategory, CategorizationRule, RecurringItem, Tab as TabEnum } from '../types';
import { ConfirmModal } from './ui/ConfirmModal';
import { PrivateAmount } from './ui/PrivateAmount';
import { PrivateText } from './ui/PrivateText';
import { showToast } from './ui/Toast';
import { logError } from '../services/errorLogger';
import { BudgetGroupTable } from './budget/BudgetGroupTable';
import { useFinanceStore } from '../store/useFinanceStore';
import { ProjectionStaleBanner } from './ui/ProjectionStaleBanner';
import { StatementReminder } from './StatementReminder';
import { Icon } from './ui/Icon';
import { formatCAD, formatSigned, formatNumber } from '../utils/format';
import { computeBudgetParity, matchTransactionToCategory, computeActualByOwner, isSavingsNature, type OrphanCategory } from '../utils/budget';
import { buildMonthlyLedger, computeMonthlyActualAverages, computeIncomeBreakdown, computeAvgByItem, computeCurrentMonthlyPaceByCategory, historicalMonthlyAverage } from '../utils/budgetSync';
import { computeBudgetSyncPatch, findDriftedManualItems, realignItemsToRealAverage, applySpendingBudgetToPlanned, findUnclassifiedPositiveDeposits, reclassifyDepositsAsIncome, autoUpgradeUncategorizedExpenses, findUnclassifiedExpenses, reclassifyExpensesAsCategory } from '../services/budgetAutoSync';
import { computeMonthlyBudgetForecast } from '../services/budgetForecast';
import { BudgetForecastCard } from './budget/BudgetForecastCard';
import { BudgetOptimizeModal } from './budget/BudgetOptimizeModal';
import { Pill } from './ui/Pill';
import { useTodayIsoLocal } from '../hooks/useSimulationParams';
import { isTransferOrVirement, isCategoryHorsComparaison } from '../utils/spendRules';
import { DualKPIStat } from './budget/DualKPIStat';
import { useBudgetPilotage, ChoixPeriode, NavigateurPeriode, ChoixPersonne, toLocalDateStr, type BudgetPilotage } from './budget/pilotage';
import { CollapsibleSection } from './ui/CollapsibleSection';
import { MonthlySpendingVsBudgetChart } from './dashboard/MonthlySpendingVsBudgetChart';
import { HealthIndicator } from './dashboard/HealthIndicator';
import { calculateFiscalReport } from '../utils/tax';
import { MASKED_AMOUNT_LABEL } from '../utils/privacyAria';
import { isCoupleMode } from '../services/couple/netWorthByOwner';

interface BudgetProps {
    transactions: Transaction[];
    config: BudgetConfig;
    budgetItems: BudgetCategory[];
    setBudgetItems: (items: BudgetCategory[]) => void;
    apiKey: string;
    /** [S5-REFONTE-BUDGET] Pilotage (période, personne) porté par l'en-tête de l'espace Budget ;
     *  absent → <Budget> crée le sien et affiche lui-même les contrôles. */
    pilotage?: BudgetPilotage;
}

// [BUDGET-TX-CATEGORIES] Flag MODULE (survit aux démontages) : les RETRAITS de postes ne
// s'appliquent qu'à la PREMIÈRE sync par CHARGEMENT D'APP. Un ref composant se ré-armait à
// chaque remount (changement d'onglet/sous-onglet → <Budget> démonte) → un poste créé à la
// main était retiré en quelques clics de navigation (finding panel silent-failure 2026-07-15).
let _budgetFullSyncDoneThisLoad = false;
const EMPTY_SUBS: RecurringItem[] = [];
const EMPTY_DISMISSED: string[] = [];
const EMPTY_RULES: CategorizationRule[] = [];

// [BUDGET-INCOME-WINDOW-UTC-OFFBYONE] Date locale → chaîne `YYYY-MM-DD` SANS passer par
// `.toISOString()` : cette dernière convertit en UTC d'abord, donc une fin de journée locale
// (23:59:59) bascule sur le jour CALENDRIER suivant sous un fuseau négatif (ex. Toronto,
// UTC-4 : 31 août 23:59:59 local → 1er septembre 03:59:59 UTC → « 2026-09-01 », un jour de
// TROP), et minuit local peut basculer sur la VEILLE sous un fuseau positif. Fonctions MODULE
// (pas des closures du composant) : utilisées dès l'initialisation de `useState` (lignes
// `customStart`/`customEnd`), avant que le corps du composant ait fini de s'exécuter.

// `new Date('YYYY-MM-DD')` (les bornes CUSTOM saisies par l'utilisateur) ancre à UTC minuit — sous
// un fuseau négatif, le jour LOCAL correspondant est la veille (mesuré, `TZ=America/Toronto` :
// « 2026-08-01 » redevient le 31 juillet une fois relu en heure locale). Les vues Mois/Trimestre/
// Année construisent déjà leurs bornes en heure LOCALE (`new Date(année, mois, jour)`) ; Custom
// doit faire pareil pour rester cohérent.
function parseLocalDateStr(s: string): Date {
    const [y, m, d] = s.split('-').map(Number);
    // [finding financial-integrity #751] Un `<input type="date">` vidé rend `''` → sans cette
    // garde, `y`/`m`/`d` valent `NaN` et la date résultante se propage en `toLocalDateStr` sous
    // la forme « NaN-NaN-NaN », qui rate ensuite TOUTE comparaison de chaîne (`t.date >= ...`)
    // → 0 $ affiché en silence. Repli sur AUJOURD'HUI (jamais un chiffre financier par défaut,
    // juste la fenêtre affichée) plutôt qu'une date invalide qui se propage sans avertir.
    if (!y || !m || !d) return new Date();
    return new Date(y, m - 1, d);
}

// Nombre de jours CIVILS entre deux dates LOCALES, via `Date.UTC` des composantes Y/M/D — jamais
// un delta de millisecondes entre deux `Date` locales : un changement d'heure (DST) dans
// l'intervalle décale ce delta de ±1 h, ce qui peut faire basculer `Math.ceil` sur un jour de
// plus (finding financial-integrity, mesuré +3,45 % sur le multiplicateur d'une plage Custom
// traversant un changement d'heure).
// [BUDGET-EFFORT-NOMMER-LA-BASE] Décision de Marc (2026-09-03) : le badge « Effort » garde la
// paie déclarée (net SAISI au Profil) comme dénominateur, et il le DIT. Le « Revenu Net
// Disponible » affiché plus haut dans la même carte est un calcul fiscal sur le brut — un
// pourcentage calculé sur une autre base que le net affiché juste au-dessus se signale, sinon il
// se lit comme s'il portait sur lui (écart mesuré −0,3 % à +3,5 % selon la paire brut/net).
// Aucun chiffre ne bouge : seule la provenance est nommée. Constante UNIQUE : deux badges la
// consomment, deux copies divergeraient.
const EFFORT_BASE_LABEL = 'de la paie déclarée';
const EFFORT_BASE_TITLE = 'Part de la paie déclarée (le net saisi au Profil) qui part en dépenses, commun + perso. '
    + 'Ce pourcentage ne se calcule PAS sur le « Revenu net disponible » ci-dessus, qui est un calcul fiscal.';

function civilDaysBetween(a: Date, b: Date): number {
    const utcA = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
    const utcB = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
    return Math.round(Math.abs(utcB - utcA) / (1000 * 60 * 60 * 24));
}

function estimateGrossAnnualFromNet(targetNetAnnual: number, year: number): number {
    if (!Number.isFinite(targetNetAnnual) || targetNetAnnual <= 0) return 0;
    let lo = targetNetAnnual;
    let hi = targetNetAnnual * 2.4;
    while (calculateFiscalReport(hi, 0, 0, year, true).netIncome < targetNetAnnual && hi < targetNetAnnual * 5) {
        hi *= 1.5;
    }
    for (let i = 0; i < 28; i++) {
        const mid = (lo + hi) / 2;
        const net = calculateFiscalReport(mid, 0, 0, year, true).netIncome;
        if (net < targetNetAnnual) lo = mid;
        else hi = mid;
    }
    return (lo + hi) / 2;
}

export const Budget: React.FC<BudgetProps> = ({ transactions, config, budgetItems: rawBudgetItems, setBudgetItems, apiKey, pilotage }) => {
    const pilotageInterne = useBudgetPilotage();
    const p = pilotage ?? pilotageInterne;
    const { timeView, periodOffset, customStart, customEnd, personFilter, budgetMode, setBudgetMode } = p;
    const setPersonFilter = p.setPersonFilter;
    const storeGeminiKey = useFinanceStore(s => s.apiKeys?.gemini) ?? '';
    const effectiveApiKey = apiKey || storeGeminiKey;
    const subscriptions = useFinanceStore(s => s.subscriptions) ?? EMPTY_SUBS;
    const dismissedSubscriptions = useFinanceStore(s => s.dismissedSubscriptions) ?? EMPTY_DISMISSED;
    const todayIso = useTodayIsoLocal();
    const now = useMemo(() => parseLocalDateStr(todayIso), [todayIso]);
    const budgetItems = useMemo(
        () => rawBudgetItems.filter(i => {
            const n = (i.name ?? '').trim();
            return n !== 'Transfert' && n !== 'Virement' && n !== 'Virements';
        }),
        [rawBudgetItems],
    );
    const [expandedId, setExpandedId] = useState<string | null>(null);
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null); // Pour le modal
    const [showOptimizeModal, setShowOptimizeModal] = useState(false);

    // [BUDGET-RENAME-ECRIT-A-CHAQUE-FRAPPE] La propagation du renommage aux transactions (plus bas,
    // `handleUpdateItem`) est DÉBOUNCÉE. Deux findings du panel (code-reviewer + silent-failure-hunter,
    // même mécanisme trouvé indépendamment) ont montré que le premier jet était CASSÉ :
    // (1) les refs étaient clées par `index` POSITIONNEL (recalculé à chaque render dans
    //     `BudgetGroupTable`) — supprimer un poste au-dessus décale les index des suivants, faisant
    //     hériter un poste totalement différent d'une session de renommage en vol. Clées par `item.id`
    //     (stable), jamais réutilisé par un autre poste.
    // (2) le nettoyage au démontage ANNULAIT le timer sans le FLUSHER — un renommage tapé juste avant
    //     de changer d'onglet se perdait en silence (désync Budget/Transactions découverte seulement
    //     en revenant). `flushRename` est appelée aussi bien par le timer que par le cleanup.
    // (3) le timer capturait `transactions` (prop) par fermeture au moment de la PLANIFICATION —
    //     une écriture concurrente sur `transactions` pendant la fenêtre de 500 ms (sync Fintable,
    //     import MCP) aurait été écrasée au déclenchement. `transactionsRef` tient toujours la
    //     dernière valeur (mise à jour à CHAQUE rendu), lue au moment du FLUSH, jamais figée.
    const renameTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
    const renamePendingRef = useRef<Record<string, { fromName: string; toValue: string }>>({});
    const transactionsRef = useRef(transactions);
    transactionsRef.current = transactions;

    const flushRename = (id: string) => {
        const pending = renamePendingRef.current[id];
        if (!pending) return;
        clearTimeout(renameTimersRef.current[id]);
        delete renameTimersRef.current[id];
        delete renamePendingRef.current[id];
        const { fromName, toValue } = pending;
        const current = transactionsRef.current;
        const updatedTransactions = current.map(t =>
            t.category === fromName ? { ...t, category: toValue } : t
        );
        const renamedCount = updatedTransactions.filter((t, i) => t.category !== current[i].category).length;
        if (renamedCount > 0) {
            setAppState({ transactions: updatedTransactions });
            showToast(`Catégorie renommée. ${renamedCount} transaction(s) mises à jour.`, 'success');
        }
    };
    // [BUDGET-RENAME-ECRIT-A-CHAQUE-FRAPPE] FLUSH (pas seulement annuler) au démontage : `renamePendingRef`
    // est lu au moment du cleanup, jamais figé (deps `[]` mais la fonction relit la ref à jour).
    useEffect(() => () => {
        Object.keys(renamePendingRef.current).forEach(flushRename);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // [BUDGET-TX-CATEGORIES] Le Budget reflète SEULEMENT ET EXACTEMENT les catégories présentes
    // dans les Transactions (demande Marc 2026-07-15) : postes manquants ajoutés (cible suggérée
    // = moyenne mensuelle 6 mois, modifiable), postes flou-rapprochables RENOMMÉS (réglages
    // conservés), postes sans aucune transaction retirés. Les RETRAITS/RENOMMAGES ne s'appliquent
    // qu'à la PREMIÈRE sync par CHARGEMENT D'APP (flag module, PAS un ref — cf. ci-dessus) —
    // ensuite ajouts-seulement, sinon un poste créé à la main serait retiré AVANT qu'on puisse y
    // affecter une transaction (œuf-et-poule : le menu de catégories se nourrit des postes).
    // Idempotent ; no-op sur transactions vides (état pas encore hydraté).
    useEffect(() => {
        const removalAllowed = !_budgetFullSyncDoneThisLoad;
        const patch = computeBudgetSyncPatch(transactions, rawBudgetItems, {
            allowRemoval: removalAllowed,
            refDate: now,
            subscriptions,
            dismissedSubscriptions,
        });
        if (!patch.changed) {
            if (transactions.length > 0) _budgetFullSyncDoneThisLoad = true;
            return;
        }
        if (transactions.length > 0) _budgetFullSyncDoneThisLoad = true;
        setBudgetItems(patch.items);
        if (removalAllowed && (patch.removed.length || patch.renamed.length)) {
            logError({
                source: 'storage', severity: 'warning',
                message: `Budget aligné sur les catégories des transactions — retirés : [${patch.removed.join(', ') || '—'}], renommés : [${patch.renamed.join(', ') || '—'}]`,
            });
        } else if (removalAllowed && !patch.added.length && patch.refreshedCount > 0) {
            logError({
                source: 'storage', severity: 'info',
                message: 'Budget : cibles auto recalculées (moyenne de tout le passé) — aucune autre modification.',
            });
        }
        const parts: string[] = [];
        if (patch.added.length) parts.push(`${patch.added.length} catégorie(s) ajoutée(s) depuis tes transactions`);
        if (removalAllowed && patch.renamed.length) parts.push(`${patch.renamed.length} renommée(s) (réglages conservés)`);
        if (removalAllowed && patch.removed.length) parts.push(`${patch.removed.length} sans transaction retirée(s)`);
        if (parts.length) showToast(`Budget aligné sur tes transactions : ${parts.join(', ')}.`, 'info');
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [transactions, rawBudgetItems, todayIso]);

    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const currentDay = now.getDate();
    // [BUDGET-MONTH-NAV] Un mois PASSÉ (navigué) est CLOS → progression 100 % ; seul le mois en cours
    // (periodOffset === 0) utilise l'avancement réel du jour. Sinon les barres de progression par poste
    // sur un mois passé se calaient sur l'avancement du mois d'aujourd'hui (finding audit).
    const monthProgress = periodOffset === 0 ? (currentDay / daysInMonth) * 100 : 100;

    const getDateRange = () => {
        // Phase D'.6 — applique le periodOffset (négatif = passé, positif = futur)
        if (timeView === 'MONTH') {
            const start = new Date(now.getFullYear(), now.getMonth() + periodOffset, 1);
            const end = new Date(now.getFullYear(), now.getMonth() + periodOffset + 1, 0, 23, 59, 59);
            return { start, end };
        } else if (timeView === 'QUARTER') {
            const currentQuarter = Math.floor(now.getMonth() / 3);
            const startMonth = (currentQuarter + periodOffset) * 3;
            const start = new Date(now.getFullYear(), startMonth, 1);
            const end = new Date(now.getFullYear(), startMonth + 3, 0, 23, 59, 59);
            return { start, end };
        } else if (timeView === 'YEAR') {
            const start = new Date(now.getFullYear() + periodOffset, 0, 1);
            const end = new Date(now.getFullYear() + periodOffset, 11, 31, 23, 59, 59);
            return { start, end };
        } else {
            // Custom : pas de périodes adjacentes, utilise les bornes user (heure LOCALE, cf. note ci-dessus).
            const start = parseLocalDateStr(customStart);
            const end = parseLocalDateStr(customEnd);
            // [BUDGET-CUSTOM-PLAGE-INVERSEE] finding code-reviewer : une plage inversée (date de fin
            // saisie avant la date de début) laissait `civilDaysBetween` rendre un nombre positif
            // (il fait `Math.abs`) pendant que le filtre par CHAÎNE (`t.date >= startStr && t.date
            // <= endStr`) ne matchait jamais rien — « prévu » positif, « réel » toujours 0 $. Permuter
            // silencieusement les deux bornes : l'utilisateur voit la plage qu'il a demandée, dans
            // l'ordre chronologique, plutôt qu'un message d'erreur pour une faute de frappe bénigne.
            return start > end ? { start: end, end: start } : { start, end };
        }
    };

    // Bornes de période en CHAÎNES `YYYY-MM-DD`, comparables directement à `t.date` (même format).
    // Ne JAMAIS comparer `t.date` en le reconvertissant en `Date` (`new Date(t.date)` ancre à UTC
    // minuit) contre `start`/`end` (ancrés en heure LOCALE) — sous un fuseau négatif, ça exclut le
    // 1er jour de la période (mesuré, `TZ=America/Toronto` : le 1er du mois disparaissait du revenu
    // réel avant ce correctif, `incomeBreakdown` comparait encore des `Date`).
    const getDateRangeStrings = () => {
        const { start, end } = getDateRange();
        return {
            startStr: toLocalDateStr(start),
            endStr: toLocalDateStr(end),
        };
    };

    const getMultiplier = () => {
        switch (timeView) {
            case 'QUARTER': return 3;
            case 'YEAR': return 12;
            case 'CUSTOM': {
                const { start, end } = getDateRange();
                // [BUDGET-TRANSACTIONS-SYNC-AUDIT] +1 : la fenêtre de sélection est INCLUSIVE des
                // DEUX bornes (`getDateRangeStrings`, `t.date >= startStr && t.date <= endStr`),
                // donc une plage de N jours calendaires contient N jours de transactions, pas
                // `civilDaysBetween` (différence EXCLUSIVE). Sans le +1, le « prévu » était
                // systématiquement sous-estimé (mesuré −3,2 % sur un mois plein).
                const diffDays = civilDaysBetween(start, end) + 1;
                // [BUDGET-TRANSACTIONS-SYNC-AUDIT] finding financial-integrity (MOYEN) : l'ancien
                // plancher `Math.max(0.1, …)` protégeait contre `diffDays === 0` (plage d'un seul
                // jour, avant le +1 ci-dessus) — depuis le +1, `diffDays` vaut TOUJOURS ≥ 1, donc le
                // multiplicateur est TOUJOURS ≥ 1/30,44 ≈ 0,033 : le plancher n'a plus de rôle et ne
                // faisait plus qu'écraser les petites plages vers 0,1 (mesuré : 1, 2 ET 3 jours
                // affichaient tous le MÊME « prévu », jusqu'à +204 % d'erreur sur 1 jour). Seule
                // division par ce multiplicateur dans le fichier (`monthlyTotalSavings`, plus bas)
                // reste sûre : le minimum possible n'est jamais nul.
                // Normalize to months (approx 30.44 days)
                return diffDays / 30.44;
            }
            default: return 1;
        }
    };

    const getBaseMonthlyTarget = (item: BudgetCategory): number => {
        let val = item.target;
        if (item.frequency === 'Yearly') val = item.target / 12;
        if (item.frequency === 'Weekly') val = item.target * 4.33;
        if (item.frequency === 'Quarterly') val = item.target / 3;
        return val;
    };

    const getDisplayTarget = (item: BudgetCategory): number => {
        return getBaseMonthlyTarget(item) * getMultiplier();
    };

    // --- INCOME CALCULATION (EXPLICIT INPUTS) ---
    const usersIncome = useMemo(() => {
        return config.users.map(u => {
            const monthlyGross = u.grossSalary || 0;
            const monthlyNet = u.netSalary || u.salary || 0; // Fallback to old salary field
            return {
                ...u,
                grossSalary: monthlyGross,
                netSalary: monthlyNet,
            };
        });
    }, [config.users]);

    const { actualsMap, totalSpent, totalHorsComparaison, trendMap, monthlyDataMap, orphanCategories, itemsWithoutTransactions, actualByOwner } = useMemo(() => {
        // [BUDGET-INCOME-WINDOW-UTC-OFFBYONE] `getDateRangeStrings()` (jour LOCAL, jamais un
        // aller-retour UTC) — l'ancien `.toISOString().split('T')[0]` ici même décalait `endStr`
        // d'un jour sous un fuseau négatif (mesuré, `TZ=America/Toronto`).
        const { startStr, endStr } = getDateRangeStrings();

        const filtered = transactions
            .filter(t => t.date >= startStr && t.date <= endStr && t.amount < 0 && !t.isTransfer && !isTransferOrVirement(t) && !t.isDuplicate);

        // [PH4-A] Réels + catégories orphelines (fenêtre) + postes sans dépense (TOUT
        // l'historique → un poste annuel rapproché une fois n'est pas « sans dépense »).
        const allSpend = transactions
            .filter(t => t.amount < 0 && !t.isTransfer && !isTransferOrVirement(t) && !t.isDuplicate);
        const parity = computeBudgetParity(filtered, budgetItems, allSpend);

        // [PH4-E] Dépense RÉELLE par conjoint sur la fenêtre (auto par type de poste, override par ownerId).
        const actualByOwner = computeActualByOwner(filtered, budgetItems);

        // Tendances 6 mois : MÊME règle de rapprochement que les réels (avant : nom
        // EXACT seul → un substring-match comptait dans le réel mais pas la tendance ;
        // et les doublons `isDuplicate` gonflaient la tendance mais PAS le réel — désormais
        // exclus des DEUX). Cache par catégorie + un seul passage sur les transactions (perf).
        const matchCache = new Map<string, string | undefined>();
        const matchedName = (cat: string): string | undefined => {
            if (!matchCache.has(cat)) matchCache.set(cat, matchTransactionToCategory(cat, budgetItems)?.name);
            return matchCache.get(cat);
        };
        const months: { mStr: string; monthName: string }[] = [];
        for (let i = 5; i >= 0; i--) {
            const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
            // [BUDGET-INCOME-WINDOW-UTC-OFFBYONE, finding code-reviewer #751] `toLocalDateStr`, pas
            // `.toISOString()` : sous un fuseau POSITIF (Europe/Asie/Australie), minuit local peut
            // reculer d'un jour en UTC et faire tomber le 1er du mois dans le mois PRÉCÉDENT,
            // décalant tout `trendMap`/`monthlyDataMap` d'un cran.
            months.push({ mStr: toLocalDateStr(d).substring(0, 7), monthName: d.toLocaleDateString('fr-CA', { month: 'short' }) });
        }
        const trends: Record<string, number[]> = {};
        const detailedMonthly: Record<string, { name: string, value: number }[]> = {};
        budgetItems.forEach(item => {
            trends[item.name] = months.map(() => 0);
            detailedMonthly[item.name] = months.map(m => ({ name: m.monthName, value: 0 }));
        });
        for (const t of transactions) {
            if (t.amount >= 0 || t.isTransfer || isTransferOrVirement(t) || t.isDuplicate) continue;
            const mi = months.findIndex(m => t.date.startsWith(m.mStr));
            if (mi < 0) continue;
            const name = matchedName(t.category);
            if (!name || !trends[name]) continue;
            const abs = Math.abs(t.amount);
            trends[name][mi] += abs;
            detailedMonthly[name][mi].value += abs;
        }

        return {
            actualsMap: parity.actualsMap,
            totalSpent: parity.totalSpent,
            totalHorsComparaison: parity.totalHorsComparaison,
            trendMap: trends,
            monthlyDataMap: detailedMonthly,
            orphanCategories: parity.orphanCategories,
            itemsWithoutTransactions: parity.itemsWithoutTransactions,
            actualByOwner,
        };
    // getDateRange et now sont recréés à chaque render (fonctions locales) ; ses VRAIS paramètres sont
    // listés explicitement : timeView + customStart/customEnd ET `periodOffset` (le navigateur de mois —
    // getDateRange l'applique, cf `now.getMonth() + periodOffset`). ⚠️ Bug corrigé 2026-07-16 : periodOffset
    // manquait ici (mais présent dans les memos voisins revenus/alertes) → naviguer vers un autre mois NE
    // recalculait PAS les dépenses réelles par poste (memo figé sur le mois courant → « ça s'actualise pas »).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [transactions, timeView, budgetItems, customStart, customEnd, periodOffset]);

    // [BUDGET-MONTHLY-LEDGER] Grand livre mensuel (12 mois) : RÉEL des dépenses ET des revenus
    // par mois + solde (demande Marc). Lignes dépenses = exactement les postes du budget.
    const ledger = useMemo(
        () => buildMonthlyLedger(transactions, budgetItems.map(i => i.name), 12, now, false),
        [transactions, budgetItems, now],
    );

    // [BUDGET-PAST-AVG] « Budget du mois en cours = moyenne de tout le passé » (demande Marc) :
    // moyennes mensuelles GLOBALES (dépenses/revenus) sur tous les mois PLEINS d'historique.
    const pastAverages = useMemo(
        () => computeMonthlyActualAverages(transactions, now, false),
        [transactions, now],
    );

    // [BUDGET-3-VUES] Moyenne MENSUELLE par poste sur la fenêtre du ledger 12 mois — mois courant
    // (partiel) EXCLU, donc au plus 11 mois pleins (demande Marc : « réel actuel, moyenne des
    // derniers mois, prévision » — 3 colonnes). MÊME source que l'historique par poste (ledger,
    // sœur de PH4D « calculs voisins sur la même base »). `null` = « — » honnête (cf helper).
    const avg12ByItem = useMemo(
        () => computeAvgByItem(ledger, (category) => logError({
            source: 'storage', severity: 'warning',
            message: `Budget : moyenne mensuelle NON FINIE pour le poste « ${category} » (transaction corrompue ?) — affichée indisponible.`,
        })),
        [ledger],
    );

    const currentPaceByItem = useMemo(
        () => computeCurrentMonthlyPaceByCategory(
            transactions,
            budgetItems.map((i) => i.name),
            now,
            { subscriptions, dismissedSubscriptions },
        ),
        [transactions, budgetItems, now, subscriptions, dismissedSubscriptions],
    );

    const driftedItems = useMemo(
        () => findDriftedManualItems(budgetItems, currentPaceByItem, 0.15, 25),
        [budgetItems, currentPaceByItem],
    );

    const forecastBaselineByItem = useMemo(() => {
        if (ledger.coveredFullMonths <= 0) return avg12ByItem;
        const out: Record<string, number | null> = { ...avg12ByItem };
        for (const name of Object.keys(currentPaceByItem)) {
            out[name] = currentPaceByItem[name];
        }
        return out;
    }, [ledger.coveredFullMonths, avg12ByItem, currentPaceByItem]);

    const totalBudgetDisplay = budgetItems.reduce((sum, item) => sum + getDisplayTarget(item), 0);
    // [BUDGET-REEL-PREVISIONNEL-OBJECTIF] Assiette de l'OBJECTIF des tuiles de dépenses.
    // Postes ÉPARGNE EXCLUS — le « réel » d'en face filtre `isTransfer`, donc une cotisation
    // CELI ne peut STRUCTURELLEMENT jamais y apparaître.
    const totalSpendObjectifDisplay = budgetItems
        .filter((item) => !isSavingsNature(item.nature))
        .reduce((sum, item) => sum + getBaseMonthlyTarget(item), 0) * getMultiplier();
    // [PH4-A/F1] Total dépensé = TOUTES les dépenses (postes rapprochés + orphelins), via
    // `totalSpent` — préserve le total d'AVANT le refactor (les orphelins comptent dans le réel).
    const totalSpentDisplay = totalSpent;
    const horsComparaisonDisplay = totalHorsComparaison;
    const currentPaceSpendTotal = useMemo(
        () => budgetItems
            .filter((item) => !isSavingsNature(item.nature))
            .reduce((sum, item) => sum + (currentPaceByItem[item.name] ?? 0), 0),
        [budgetItems, currentPaceByItem],
    );
    const prevuDepensesMensuel = pastAverages.fullMonths > 0 && currentPaceSpendTotal > 0
        ? currentPaceSpendTotal
        : pastAverages.expenseAvgHorsComparaison;
    const prevuDepensesDisplay = prevuDepensesMensuel * getMultiplier();

    // [BUDGET-INCOME-REAL 2026-07-16] Revenu RÉEL = ventilé SALAIRE (paie) vs REVENUS DIVERS depuis les
    // transactions de la période (catégories de revenu réel), PAS le salaire d'onboarding (demande Marc :
    // « le revenu doit correspondre à ma paie réelle / mes fiches, pas au chiffre saisi »). period-aware
    // (periodOffset) comme les dépenses.
    const incomeBreakdown = useMemo(() => {
        // [BUDGET-INCOME-WINDOW-UTC-OFFBYONE] Comparaison par CHAÎNE `YYYY-MM-DD`, comme le filtre
        // des dépenses — jamais `new Date(t.date) >= start` : `new Date('YYYY-MM-DD')` ancre à UTC
        // minuit, `start`/`end` sont en heure LOCALE. Sous un fuseau négatif, ça excluait le 1er
        // jour de la période (mesuré, `TZ=America/Toronto`).
        const { startStr, endStr } = getDateRangeStrings();
        const inRange = transactions.filter(t => t.date >= startStr && t.date <= endStr);
        return computeIncomeBreakdown(inRange);
    // getDateRangeStrings (→ getDateRange) est une fonction locale recréée à chaque render ; ses
    // vraies deps (timeView, customStart, customEnd, periodOffset) sont listées directement.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [transactions, timeView, customStart, customEnd, periodOffset]);
    const totalActualIncomeDisplay = incomeBreakdown.total;
    const declaredNetDisplay = usersIncome.reduce((s, u) => s + (u.netSalary || 0), 0) * getMultiplier();

    const monthlyForecast = useMemo(
        () => computeMonthlyBudgetForecast({
            transactions,
            budgetItems,
            avg12ByItem: forecastBaselineByItem,
            actualsMap,
            totalSpentCurrentMonth: totalSpentDisplay,
            currentIncomeBreakdown: incomeBreakdown,
            pastAverages,
            subscriptions,
            refDate: now,
        }),
        [transactions, budgetItems, forecastBaselineByItem, actualsMap, totalSpentDisplay, incomeBreakdown, pastAverages, subscriptions, now],
    );

    const projectedCurrentMonthSalary =
        monthlyForecast.salaryTracking.receivedSalaryAmount +
        monthlyForecast.salaryTracking.expectedRemainingSalary;

    const realMonthlySalary = useMemo(() => {
        const st = monthlyForecast.salaryTracking;
        if (st.hasHistory && st.expectedCount && st.expectedCount > 0 && projectedCurrentMonthSalary > 0) {
            const perPay = projectedCurrentMonthSalary / st.expectedCount;
            if (st.cadenceLabel === 'Hebdomadaire') return perPay * (52 / 12);
            if (st.cadenceLabel === 'Aux 2 semaines') return perPay * (26 / 12);
            if (st.cadenceLabel === '2 fois / mois') return perPay * 2;
            if (st.cadenceLabel === 'Mensuelle') return perPay;
        }
        if (pastAverages.fullMonths > 0 && pastAverages.salaryAvg > 0) return pastAverages.salaryAvg;
        if (projectedCurrentMonthSalary > 0) return projectedCurrentMonthSalary;
        return 0;
    }, [monthlyForecast.salaryTracking, projectedCurrentMonthSalary, pastAverages.fullMonths, pastAverages.salaryAvg]);

    const otherMonthlyIncome = pastAverages.fullMonths > 0
        ? (pastAverages.refundAvg + pastAverages.otherAvg)
        : Math.max(0, monthlyForecast.projectedIncome - projectedCurrentMonthSalary);

    const realMonthlyIncome = realMonthlySalary > 0
        ? realMonthlySalary + otherMonthlyIncome
        : (pastAverages.fullMonths > 0 && pastAverages.incomeAvg > 0
            ? pastAverages.incomeAvg
            : (monthlyForecast.projectedIncome > 0 ? monthlyForecast.projectedIncome : 0));

    // Phase D'.3 — vraie décomposition fiscale (intègre fed + QC + RRQ + AE + RQAP)
    // alignée en priorité sur la paie réelle détectée dans les transactions, avec repli sur
    // le Profil déclaré si aucune paie n'existe encore.
    const fiscalBreakdown = useMemo(() => {
        let fedTax = 0;
        let qcTax = 0;
        let rrq = 0;
        let ae = 0;
        let rqap = 0;
        let netIncome = 0;
        let totalGross = 0;
        const year = now.getFullYear();
        const isSoloFiscal = !isCoupleMode(usersIncome);
        const source: 'real' | 'profile' = realMonthlySalary > 0 ? 'real' : 'profile';

        if (source === 'real') {
            const totalNetAnnual = realMonthlySalary * 12;
            if (isSoloFiscal) {
                const grossAnnual = estimateGrossAnnualFromNet(totalNetAnnual, year);
                if (grossAnnual > 0) {
                    const report = calculateFiscalReport(grossAnnual, 0, 0, year, true);
                    fedTax += report.fedTax;
                    qcTax += report.qcTax;
                    rrq += report.rrq;
                    ae += report.ae;
                    rqap += report.rqap;
                    netIncome += report.netIncome;
                    totalGross += grossAnnual;
                }
            } else {
                const u0 = usersIncome[0];
                const u1 = usersIncome[1];
                const totalDeclaredNet = (u0?.netSalary || 0) + (u1?.netSalary || 0);
                const share0 = totalDeclaredNet > 0 ? (u0?.netSalary || 0) / totalDeclaredNet : 0.5;
                const shares = [share0, 1 - share0];
                for (const s of shares) {
                    const partnerNetAnnual = totalNetAnnual * s;
                    if (partnerNetAnnual <= 0) continue;
                    const grossAnnual = estimateGrossAnnualFromNet(partnerNetAnnual, year);
                    const report = calculateFiscalReport(grossAnnual, 0, 0, year, true);
                    fedTax += report.fedTax;
                    qcTax += report.qcTax;
                    rrq += report.rrq;
                    ae += report.ae;
                    rqap += report.rqap;
                    netIncome += report.netIncome;
                    totalGross += grossAnnual;
                }
            }
        } else {
            for (const u of usersIncome) {
                const grossAnnual = u.grossSalary * 12;
                if (grossAnnual <= 0) continue;
                const report = calculateFiscalReport(grossAnnual, 0, 0, year, true);
                fedTax += report.fedTax;
                qcTax += report.qcTax;
                rrq += report.rrq;
                ae += report.ae;
                rqap += report.rqap;
                netIncome += report.netIncome;
                totalGross += grossAnnual;
            }
        }
        const totalTax = fedTax + qcTax + rrq + ae + rqap;
        const multiplier = getMultiplier() / 12; // de annuel → période courante (mois/trim/an)
        return {
            source,
            grossDisplay: totalGross * multiplier,
            fedTaxDisplay: fedTax * multiplier,
            qcTaxDisplay: qcTax * multiplier,
            rrqDisplay: rrq * multiplier,
            aeRqapDisplay: (ae + rqap) * multiplier,
            totalTaxDisplay: totalTax * multiplier,
            netDisplay: netIncome * multiplier,
            averageRate: totalGross > 0 ? (totalTax / totalGross) * 100 : 0,
        };
    // getMultiplier est recréé à chaque render ; timeView et customStart/customEnd couvrent
    // déjà ses paramètres — l'ajouter directement causerait une recréation infinie.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [usersIncome, realMonthlySalary, timeView, customStart, customEnd, now]);

    // [BUDGET-REEL-PREVISIONNEL-OBJECTIF] no-fake-data : lorsque ni les transactions ni le brut du
    // Profil n'ont de salaire, `fiscalBreakdown.grossDisplay === 0` → `undefined` (omis proprement).
    const incomeObjectifDisplay = fiscalBreakdown.grossDisplay > 0 ? fiscalBreakdown.netDisplay : undefined;

    const isCurrentMonth = timeView === 'MONTH' && periodOffset === 0;
    const projectedTotalDisplay = isCurrentMonth ? monthlyForecast.projectedExpenses : totalSpentDisplay;
    const salaryTrack = isCurrentMonth && monthlyForecast.salaryTracking.expectedCount !== null
        ? monthlyForecast.salaryTracking
        : null;

    const lastAutoUpgradeSigRef = useRef<string>('');
    const categorizationRules = useFinanceStore(s => s.categorizationRules) ?? EMPTY_RULES;

    useEffect(() => {
        if (transactions.length === 0) return;
        const storeTransactions = useFinanceStore.getState().transactions;
        if (storeTransactions !== transactions) return;
        const sig = `${transactions.length}:${transactions[0]?.id}:${transactions[transactions.length - 1]?.id}:${budgetItems.length}`;
        if (lastAutoUpgradeSigRef.current === sig) return;
        lastAutoUpgradeSigRef.current = sig;

        const res = autoUpgradeUncategorizedExpenses(transactions, categorizationRules, budgetItems);
        if (res.changed) {
            setAppState({ transactions: res.transactions });
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [transactions, budgetItems, categorizationRules]);

    const unclassifiedExpenses = useMemo(() => {
        const { startStr, endStr } = getDateRangeStrings();
        return findUnclassifiedExpenses(transactions, { startStr, endStr });
    // getDateRangeStrings dépend de timeView, customStart, customEnd, periodOffset et now.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [transactions, timeView, customStart, customEnd, periodOffset, now]);

    const unclassifiedDeposits = useMemo(() => {
        const { startStr, endStr } = getDateRangeStrings();
        return findUnclassifiedPositiveDeposits(transactions, { startStr, endStr });
    // getDateRangeStrings dépend de timeView, customStart, customEnd, periodOffset et now.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [transactions, timeView, customStart, customEnd, periodOffset, now]);

    const incomeNote = useMemo(() => {
        if (totalActualIncomeDisplay > 0) {
            const hasSplit = incomeBreakdown.refunds > 0 || incomeBreakdown.other > 0;
            if (!salaryTrack && !hasSplit) return undefined;
            const parts: React.ReactNode[] = [];
            if (salaryTrack) {
                parts.push(
                    <React.Fragment key="paies">
                        {/* NOMBRE-NON-MONETAIRE : nombre de paies reçues sur paies prévues */}
                        Paies {salaryTrack.receivedCount}/{salaryTrack.expectedCount}
                    </React.Fragment>,
                );
            }
            if (hasSplit) {
                if (incomeBreakdown.salary > 0) {
                    parts.push(<React.Fragment key="sal">Salaire <PrivateAmount>{formatCAD(incomeBreakdown.salary)}</PrivateAmount></React.Fragment>);
                }
                if (incomeBreakdown.refunds > 0) {
                    parts.push(<React.Fragment key="remb">Remb. <PrivateAmount>{formatCAD(incomeBreakdown.refunds)}</PrivateAmount></React.Fragment>);
                }
                if (incomeBreakdown.other > 0) {
                    parts.push(<React.Fragment key="aut">Autres <PrivateAmount>{formatCAD(incomeBreakdown.other)}</PrivateAmount></React.Fragment>);
                }
            }
            return parts.length > 0
                ? <>{parts.map((part, idx) => <React.Fragment key={idx}>{idx > 0 ? ' · ' : ''}{part}</React.Fragment>)}</>
                : undefined;
        }
        if (salaryTrack) {
            return (
                <>
                    {/* NOMBRE-NON-MONETAIRE : nombre de paies reçues sur paies prévues */}
                    Paies {salaryTrack.receivedCount}/{salaryTrack.expectedCount} · à venir : <PrivateAmount>{formatCAD(salaryTrack.expectedRemainingSalary)}</PrivateAmount>
                </>
            );
        }
        if (pastAverages.incomeAvg > 0) {
            return <>Aucune entrée reçue sur cette période</>;
        }
        if (declaredNetDisplay > 0) {
            return <>Aucune entrée dans les transactions · Profil : <PrivateAmount>{formatCAD(declaredNetDisplay)}</PrivateAmount></>;
        }
        return undefined;
    }, [
        totalActualIncomeDisplay,
        incomeBreakdown.salary,
        incomeBreakdown.refunds,
        incomeBreakdown.other,
        salaryTrack,
        pastAverages.incomeAvg,
        declaredNetDisplay,
    ]);


    // --- 2. GROUPING LOGIC ---
    const groupedItems = useMemo(() => {
        const groups = { 'Besoin': [] as BudgetCategory[], 'Envie': [] as BudgetCategory[], 'Epargne': [] as BudgetCategory[] };
        budgetItems.forEach(item => {
            const nature = item.nature || 'Envie';
            if (groups[nature]) groups[nature].push(item);
            else groups['Envie'].push(item);
        });
        Object.keys(groups).forEach(key => {
            groups[key as keyof typeof groups].sort((a, b) => getBaseMonthlyTarget(b) - getBaseMonthlyTarget(a));
        });
        return groups;
    }, [budgetItems]);

    // --- 3. COUPLE SPLIT & SAVINGS CAPACITY ---
    const coupleAnalysis = useMemo(() => {
        const user1 = usersIncome[0];
        const user2 = isCoupleMode(usersIncome) ? usersIncome[1] : null; // [COUPLE-PREDICAT-COPIES] source unique

        const totalNet = user1.netSalary + (user2 ? user2.netSalary : 0);

        let ratio1 = 1; // Solo user takes 100%
        if (user2) {
            if (config.splitMode === 'custom') ratio1 = (config.customSplit || 50) / 100;
            else if (config.splitMode === 'prorata' && totalNet > 0) ratio1 = user1.netSalary / totalNet;
            else ratio1 = 0.5;
        }
        const ratio2 = 1 - ratio1;

        let commonExpenses = 0;
        let user1Personal = 0;
        let user2Personal = 0;

        budgetItems.forEach(item => {
            const amount = getDisplayTarget(item);
            if (!isSavingsNature(item.nature)) {
                if (item.type === 'Commun') commonExpenses += amount;
                else if (item.type === 'Perso 1') user1Personal += amount;
                else if (item.type === 'Perso 2') user2Personal += amount;
            }
        });

        const periodMult = getMultiplier();
        const usingRealIncome = realMonthlyIncome > 0;
        let user1IncomeDisplay: number;
        let user2IncomeDisplay: number;
        if (usingRealIncome) {
            const totalRealPeriodIncome = realMonthlyIncome * periodMult;
            if (user2) {
                const realShare1 = totalNet > 0 ? user1.netSalary / totalNet : ratio1;
                user1IncomeDisplay = totalRealPeriodIncome * realShare1;
                user2IncomeDisplay = totalRealPeriodIncome * (1 - realShare1);
            } else {
                user1IncomeDisplay = totalRealPeriodIncome;
                user2IncomeDisplay = 0;
            }
        } else {
            user1IncomeDisplay = user1.netSalary * periodMult;
            user2IncomeDisplay = user2 ? user2.netSalary * periodMult : 0;
        }

        const user1ShareCommon = commonExpenses * ratio1;
        const user2ShareCommon = commonExpenses * ratio2;

        const user1Contribution = user1ShareCommon + user1Personal;
        const user2Contribution = user2ShareCommon + user2Personal;

        const user1Savings = user1IncomeDisplay - user1Contribution;
        const user2Savings = user2IncomeDisplay - user2Contribution;
        const totalSavings = user1Savings + user2Savings;
        const totalIncome = user1IncomeDisplay + user2IncomeDisplay;
        const totalPlannedExpenses = user1Contribution + user2Contribution;
        const savingsRatePct = totalIncome > 0 ? Math.round((totalSavings / totalIncome) * 100) : null;

        return {
            user1, user2,
            user1Savings, user2Savings, totalSavings,
            user1Income: user1IncomeDisplay, user2Income: user2IncomeDisplay,
            totalIncome, totalPlannedExpenses, savingsRatePct, usingRealIncome,
            user1Contribution, user2Contribution,
            user1ShareCommon, user2ShareCommon,
            user1Personal, user2Personal,
            user1Actual: actualByOwner.owner0,
            user2Actual: actualByOwner.owner1,
            communActual: actualByOwner.commun,
            splitRatio1: ratio1,
            splitMode: config.splitMode,
            isSolo: !user2
        };
    // getDisplayTarget et getMultiplier sont recréés à chaque render ; leurs vraies deps
    // (timeView, customStart, customEnd, periodOffset) sont déjà listées explicitement.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [config, usersIncome, realMonthlyIncome, budgetItems, timeView, customStart, customEnd, periodOffset, actualByOwner.owner0, actualByOwner.owner1, actualByOwner.commun]);

    // [A11Y-PRIVACY-CHAINES-RESTANTES] La liste portait « Poste (312 $ dépassé) » en CHAÎNE, et elle
    // a DEUX consommateurs aux règles opposées : le bandeau à l'écran, qui doit masquer le montant,
    // et un consommateur qui a besoin du chiffre. Une chaîne ne peut pas servir les deux.
    // Elle porte donc le nom et le dépassement séparément ; chaque consommateur compose le sien.
    const alerts = useMemo(() => {
        const list: Array<{ poste: string; depassement: number }> = [];
        const mult = getMultiplier();
        budgetItems.forEach(item => {
            const spent = actualsMap[item.name] || 0;
            const target = budgetMode === 'spending' && !isSavingsNature(item.nature) && (currentPaceByItem[item.name] ?? 0) > 0
                ? (currentPaceByItem[item.name] ?? 0) * mult
                : getDisplayTarget(item);
            // Alerte seulement au-delà de 10% de dépassement (tolérance anti-bruit
            // pour les petits écarts normaux).
            if (target > 0 && spent > target * 1.1) {
                list.push({ poste: item.name, depassement: spent - target });
            }
        });
        return list;
    // getDisplayTarget et getMultiplier sont recréés à chaque render ; leurs vraies deps sont déjà dans la liste.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [budgetItems, actualsMap, timeView, customStart, customEnd, budgetMode, currentPaceByItem]);

    const setAppState = useFinanceStore(s => s.setAppState);

    const handleUpdateItem = (index: number, field: keyof BudgetCategory, value: BudgetCategory[keyof BudgetCategory]) => {
        // [BUDGET-TRANSACTIONS-SYNC-AUDIT] Le champ nom est un input CONTRÔLÉ qui écrit à chaque
        // frappe (`onChange`, pas `onBlur`) : vider le nom propagerait `category: ''` à TOUTES les
        // transactions du poste, puis en le retapant `oldItem.name` vaudrait '' (falsy) et la garde
        // de rename plus bas ne se redéclencherait plus jamais — orphelines pour de bon (mesuré :
        // 1 200 $ perdus sur une fixture 3 mois). Refuser l'écriture d'un nom vide : le champ
        // contrôlé revient alors visuellement à l'ancien nom au lieu de se vider.
        if (field === 'name' && typeof value === 'string' && value.trim() === '') {
            // [BUDGET-TRANSACTIONS-SYNC-AUDIT] finding silent-failure-hunter (ÉLEVÉ) : le champ est
            // un input CONTRÔLÉ — sans message, l'utilisateur qui vide le nom pour le retaper voit
            // juste son clavier « ne pas marcher » (React re-rend l'ancien nom sans explication).
            showToast('Le nom du poste ne peut pas être vide.', 'info');
            return;
        }
        const newItems = [...budgetItems];
        const oldItem = newItems[index];
        newItems[index] = { ...oldItem, [field]: value };
        // [BUDGET-TX-CATEGORIES] Éditer la CIBLE ou la FRÉQUENCE à la main décroche la gestion
        // auto (cible auto = moyenne MENSUELLE de tout le passé ; si la fréquence passait à
        // « Yearly » en restant auto, le refresh réécrirait un montant mensuel interprété ÷12 —
        // finding panel : cible silencieusement mal échelonnée).
        if ((field === 'target' || field === 'frequency') && oldItem.autoTarget) {
            newItems[index] = { ...newItems[index], autoTarget: false };
        }
        setBudgetItems(newItems);

        // Phase D'.1 — synchro absolue : si rename de catégorie, propage aux
        // transactions qui utilisent l'ancien nom.
        // [BUDGET-RENAME-ECRIT-A-CHAQUE-FRAPPE] Débouncé, clé = `item.id` (STABLE, jamais un index
        // positionnel — cf. commentaire plus haut). `oldItem.name` à CETTE frappe est déjà la valeur
        // de la frappe PRÉCÉDENTE (le champ est contrôlé, `budgetItems` mis à jour ci-dessus à chaque
        // frappe) : `renamePendingRef` fige le nom encore présent dans `transactions` dès la 1ʳᵉ
        // frappe de la session, et la réécriture ne part QUE de ce nom-là, vers la valeur la plus
        // RÉCENTE au moment du flush (timer ou démontage).
        if (field === 'name' && typeof value === 'string' && oldItem.name && oldItem.name !== value && oldItem.id) {
            const id = oldItem.id;
            const fromName = renamePendingRef.current[id]?.fromName ?? oldItem.name;
            renamePendingRef.current[id] = { fromName, toValue: value };
            clearTimeout(renameTimersRef.current[id]);
            renameTimersRef.current[id] = setTimeout(() => flushRename(id), 500);
        }
    };

    const handleAddItem = (nature: 'Besoin' | 'Envie' | 'Epargne' = 'Envie') => {
        const newId = `cat_${Date.now()}`;
        setBudgetItems([...budgetItems, {
            id: newId,
            name: 'Nouvelle Catégorie',
            target: 0,
            frequency: 'Monthly',
            type: 'Commun',
            nature: nature
        }]);
    };

    const handleDeleteItem = (idToDelete: string | undefined) => {
        if (!idToDelete) return;
        // ✅ Fix : ConfirmModal non-bloquant au lieu de window.confirm()
        setConfirmDeleteId(idToDelete);
    };

    const doConfirmDelete = () => {
        if (confirmDeleteId) {
            const itemToDelete = budgetItems.find(i => i.id === confirmDeleteId);
            setBudgetItems(budgetItems.filter(i => i.id !== confirmDeleteId));
            // [BUDGET-RENAME-ECRIT-A-CHAQUE-FRAPPE] finding CRITIQUE (code-reviewer +
            // silent-failure-hunter) : si un renommage débouncé est encore en vol pour ce poste,
            // `itemToDelete.name` est déjà la valeur TAPÉE — `transactions`, elle, porte encore le
            // nom ORIGINAL (`renamePendingRef`, pas encore flushé). Chercher par le nom tapé
            // manquerait toutes les transactions réelles (0 réassignées, catégorie fantôme jamais
            // nettoyée) ET laisserait le timer se déclencher plus tard sur un poste qui n'existe
            // plus. Annuler le timer et réassigner depuis le VRAI nom en cours.
            const pending = confirmDeleteId ? renamePendingRef.current[confirmDeleteId] : undefined;
            if (confirmDeleteId) {
                clearTimeout(renameTimersRef.current[confirmDeleteId]);
                delete renameTimersRef.current[confirmDeleteId];
                delete renamePendingRef.current[confirmDeleteId];
            }
            const nameInTransactions = pending?.fromName ?? itemToDelete?.name;
            // Phase D'.1 — réassigne les transactions affectées à "Uncategorized"
            // au lieu de les laisser pointer vers une catégorie fantôme.
            if (nameInTransactions) {
                const affectedCount = transactions.filter(t => t.category === nameInTransactions).length;
                if (affectedCount > 0) {
                    const updatedTransactions = transactions.map(t =>
                        t.category === nameInTransactions ? { ...t, category: 'Uncategorized' } : t
                    );
                    setAppState({ transactions: updatedTransactions });
                    showToast(`Catégorie supprimée. ${affectedCount} transaction(s) déplacée(s) vers "Uncategorized".`, 'info');
                }
            }
            setConfirmDeleteId(null);
        }
    };

    // Phase D'.1 — compte les transactions affectées par la suppression
    // (utilisé dans le message de confirmation).
    const deleteAffectedCount = useMemo(() => {
        if (!confirmDeleteId) return 0;
        const itemToDelete = budgetItems.find(i => i.id === confirmDeleteId);
        if (!itemToDelete?.name) return 0;
        return transactions.filter(t => t.category === itemToDelete.name).length;
    }, [confirmDeleteId, budgetItems, transactions]);

    const isPrivacyMode = useFinanceStore(s => s.isPrivacyMode);
    const maskedAttr = (v: number) => (isPrivacyMode ? MASKED_AMOUNT_LABEL : formatCAD(v));
    const navigateWithFocus = useFinanceStore(s => s.navigateWithFocus);

    const isPersonFiltered = personFilter !== null && !coupleAnalysis.isSolo;
    const activePersonType = personFilter === 0 ? 'Perso 1' : 'Perso 2';
    const personRatio = personFilter === 0 ? coupleAnalysis.splitRatio1 : (1 - coupleAnalysis.splitRatio1);
    const activePersonName = personFilter === 0
        ? (coupleAnalysis.user1?.name || 'P1')
        : (coupleAnalysis.user2?.name || 'P2');

    const scaleForItem = (item: BudgetCategory): number => {
        if (!isPersonFiltered) return 1;
        if (item.type === 'Commun') return personRatio;
        return item.type === activePersonType ? 1 : 0;
    };

    const getDisplayTargetForView = (item: BudgetCategory): number =>
        getDisplayTarget(item) * scaleForItem(item);

    const spendingDisplayTargetForView = (item: BudgetCategory): number => {
        if (isSavingsNature(item.nature)) return getDisplayTargetForView(item);
        const pace = currentPaceByItem[item.name];
        const monthlyBase = typeof pace === 'number' && Number.isFinite(pace) && pace > 0
            ? pace
            : getBaseMonthlyTarget(item);
        return monthlyBase * getMultiplier() * scaleForItem(item);
    };

    const activeDisplayTargetForView = (item: BudgetCategory): number =>
        budgetMode === 'spending' ? spendingDisplayTargetForView(item) : getDisplayTargetForView(item);

    const secondaryTargetMap = useMemo(() => {
        const map: Record<string, number> = {};
        for (const item of budgetItems) {
            map[item.name] = budgetMode === 'spending'
                ? getDisplayTargetForView(item)
                : spendingDisplayTargetForView(item);
        }
        return map;
    // scaleForItem/getDisplayTarget/getMultiplier dépendent des dépendances listées.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [budgetItems, budgetMode, currentPaceByItem, timeView, customStart, customEnd, isPersonFiltered, personRatio, activePersonType]);

    const effectiveBudgetItemsForChart = useMemo(() => {
        if (budgetMode === 'planned') return budgetItems;
        return budgetItems.map((item) => {
            if (isSavingsNature(item.nature)) return item;
            const pace = currentPaceByItem[item.name];
            if (typeof pace !== 'number' || !Number.isFinite(pace) || pace <= 0) return item;
            return { ...item, target: pace, frequency: 'Monthly' as const };
        });
    }, [budgetItems, budgetMode, currentPaceByItem]);

    const actualsMapForView = useMemo(() => {
        if (!isPersonFiltered) return actualsMap;
        const scaled: Record<string, number> = {};
        for (const item of budgetItems) {
            const raw = actualsMap[item.name] || 0;
            scaled[item.name] = item.type === 'Commun' ? raw * personRatio : item.type === activePersonType ? raw : 0;
        }
        return scaled;
    }, [isPersonFiltered, actualsMap, budgetItems, personRatio, activePersonType]);

    const visibleGroupedItems = useMemo(() => {
        const filterGroup = (list: BudgetCategory[]) => list.filter((item) => {
            if (isPersonFiltered && item.type !== 'Commun' && item.type !== activePersonType) return false;
            return true;
        });
        return {
            Besoin: filterGroup(groupedItems.Besoin),
            Envie: filterGroup(groupedItems.Envie),
            Epargne: filterGroup(groupedItems.Epargne),
        };
    }, [groupedItems, isPersonFiltered, activePersonType]);

    const handleSwitchItemToAuto = (itemId: string, avgMonthly: number) => {
        const next = budgetItems.map((b) =>
            b.id === itemId
                ? { ...b, target: Math.max(0, Math.round(avgMonthly)), frequency: 'Monthly' as const, autoTarget: true }
                : b,
        );
        setBudgetItems(next);
        showToast('Poste passé en suivi automatique selon ta moyenne réelle.', 'success');
    };

    const handleApplyAdaptiveTarget = (itemId: string, monthlyAmount: number) => {
        const next = budgetItems.map((b) =>
            b.id === itemId
                ? { ...b, target: Math.max(0, Math.round(monthlyAmount)), frequency: 'Monthly' as const, autoTarget: false }
                : b,
        );
        setBudgetItems(next);
        showToast('Montant copié dans « Mon budget prévu ».', 'success');
    };

    const handleRealignDrifted = () => {
        if (driftedItems.length === 0) return;
        const next = realignItemsToRealAverage(budgetItems, driftedItems);
        setBudgetItems(next);
        /* NOMBRE-NON-MONETAIRE : nombre de postes réalignés */
        showToast(`${driftedItems.length} poste(s) adapté(s) à tes dépenses actuelles.`, 'success');
    };

    const handleCopySpendingToPlanned = () => {
        const res = applySpendingBudgetToPlanned(budgetItems, currentPaceByItem);
        if (res.updatedCount === 0) {
            showToast('Ton budget prévu correspond déjà à tes dépenses actuelles.', 'info');
            return;
        }
        setBudgetItems(res.items);
        setBudgetMode('planned');
        /* NOMBRE-NON-MONETAIRE : nombre de postes copiés dans Mon budget prévu */
        showToast(`${res.updatedCount} poste(s) copiés dans « Mon budget prévu ».`, 'success');
    };

    const handleApplyAiOptimizations = (updates: Array<{ id: string; monthlyTarget: number }>) => {
        if (updates.length === 0) return;
        const byKey = new Map(updates.map((u) => [u.id, u.monthlyTarget]));
        const next = budgetItems.map((b) => {
            const key = b.id ?? b.name;
            const proposed = byKey.get(key);
            if (proposed === undefined) return b;
            return {
                ...b,
                target: Math.max(0, Math.round(proposed)),
                frequency: 'Monthly' as const,
                autoTarget: false,
            };
        });
        setBudgetItems(next);
        setBudgetMode('planned');
        /* NOMBRE-NON-MONETAIRE : nombre de postes optimisés par l'IA */
        showToast(`${updates.length} poste(s) optimisés appliqués à « Mon budget prévu ».`, 'success');
    };

    const handleQuickAddOrphan = (categoryName: string) => {
        if (budgetItems.some(b => b.name === categoryName)) return;
        const avg = historicalMonthlyAverage(transactions, categoryName, now, false);
        const lower = categoryName.toLowerCase();
        const nature: 'Besoin' | 'Envie' | 'Epargne' =
            ['celi', 'reer', 'reee', 'celiapp', 'épargne', 'epargne', 'investissement'].some(k => lower.includes(k))
                ? 'Epargne'
                : ['logement', 'épicerie', 'epicerie', 'transport', 'santé', 'sante', 'assurances', 'frais bancaires'].some(k => lower.includes(k))
                    ? 'Besoin'
                    : 'Envie';
        const newItem: BudgetCategory = {
            id: `cat_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
            name: categoryName,
            target: avg,
            frequency: 'Monthly',
            type: 'Commun',
            nature,
            autoTarget: true,
        };
        setBudgetItems([...budgetItems, newItem]);
        showToast(`Poste « ${categoryName} » ajouté au budget.`, 'success');
    };

    const handleCleanUnusedItems = () => {
        if (itemsWithoutTransactions.length === 0) return;
        const unusedIds = new Set(itemsWithoutTransactions.map(i => i.id));
        const unusedNames = new Set(itemsWithoutTransactions.map(i => i.name));
        setBudgetItems(budgetItems.filter(b => !(b.id ? unusedIds.has(b.id) : unusedNames.has(b.name))));
        /* NOMBRE-NON-MONETAIRE : nombre de postes inutilisés retirés */
        showToast(`${itemsWithoutTransactions.length} poste(s) sans transaction retiré(s).`, 'success');
    };

    const handleReclassifyDepositGroup = (
        payeeKey: string,
        payeeLabel: string,
        targetCategory: 'Salaire' | 'Remboursement' | 'Revenus divers',
    ) => {
        const existingRules = useFinanceStore.getState().categorizationRules ?? [];
        const res = reclassifyDepositsAsIncome(
            transactions,
            existingRules,
            payeeKey,
            payeeLabel,
            targetCategory,
        );
        if (res.updatedCount === 0) return;
        setAppState({
            transactions: res.transactions,
            categorizationRules: res.categorizationRules,
        });
        /* NOMBRE-NON-MONETAIRE : nombre de transactions classées en revenu */
        showToast(
            `${res.updatedCount} transaction(s) classée(s) en « ${targetCategory} »${res.ruleAdded ? ' et règle mémorisée.' : '.'}`,
            'success',
        );
    };

    const handleReclassifyExpenseGroup = (
        groupKey: string,
        payeeLabel: string,
        targetCategory: string,
    ) => {
        const existingRules = useFinanceStore.getState().categorizationRules ?? [];
        const res = reclassifyExpensesAsCategory(
            transactions,
            existingRules,
            groupKey,
            payeeLabel,
            targetCategory,
        );
        if (res.updatedCount === 0) return;
        setAppState({
            transactions: res.transactions,
            categorizationRules: res.categorizationRules,
        });
        /* NOMBRE-NON-MONETAIRE : nombre de dépenses classées */
        showToast(
            `${res.updatedCount} dépense(s) classée(s) en « ${targetCategory} »${res.ruleAdded ? ' et règle mémorisée.' : '.'}`,
            'success',
        );
    };

    // [S5-REFONTE-BUDGET] Contrôles de période/personne : dans l'en-tête de page quand l'espace Budget
    // les porte (`pilotage` fourni), sinon ici (Budget rendu seul).
    const nomsCouple: [string, string] | null = coupleAnalysis.user2
        ? [coupleAnalysis.user1?.name || 'P1', coupleAnalysis.user2?.name || 'P2']
        : null;

    return (
        <div className="space-y-3 sm:space-y-5 stagger-in pb-10">
            <ConfirmModal
                isOpen={!!confirmDeleteId}
                onConfirm={doConfirmDelete}
                onCancel={() => setConfirmDeleteId(null)}
                title="Supprimer la catégorie"
                message={
                    deleteAffectedCount > 0
                        ? `Supprimer définitivement ? ${deleteAffectedCount} transaction(s) seront déplacées vers "Uncategorized".`
                        : "Supprimer cette catégorie de budget définitivement ?"
                }
                confirmLabel="Supprimer"
            />
            <BudgetOptimizeModal
                isOpen={showOptimizeModal}
                onClose={() => setShowOptimizeModal(false)}
                apiKey={effectiveApiKey}
                monthlyNetIncome={
                    fiscalBreakdown.netDisplay > 0
                        ? Math.round(fiscalBreakdown.netDisplay / Math.max(0.01, getMultiplier()))
                        : (realMonthlyIncome > 0 ? Math.round(realMonthlyIncome) : null)
                }
                budgetItems={budgetItems}
                spendingPaceByName={currentPaceByItem}
                currentSpentByName={actualsMap}
                onApplyProposals={handleApplyAiOptimizations}
            />
            {/* [PH2-c-2] — signal inter-onglets : dernier recalcul de projection échoué. */}
            <ProjectionStaleBanner />
            {!pilotage && (
                <div className="gf-terminal-card px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 bg-surface border border-bordure">
                    <div className="flex flex-wrap items-center gap-2">
                        <ChoixPeriode p={p} />
                        <NavigateurPeriode p={p} />
                        {nomsCouple && <ChoixPersonne p={p} noms={nomsCouple} />}
                    </div>
                </div>
            )}

            {/* [UX-STATEMENT-REMINDER] rappel proactif « relevé du mois manquant » (le filet d'import
                mensuel qui a manqué quand la fuite persona est restée invisible des semaines). */}
            <StatementReminder />

            {/* Distinction explicite : « Mon budget prévu » (cibles modifiables / IA) vs « Budget selon dépenses » (adaptatif) */}
            <div className="gf-terminal-card px-3.5 py-2.5 sm:px-4 flex flex-wrap items-center justify-between gap-2.5 bg-surface border border-bordure">
                <div className="flex flex-wrap items-center gap-2.5 min-w-0">
                    <Pill
                        aria-label="Mode de budget"
                        value={budgetMode}
                        onChange={(v) => setBudgetMode(v as 'planned' | 'spending')}
                        options={[
                            { value: 'planned', label: 'Mon budget prévu' },
                            { value: 'spending', label: 'Selon mes dépenses' },
                        ]}
                    />
                    <span className="text-tiny sm:text-meta text-ink-300">
                        {budgetMode === 'planned'
                            ? 'Tes cibles personnelles, ajustables ou optimisées par IA.'
                            : 'Cibles adaptées au rythme réel de tes dépenses et charges fixes.'}
                    </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {budgetMode === 'planned' ? (
                        <>
                            <button
                                type="button"
                                onClick={() => setShowOptimizeModal(true)}
                                className="touch-target min-h-11 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-accent hover:bg-accent-fonce text-sur-accent text-meta font-semibold gf-btn-spring focus-ring cursor-pointer"
                            >
                                <Icon name="sparkles" size={15} aria-hidden="true" />
                                Optimiser avec l&apos;IA
                            </button>
                            {driftedItems.length > 0 && (
                                <button
                                    type="button"
                                    onClick={handleRealignDrifted}
                                    className="touch-target min-h-11 inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-bordure-champ bg-surface-douce hover:bg-fond text-ink-100 text-meta font-semibold gf-btn-spring focus-ring cursor-pointer"
                                >
                                    {/* NOMBRE-NON-MONETAIRE : nombre de postes à aligner */}
                                    Adapter aux dépenses ({driftedItems.length})
                                </button>
                            )}
                        </>
                    ) : (
                        <button
                            type="button"
                            onClick={handleCopySpendingToPlanned}
                            className="touch-target min-h-11 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-bordure-champ bg-surface-douce hover:bg-fond text-ink-50 text-meta font-semibold gf-btn-spring focus-ring cursor-pointer"
                        >
                            Copier dans mon budget prévu
                        </button>
                    )}
                </div>
            </div>

            {/* [BUDGET-PAST-AVG] Tuiles dédupliquées (« Budget » et « Dépenses » affichaient les MÊMES
                chiffres — demande Marc). Le « prévu » des dépenses = MOYENNE DE TOUT LE PASSÉ (mois
                pleins), pas la somme des cibles : c'est le budget du mois en cours.
                [S5-REFONTE-BUDGET] Tuiles des maquettes : écart en %, réel, barre, prévu et objectif. */}
            <div className={`grid grid-cols-2 gap-2.5 lg:gap-3.5 gf-spring-grid ${timeView === 'MONTH' && periodOffset === 0 ? 'xl:grid-cols-4' : 'xl:grid-cols-3'}`}>
                <DualKPIStat
                    label="Revenus"
                    prevu={pastAverages.incomeAvg * getMultiplier()}
                    reel={totalActualIncomeDisplay}
                    // [BUDGET-REEL-PREVISIONNEL-OBJECTIF] Objectif Revenus = salaire NET déclaré au
                    // profil (fiscalBreakdown.netDisplay, même source que la carte fiscale).
                    objectif={incomeObjectifDisplay}
                    titrePrevu="Moyenne des revenus des mois complets passés"
                    // [BUDGET-INCOME-REAL] Ventilation demandée par Marc : salaire (paie) vs revenus divers,
                    // depuis les vraies transactions de la période, ou explication/repli honnête si 0 $.
                    note={incomeNote}
                    barre="succes"
                />
                <DualKPIStat
                    label="Dépenses"
                    prevu={prevuDepensesDisplay}
                    reel={totalSpentDisplay}
                    // [BUDGET-REEL-PREVISIONNEL-OBJECTIF] Objectif = somme des cibles de dépense par
                    // catégorie, hors ÉPARGNE et hors simulateur d'inflation (cf. sa définition).
                    objectif={totalSpendObjectifDisplay}
                    /* NOMBRE-NON-MONETAIRE : nombre de mois d'historique moyennés, aucun montant ni ratio financier */
                    titrePrevu={`Budget = moyenne des ${pastAverages.fullMonths} mois complets passés, hors impôts`}
                    // [BUDGET-IMPOTS-HORS-COMPARAISON] (décision Marc 2026-09-05, 3a) : les impôts sortent
                    // du réel ET la tuile le dit, montant à l'appui, dès qu'il y en a.
                    note={
                        horsComparaisonDisplay > 0
                            ? <>hors impôts (exclus : <PrivateAmount>{formatCAD(horsComparaisonDisplay)}</PrivateAmount>)</>
                            : undefined
                    }
                    invertGoodBad
                />
                {/* Vue MOIS + mois EN COURS seulement : hors MONTH ou sur un mois passé,
                    projectedTotalDisplay === totalSpentDisplay → la tuile dupliquerait « Dépenses »
                    (finding panel) et une « projection » sur un mois clos n'a aucun sens. */}
                {isCurrentMonth && (
                    <DualKPIStat
                        label="Fin de mois (projection)"
                        shortLabel="Fin de mois"
                        prevu={prevuDepensesDisplay}
                        reel={projectedTotalDisplay}
                        objectif={totalSpendObjectifDisplay}
                        titrePrevu="Projection réaliste : charges fixes restantes + rythme des dépenses variables"
                        note={
                            monthlyForecast.fixedRemaining >= 20
                                ? <>Fixes rest. <PrivateAmount>{formatCAD(monthlyForecast.fixedRemaining)}</PrivateAmount></>
                                : undefined
                        }
                        invertGoodBad
                    />
                )}
                <DualKPIStat
                    label="Restant"
                    prevu={(pastAverages.incomeAvg - prevuDepensesMensuel) * getMultiplier()}
                    reel={totalActualIncomeDisplay - totalSpentDisplay}
                    // [BUDGET-REEL-PREVISIONNEL-OBJECTIF] Objectif Restant = objectif Revenus −
                    // objectif Dépenses. Objectif Revenus absent ⇒ pas d'objectif de reste.
                    objectif={incomeObjectifDisplay === undefined ? undefined : incomeObjectifDisplay - totalSpendObjectifDisplay}
                    titrePrevu="Revenus − dépenses (réels, hors impôts)"
                    barre="neutre"
                />
            </div>

            {isCurrentMonth && (transactions.length > 0 || budgetItems.length > 0) && (
                <BudgetForecastCard forecast={monthlyForecast} isPrivacyMode={isPrivacyMode} />
            )}

            {/* Graphique Recharts Dépenses mensuelles vs Budget cible (santé budgétaire) */}
            <MonthlySpendingVsBudgetChart
                transactions={transactions}
                budgetItems={effectiveBudgetItemsForChart}
                isPrivacyMode={isPrivacyMode}
                referenceLabel={budgetMode === 'spending' ? 'Budget selon dépenses' : 'Mon budget prévu'}
                compact
            />

            {isPersonFiltered && (
                <div
                    aria-label="Actions rapides du budget"
                    className="flex flex-wrap items-center justify-end gap-2"
                >
                    <button
                        type="button"
                        onClick={() => setPersonFilter(null)}
                        className="touch-target min-h-11 px-3 py-1.5 rounded-xl border border-bordure-champ bg-surface-douce text-tiny font-medium text-ink-100 hover:bg-fond focus-ring"
                    >
                        Vue : {activePersonName} · Voir le couple
                    </button>
                </div>
            )}

            {/* ALERTS BANNER */}
            {timeView === 'MONTH' && alerts.length > 0 && (
                <div className="gf-terminal-card bg-erreur-fond border border-danger-500/20 rounded-xl p-3.5 flex items-start gap-3 animate-fade-in">
                    <Icon name="alert" size={18} className="text-warning-400 shrink-0 mt-0.5" />
                    <div className="min-w-0 flex-1">
                        <h4 className="text-body font-bold text-danger-400">Attention : Dépassements détectés</h4>
                        <p className="text-meta text-ink-300 mt-1">
                            {alerts.slice(0, 3).map((a, i) => (
                                <React.Fragment key={a.poste}>
                                    {i > 0 && ', '}
                                    {a.poste} (<PrivateAmount>{formatCAD(a.depassement)}</PrivateAmount> dépassé)
                                </React.Fragment>
                            ))} {alerts.length > 3 && `et ${alerts.length - 3} autres.`}
                        </p>
                    </div>
                </div>
            )}

            <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_340px] gap-4 sm:gap-5 items-start">
                <div className="flex flex-col gap-4 sm:gap-5 min-w-0">
                    {(['Besoin', 'Envie', 'Epargne'] as const).map(nature => (
                        <BudgetGroupTable
                            key={nature}
                            nature={nature}
                            items={visibleGroupedItems[nature]}
                            allItems={budgetItems}
                            actualsMap={actualsMapForView}
                            trendMap={trendMap}
                            monthlyDataMap={monthlyDataMap}
                            totalBudgetDisplay={totalBudgetDisplay}
                            monthProgress={monthProgress}
                            expandedId={expandedId}
                            onExpandToggle={setExpandedId}
                            getDisplayTarget={activeDisplayTargetForView}
                            isSolo={coupleAnalysis.isSolo}
                            splitRatio1={coupleAnalysis.splitRatio1}
                            userNames={[config.users[0].name, config.users[1]?.name ?? '']}
                            timeView={timeView}
                            onUpdateItem={handleUpdateItem}
                            onDeleteItem={handleDeleteItem}
                            onAddItem={handleAddItem}
                            avgMonthlyMap={currentPaceByItem}
                            onSwitchToAuto={handleSwitchItemToAuto}
                            budgetMode={budgetMode}
                            secondaryTargetMap={secondaryTargetMap}
                            onApplyAdaptiveTarget={handleApplyAdaptiveTarget}
                            // [REFONTE-NAV-L5] Cross-link poste → Transactions filtrées sur la catégorie.
                            onViewTransactions={(name) => navigateWithFocus(TabEnum.TRANSACTIONS, `category:${name}`)}
                        />
                    ))}
                </div>

                <div className="flex flex-col gap-5 min-w-0">
                    {/* Score de santé financière unifié dans l'onglet principal Budget */}
                    <div data-focus-section="sante" className="gf-cv-section">
                        <HealthIndicator compact />
                    </div>
                    {/* Phase D'.3 — Détail fiscal (fed + QC + RRQ + AE + RQAP) aligné en priorité
                        sur la paie réelle détectée dans les transactions, avec repli sur le Profil. */}
                    <section aria-labelledby="sante-budget-titre" className="gf-terminal-card gf-scroll-reveal rounded-2xl bg-surface border border-bordure p-4 lg:p-5 flex flex-col gap-3">
                        <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                                <h2 id="sante-budget-titre" className="text-[16px] font-semibold text-ink-50">
                                    {coupleAnalysis.isSolo ? 'Revenus et impôts' : 'Revenus et impôts du couple'}
                                </h2>
                                {fiscalBreakdown.grossDisplay > 0 && (
                                    <p className="text-tiny text-ink-400 mt-0.5">
                                        {fiscalBreakdown.source === 'real'
                                            ? (coupleAnalysis.isSolo ? 'Estimation fiscale sur ta paie réelle' : 'Estimation fiscale sur vos paies réelles')
                                            : 'Basé sur le salaire déclaré au Profil'}
                                    </p>
                                )}
                            </div>
                            <span className="px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold gf-delta-down shrink-0">
                                −<PrivateAmount>{`${formatNumber(fiscalBreakdown.averageRate, { decimals: 1 })} %`}</PrivateAmount>
                            </span>
                        </div>
                        {!isPrivacyMode && fiscalBreakdown.grossDisplay > 0 && (
                            <div className="h-3 w-full rounded-full bg-surface-douce overflow-hidden flex gap-0.5 p-0.5 gf-bar-grow" aria-hidden="true">
                                <div
                                    className="h-full rounded-l-full bg-succes-texte transition-[width]"
                                    // MONTANT-MASQUE-AILLEURS : bloc entier sous !isPrivacyMode
                                    style={{ width: `${Math.max(0, Math.min(100, (fiscalBreakdown.netDisplay / fiscalBreakdown.grossDisplay) * 100))}%` }}
                                    title="Revenu net disponible"
                                />
                                <div
                                    className="h-full bg-erreur-texte transition-[width]"
                                    // MONTANT-MASQUE-AILLEURS : bloc entier sous !isPrivacyMode
                                    style={{ width: `${Math.max(0, Math.min(100, ((fiscalBreakdown.fedTaxDisplay + fiscalBreakdown.qcTaxDisplay) / fiscalBreakdown.grossDisplay) * 100))}%` }}
                                    title="Impôts fédéral + Québec"
                                />
                                <div
                                    className="h-full rounded-r-full bg-alerte-texte transition-[width]"
                                    // MONTANT-MASQUE-AILLEURS : bloc entier sous !isPrivacyMode
                                    style={{ width: `${Math.max(0, Math.min(100, ((fiscalBreakdown.rrqDisplay + fiscalBreakdown.aeRqapDisplay) / fiscalBreakdown.grossDisplay) * 100))}%` }}
                                    title="RRQ + AE + RQAP"
                                />
                            </div>
                        )}
                        {fiscalBreakdown.grossDisplay === 0 && declaredNetDisplay > 0 ? (
                            <div className="flex flex-col gap-2.5">
                                <dl className="gf-quote-strip grid grid-cols-1 text-tiny">
                                    <div className="gf-quote-cell flex-row justify-between items-center bg-surface-douce px-3 py-2 font-semibold">
                                        <dt className="text-ink-200 font-medium">Revenu net déclaré</dt>
                                        <dd><PrivateAmount className="font-mono text-body font-bold text-succes-texte">{formatCAD(declaredNetDisplay)}</PrivateAmount></dd>
                                    </div>
                                </dl>
                                <div className="flex flex-wrap items-center justify-between gap-2 text-meta text-ink-400">
                                    <span>Salaire brut manquant pour ventiler les impôts.</span>
                                    <button
                                        type="button"
                                        onClick={() => navigateWithFocus(TabEnum.PROFILE, 'profile-user0-grossSalary')}
                                        className="touch-target min-h-11 px-3 py-1.5 rounded-xl border border-bordure-champ bg-surface-douce hover:bg-fond text-tiny font-semibold text-ink-100 focus-ring shrink-0"
                                    >
                                        Compléter le brut au Profil
                                    </button>
                                </div>
                            </div>
                        ) : (
                            <dl className="gf-quote-strip grid grid-cols-2 text-tiny">
                                <div className="gf-quote-cell col-span-2 flex-row justify-between items-center bg-surface-douce px-3 py-2">
                                    <dt className="text-ink-200 font-medium">
                                        {fiscalBreakdown.source === 'real' ? 'Salaire brut estimé' : 'Revenus bruts'}
                                        {fiscalBreakdown.source === 'profile' && (
                                            <span className="sr-only"> (salaire{coupleAnalysis.isSolo ? '' : 's'} déclaré{coupleAnalysis.isSolo ? '' : 's'})</span>
                                        )}
                                    </dt>
                                    <dd><PrivateAmount className="font-mono text-body font-bold text-ink-50">{formatCAD(fiscalBreakdown.grossDisplay)}</PrivateAmount></dd>
                                </div>
                                <div className="gf-quote-cell bg-surface-douce px-2.5 py-1.5"><dt className="text-ink-400">Impôt fédéral</dt><dd><PrivateAmount className="font-mono font-semibold text-ink-200">{`−${formatCAD(fiscalBreakdown.fedTaxDisplay)}`}</PrivateAmount></dd></div>
                                <div className="gf-quote-cell bg-surface-douce px-2.5 py-1.5"><dt className="text-ink-400">Impôt Québec</dt><dd><PrivateAmount className="font-mono font-semibold text-ink-200">{`−${formatCAD(fiscalBreakdown.qcTaxDisplay)}`}</PrivateAmount></dd></div>
                                <div className="gf-quote-cell bg-surface-douce px-2.5 py-1.5"><dt className="text-ink-400">RRQ</dt><dd><PrivateAmount className="font-mono font-semibold text-ink-200">{`−${formatCAD(fiscalBreakdown.rrqDisplay)}`}</PrivateAmount></dd></div>
                                <div className="gf-quote-cell bg-surface-douce px-2.5 py-1.5"><dt className="text-ink-400">AE + RQAP</dt><dd><PrivateAmount className="font-mono font-semibold text-ink-200">{`−${formatCAD(fiscalBreakdown.aeRqapDisplay)}`}</PrivateAmount></dd></div>
                                <div className="gf-quote-cell col-span-2 flex-row justify-between items-center bg-fond px-3 py-2 font-semibold">
                                    <dt className="text-ink-50">{fiscalBreakdown.source === 'real' ? 'Salaire net réel' : 'Revenu net disponible'}</dt>
                                    <dd><PrivateAmount className="font-mono text-body font-bold text-succes-texte">{formatCAD(fiscalBreakdown.netDisplay)}</PrivateAmount></dd>
                                </div>
                            </dl>
                        )}
                        <p className="sr-only">Déductions : <PrivateAmount>{`${formatNumber(fiscalBreakdown.averageRate, { decimals: 1 })} %`}</PrivateAmount> en moyenne (<PrivateAmount>{`−${formatCAD(fiscalBreakdown.totalTaxDisplay)}`}</PrivateAmount>)</p>
                    </section>

                    {/* Capacité d'épargne : vue épurée en solo (revenu réel vs dépenses prévues + taux),
                        et ventilation détaillée par conjoint en mode couple. */}
                    <section aria-labelledby="epargne-possible-titre" className="gf-terminal-card gf-scroll-reveal rounded-2xl bg-surface border border-bordure p-4 lg:p-5 flex flex-col gap-3">
                        <div className="flex items-center justify-between gap-2">
                            <h2 id="epargne-possible-titre" className="text-[16px] font-semibold text-ink-50">Épargne possible</h2>
                            <span className={`px-2.5 py-0.5 rounded-full font-mono text-[15px] font-bold ${coupleAnalysis.totalSavings >= 0 ? 'gf-delta-up text-succes-texte' : 'gf-delta-down text-erreur-texte'}`}>
                                <PrivateAmount>{formatSigned(coupleAnalysis.totalSavings, { withCurrency: true })}</PrivateAmount>
                            </span>
                        </div>
                        {coupleAnalysis.isSolo ? (
                            <>
                                <dl className="grid grid-cols-2 gap-2 text-tiny">
                                    <div className="gf-quote-cell rounded-xl border border-bordure bg-surface-douce px-3 py-2">
                                        <dt className="text-ink-400">{coupleAnalysis.usingRealIncome ? 'Revenu réel' : 'Revenu déclaré'}</dt>
                                        <dd><PrivateAmount className="font-mono text-body font-bold text-ink-50">{formatCAD(coupleAnalysis.totalIncome)}</PrivateAmount></dd>
                                    </div>
                                    <div className="gf-quote-cell rounded-xl border border-bordure bg-surface-douce px-3 py-2">
                                        <dt className="text-ink-400">Dépenses prévues</dt>
                                        <dd><PrivateAmount className="font-mono text-body font-bold text-ink-50">{formatCAD(coupleAnalysis.totalPlannedExpenses)}</PrivateAmount></dd>
                                    </div>
                                </dl>
                                {coupleAnalysis.savingsRatePct !== null && (
                                    <div className="flex items-center justify-between text-meta text-ink-300 px-0.5">
                                        <span>Taux d&apos;épargne prévu</span>
                                        <PrivateAmount className={`font-mono font-semibold ${coupleAnalysis.totalSavings >= 0 ? 'text-succes-texte' : 'text-erreur-texte'}`}>
                                            {`${coupleAnalysis.savingsRatePct} %`}
                                        </PrivateAmount>
                                    </div>
                                )}
                            </>
                        ) : (
                            <>
                                {!isPrivacyMode && coupleAnalysis.totalSavings > 0 && (
                                    <div className="h-2.5 w-full rounded-full bg-surface-douce overflow-hidden flex gap-0.5 p-0.5 gf-bar-grow" aria-hidden="true">
                                        <div
                                            className="h-full rounded-l-full bg-succes-texte"
                                            // MONTANT-MASQUE-AILLEURS : bloc entier sous !isPrivacyMode
                                            style={{ width: `${Math.max(0, Math.min(100, (Math.max(0, coupleAnalysis.user1Savings) / Math.max(1, Math.max(0, coupleAnalysis.user1Savings) + Math.max(0, coupleAnalysis.user2Savings))) * 100))}%` }}
                                        />
                                        <div
                                            className="h-full rounded-r-full bg-repere"
                                            style={{ flex: 1 }}
                                        />
                                    </div>
                                )}
                                <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-tiny">
                                    <li className="gf-quote-cell rounded-xl border border-bordure bg-surface-douce px-2.5 py-2">
                                        <span className="text-ink-300 break-words">{coupleAnalysis.user1.name}</span>
                                        <PrivateAmount className={`font-mono text-body font-bold ${coupleAnalysis.user1Savings >= 0 ? 'text-succes-texte' : 'text-erreur-texte'}`}>{formatCAD(coupleAnalysis.user1Savings)}</PrivateAmount>
                                    </li>
                                    {coupleAnalysis.user2 && (
                                        <li className="gf-quote-cell rounded-xl border border-bordure bg-surface-douce px-2.5 py-2">
                                            <span className="text-ink-300 break-words">{coupleAnalysis.user2.name}</span>
                                            <PrivateAmount className={`font-mono text-body font-bold ${coupleAnalysis.user2Savings >= 0 ? 'text-succes-texte' : 'text-erreur-texte'}`}>{formatCAD(coupleAnalysis.user2Savings)}</PrivateAmount>
                                        </li>
                                    )}
                                </ul>
                                <div className="sr-only">
                                    <span>Potentiel combiné (net)</span>
                                    <PrivateAmount>{formatSigned(coupleAnalysis.totalSavings, { withCurrency: true })}</PrivateAmount>
                                </div>
                                <CollapsibleSection title="Détail par personne" variant="lien" headingLevel={3}>
                                    <div className="flex flex-col gap-4">
                                        {(() => {
                                            const effortLabel = coupleAnalysis.usingRealIncome ? 'du revenu réel' : EFFORT_BASE_LABEL;
                                            const effortTitle = coupleAnalysis.usingRealIncome
                                                ? 'Part du revenu réel mensuel qui part en dépenses, commun + perso.'
                                                : EFFORT_BASE_TITLE;
                                            const u1CommonPct = coupleAnalysis.user1Income > 0 ? Math.min(100, (coupleAnalysis.user1ShareCommon / coupleAnalysis.user1Income) * 100) : 0;
                                            const u1PersoPct = coupleAnalysis.user1Income > 0 ? Math.min(100 - u1CommonPct, (coupleAnalysis.user1Personal / coupleAnalysis.user1Income) * 100) : 0;
                                            const u2CommonPct = coupleAnalysis.user2Income > 0 ? Math.min(100, (coupleAnalysis.user2ShareCommon / coupleAnalysis.user2Income) * 100) : 0;
                                            const u2PersoPct = coupleAnalysis.user2Income > 0 ? Math.min(100 - u2CommonPct, (coupleAnalysis.user2Personal / coupleAnalysis.user2Income) * 100) : 0;
                                            return (
                                                <>
                                                    <div className="space-y-2">
                                                        <div className="flex justify-between items-center">
                                                            <span className="text-body font-bold text-ink-50">{coupleAnalysis.user1.name}</span>
                                                            <div className="flex items-center gap-2">
                                                                {coupleAnalysis.splitMode === 'prorata' && (
                                                                    <span className="text-tiny text-ink-400"><PrivateAmount>{(coupleAnalysis.splitRatio1 * 100).toFixed(0)}%</PrivateAmount> (Net)</span>
                                                                )}
                                                                <span className="text-meta text-ink-300 bg-surface-douce border border-bordure px-2 py-0.5 rounded-full" title={effortTitle}>
                                                                    Effort: <PrivateAmount>{coupleAnalysis.user1Income > 0 ? ((coupleAnalysis.user1Contribution / coupleAnalysis.user1Income) * 100).toFixed(0) : 0}%</PrivateAmount> {effortLabel}
                                                                </span>
                                                            </div>
                                                        </div>

                                                        <div className="relative h-4 w-full bg-fond border border-bordure rounded-full overflow-hidden flex gf-bar-grow">
                                                            {isPrivacyMode ? <div className="h-full w-full bg-surface-douce" /> : (<>
                                                                <div className="h-full gf-alloc-celi" style={{ width: `${u1CommonPct}%` }} title={`Commun: ${maskedAttr(coupleAnalysis.user1ShareCommon)}`} />
                                                                <div className="h-full gf-alloc-cash" style={{ width: `${u1PersoPct}%` }} title={`Perso: ${maskedAttr(coupleAnalysis.user1Personal)}`} />
                                                                <div className="h-full gf-alloc-reer" style={{ flex: 1 }} title={`Épargne: ${maskedAttr(coupleAnalysis.user1Savings)}`} />
                                                            </>)}
                                                        </div>

                                                        <div className="flex justify-between text-tiny text-ink-300 px-1">
                                                            <div className="flex flex-col">
                                                                <span>Sorties: <PrivateAmount className="text-texte font-bold">{formatCAD(coupleAnalysis.user1Contribution)}</PrivateAmount></span>
                                                                <span className="text-ink-400" title="Dépenses réelles attribuées à ce conjoint (postes Perso, override possible)">Perso réel: <PrivateAmount className="text-texte font-semibold">{formatCAD(coupleAnalysis.user1Actual)}</PrivateAmount></span>
                                                            </div>
                                                            <div className="flex flex-col items-end">
                                                                <span>Épargne: <PrivateAmount className={`${coupleAnalysis.user1Savings >= 0 ? 'text-succes-texte' : 'text-erreur-texte'} font-bold`}>{formatCAD(coupleAnalysis.user1Savings)}</PrivateAmount></span>
                                                            </div>
                                                        </div>
                                                    </div>

                                                    {coupleAnalysis.user2 && (
                                                        <div className="space-y-2 pt-2 border-t border-bordure">
                                                            <div className="flex justify-between items-center">
                                                                <span className="text-body font-bold text-repere">{coupleAnalysis.user2.name}</span>
                                                                <div className="flex items-center gap-2">
                                                                    {coupleAnalysis.splitMode === 'prorata' && (
                                                                        <span className="text-tiny text-ink-400"><PrivateAmount>{((1 - coupleAnalysis.splitRatio1) * 100).toFixed(0)}%</PrivateAmount> (Net)</span>
                                                                    )}
                                                                    <span className="text-meta text-ink-300 bg-surface-douce border border-bordure px-2 py-0.5 rounded-full" title={effortTitle}>
                                                                        Effort: <PrivateAmount>{coupleAnalysis.user2Income > 0 ? ((coupleAnalysis.user2Contribution / coupleAnalysis.user2Income) * 100).toFixed(0) : 0}%</PrivateAmount> {effortLabel}
                                                                    </span>
                                                                </div>
                                                            </div>

                                                            <div className="relative h-4 w-full bg-fond border border-bordure rounded-full overflow-hidden flex gf-bar-grow">
                                                                {isPrivacyMode ? <div className="h-full w-full bg-surface-douce" /> : (<>
                                                                    <div className="h-full gf-alloc-nonreg" style={{ width: `${u2CommonPct}%` }} title={`Commun: ${maskedAttr(coupleAnalysis.user2ShareCommon)}`} />
                                                                    <div className="h-full gf-alloc-immo" style={{ width: `${u2PersoPct}%` }} title={`Perso: ${maskedAttr(coupleAnalysis.user2Personal)}`} />
                                                                    <div className="h-full gf-alloc-reer" style={{ flex: 1 }} title={`Épargne: ${maskedAttr(coupleAnalysis.user2Savings)}`} />
                                                                </>)}
                                                            </div>

                                                            <div className="flex justify-between text-tiny text-ink-300 px-1">
                                                                <div className="flex flex-col">
                                                                    <span>Sorties: <PrivateAmount className="text-texte font-bold">{formatCAD(coupleAnalysis.user2Contribution)}</PrivateAmount></span>
                                                                    <span className="text-ink-400" title="Dépenses réelles attribuées à ce conjoint (postes Perso, override possible)">Perso réel: <PrivateAmount className="text-texte font-semibold">{formatCAD(coupleAnalysis.user2Actual)}</PrivateAmount></span>
                                                                </div>
                                                                <div className="flex flex-col items-end">
                                                                    <span>Épargne: <PrivateAmount className={`${coupleAnalysis.user2Savings >= 0 ? 'text-succes-texte' : 'text-erreur-texte'} font-bold`}>{formatCAD(coupleAnalysis.user2Savings)}</PrivateAmount></span>
                                                                </div>
                                                            </div>
                                                        </div>
                                                    )}
                                                </>
                                            );
                                        })()}
                                    </div>
                                </CollapsibleSection>
                            </>
                        )}
                    </section>

                    {/* [PH4-A] Parité Budget ↔ Transactions : trous de rapprochement (règle unique
                        `matchTransactionToCategory`). Empty-state honnête si tout est rapproché. */}
                    {(orphanCategories.length > 0 || itemsWithoutTransactions.length > 0 || (unclassifiedDeposits.scope === 'period' && unclassifiedDeposits.groups.length > 0) || (unclassifiedExpenses.scope === 'period' && unclassifiedExpenses.groups.length > 0)) ? (
                        <section aria-labelledby="parite-titre" className="gf-terminal-card rounded-2xl border border-warning-400/35 bg-alerte-fond/40 p-4 lg:p-5 flex flex-col gap-2.5">
                            <h2 id="parite-titre" className="sr-only">Parité Budget ↔ Transactions</h2>
                            {orphanCategories.length > 0 && (
                                <div className="flex flex-col gap-2">
                                    <h3 className="text-body font-semibold text-warning-400">
                                        {orphanCategories.length} catégorie{orphanCategories.length > 1 ? 's' : ''} sans poste
                                    </h3>
                                    <ul className="flex flex-col gap-1">
                                        {orphanCategories.map((o: OrphanCategory) => {
                                            const estHorsComp = isCategoryHorsComparaison(o.category);
                                            return (
                                                <li key={o.category} className="gf-row flex items-center justify-between gap-2 text-body px-2 py-1 rounded-lg">
                                                    <PrivateText quoi="categorie" className="text-ink-100 break-words min-w-0 flex-1">{o.category}</PrivateText>
                                                    <PrivateAmount className="font-mono text-ink-100 shrink-0">{formatCAD(o.total)}</PrivateAmount>
                                                    {!estHorsComp && (
                                                        <button
                                                            type="button"
                                                            onClick={() => handleQuickAddOrphan(o.category)}
                                                            aria-label={`Ajouter ${o.category} au budget`}
                                                            className="touch-target min-h-11 px-2.5 py-1 rounded-lg border border-bordure-champ bg-surface-douce hover:bg-fond text-tiny font-semibold text-ink-100 focus-ring shrink-0"
                                                        >
                                                            + Ajouter
                                                        </button>
                                                    )}
                                                </li>
                                            );
                                        })}
                                    </ul>
                                    <p className="text-meta text-ink-400">Ajoute un poste en un clic (ou renomme la catégorie) pour suivre ces montants dans le budget.</p>
                                </div>
                            )}
                            {itemsWithoutTransactions.length > 0 && (
                                <div className={`flex flex-col gap-1.5 ${orphanCategories.length > 0 ? 'pt-2.5 border-t border-warning-400/20' : ''}`}>
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <h3 className="text-body font-semibold text-warning-400">
                                            {itemsWithoutTransactions.length} poste{itemsWithoutTransactions.length > 1 ? 's' : ''} jamais rapproché{itemsWithoutTransactions.length > 1 ? 's' : ''} à une dépense
                                        </h3>
                                        <button
                                            type="button"
                                            onClick={handleCleanUnusedItems}
                                            className="touch-target min-h-11 px-3 py-1 rounded-lg border border-bordure-champ bg-surface-douce hover:bg-fond text-tiny font-semibold text-ink-100 focus-ring shrink-0"
                                        >
                                            {/* NOMBRE-NON-MONETAIRE : nombre de postes inutilisés à retirer */}
                                            Nettoyer ({itemsWithoutTransactions.length})
                                        </button>
                                    </div>
                                    <ul className="flex flex-wrap gap-1.5">
                                        {itemsWithoutTransactions.map(i => (
                                            <li key={i.id ?? i.name} className="text-meta px-2.5 py-0.5 rounded-full bg-surface-douce border border-bordure text-ink-200">{i.name}</li>
                                        ))}
                                    </ul>
                                    <p className="text-meta text-ink-400">Aucune transaction (tout l&apos;historique) ne correspond à ce poste — nom différent des catégories de transactions, ou poste inutilisé&nbsp;? (l&apos;épargne par virement n&apos;est pas comptée ici)</p>
                                </div>
                            )}
                            {unclassifiedDeposits.scope === 'period' && unclassifiedDeposits.groups.length > 0 && (
                                <div className={`flex flex-col gap-2 ${(orphanCategories.length > 0 || itemsWithoutTransactions.length > 0) ? 'pt-2.5 border-t border-bordure' : ''}`}>
                                    <h3 className="text-body font-semibold text-alerte-texte">
                                        Entrées à préciser (déjà incluses dans tes revenus)
                                    </h3>
                                    <ul className="flex flex-col gap-2">
                                        {unclassifiedDeposits.groups.map((g) => (
                                            <li
                                                key={g.payeeKey || g.payeeLabel}
                                                className="flex flex-col gap-2 rounded-xl border border-bordure bg-surface px-3 py-2"
                                            >
                                                <div className="flex items-center justify-between gap-2 text-body">
                                                    <PrivateText quoi="marchand" className="text-ink-100 break-words min-w-0 flex-1 font-medium">
                                                        {g.payeeLabel}
                                                    </PrivateText>
                                                    <span className="font-mono text-ink-100 shrink-0">
                                                        {/* NOMBRE-NON-MONETAIRE : nombre d'occurrences d'un payeur */}
                                                        {g.count > 1 ? `(${g.count}×) · ` : ''}
                                                        <PrivateAmount>{formatCAD(g.total)}</PrivateAmount>
                                                    </span>
                                                </div>
                                                <div className="flex flex-wrap items-center gap-1.5">
                                                    <button
                                                        type="button"
                                                        onClick={() => handleReclassifyDepositGroup(g.payeeKey, g.payeeLabel, 'Salaire')}
                                                        className="touch-target min-h-11 px-2.5 py-1 rounded-lg border border-bordure-champ bg-surface-douce hover:bg-fond text-tiny font-semibold text-ink-50 focus-ring"
                                                    >
                                                        Salaire
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => handleReclassifyDepositGroup(g.payeeKey, g.payeeLabel, 'Remboursement')}
                                                        className="touch-target min-h-11 px-2.5 py-1 rounded-lg border border-bordure bg-fond hover:bg-surface-douce text-tiny font-semibold text-ink-200 focus-ring"
                                                    >
                                                        Remboursement
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => handleReclassifyDepositGroup(g.payeeKey, g.payeeLabel, 'Revenus divers')}
                                                        className="touch-target min-h-11 px-2.5 py-1 rounded-lg border border-bordure bg-fond hover:bg-surface-douce text-tiny font-semibold text-ink-200 focus-ring"
                                                    >
                                                        Revenus divers
                                                    </button>
                                                </div>
                                            </li>
                                        ))}
                                    </ul>
                                    <p className="text-meta text-ink-400">Ces entrées comptent déjà dans ton revenu réel : classe-les ici si tu veux préciser leur libellé dans la ventilation.</p>
                                </div>
                            )}
                            {unclassifiedExpenses.scope === 'period' && unclassifiedExpenses.groups.length > 0 && (
                                <div className={`flex flex-col gap-2 ${(orphanCategories.length > 0 || itemsWithoutTransactions.length > 0 || (unclassifiedDeposits.scope === 'period' && unclassifiedDeposits.groups.length > 0)) ? 'pt-2.5 border-t border-bordure' : ''}`}>
                                    <h3 className="text-body font-semibold text-alerte-texte">
                                        Dépenses à classer
                                    </h3>
                                    <ul className="flex flex-col gap-2">
                                        {unclassifiedExpenses.groups.map((g) => (
                                            <li
                                                key={g.groupKey}
                                                className="flex flex-col gap-2 rounded-xl border border-bordure bg-surface px-3 py-2"
                                            >
                                                <div className="flex items-center justify-between gap-2 text-body">
                                                    <PrivateText quoi="marchand" className="text-ink-100 break-words min-w-0 flex-1 font-medium">
                                                        {g.payeeLabel}
                                                    </PrivateText>
                                                    <span className="font-mono text-ink-100 shrink-0">
                                                        {/* NOMBRE-NON-MONETAIRE : nombre d'occurrences d'une dépense */}
                                                        {g.count > 1 ? `(${g.count}×) · ` : ''}
                                                        <PrivateAmount>{formatCAD(g.total)}</PrivateAmount>
                                                    </span>
                                                </div>
                                                <div className="flex flex-wrap items-center gap-1.5">
                                                    {(['Logement', 'Épicerie', 'Transport', 'Abonnements', 'Santé', 'Loisirs'] as const).map((catName, idx) => (
                                                        <button
                                                            key={catName}
                                                            type="button"
                                                            onClick={() => handleReclassifyExpenseGroup(g.groupKey, g.payeeLabel, catName)}
                                                            className={
                                                                idx === 0
                                                                    ? 'touch-target min-h-11 px-2.5 py-1 rounded-lg border border-bordure-champ bg-surface-douce hover:bg-fond text-tiny font-semibold text-ink-50 focus-ring'
                                                                    : 'touch-target min-h-11 px-2.5 py-1 rounded-lg border border-bordure bg-fond hover:bg-surface-douce text-tiny font-semibold text-ink-200 focus-ring'
                                                            }
                                                        >
                                                            {catName}
                                                        </button>
                                                    ))}
                                                </div>
                                            </li>
                                        ))}
                                    </ul>
                                    <p className="text-meta text-ink-400">Classe ces dépenses en 1 clic pour mettre à jour tes postes et la détection automatique.</p>
                                </div>
                            )}
                        </section>
                    ) : budgetItems.length > 0 && (
                        <div className="text-meta text-ink-400 flex items-center gap-2 px-1">
                            <span aria-hidden="true">✓</span>
                            <span>Parité complète : chaque dépense est rapprochée à un poste, et chaque poste a des dépenses.</span>
                        </div>
                    )}
                </div>
            </div>

            {/* [BUDGET-MONTHLY-LEDGER] Grand livre mensuel (12 mois) : RÉEL des revenus ET des dépenses
                par mois + solde (demande Marc). [S5-REFONTE-BUDGET] Absent des maquettes : gardé, replié. */}
            {(ledger.expenseRows.length > 0 || ledger.incomeRows.length > 0 || ledger.entreesHorsRevenuRows.length > 0) && (
                <CollapsibleSection title="Réel par mois — revenus et dépenses (12 mois)" subtitle="Le grand livre : chaque catégorie, mois par mois, et le solde" headingLevel={2}>
                    {/* Région défilante FOCUSABLE (WCAG 2.1.1 — ~14 colonnes, déborde
                        forcément) + caption programmatique (H39) — findings a11y-auditor. */}
                    <div
                        className="overflow-x-auto focus-ring rounded-lg"
                        tabIndex={0}
                        role="region"
                        aria-label="Réel mensuel par catégorie, tableau défilant horizontalement"
                    >
                        <table className="w-full text-meta">
                            <caption className="sr-only">
                                Revenus et dépenses réels par catégorie, 12 derniers mois (dernier mois en cours, partiel).
                            </caption>
                            <thead>
                                <tr className="text-tiny uppercase tracking-widest text-ink-400">
                                    <th scope="col" className="text-left font-bold py-1.5 pr-2 sticky left-0 bg-surface">Catégorie</th>
                                    {ledger.months.map((m, i) => (
                                        <th key={m} scope="col" className="text-right font-bold py-1.5 px-1.5 whitespace-nowrap">
                                            {new Date(`${m}-15`).toLocaleDateString('fr-CA', { month: 'short', year: '2-digit' })}
                                            {i === ledger.currentMonthIndex && <span className="block font-normal normal-case tracking-normal text-ink-400">(en cours)</span>}
                                        </th>
                                    ))}
                                    {/* Fenêtre 12 mois (≠ cible auto = moyenne de TOUT le passé — libellé explicite, finding panel) */}
                                    <th scope="col" className="text-right font-bold py-1.5 pl-2">Moy. 12 mois pleins</th>
                                </tr>
                            </thead>
                            <tbody>
                                {/* — REVENUS — */}
                                <tr className="border-t border-bordure">
                                    <th scope="row" colSpan={ledger.months.length + 2} className="text-left text-tiny uppercase tracking-widest text-success-400 font-bold pt-3 pb-1 sticky left-0 bg-surface">Revenus</th>
                                </tr>
                                {ledger.incomeRows.map(row => (
                                    <tr key={`in-${row.category}`} className="gf-row border-t border-bordure">
                                        <th scope="row" className="text-left font-medium text-ink-100 py-1.5 pr-2 sticky left-0 bg-surface whitespace-nowrap"><PrivateText quoi="categorie">{row.category}</PrivateText></th>
                                        {row.byMonth.map((v, i) => (
                                            <td key={ledger.months[i]} className="text-right py-1.5 px-1.5 font-mono">
                                                {v > 0
                                                    ? <PrivateAmount className="text-ink-200">{formatCAD(v)}</PrivateAmount>
                                                    : <span className="text-ink-400" aria-label="aucun revenu">—</span>}
                                            </td>
                                        ))}
                                        <td className="text-right py-1.5 pl-2 font-mono">
                                            <PrivateAmount className="text-ink-100 font-bold">{formatCAD(row.monthlyAverage)}</PrivateAmount>
                                        </td>
                                    </tr>
                                ))}
                                {ledger.incomeRows.length === 0 && (
                                    <tr><td colSpan={ledger.months.length + 2} className="text-ink-400 text-meta py-1.5">Aucun revenu dans les transactions sur 12 mois.</td></tr>
                                )}
                                {/* — ENTRÉES HORS REVENU — [BUDGET-LEDGER-POSITIFS-EXCLUS-NOMMES] (décision Marc
                                    2026-09-05, 2b) : exclues du « Total revenus » et du solde, comme du KPI
                                    Revenus — mais NOMMÉES ici, ligne par ligne, jamais perdues en silence. */}
                                {ledger.entreesHorsRevenuRows.length > 0 && (
                                    <>
                                        <tr className="border-t border-bordure">
                                            <th scope="row" colSpan={ledger.months.length + 2} className="text-left text-tiny uppercase tracking-widest text-ink-300 font-bold pt-3 pb-1 sticky left-0 bg-surface">Entrées hors revenu (exclues du total et du solde)</th>
                                        </tr>
                                        {ledger.entreesHorsRevenuRows.map(row => (
                                            <tr key={`hr-${row.category}`} className="gf-row border-t border-bordure">
                                                <th scope="row" className="text-left font-medium text-ink-200 py-1.5 pr-2 sticky left-0 bg-surface whitespace-nowrap"><PrivateText quoi="categorie">{row.category}</PrivateText></th>
                                                {row.byMonth.map((v, i) => (
                                                    <td key={ledger.months[i]} className="text-right py-1.5 px-1.5 font-mono">
                                                        {v > 0
                                                            ? <PrivateAmount className="text-ink-300">{formatCAD(v)}</PrivateAmount>
                                                            : <span className="text-ink-400" aria-label="aucune entrée">—</span>}
                                                    </td>
                                                ))}
                                                <td className="text-right py-1.5 pl-2 font-mono">
                                                    <PrivateAmount className="text-ink-200 font-bold">{formatCAD(row.monthlyAverage)}</PrivateAmount>
                                                </td>
                                            </tr>
                                        ))}
                                        <tr className="font-medium">
                                            <th scope="row" className="text-left text-ink-200 py-1 pr-2 sticky left-0 bg-surface">Total entrées hors revenu</th>
                                            {ledger.entreesHorsRevenuByMonth.map((v, i) => (
                                                <td key={ledger.months[i]} className="text-right py-1 px-1.5 font-mono">
                                                    <PrivateAmount className="text-ink-300">{formatCAD(v)}</PrivateAmount>
                                                </td>
                                            ))}
                                            <td className="py-1 pl-2" />
                                        </tr>
                                    </>
                                )}
                                {/* — DÉPENSES — */}
                                <tr className="border-t border-bordure">
                                    <th scope="row" colSpan={ledger.months.length + 2} className="text-left text-tiny uppercase tracking-widest text-warning-400 font-bold pt-3 pb-1 sticky left-0 bg-surface">Dépenses</th>
                                </tr>
                                {ledger.expenseRows.map(row => (
                                    <tr key={`out-${row.category}`} className="gf-row border-t border-bordure">
                                        <th scope="row" className="text-left font-medium text-ink-100 py-1.5 pr-2 sticky left-0 bg-surface whitespace-nowrap"><PrivateText quoi="categorie">{row.category}</PrivateText></th>
                                        {row.byMonth.map((v, i) => (
                                            <td key={ledger.months[i]} className="text-right py-1.5 px-1.5 font-mono">
                                                {v > 0
                                                    ? <PrivateAmount className="text-ink-200">{formatCAD(v)}</PrivateAmount>
                                                    : <span className="text-ink-400" aria-label="aucune dépense">—</span>}
                                            </td>
                                        ))}
                                        <td className="text-right py-1.5 pl-2 font-mono">
                                            <PrivateAmount className="text-ink-100 font-bold">{formatCAD(row.monthlyAverage)}</PrivateAmount>
                                        </td>
                                    </tr>
                                ))}
                                {/* — TOTAUX + SOLDE — */}
                                <tr className="border-t border-bordure-champ font-bold">
                                    <th scope="row" className="text-left text-ink-50 py-2 pr-2 sticky left-0 bg-surface">Total revenus</th>
                                    {ledger.totalIncomeByMonth.map((v, i) => (
                                        <td key={ledger.months[i]} className="text-right py-2 px-1.5 font-mono">
                                            <PrivateAmount className="text-success-400">{formatCAD(v)}</PrivateAmount>
                                        </td>
                                    ))}
                                    <td className="py-2 pl-2" />
                                </tr>
                                <tr className="font-bold">
                                    <th scope="row" className="text-left text-ink-50 py-1 pr-2 sticky left-0 bg-surface">Total dépenses</th>
                                    {ledger.totalExpenseByMonth.map((v, i) => (
                                        <td key={ledger.months[i]} className="text-right py-1 px-1.5 font-mono">
                                            <PrivateAmount className="text-warning-400">{formatCAD(v)}</PrivateAmount>
                                        </td>
                                    ))}
                                    <td className="py-1 pl-2" />
                                </tr>
                                <tr className="font-bold border-t border-bordure">
                                    <th scope="row" className="text-left text-ink-50 py-2 pr-2 sticky left-0 bg-surface">Solde</th>
                                    {ledger.netByMonth.map((v, i) => (
                                        <td key={ledger.months[i]} className="text-right py-2 px-1.5 font-mono">
                                            <PrivateAmount className={v >= 0 ? 'text-success-400' : 'text-danger-400'}>{formatSigned(v, { withCurrency: true })}</PrivateAmount>
                                        </td>
                                    ))}
                                    <td className="py-2 pl-2" />
                                </tr>
                            </tbody>
                        </table>
                    </div>
                    <p className="text-tiny text-ink-400 mt-2">
                        Réel par mois, hors transferts et doublons. Dernier mois en cours exclu des moyennes.
                    </p>
                </CollapsibleSection>
            )}
        </div>
    );
};
