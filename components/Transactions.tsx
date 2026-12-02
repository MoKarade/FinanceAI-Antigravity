
import React, { useState, useMemo, useEffect, useRef } from 'react';
// [PRIV-PAYEE-MODE-DISCRET] Le nom du marchand est de la donnée personnelle (décision Marc
// 2026-08-17) : masqué en mode discret comme les montants, y compris dans les ATTRIBUTS.
import { PrivateText } from './ui/PrivateText';
import { PrivateSelect } from './ui/PrivateSelect';
import { maskPayee, maskCategory, rowControlLabel } from '../utils/privacyAria';
import { logError } from '../services/errorLogger';
import { Tab, Transaction, BudgetCategory, CategorizationRule } from '../types';
import { TAB_LABELS } from '../constants';
import { showToast } from './ui/Toast';
// Phase 4 A3: bascule sur services/gemini.ts (Flash-Lite pour vitesse)
import { categorizeBatch, CATEGORIZE_MODEL_ID } from '../services/gemini';
import { modelLabelFromId } from '../services/aiChat/models';
import { RULE_CATEGORIES } from '../services/import/categoryRules';
// [TX-CATEGORIZE] La catégorie « Abonnements » ne se décide plus sur le seul libellé : chez un
// marchand de plateforme (Steam, App Store…), seul le profil de récurrence distingue un achat
// unique d'un abonnement. Modules PURS et légers.
import { buildMerchantProfiles } from '../services/transactions/merchantProfile';
import { applyTransferDetection } from '../services/transactions/applyTransferDetection';
import { buildFewShotExamples } from '../services/transactions/backgroundAiCategorize';
import { resolveToBudgetCategory } from '../services/transactions/budgetCategoryResolver';
import { isUncategorizedCategory } from '../services/import/categoryRules';
import {
    extractRulePattern,
    isTransactionNeedsReview,
    matchUserCategorizationRule,
    smartCategorizeTransactions,
} from '../services/transactions/smartCategorize';
import { EmptyState } from './ui/EmptyState';
import { PageHeader } from './ui/PageHeader';
import { Icon } from './ui/Icon';
import { ConfirmModal } from './ui/ConfirmModal';
import { ImportBankStatement } from './import/ImportBankStatement';
import { PrivateAmount } from './ui/PrivateAmount';
import { useFinanceStore } from '../store/useFinanceStore';
import { usePendingFocus } from '../utils/usePendingFocus';
import { formatCAD, formatSigned } from '../utils/format';
import { couleurCategorie } from './transactions/couleursCategories';
import { useViewportBelowLg } from '../hooks/useViewportBelowLg';
import { DuplicatesPanel } from './transactions/DuplicatesPanel';
import { TransfersPanel } from './transactions/TransfersPanel';
import { CategoryReviewPanel } from './transactions/CategoryReviewPanel';
import { markTransactionsAsDuplicate, unmarkTransactionsAsDuplicate } from '../services/transactions/duplicateDetection';
import { isCoupleMode } from '../services/couple/netWorthByOwner';
import { runManualFintableSync } from '../services/fintable/autoSync';
import { phraseErreurFintable } from '../services/fintable/phraseErreurFintable';
import {
    billDismissKey,
    classifyRecurringKind,
    findMatchingRecurringForTransaction,
    recurringBillKey,
} from '../services/recurringBills';
import { isGenericBankingChannelKey, merchantKey } from '../services/transactions/merchantProfile';
import {
    computeYearlyCost,
    dismissSubscription,
    restoreSubscription,
    subscriptionKey,
    upsertSubscription,
    type SubscriptionCadence,
} from '../utils/subscriptions';
import { RECURRING_CADENCE_OPTIONS } from './planning/recurringShared';
import type { RecurringItem } from '../types';

const EMPTY_SUBS: RecurringItem[] = [];
const EMPTY_DISMISSED: string[] = [];

interface TransactionsProps {
    transactions: Transaction[];
    setTransactions: React.Dispatch<React.SetStateAction<Transaction[]>>;
    apiKey: string;
    budgetItems: BudgetCategory[];
    categorizationRules?: CategorizationRule[];
    setCategorizationRules?: (rules: CategorizationRule[]) => void;
    /** Import d'un relevé CSV (texte brut) → l'app re-parse + fusionne + dédoublonne. */
    onImport?: (rawText: string) => void;
}

export const Transactions: React.FC<TransactionsProps> = ({
    transactions,
    setTransactions,
    apiKey,
    budgetItems,
    categorizationRules = [],
    setCategorizationRules,
    onImport,
}) => {
    // [PH4E-OWNER-EDIT] mode couple : colonne « Conjoint » pour OVERRIDER l'attribution auto (par type de poste).
    // Hooks de store regroupés en tête (avant les useState) pour la lisibilité.
    const config = useFinanceStore(s => s.config);
    // [PRIV-PAYEE-MODE-DISCRET] Lu ICI plutôt que passé en prop : le masquage doit suivre le mode
    // en direct, sans dépendre d'un appelant qui aurait oublié de propager le drapeau.
    const isPrivacyMode = useFinanceStore(s => s.isPrivacyMode);
    // [TX-REVIEW] Revue d'échantillon persistée (graine + jugements) — l'échantillon ne doit pas
    // changer entre deux ouvertures, sinon le dénominateur du taux ne veut plus rien dire.
    const categoryReview = useFinanceStore(s => s.categoryReview);
    const setAppState = useFinanceStore(s => s.setAppState);
    // [REFONTE-NAV-L5] Cross-link vers le Budget (« Voir au budget » sur la catégorie filtrée).
    const navigateWithFocus = useFinanceStore(s => s.navigateWithFocus);
    const pendingFocus = useFinanceStore(s => s.pendingFocus);
    const subscriptions = useFinanceStore(s => s.subscriptions) ?? EMPTY_SUBS;
    const dismissedSubscriptions = useFinanceStore(s => s.dismissedSubscriptions) ?? EMPTY_DISMISSED;
    const coupleUsers = config?.users ?? [];
    const isCouple = isCoupleMode(coupleUsers); // [COUPLE-PREDICAT-COPIES] source unique
    const ownerFirstName = (i: 0 | 1): string => coupleUsers[i]?.name?.trim().split(' ')[0] || `Conjoint ${i + 1}`;

    const [processing, setProcessing] = useState(false);
    const [syncingFintable, setSyncingFintable] = useState(false);
    const [progressStatus, setProgressStatus] = useState({ current: 0, total: 0 });
    const [liveLogs, setLiveLogs] = useState<string[]>([]);
    const logsEndRef = useRef<HTMLDivElement>(null);

    const [showWizard, setShowWizard] = useState(false);

    const [filterText, setFilterText] = useState('');
    // [TX-DUPLICATES] Ce setter était `_`-préfixé et JAMAIS appelé : le filtre était figé à `false`
    // à vie, donc les doublons marqués étaient invisibles et impossibles à revoir (code mort qui
    // échappe au lint via le `_`, cf. DETTE-DEADCODE). Rebranché avec le panneau de détection.
    const [showDuplicates, setShowDuplicates] = useState(false);
    // [DEADCODE-TX-TYPEFILTER] `dateStart`/`typeFilter` étaient des états dont les setters
    // (`_`-préfixés) n'étaient JAMAIS appelés : filtres morts structurels (aucune UI ne pouvait
    // les changer). Retirés — les rebrancher = re-créer l'état AVEC son contrôle UI.
    // [REFONTE-NAV-L5] Deep-link Budget → Transactions (« Voir les transactions » d'un poste) :
    // on arrive DÉJÀ filtré sur la catégorie ciblée (section `category:<nom>`, patron Settings).
    const [selectedCategory, setSelectedCategory] = useState<string>(() => {
        if (pendingFocus && pendingFocus.tab === Tab.TRANSACTIONS && Date.now() <= pendingFocus.expiresAt
            && pendingFocus.section?.startsWith('category:')) {
            return pendingFocus.section.slice('category:'.length);
        }
        return 'All';
    });
    // Consomme pendingFocus + scroll vers l'historique filtré (one-shot).
    usePendingFocus(Tab.TRANSACTIONS);
    const [quickFilter, setQuickFilter] = useState<'NONE' | 'BIG_SPEND' | 'RECENT' | 'TO_REVIEW'>('NONE');
    // PH4-TX — tri par colonne (date / marchand / montant / catégorie). Défaut : date décroissante.
    const [sortKey, setSortKey] = useState<'date' | 'payee' | 'amount' | 'category'>('date');
    const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
    const toggleSort = (key: 'date' | 'payee' | 'amount' | 'category') => {
        if (sortKey === key) { setSortDir((d) => (d === 'asc' ? 'desc' : 'asc')); }
        else { setSortKey(key); setSortDir(key === 'amount' || key === 'date' ? 'desc' : 'asc'); }
    };

    const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
    const [lastSelectedId, setLastSelectedId] = useState<number | null>(null);

    // [S5-REFONTE-TRANSACTIONS] « Afficher plus » (maquettes) remplace la pagination : 16 lignes au
    // bureau, 10 sur mobile, puis autant à chaque clic. Toute nouvelle vue (filtre, recherche) repart du début.
    const etroit = useViewportBelowLg();
    const pas = etroit ? 10 : 16;
    const [plus, setPlus] = useState(0);
    const [importOuvert, setImportOuvert] = useState(transactions.length === 0);
    const [outil, setOutil] = useState<null | 'doublons' | 'virements' | 'qualite' | 'regles' | 'selection'>(null);
    const modeSelection = outil === 'selection';
    const [masquerVirements, setMasquerVirements] = useState(false);

    useEffect(() => {
        if (processing && logsEndRef.current) {
            logsEndRef.current.scrollIntoView({ behavior: "smooth" });
        }
    }, [liveLogs, processing]);

    const [newPattern, setNewPattern] = useState('');
    const [newRuleCategory, setNewRuleCategory] = useState('');
    const [saveWizardRules, setSaveWizardRules] = useState(false);
    const [recurringDraft, setRecurringDraft] = useState<{
        tx: Transaction;
        name: string;
        kind: 'fixe' | 'abonnement';
        cadence: SubscriptionCadence;
    } | null>(null);
    const [pendingRulePrompt, setPendingRulePrompt] = useState<{
        txId: number;
        payee: string;
        pattern: string;
        category: string;
        matchingCount: number;
    } | null>(null);
    const [lastReclassifyBackup, setLastReclassifyBackup] = useState<Transaction[] | null>(null);
    const [reclassifySummary, setReclassifySummary] = useState<{
        totalChanged: number;
        byRulesAndHistory: number;
        byAi: number;
        transfersMarked: number;
        manualPreserved: number;
        needsReviewAfter: number;
    } | null>(null);

    // [TX-DUPLICATES] Marquage/démarquage — passe par les helpers PURS (aucune suppression : le cash
    // est dérivé des transactions, cf. ADR « Suppressions via MCP/IA »). Le filtre s'ouvre après un
    // marquage pour que le résultat soit VISIBLE : marquer sans rien voir serait une action aveugle.
    const markedDuplicateCount = useMemo(
        () => transactions.filter((t) => t.isDuplicate).length,
        [transactions],
    );
    const handleMarkDuplicates = (ids: number[]): void => {
        if (ids.length === 0) return;
        setTransactions(prev => markTransactionsAsDuplicate(prev, ids));
        setShowDuplicates(true);
        showToast(`${ids.length} transaction(s) marquée(s) en doublon — exclues des calculs, réversible.`, 'success');
    };
    const handleUnmarkAllDuplicates = (): void => {
        const ids = transactions.filter((t) => t.isDuplicate).map((t) => t.id);
        if (ids.length === 0) return;
        setTransactions(prev => unmarkTransactionsAsDuplicate(prev, ids));
        showToast(`${ids.length} marquage(s) annulé(s).`, 'success');
    };

    // [TX-TRANSFERS] Marque les deux côtés d'un virement interne : catégorie « Transfert » (comme le
    // choix « Transfert » dans la pastille de catégorie), `originalCategory` préservée — une seule
    // sémantique du marquage, quel que soit le point d'entrée.
    const handleMarkTransfers = (ids: number[]): void => {
        if (ids.length === 0) return;
        const idSet = new Set(ids);
        setTransactions(prev => prev.map(t => (idSet.has(t.id)
            ? {
                ...t,
                isTransfer: true,
                originalCategory: t.originalCategory ?? t.category,
                category: 'Transfert',
                status: 'processed' as const,
                confidence: 100,
            }
            : t)));
        showToast(`${ids.length} transaction(s) marquée(s) comme virement interne — exclues du budget, réversible.`, 'success');
    };

    const applyRuleToList = (
        list: Transaction[],
        rule: Pick<CategorizationRule, 'pattern' | 'category'>,
    ): { next: Transaction[]; count: number } => {
        let count = 0;
        const normTargetCat = rule.category.trim().toLowerCase();
        const isExpenseRule = !['salaire', 'revenus divers', 'remboursement', 'transfert', 'investissement', 'impôts', 'impots', 'autre'].includes(normTargetCat);
        const next = list.map(t => {
            if (t.isDuplicate || t.status === 'manual') return t;
            if (!matchUserCategorizationRule(t.payee, [{ ...rule, id: 'tmp', createdAt: '' }])) return t;
            const rawCat = t.amount > 0 && isExpenseRule ? 'Remboursement' : rule.category;
            const nextCat = rawCat === 'Transfert' ? 'Transfert' : resolveToBudgetCategory(rawCat, budgetItems);
            const nextIsTransfer = nextCat === 'Transfert';
            if (t.category !== nextCat || Boolean(t.isTransfer) !== nextIsTransfer) {
                count++;
                return {
                    ...t,
                    category: nextCat,
                    status: 'processed' as const,
                    isTransfer: nextIsTransfer,
                    isAiProcessed: false,
                    confidence: 100,
                };
            }
            return t;
        });
        return { next, count };
    };

    const upsertRule = (pattern: string, category: string): CategorizationRule | null => {
        const cleanPattern = pattern.trim();
        if (!cleanPattern || !category || !setCategorizationRules) return null;
        const norm = cleanPattern.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
        const existingIdx = categorizationRules.findIndex(
            r => r.pattern.normalize('NFD').replace(/\p{Diacritic}/gu, '').trim().toLowerCase() === norm,
        );
        const rule: CategorizationRule = existingIdx >= 0
            ? { ...categorizationRules[existingIdx], pattern: cleanPattern, category }
            : { id: `rule_${Date.now()}`, pattern: cleanPattern, category, createdAt: new Date().toISOString() };
        const updated = existingIdx >= 0
            ? categorizationRules.map((r, i) => (i === existingIdx ? rule : r))
            : [...categorizationRules, rule];
        setCategorizationRules(updated);
        return rule;
    };

    const handleAddRule = () => {
        if (!newPattern.trim() || !newRuleCategory) return;
        const rule: CategorizationRule = {
            id: `rule_${Date.now()}`,
            pattern: newPattern.trim(),
            category: newRuleCategory,
            createdAt: new Date().toISOString()
        };
        const updated = [...categorizationRules, rule];
        setCategorizationRules?.(updated);
        setNewPattern('');
        showToast(`Règle ajoutée : « ${maskPayee(rule.pattern, isPrivacyMode)} » → ${maskCategory(rule.category, isPrivacyMode)}`, 'success');
    };

    // [REGLE-SUPPRESSION-CONFIRMATION] Le bouton ouvre une confirmation ; la suppression a lieu à la confirmation.
    const [confirmDeleteRuleId, setConfirmDeleteRuleId] = useState<string | null>(null);
    const handleDeleteRule = (id: string) => {
        const updated = categorizationRules.filter(r => r.id !== id);
        setCategorizationRules?.(updated);
        showToast('Règle supprimée', 'success');
    };

    const handleApplyRuleNow = (rule: CategorizationRule) => {
        const { next, count } = applyRuleToList(transactions, rule);
        setTransactions(next);
        showToast(`${count} transaction(s) mises à jour`, 'success');
    };

    const availableCategories = useMemo(() => {
        const budgetNames = budgetItems.map(b => b.name);
        const systemCats = ["Salaire", "Autre", "Transfert", "Investissement", "Remboursement", "Inconnu"];
        // [TX-CATEGORY-RULES] + jeu canonique des règles : disponible même quand le budget est
        // encore VIDE (post-purge), pour le classement manuel ET la liste `allowed` de l'IA.
        return Array.from(new Set([...budgetNames, ...systemCats, ...RULE_CATEGORIES])).sort();
    }, [budgetItems]);

    const filteredTransactions = useMemo(() => {
        return transactions.filter(t => {
            if (quickFilter === 'BIG_SPEND' && (Math.abs(t.amount) < 100 || t.isTransfer)) return false;
            if (quickFilter === 'RECENT') {
                const oneWeekAgo = new Date();
                oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
                if (new Date(t.date) < oneWeekAgo) return false;
            }
            if (quickFilter === 'TO_REVIEW' && !isTransactionNeedsReview(t)) return false;

            if (!showDuplicates && t.isDuplicate) return false;
            if (masquerVirements && t.isTransfer) return false;

            const searchMatch = filterText === '' ||
                (t.payee || '').toLowerCase().includes(filterText.toLowerCase()) ||
                (t.category || '').toLowerCase().includes(filterText.toLowerCase());
            if (!searchMatch) return false;

            if (selectedCategory !== 'All') {
                if (selectedCategory === 'Uncategorized') {
                    if (!isUncategorizedCategory(t.category)) return false;
                } else if (t.category !== selectedCategory) {
                    return false;
                }
            }

            return true;
        });
    }, [transactions, filterText, showDuplicates, selectedCategory, quickFilter, masquerVirements]);

    // PH4-TX — tri appliqué APRÈS le filtre. localeCompare 'fr' pour marchand/catégorie ; numérique
    // pour le montant ; comparaison de chaîne ISO pour la date (YYYY-MM-DD trie correctement).
    const sortedTransactions = useMemo(() => {
        const dir = sortDir === 'asc' ? 1 : -1;
        return [...filteredTransactions].sort((a, b) => {
            switch (sortKey) {
                case 'amount': return (a.amount - b.amount) * dir;
                case 'payee': return (a.payee || '').localeCompare(b.payee || '', 'fr') * dir;
                case 'category': return (a.category || '').localeCompare(b.category || '', 'fr') * dir;
                case 'date':
                default: return (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) * dir;
            }
        });
    }, [filteredTransactions, sortKey, sortDir]);

    // [REFONTE-NAV-L5] Calculé en PERMANENCE (plus gaté sur showWizard) : le sous-titre du header
    // et le bouton « Assistant (N) » affichaient « 0 groupe à classer » tant que l'assistant
    // n'avait pas été OUVERT — un compte réel figé à 0 est un faux chiffre (no-fake-data).
    const uncategorizedGroups = useMemo(() => {
        const groups: Record<string, { payee: string, count: number, total: number, ids: number[] }> = {};

        transactions.forEach(t => {
            if (!t.isDuplicate && !t.isTransfer && isUncategorizedCategory(t.category)) {
                const key = (t.payee || 'Inconnu').toLowerCase().substring(0, 15).trim();
                if (!groups[key]) {
                    groups[key] = { payee: t.payee, count: 0, total: 0, ids: [] };
                }
                groups[key].count++;
                groups[key].total += t.amount;
                groups[key].ids.push(t.id);
            }
        });

        return Object.values(groups).sort((a, b) => b.count - a.count);
    }, [transactions]);

    const handleWizardApply = (ids: number[], newCat: string, groupPayee?: string) => {
        const resolvedCat = newCat === 'Transfert' || isUncategorizedCategory(newCat)
            ? newCat
            : resolveToBudgetCategory(newCat, budgetItems);
        const idSet = new Set(ids);
        let updated = transactions.map(t =>
            idSet.has(t.id)
                ? { ...t, category: resolvedCat, status: 'manual' as const, isVerified: true, isTransfer: resolvedCat === 'Transfert', confidence: 100 }
                : t,
        );
        if (saveWizardRules && groupPayee && !isUncategorizedCategory(resolvedCat) && resolvedCat !== 'Transfert') {
            const pattern = extractRulePattern(groupPayee);
            const saved = upsertRule(pattern, resolvedCat);
            if (saved) {
                updated = applyRuleToList(updated, saved).next;
            }
        }
        setTransactions(updated);
    };

    const updateCategory = (id: number, newCat: string) => {
        const resolvedCat = newCat === 'Transfert' || isUncategorizedCategory(newCat)
            ? newCat
            : resolveToBudgetCategory(newCat, budgetItems);
        const target = transactions.find(t => t.id === id);
        const nextTxs = transactions.map(t =>
            t.id === id
                ? { ...t, category: resolvedCat, status: 'manual' as const, isVerified: true, isTransfer: resolvedCat === 'Transfert', confidence: 100 }
                : t,
        );
        setTransactions(nextTxs);
        setPendingRulePrompt(null);

        if (setCategorizationRules && target?.payee && !isUncategorizedCategory(resolvedCat) && resolvedCat !== 'Transfert') {
            const pattern = extractRulePattern(target.payee);
            if (pattern.length >= 2) {
                const { count } = applyRuleToList(nextTxs, { pattern, category: resolvedCat });
                setPendingRulePrompt({
                    txId: id,
                    payee: target.payee,
                    pattern,
                    category: resolvedCat,
                    matchingCount: count,
                });
            }
        }
    };

    const handleAcceptPendingRule = () => {
        if (!pendingRulePrompt) return;
        const saved = upsertRule(pendingRulePrompt.pattern, pendingRulePrompt.category);
        if (saved) {
            const { next, count } = applyRuleToList(transactions, saved);
            setTransactions(next);
            const extra = count > 0 ? ` et appliquée à ${count} autre(s) transaction(s)` : '';
            showToast(`Règle mémorisée : « ${maskPayee(saved.pattern, isPrivacyMode)} » → ${maskCategory(saved.category, isPrivacyMode)}${extra}.`, 'success');
        }
        setPendingRulePrompt(null);
    };

    const handleVerifyTransaction = (id: number) => {
        setTransactions(prev => prev.map(t =>
            t.id === id ? { ...t, status: 'manual' as const, isVerified: true, confidence: 100 } : t,
        ));
    };

    // [PH4E-OWNER-EDIT] override manuel du conjoint propriétaire (undefined = retour à l'attribution AUTO par type de poste).
    const updateOwner = (id: number, ownerId: 0 | 1 | undefined) => {
        setTransactions(prev => prev.map(t => (t.id === id ? { ...t, ownerId } : t)));
    };

    const openRecurringDraft = (tx: Transaction) => {
        const abs = Math.abs(tx.amount);
        const inferredKind = classifyRecurringKind({
            payee: tx.payee,
            category: tx.category || 'Autre',
            averageAmount: abs,
            yearlyCost: abs * 12,
            dayOfMonth: 1,
            lastDate: tx.date,
        });
        setRecurringDraft({
            tx,
            name: (tx.payee || '').trim(),
            kind: inferredKind,
            cadence: 'monthly',
        });
    };

    const handleSaveRecurringDraft = (e: React.FormEvent) => {
        e.preventDefault();
        if (!recurringDraft) return;
        const { tx, name, kind, cadence } = recurringDraft;
        const trimmed = name.trim();
        if (!trimmed) return;
        const abs = Math.round(Math.abs(tx.amount) * 100) / 100;
        const parsedDay = Number(String(tx.date || '').slice(8, 10));
        const dayOfMonth = Number.isFinite(parsedDay) && parsedDay >= 1 && parsedDay <= 31 ? parsedDay : 1;
        const sourceKey = recurringBillKey({ payee: tx.payee, averageAmount: abs });
        const newItem: RecurringItem = {
            payee: trimmed,
            averageAmount: abs,
            dayOfMonth,
            category: tx.category || (kind === 'fixe' ? 'Logement' : 'Abonnements'),
            lastDate: tx.date,
            yearlyCost: computeYearlyCost(abs, cadence),
            kind,
            cadence,
            ...(sourceKey ? { sourceKey } : {}),
        };
        const prevKey = sourceKey || subscriptionKey(newItem);
        const dKey = billDismissKey(newItem);
        const sKey = subscriptionKey(newItem);
        const mGeneric = isGenericBankingChannelKey(merchantKey(tx.payee));
        let nextDismissed = restoreSubscription(dismissedSubscriptions, dKey);
        if (sourceKey) nextDismissed = restoreSubscription(nextDismissed, sourceKey);
        if (!mGeneric && sKey) nextDismissed = restoreSubscription(nextDismissed, sKey);

        setAppState({
            subscriptions: upsertSubscription(subscriptions, newItem, prevKey),
            dismissedSubscriptions: nextDismissed,
        });
        setRecurringDraft(null);
        showToast(`« ${maskPayee(trimmed, isPrivacyMode)} » ajouté aux charges récurrentes.`, 'success');
    };

    const handleRemoveRecurringForTx = (tx: Transaction, matched: RecurringItem) => {
        const bKey = recurringBillKey(matched);
        const sKey = subscriptionKey(matched);
        const src = (matched.sourceKey ?? '').trim().toLowerCase();
        const mGeneric = isGenericBankingChannelKey(merchantKey(matched.payee));
        const nextSubs = subscriptions.filter((p) => {
            if (bKey && recurringBillKey(p) === bKey) return false;
            if (!mGeneric && subscriptionKey(p) === sKey) return false;
            if (src && (p.sourceKey ?? '').trim().toLowerCase() === src) return false;
            return true;
        });
        const dKey = billDismissKey(matched);
        const srcSafe = src && !isGenericBankingChannelKey(merchantKey(src)) ? src : '';
        setAppState({
            subscriptions: nextSubs,
            dismissedSubscriptions: matched.manual
                ? dismissedSubscriptions
                : dismissSubscription(dismissedSubscriptions, {
                    payee: dKey,
                    ...(srcSafe ? { sourceKey: srcSafe } : {}),
                }),
        });
        if (recurringDraft?.tx.id === tx.id) setRecurringDraft(null);
        showToast(`« ${maskPayee(matched.payee, isPrivacyMode)} » retiré des charges récurrentes.`, 'success');
    };

    const renderRecurringButton = (t: Transaction, compact: boolean) => {
        if (!Number.isFinite(t.amount) || t.amount >= 0) return null;
        const matched = findMatchingRecurringForTransaction(t, subscriptions);
        if (matched) {
            return (
                <button
                    type="button"
                    aria-pressed="true"
                    onClick={() => handleRemoveRecurringForTx(t, matched)}
                    aria-label={rowControlLabel('Retirer des charges récurrentes', t.payee, t.date, t.id, isPrivacyMode)}
                    title={`Suivi comme « ${maskPayee(matched.payee, isPrivacyMode)} » — cliquer pour retirer`}
                    className="touch-target min-h-11 inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-succes-texte/35 bg-succes-fond text-succes-texte text-[11px] font-semibold focus-ring shrink-0"
                >
                    <Icon name="check" size={13} aria-hidden="true" />
                    <span>{compact ? '✓' : 'Récurrente'}</span>
                </button>
            );
        }
        return (
            <button
                type="button"
                aria-pressed="false"
                onClick={() => openRecurringDraft(t)}
                aria-label={rowControlLabel('Marquer comme charge récurrente', t.payee, t.date, t.id, isPrivacyMode)}
                title="Marquer comme charge récurrente ou abonnement"
                className="touch-target min-h-11 inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-bordure bg-fond text-ink-300 hover:text-ink-50 hover:border-bordure-champ text-[11px] font-medium focus-ring shrink-0"
            >
                <Icon name="clock" size={13} aria-hidden="true" />
                {!compact && <span>Récurrente</span>}
            </button>
        );
    };

    // [TX-CATEGORIZE] `scope: 'all'` = passe sur TOUT l'historique (avec écrasement des catégories existantes,
    // SAUF les corrections manuelles `status === 'manual'`, toujours préservées).
    const handleAutoCategorizeAll = async (scope: 'gaps' | 'all' = 'gaps') => {
        setProcessing(true);
        setLiveLogs(['Démarrage de l\'analyse…']);
        setProgressStatus({ current: 0, total: 0 });
        setPendingRulePrompt(null);

        const beforeSnapshot = transactions;
        const isLocked = (t: Transaction): boolean => t.status === 'manual';
        let targetTxs: Transaction[] = [];
        if (selectedIds.size > 0) {
            targetTxs = transactions.filter(t => selectedIds.has(t.id) && !isLocked(t));
        } else if (scope === 'all') {
            targetTxs = transactions.filter(t => !t.isDuplicate && !isLocked(t));
        } else {
            targetTxs = transactions.filter(t => !t.isDuplicate && !isLocked(t) && isTransactionNeedsReview(t));
        }

        if (targetTxs.length === 0) {
            showToast("Tout semble déjà classé ! Utilise le mode manuel si besoin.", "info");
            setProcessing(false);
            return;
        }

        let workingTxs = transactions;
        let detectedTransferCount = 0;
        if (scope === 'all' && selectedIds.size === 0) {
            const transferResult = applyTransferDetection(workingTxs);
            workingTxs = transferResult.transactions;
            detectedTransferCount = transferResult.report.markedCount;
        }

        const targetIdSet = new Set(targetTxs.map(t => t.id));
        const smart = smartCategorizeTransactions({
            transactions: workingTxs,
            targetIds: targetIdSet,
            categorizationRules,
            budgetItems,
        });

        const totalDetChanged = smart.changedIds.length;
        const remainingSet = new Set(smart.remainingForAiIds);
        const detClassifiedCount = smart.changedIds.filter(id => !remainingSet.has(id)).length;

        if (totalDetChanged > 0 || detectedTransferCount > 0) {
            setTransactions(smart.transactions);
            const parts: string[] = [];
            if (detClassifiedCount > 0) parts.push(`${detClassifiedCount} classée(s) par règles/historique`);
            if (smart.stats.byRecurrence > 0) parts.push(`dont ${smart.stats.byRecurrence} abonnement(s) reconnu(s)`);
            if (detectedTransferCount + smart.stats.transfersMarked > 0) {
                parts.push(`${detectedTransferCount + smart.stats.transfersMarked} virement(s) détecté(s)`);
            }
            if (parts.length > 0) {
                setLiveLogs(prev => [...prev, `${parts.join(', ')} (sans IA).`]);
            }
        }

        const aiTargets = smart.transactions.filter(t =>
            remainingSet.has(t.id) && !t.isDuplicate && !t.isTransfer && t.status !== 'manual',
        );

        const buildSummaryFrom = (finalList: Transaction[], byAiCount: number) => {
            const totalChanged = finalList.reduce((acc, cur, idx) => {
                const prev = beforeSnapshot[idx];
                if (!prev || prev.id !== cur.id) return acc;
                return prev.category !== cur.category || Boolean(prev.isTransfer) !== Boolean(cur.isTransfer) ? acc + 1 : acc;
            }, 0);
            const needsReviewAfter = finalList.filter(t => isTransactionNeedsReview(t)).length;
            const preservedManual = beforeSnapshot.filter(
                t => !t.isDuplicate && t.status === 'manual' && (selectedIds.size === 0 || selectedIds.has(t.id)),
            ).length;
            return {
                totalChanged,
                byRulesAndHistory: detClassifiedCount,
                byAi: byAiCount,
                transfersMarked: detectedTransferCount + smart.stats.transfersMarked,
                manualPreserved: Math.max(smart.stats.manualPreserved, preservedManual),
                needsReviewAfter,
            };
        };

        if (aiTargets.length === 0) {
            if (detClassifiedCount > 0) {
                showToast(`${detClassifiedCount} transaction(s) classée(s) par règles — rien à envoyer à l'IA.`, 'success');
            }
            if (scope === 'all') {
                setLastReclassifyBackup(beforeSnapshot);
                setReclassifySummary(buildSummaryFrom(smart.transactions, 0));
            }
            setSelectedIds(new Set());
            setProcessing(false);
            return;
        }

        if (!apiKey) {
            if (scope === 'all' || totalDetChanged > 0) {
                setLastReclassifyBackup(beforeSnapshot);
                setReclassifySummary(buildSummaryFrom(smart.transactions, 0));
            }
            showToast(
                totalDetChanged > 0
                    ? `${totalDetChanged} transaction(s) améliorée(s) par règles. Ajoute ta clé Google Gemini pour classer les ${aiTargets.length} restante(s).`
                    : 'Ajoute ta clé Google Gemini dans Réglages pour classer automatiquement les marchands inconnus.',
                'info',
            );
            setSelectedIds(new Set());
            setProcessing(false);
            return;
        }

        setProgressStatus({ current: 0, total: aiTargets.length });
        const modelLabel = typeof CATEGORIZE_MODEL_ID === 'string' ? modelLabelFromId(CATEGORIZE_MODEL_ID) : 'Gemini';
        setLiveLogs(prev => [...prev, `${aiTargets.length} transactions ciblées.`, `Modèle: ${modelLabel}`]);

        try {
            const merchantProfiles = buildMerchantProfiles(
                smart.transactions
                    .filter(t => !t.isDuplicate && !t.isTransfer)
                    .map(t => ({ payee: t.payee, amount: t.amount, date: t.date })),
            );
            const budgetCategoryNames = budgetItems.map(b => b.name).filter(Boolean);
            const fewShotExamples = buildFewShotExamples(smart.transactions, categorizationRules);

            const alignChunk = (chunk: Transaction[]) => chunk.map((p) =>
                p.isTransfer ? p : { ...p, category: resolveToBudgetCategory(p.category, budgetItems) },
            );

            let latestStateTransactions = smart.transactions;
            const rawAiResult = await categorizeBatch(
                aiTargets,
                apiKey,
                availableCategories,
                (count: number, total: number, msg: string, processedChunk: Transaction[]) => {
                    setProgressStatus({ current: count, total: total });
                    setLiveLogs(prev => [...prev, msg]);

                    if (processedChunk && processedChunk.length > 0) {
                        const aligned = alignChunk(processedChunk);
                        const updateMap = new Map<number, Transaction>(aligned.map(p => [p.id, p]));
                        latestStateTransactions = latestStateTransactions.map(t =>
                            t.status === 'manual' ? t : (updateMap.get(t.id) ?? t),
                        );
                        setTransactions((currentTransactions: Transaction[]): Transaction[] =>
                            currentTransactions.map(t => (t.status === 'manual' ? t : (updateMap.get(t.id) ?? t))),
                        );
                    }
                },
                {
                    context: {
                        fewShotExamples,
                        merchantProfiles,
                        budgetCategoryNames,
                        groupByMerchant: true,
                    },
                },
            );

            const aiOut = Array.isArray(rawAiResult) ? alignChunk(rawAiResult) : [];
            const aiClassifiedCount = aiOut.filter(t => t.isAiProcessed && !isUncategorizedCategory(t.category)).length;
            if (aiOut.length > 0) {
                const finalAiMap = new Map(aiOut.map(p => [p.id, p]));
                latestStateTransactions = latestStateTransactions.map(t =>
                    t.status === 'manual' ? t : (finalAiMap.get(t.id) ?? t),
                );
                setTransactions(latestStateTransactions);
            }

            setLiveLogs(prev => [...prev, 'Analyse terminée !']);
            if (scope === 'all' || totalDetChanged > 0 || aiClassifiedCount > 0) {
                setLastReclassifyBackup(beforeSnapshot);
                setReclassifySummary(buildSummaryFrom(latestStateTransactions, aiClassifiedCount));
            }
        } catch (e: unknown) {
            logError({ source: 'ai', severity: 'error', message: 'Catégorisation batch des transactions échouée', error: e });
            const msg = e instanceof Error ? e.message : 'inconnue';
            setLiveLogs(prev => [...prev, `Erreur : ${msg}`]);
        } finally {
            setTimeout(() => {
                setProcessing(false);
                setLiveLogs([]);
                setSelectedIds(new Set());
            }, 3000);
        }
    };

    const visiblesTx = sortedTransactions.slice(0, pas * (plus + 1));

    const handleSelectOne = (id: number, shiftKey: boolean) => {
        const newSelected = new Set(selectedIds);
        if (shiftKey && lastSelectedId !== null) {
            const allIds = filteredTransactions.map(t => t.id);
            const start = allIds.indexOf(lastSelectedId);
            const end = allIds.indexOf(id);
            if (start !== -1 && end !== -1) {
                const [min, max] = [Math.min(start, end), Math.max(start, end)];
                for (let i = min; i <= max; i++) newSelected.add(allIds[i]);
            }
        } else {
            if (newSelected.has(id)) newSelected.delete(id);
            else newSelected.add(id);
        }
        setSelectedIds(newSelected);
        setLastSelectedId(id);
    };

    const filteredSum = filteredTransactions.reduce((acc, t) => !t.isTransfer ? acc + t.amount : acc, 0);

    // [REFONTE-NAV-L5] Une SEULE dérivation CSV (utils/csvExport, RFC 4180) pour les DEUX exports
    // (tout l'historique depuis le header / la vue filtrée-triée ici) — l'ancien builder local
    // dupliquait le format avec un jeu de colonnes divergent (consolidation, pas de 2e dérivation).
    /**
     * Les DEUX boutons d'export partagent exactement le même traitement de refus — il y vivait en
     * double, et le second aurait été oublié en ajoutant la règle « données fictives » (c'est
     * précisément ce qui est arrivé au mode discret sur les presets voisins de `csvExport`).
     * Rend `true` si le refus a été traité ; `false` laisse l'appelant relancer une vraie panne.
     */
    const refusExportCsvTraite = (e: unknown): boolean => {
        if (!(e instanceof Error)) return false;
        if (e.name === 'CsvRefusedPrivacyError') {
            showToast('Export CSV refusé : le mode discret est actif. Le fichier contiendrait tes marchands et tes montants en clair.', 'info');
            return true;
        }
        return false;
    };

    const handleSyncFintable = async () => {
        if (syncingFintable) return;
        setSyncingFintable(true);
        try {
            const res = await runManualFintableSync();
            if (res.status === 'no-token') {
                showToast("Connecte d'abord ton jeton Fintable dans Réglages.", 'info');
                navigateWithFocus(Tab.SETTINGS, 'fintable-sync');
                return;
            }
            if (res.status === 'busy') {
                showToast('Une synchronisation bancaire est déjà en cours — réessaie dans un instant.', 'info');
                return;
            }
            if (res.status === 'error') {
                showToast(phraseErreurFintable(res.errorMessage ?? 'Synchronisation impossible.'), 'error');
                return;
            }
            const issue = res.report.connectionIssues?.[0];
            if (issue) {
                showToast(
                    `Synchro terminée (${res.report.transactionsAdded} ajoutée(s)), mais Fintable signale un problème : ${issue}`,
                    'error',
                );
                return;
            }
            if (res.report.transactionsAdded > 0) {
                showToast(`Synchronisé : ${res.report.transactionsAdded} nouvelle(s) transaction(s).`, 'success');
            } else {
                showToast('Synchronisé : tes transactions sont déjà à jour.', 'info');
            }
        } finally {
            setSyncingFintable(false);
        }
    };

    const handleExportFilteredCSV = async () => {
        const { exportTransactionsCSV, downloadCSV, dateForFilename } = await import('../utils/csvExport');
        try {
            downloadCSV(`transactions-filtrees-${dateForFilename()}`, exportTransactionsCSV(sortedTransactions));
        } catch (e) {
            if (refusExportCsvTraite(e)) return;
            throw e;
        }
    };

    // [S5-REFONTE-TRANSACTIONS] Écran des maquettes E/M-transactions : barre de recherche et de
    // filtres, tableau (liste par jour sur mobile), à droite le mois en cours, les outils et les
    // groupes à classer. Les outils (doublons, virements, qualité, règles, sélection) s'ouvrent en
    // panneau au-dessus de la liste.
    const vueFiltree = (fn: () => void) => { fn(); setPlus(0); };
    const aVerifier = transactions.filter((t) => isTransactionNeedsReview(t)).length;
    const moisCourant = (() => {
        const d = new Date();
        const prefixe = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        let entrees = 0; let sorties = 0;
        for (const t of transactions) {
            if (t.isTransfer || t.isDuplicate || !(t.date || '').startsWith(prefixe)) continue;
            if (t.amount > 0) entrees += t.amount; else sorties += t.amount;
        }
        const libelle = d.toLocaleDateString('fr-CA', { month: 'long', year: 'numeric' });
        return { libelle: libelle.charAt(0).toUpperCase() + libelle.slice(1), entrees, sorties };
    })();
    const OUTILS: ReadonlyArray<{ id: NonNullable<typeof outil>; libelle: string; compte?: number }> = [
        { id: 'doublons', libelle: 'Doublons' },
        { id: 'virements', libelle: 'Virements internes' },
        { id: 'qualite', libelle: 'Qualité du classement' },
        { id: 'regles', libelle: 'Règles automatiques', compte: categorizationRules.length },
        { id: 'selection', libelle: 'Sélectionner des lignes' },
    ];
    const titreOutil = OUTILS.find((o) => o.id === outil)?.libelle;
    const exporterTout = async () => {
        const { exportTransactionsCSV, downloadCSV, dateForFilename } = await import('../utils/csvExport');
        try {
            downloadCSV(`transactions-${dateForFilename()}`, exportTransactionsCSV(transactions));
            showToast(`Fichier téléchargé : ${transactions.length} transaction${transactions.length > 1 ? 's' : ''}`, 'success');
        } catch (e) {
            if (refusExportCsvTraite(e)) return;
            throw e;
        }
    };
    const ligneOutil = 'gf-row w-full min-h-12 px-4 lg:px-5 flex items-center justify-between gap-3 border-t border-bordure text-body text-ink-100 text-left hover:bg-surface-douce focus-ring transition-colors';
    const pastille = 'gf-chip touch-target min-h-11 px-3.5 rounded-full border text-[13px] whitespace-nowrap transition-colors focus-ring shrink-0';
    const signe = (n: number) => (n > 0 ? '+' : '');
    // Jours de la liste mobile (maquette : « mar. 15 sept. » + total du jour).
    const jours: Array<{ date: string; libelle: string; total: number; lignes: Transaction[] }> = [];
    for (const t of visiblesTx) {
        const dernier = jours[jours.length - 1];
        if (dernier && dernier.date === t.date) { dernier.lignes.push(t); if (!t.isTransfer) dernier.total += t.amount; continue; }
        const [y, m, dd] = (t.date || '').split('-').map(Number);
        const libelle = y && m && dd ? new Date(y, m - 1, dd).toLocaleDateString('fr-CA', { weekday: 'short', day: 'numeric', month: 'short' }) : t.date;
        jours.push({ date: t.date, libelle, total: t.isTransfer ? 0 : t.amount, lignes: [t] });
    }

    const outils = (
        <section aria-labelledby="outils-tx-titre" className="gf-terminal-card rounded-2xl bg-surface border border-bordure overflow-hidden">
            <div className="px-4 lg:px-5 py-3 flex items-center justify-between gap-2 bg-surface-douce/40">
                <h2 id="outils-tx-titre" className="text-[11px] font-semibold tracking-[0.08em] uppercase text-ink-400">Outils</h2>
            </div>
            {etroit && (
                <button type="button" onClick={() => { void handleAutoCategorizeAll('gaps'); }} disabled={processing} className={`${ligneOutil} disabled:opacity-50`}>
                    {processing ? 'Catégorisation…' : 'Auto-catégoriser'}<span className="text-ink-400" aria-hidden="true">›</span>
                </button>
            )}
            {OUTILS.map((o) => (
                <button
                    key={o.id}
                    type="button"
                    onClick={() => setOutil(outil === o.id ? null : o.id)}
                    aria-expanded={outil === o.id}
                    className={ligneOutil}
                >
                    {o.libelle}
                    <span className="flex items-center gap-2 text-ink-400">{o.compte !== undefined && <span className="px-1.5 py-0.5 rounded-sm bg-fond border border-bordure font-mono text-tiny text-ink-200">{o.compte}</span>}<span aria-hidden="true">›</span></span>
                </button>
            ))}
            {/* [TX-CATEGORIZE] Passe sur TOUT l'historique (demande Marc). Les catégories
                existantes sont réécrites — SAUF les corrections manuelles, verrouillées. */}
            <button
                type="button"
                onClick={() => { void handleAutoCategorizeAll('all'); }}
                disabled={processing}
                aria-label="Recatégoriser tout l'historique (les corrections manuelles sont conservées)"
                className={`${ligneOutil} disabled:opacity-50`}
            >
                Tout recatégoriser<span className="text-ink-400" aria-hidden="true">›</span>
            </button>
            {filteredTransactions.length > 0 && (
                <button type="button" onClick={() => { void handleExportFilteredCSV(); }} aria-label="Exporter la vue filtrée en CSV" className={ligneOutil}>
                    Exporter la vue filtrée<span className="text-ink-400" aria-hidden="true">›</span>
                </button>
            )}
            {etroit && transactions.length > 0 && (
                <button type="button" onClick={() => { void exporterTout(); }} className={ligneOutil}>
                    Exporter (CSV)<span className="text-ink-400" aria-hidden="true">›</span>
                </button>
            )}
        </section>
    );
    const soldeMois = moisCourant.entrees + moisCourant.sorties;
    const totalFluxMois = Math.max(1, moisCourant.entrees + Math.abs(moisCourant.sorties));
    const pctEntreesMois = Math.round((moisCourant.entrees / totalFluxMois) * 100);
    const pctSortiesMois = Math.max(0, 100 - pctEntreesMois);
    const resumeMois = (
        <section aria-labelledby="mois-tx-titre" className="gf-terminal-card gf-stat-cell rounded-2xl bg-surface border border-bordure p-4 flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
                <h2 id="mois-tx-titre" className="text-[15px] font-semibold text-ink-50 truncate">{moisCourant.libelle}</h2>
                <span className={`px-2 py-0.5 rounded-full text-[11px] font-mono font-semibold tabular-nums ${soldeMois >= 0 ? 'gf-delta-up' : 'gf-delta-down'}`}>
                    {soldeMois >= 0 ? '▲' : '▼'} <PrivateAmount>{formatCAD(soldeMois)}</PrivateAmount>
                </span>
            </div>
            {!isPrivacyMode && (moisCourant.entrees > 0 || Math.abs(moisCourant.sorties) > 0) && (
                <div className="h-2 w-full rounded-full bg-surfaceHighlight overflow-hidden flex gap-0.5 p-0.5 gf-bar-grow" aria-hidden="true">
                    {/* MONTANT-MASQUE-AILLEURS : bloc entier sous !isPrivacyMode */}
                    <div className="h-full rounded-l-full bg-succes-texte transition-[width]" style={{ width: `${pctEntreesMois}%` }} />
                    <div className="h-full rounded-r-full bg-erreur-texte transition-[width]" style={{ width: `${pctSortiesMois}%` }} />
                </div>
            )}
            <dl className="gf-quote-strip grid-cols-3 rounded-xl overflow-hidden text-tiny">
                <div className="gf-quote-cell flex flex-col gap-0.5 px-2.5 py-2"><dt className="text-ink-400 uppercase tracking-wider text-[10px] font-semibold">Entrées</dt><dd><PrivateAmount className="font-mono font-bold text-success-400 tabular-nums">{`${signe(moisCourant.entrees)}${formatCAD(moisCourant.entrees)}`}</PrivateAmount></dd></div>
                <div className="gf-quote-cell flex flex-col gap-0.5 px-2.5 py-2"><dt className="text-ink-400 uppercase tracking-wider text-[10px] font-semibold">Sorties</dt><dd><PrivateAmount className="font-mono font-bold text-danger-400 tabular-nums">{formatCAD(moisCourant.sorties)}</PrivateAmount></dd></div>
                <div className="gf-quote-cell flex flex-col gap-0.5 px-2.5 py-2"><dt className="text-ink-400 uppercase tracking-wider text-[10px] font-semibold">Restant</dt><dd><PrivateAmount className="font-mono font-bold text-ink-50 tabular-nums">{formatCAD(soldeMois)}</PrivateAmount></dd></div>
            </dl>
        </section>
    );
    const aClasser = uncategorizedGroups.length > 0 && (
        <section aria-labelledby="a-classer-titre" className="gf-terminal-card rounded-2xl border border-warning-400/35 bg-warning-500/6 p-3.5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
                <span className="w-2.5 h-2.5 rounded-full bg-alerte-texte shrink-0" aria-hidden="true" />
                <h2 id="a-classer-titre" className="text-body font-semibold text-warning-400 break-words">{uncategorizedGroups.length} groupe{uncategorizedGroups.length > 1 ? 's' : ''} à classer</h2>
                <p className="sr-only">Choisis une catégorie par groupe de transactions semblables : tout le groupe la prend.</p>
            </div>
            <button
                type="button"
                onClick={() => setShowWizard(true)}
                aria-label={`Ouvrir l'assistant de classement (${uncategorizedGroups.length} groupes)`}
                className={etroit ? 'gf-chip touch-target shrink-0 min-h-11 px-3.5 rounded-full bg-warning-400 text-dark text-meta font-bold focus-ring' : 'gf-chip touch-target shrink-0 min-h-11 px-3.5 rounded-full border border-warning-400/60 text-warning-400 text-meta font-semibold hover:bg-warning-500/10 focus-ring'}
            >
                {etroit ? 'Classer' : 'Classer maintenant'}
            </button>
        </section>
    );

    return (
        <div className="space-y-5 relative stagger-in">

            <PageHeader
                // [REFONTE-NAV-L5] Titre = TAB_LABELS (cohérence des en-têtes de la destination).
                title={TAB_LABELS[Tab.TRANSACTIONS]}
                badge={
                    <span className="inline-flex items-center gap-2 flex-wrap">
                        <span className="px-2.5 py-0.5 rounded-full bg-surface-douce border border-bordure font-mono text-tiny text-ink-300">
                            {transactions.length} transactions · {uncategorizedGroups.length} groupe{uncategorizedGroups.length > 1 ? 's' : ''} à classer
                        </span>
                        <span className={`px-2.5 py-0.5 rounded-full font-mono text-tiny font-semibold ${soldeMois >= 0 ? 'gf-delta-up' : 'gf-delta-down'}`}>
                            {moisCourant.libelle} : <PrivateAmount>{formatSigned(soldeMois, { withCurrency: true })}</PrivateAmount>
                        </span>
                    </span>
                }
                actions={
                    <span className="flex items-center gap-2 flex-wrap">
                        <button
                            type="button"
                            onClick={() => { void handleSyncFintable(); }}
                            disabled={syncingFintable}
                            aria-label="Synchroniser les transactions bancaires"
                            className="gf-chip touch-target min-h-11 px-3.5 lg:px-4 rounded-full border border-bordure-champ text-body text-ink-100 hover:bg-surface-douce disabled:opacity-60 focus-ring inline-flex items-center gap-1.5"
                        >
                            <Icon name="refresh" size={15} className={syncingFintable ? 'animate-spin' : ''} aria-hidden="true" />
                            <span>{syncingFintable ? 'Synchronisation…' : 'Synchroniser'}</span>
                        </button>
                        {onImport && (
                            <button
                                type="button"
                                onClick={() => setImportOuvert((o) => !o)}
                                aria-expanded={importOuvert}
                                className={`gf-chip touch-target min-h-11 px-3.5 lg:px-4 rounded-full border text-body focus-ring ${importOuvert ? 'gf-chip-active text-primary' : 'border-bordure-champ text-ink-100 hover:bg-surface-douce'}`}
                            >
                                {etroit ? 'Importer' : 'Importer CSV / PDF'}
                            </button>
                        )}
                        {!etroit && transactions.length > 0 && (
                            <button
                                type="button"
                                onClick={() => { void exporterTout(); }}
                                className="gf-chip touch-target min-h-11 px-4 rounded-full border border-bordure-champ text-body text-ink-100 hover:bg-surface-douce focus-ring"
                                title="Exporter toutes les transactions en CSV"
                            >
                                Exporter (CSV)
                            </button>
                        )}
                        {!etroit && (
                            <button
                                type="button"
                                onClick={() => { void handleAutoCategorizeAll('gaps'); }}
                                disabled={processing}
                                aria-label={processing ? 'Scan IA en cours' : 'Demarrer le scan IA'}
                                className="gf-chip touch-target min-h-11 px-4 rounded-full bg-primary text-dark text-body font-bold hover:bg-accent-fonce disabled:opacity-60 focus-ring"
                            >
                                {processing ? 'Catégorisation…' : 'Auto-catégoriser'}
                            </button>
                        )}
                    </span>
                }
            />

            {/* [FINTABLE-4] Import manuel — repli JAMAIS supprimé (seul chemin quand Fintable/Plaid
                est indisponible), hors du flux principal : le bouton « Importer » de l'en-tête l'ouvre.
                Ouvert d'emblée UNIQUEMENT à l'onboarding (aucune transaction, D2 activation — l'écran
                vide ne doit jamais être une impasse). */}
            {onImport && importOuvert && (
                <section aria-labelledby="import-tx-titre" className="gf-terminal-card rounded-2xl bg-surface border border-bordure p-4 lg:p-5 flex flex-col gap-3">
                    <div className="flex items-center justify-between gap-3">
                        <h2 id="import-tx-titre" className="text-body font-semibold text-ink-50">Import manuel (repli — CSV/PDF)</h2>
                        {transactions.length > 0 && <button type="button" onClick={() => setImportOuvert(false)} className="min-h-11 px-2 text-meta text-ink-300 underline underline-offset-2 focus-ring rounded-sm">Fermer</button>}
                    </div>
                    <ImportBankStatement onImport={onImport} apiKey={apiKey} />
                </section>
            )}

            {showWizard && (
                <div role="dialog" aria-modal="true" aria-labelledby="wizard-title" className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-fond/90 backdrop-blur-md animate-fade-in">
                    <div className="gf-terminal-card bg-surface border border-bordure w-full max-w-4xl max-h-[85vh] rounded-2xl shadow-2xl flex flex-col">
                        <div className="p-6 border-b border-bordure flex flex-wrap justify-between items-center gap-3 bg-surface-douce rounded-t-2xl">
                            <div>
                                <h2 id="wizard-title" className="text-xl font-bold text-texte flex items-center gap-2">
                                    Assistant de Classement
                                </h2>
                                <p className="text-meta text-ink-300 mt-1">
                                    {uncategorizedGroups.length} groupe(s) à classer. Classe-les en masse ici.
                                </p>
                                {setCategorizationRules && (
                                    <label className="mt-2 inline-flex items-center gap-2 text-meta text-ink-200 cursor-pointer">
                                        <input
                                            type="checkbox"
                                            checked={saveWizardRules}
                                            onChange={(e) => setSaveWizardRules(e.target.checked)}
                                            className="rounded-sm bg-surfaceHighlight border-bordure"
                                        />
                                        Créer aussi une règle permanente pour ces marchands
                                    </label>
                                )}
                            </div>
                            <button onClick={() => setShowWizard(false)} aria-label="Fermer l'assistant" className="gf-chip text-ink-200 hover:text-texte px-3.5 py-1.5 bg-bordure rounded-full">Terminer</button>
                        </div>

                        <div className="flex-1 overflow-y-auto p-6 space-y-2 custom-scrollbar">
                            {uncategorizedGroups.length === 0 ? (
                                <div className="text-center py-20">
                                    <Icon name="check" size={40} className="text-success-500 block mx-auto mb-2" />
                                    <h3 className="text-texte font-bold">Tout est propre !</h3>
                                    <p className="text-ink-400 text-body">Plus aucune transaction inconnue.</p>
                                </div>
                            ) : (
                                uncategorizedGroups.map((group) => (
                                    <div key={group.payee} className="gf-row flex flex-col md:flex-row items-center gap-4 p-4 bg-surface-douce rounded-xl border border-bordure hover:border-primary/30 transition-colors">
                                        <div className="flex-1">
                                            <div className="flex items-center gap-2 mb-1">
                                                <PrivateText as="div" className="font-bold text-texte text-lg">{group.payee}</PrivateText>
                                                <div className="gf-delta-down text-tiny px-2 py-0.5 rounded-full font-mono font-bold">
                                                    {group.count} trans.
                                                </div>
                                            </div>
                                            <div className="text-meta text-ink-300">
                                                {/* [A11Y-PRIVACY-TXN-TOTALS] Les montants par LIGNE étaient masqués, pas les agrégats — or le
                                                    total d'un marchand est aussi révélateur qu'une ligne. */}
                                                Total: <PrivateAmount className="text-texte font-mono">{formatCAD(group.total, { decimals: 2 })}</PrivateAmount>
                                            </div>
                                        </div>

                                        <div className="w-full md:w-auto flex gap-2">
                                            <PrivateSelect
                                                aria-label={`Catégorie pour ${maskPayee(group.payee, isPrivacyMode)}`}
                                                className="bg-fond border border-bordure rounded-lg px-3 py-2 text-body text-texte focus:border-primary outline-hidden min-w-[180px]"
                                                onChange={(e) => {
                                                    if (e.target.value) handleWizardApply(group.ids, e.target.value, group.payee);
                                                }}
                                                value=""
                                            >
                                                <option value="" disabled>Choisir une catégorie…</option>
                                                {availableCategories.map(c => (
                                                    <option key={c} value={c}>{maskCategory(c, isPrivacyMode)}</option>
                                                ))}
                                            </PrivateSelect>
                                        </div>
                                    </div>
                                ))
                            )}
                        </div>
                    </div>
                </div>
            )}

            <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_300px] gap-5 items-start">
                <div className="flex flex-col gap-4 min-w-0">
                    {outil && (
                        <section aria-label={titreOutil} className="gf-terminal-card rounded-2xl bg-surface border border-bordure p-4 lg:p-5 flex flex-col gap-3">
                            <div className="flex items-center justify-between gap-3">
                                <h2 className="text-body font-semibold text-ink-50">{titreOutil}</h2>
                                <button type="button" onClick={() => setOutil(null)} className="min-h-11 px-2 text-meta text-ink-300 underline underline-offset-2 focus-ring rounded-sm">Fermer</button>
                            </div>
                            {/* [TX-DUPLICATES] Détection de doublons — propose, ne marque jamais d'office. */}
                            {outil === 'doublons' && (
                                <DuplicatesPanel integre transactions={transactions} markedCount={markedDuplicateCount} onMarkDuplicates={handleMarkDuplicates} onUnmarkAll={handleUnmarkAllDuplicates} />
                            )}
                            {/* [TX-TRANSFERS] Virements internes — marque d'office ce qui est PROUVÉ (deux comptes
                                connus et différents), fait confirmer le reste. */}
                            {outil === 'virements' && <TransfersPanel integre transactions={transactions} onMarkTransfers={handleMarkTransfers} />}
                            {/* [TX-REVIEW] Mesure du taux réel d'erreurs — le seul moyen de vérifier l'objectif. */}
                            {outil === 'qualite' && (
                                <CategoryReviewPanel
                                    integre
                                    transactions={transactions}
                                    review={categoryReview}
                                    onChange={(next) => setAppState({ categoryReview: next })}
                                    onFixCategory={(id) => {
                                        // Amène la transaction à l'écran pour la corriger : filtre sur son marchand.
                                        // ⚠️ [finding vie privée #645] PAS en mode discret : recopier le `payee` brut
                                        // dans `filterText` le rendrait en CLAIR dans l'attribut `value` du champ.
                                        const target = transactions.find((t) => t.id === id);
                                        if (target?.payee && !isPrivacyMode) vueFiltree(() => setFilterText(target.payee));
                                    }}
                                />
                            )}
                            {outil === 'regles' && (
                            <div className="space-y-3">
                                <div className="flex flex-col sm:flex-row gap-2">
                                    <input
                                        type="text"
                                        placeholder="Texte du marchand (ex: Metro, Spotify...)"
                                        value={newPattern}
                                        onChange={e => setNewPattern(e.target.value)}
                                        onKeyDown={e => e.key === 'Enter' && handleAddRule()}
                                        aria-label="Texte du marchand a matcher"
                                        className="flex-1 bg-fond/50 border border-bordure rounded-lg px-3 py-2 text-meta text-texte focus:border-accent outline-hidden"
                                    />
                                    <PrivateSelect
                                        value={newRuleCategory}
                                        onChange={e => setNewRuleCategory(e.target.value)}
                                        aria-label="Catégorie à appliquer"
                                        className="bg-fond/50 border border-bordure rounded-lg px-3 py-2 text-meta text-texte focus:border-accent outline-hidden"
                                    >
                                        <option value="">-- Catégorie --</option>
                                        {availableCategories.map(c => <option key={c} value={c}>{maskCategory(c, isPrivacyMode)}</option>)}
                                    </PrivateSelect>
                                    <button
                                        onClick={handleAddRule}
                                        className="gf-chip px-3.5 py-2 bg-accent hover:bg-accent-fonce text-sur-accent text-meta font-bold rounded-full transition-colors"
                                    >
                                        + Ajouter
                                    </button>
                                </div>

                                {newPattern.trim().length >= 2 && (
                                    <p className="text-tiny text-ink-300">
                                        {transactions.filter(t => !t.isDuplicate && !t.isTransfer && t.status !== 'manual' && Boolean(matchUserCategorizationRule(t.payee, [{ id: 'preview', pattern: newPattern.trim(), category: newRuleCategory || 'Autre', createdAt: '' }]))).length} transaction(s) actuelle(s) correspondent à ce motif.
                                    </p>
                                )}

                                {categorizationRules.length === 0 ? (
                                    <p className="text-tiny text-ink-400 text-center py-2">Aucune règle. Crée-en une pour classer automatiquement.</p>
                                ) : (
                                    <div className="space-y-1.5 max-h-48 overflow-y-auto custom-scrollbar">
                                        {categorizationRules.map(rule => {
                                            const matchCount = transactions.filter(t => !t.isDuplicate && !t.isTransfer && Boolean(matchUserCategorizationRule(t.payee, [rule]))).length;
                                            return (
                                            <div key={rule.id} className="gf-row flex items-center gap-2 bg-fond/30 px-3 py-2 rounded-lg border border-bordure text-meta group">
                                                <span className="text-ink-200 font-bold flex-1 truncate">"<PrivateText quoi="marchand">{rule.pattern}</PrivateText>"</span>
                                                <span className="text-tiny font-mono text-ink-400 shrink-0">{matchCount}×</span>
                                                <Icon name="chevron-right" size={12} className="text-ink-500 hidden sm:inline shrink-0" />
                                                <PrivateText quoi="categorie" className="text-ink-100 bg-bordure px-2 py-0.5 rounded-sm font-bold truncate max-w-[120px]">{rule.category}</PrivateText>
                                                <button onClick={() => handleApplyRuleNow(rule)} aria-label={`Appliquer la règle ${maskPayee(rule.pattern, isPrivacyMode)}`} className="md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100 text-ink-300 hover:text-primary transition-[opacity,color] text-tiny font-bold ml-1">Appliquer</button>
                                                <button onClick={() => setConfirmDeleteRuleId(rule.id)} aria-label={`Supprimer la règle ${maskPayee(rule.pattern, isPrivacyMode)}`} className="md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100 inline-flex text-danger-400 hover:text-danger-500 transition-[opacity,color] ml-1 p-2 -m-1"><Icon name="close" size={13} /></button>
                                            </div>
                                            );
                                        })}
                                    </div>
                                )}
                            </div>
                            )}
                            {outil === 'selection' && (
                                <p className="text-meta text-ink-300">Coche des lignes dans la liste (Maj-clic pour une plage), puis exclus-les des calculs.</p>
                            )}
                        </section>
                    )}

                    <ConfirmModal
                        isOpen={confirmDeleteRuleId !== null}
                        title="Supprimer cette règle ?"
                        message="Les prochaines transactions ne seront plus classées automatiquement par cette règle."
                        confirmLabel="Supprimer"
                        onConfirm={() => {
                            if (confirmDeleteRuleId) handleDeleteRule(confirmDeleteRuleId);
                            setConfirmDeleteRuleId(null);
                        }}
                        onCancel={() => setConfirmDeleteRuleId(null)}
                    />

                    {processing && (
                        <div role="status" aria-live="polite" className="bg-fond/80 border border-succes-texte/30 rounded-lg p-3 font-mono text-tiny text-succes-texte h-32 overflow-y-auto custom-scrollbar flex flex-col-reverse shadow-inner">
                            <div ref={logsEndRef} />
                            {liveLogs.map((log, i) => (
                                <div key={i} className="opacity-90">{`> ${log}`}</div>
                            ))}
                            <div className="sticky bottom-0 bg-fond/90 pb-2 border-t border-succes-texte/30 pt-2 flex items-center justify-between">
                                <span className="animate-pulse">Catégorisation en cours…</span>
                                <span>{progressStatus.current}/{progressStatus.total}</span>
                            </div>
                        </div>
                    )}


                    {recurringDraft && (
                        <section
                            role="region"
                            aria-label="Marquer comme charge récurrente"
                            className="gf-terminal-card rounded-2xl border border-bordure-champ bg-surface p-3.5 lg:p-4 space-y-3"
                        >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <p className="text-body font-semibold text-ink-50">
                                    Marquer comme charge récurrente ·{' '}
                                    <PrivateAmount className="font-mono">{formatCAD(Math.abs(recurringDraft.tx.amount))}</PrivateAmount>
                                </p>
                                <button
                                    type="button"
                                    onClick={() => setRecurringDraft(null)}
                                    className="touch-target min-h-11 px-3 rounded-full border border-bordure bg-fond text-meta text-ink-300 hover:text-ink-50 focus-ring"
                                >
                                    Annuler
                                </button>
                            </div>
                            <form onSubmit={handleSaveRecurringDraft} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_auto_auto_auto] gap-2.5 items-end">
                                <div className="flex flex-col gap-1">
                                    <label htmlFor="tx-recurring-name" className="text-tiny font-medium text-ink-300">
                                        Nom affiché
                                    </label>
                                    <input
                                        id="tx-recurring-name"
                                        type="text"
                                        value={recurringDraft.name}
                                        onChange={(e) => setRecurringDraft((prev) => prev ? { ...prev, name: e.target.value } : null)}
                                        aria-label="Nom de la charge récurrente"
                                        required
                                        className="touch-target min-h-11 w-full rounded-xl border border-bordure-champ bg-fond px-3 py-1.5 text-body text-ink-50 focus-ring"
                                    />
                                </div>
                                <div className="flex items-center gap-1.5" role="group" aria-label="Type de charge récurrente">
                                    <button
                                        type="button"
                                        aria-pressed={recurringDraft.kind === 'fixe'}
                                        onClick={() => setRecurringDraft((prev) => prev ? { ...prev, kind: 'fixe' } : null)}
                                        className={`touch-target min-h-11 px-3 py-1.5 rounded-xl border text-tiny font-semibold transition-colors focus-ring ${
                                            recurringDraft.kind === 'fixe'
                                                ? 'border-bordure-champ bg-surface-douce text-ink-50'
                                                : 'border-bordure bg-fond text-ink-400 hover:text-ink-200'
                                        }`}
                                    >
                                        Charge fixe
                                    </button>
                                    <button
                                        type="button"
                                        aria-pressed={recurringDraft.kind === 'abonnement'}
                                        onClick={() => setRecurringDraft((prev) => prev ? { ...prev, kind: 'abonnement' } : null)}
                                        className={`touch-target min-h-11 px-3 py-1.5 rounded-xl border text-tiny font-semibold transition-colors focus-ring ${
                                            recurringDraft.kind === 'abonnement'
                                                ? 'border-bordure-champ bg-surface-douce text-ink-50'
                                                : 'border-bordure bg-fond text-ink-400 hover:text-ink-200'
                                        }`}
                                    >
                                        Abonnement
                                    </button>
                                </div>
                                <div className="flex flex-col gap-1">
                                    <label htmlFor="tx-recurring-cadence" className="text-tiny font-medium text-ink-300">
                                        Fréquence
                                    </label>
                                    <select
                                        id="tx-recurring-cadence"
                                        value={recurringDraft.cadence}
                                        onChange={(e) => setRecurringDraft((prev) => prev ? { ...prev, cadence: e.target.value as SubscriptionCadence } : null)}
                                        aria-label="Fréquence de la charge récurrente"
                                        className="touch-target min-h-11 rounded-xl border border-bordure-champ bg-fond px-3 py-1.5 text-body text-ink-50 focus-ring"
                                    >
                                        {RECURRING_CADENCE_OPTIONS.map((opt) => (
                                            <option key={opt.value} value={opt.value}>{opt.label}</option>
                                        ))}
                                    </select>
                                </div>
                                <button
                                    type="submit"
                                    disabled={!recurringDraft.name.trim()}
                                    className="touch-target min-h-11 px-4 py-1.5 rounded-full border border-bordure-champ bg-surface-douce text-tiny font-bold text-ink-50 hover:bg-fond disabled:opacity-50 focus-ring"
                                >
                                    Enregistrer
                                </button>
                            </form>
                        </section>
                    )}

                    {pendingRulePrompt && (
                        <section
                            role="region"
                            aria-label="Apprentissage automatique"
                            className="gf-terminal-card rounded-2xl border border-primary/35 bg-primary/10 p-3.5 lg:p-4 flex flex-wrap items-center justify-between gap-3"
                        >
                            <p className="text-body text-ink-100">
                                Toujours classer «{' '}
                                <PrivateText quoi="marchand" className="font-semibold text-texte">{pendingRulePrompt.pattern}</PrivateText>
                                {' » en '}
                                <PrivateText quoi="categorie" className="font-semibold text-texte">{pendingRulePrompt.category}</PrivateText>
                                {' ?'}
                            </p>
                            <div className="flex flex-wrap items-center gap-2">
                                <button
                                    type="button"
                                    onClick={handleAcceptPendingRule}
                                    className="touch-target min-h-11 px-4 rounded-full bg-primary text-dark text-meta font-bold hover:bg-accent-fonce focus-ring"
                                >
                                    {pendingRulePrompt.matchingCount > 0
                                        ? `Créer la règle (+${pendingRulePrompt.matchingCount} dans l'historique)`
                                        : 'Créer la règle'}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setPendingRulePrompt(null)}
                                    className="touch-target min-h-11 px-3.5 rounded-full border border-bordure bg-surface text-meta text-ink-200 hover:text-texte focus-ring"
                                >
                                    Seulement cette ligne
                                </button>
                            </div>
                        </section>
                    )}

                    {reclassifySummary && (
                        <section
                            role="status"
                            aria-live="polite"
                            aria-label="Résumé du reclassement"
                            className="gf-terminal-card rounded-2xl border border-bordure bg-surface p-3.5 lg:p-4 flex flex-wrap items-center justify-between gap-3"
                        >
                            <div className="space-y-0.5 text-meta text-ink-200">
                                <p className="text-body font-semibold text-texte">
                                    {reclassifySummary.totalChanged} transaction(s) mise(s) à jour
                                </p>
                                <p>
                                    {reclassifySummary.byRulesAndHistory} par règles/historique · {reclassifySummary.byAi} par IA · {reclassifySummary.transfersMarked} virement(s) · {reclassifySummary.manualPreserved} correction(s) manuelle(s) préservée(s)
                                </p>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                                {reclassifySummary.needsReviewAfter > 0 && (
                                    <button
                                        type="button"
                                        onClick={() => { vueFiltree(() => setQuickFilter('TO_REVIEW')); }}
                                        className="touch-target min-h-11 px-3.5 rounded-full border border-warning-400/35 bg-warning-500/10 text-warning-400 text-meta font-semibold focus-ring"
                                    >
                                        Voir les {reclassifySummary.needsReviewAfter} à vérifier
                                    </button>
                                )}
                                {lastReclassifyBackup && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setTransactions(lastReclassifyBackup);
                                            setLastReclassifyBackup(null);
                                            setReclassifySummary(null);
                                            showToast('Reclassement annulé', 'info');
                                        }}
                                        className="touch-target min-h-11 px-3.5 rounded-full border border-bordure bg-surface-douce text-meta text-ink-100 hover:text-texte focus-ring"
                                    >
                                        Annuler le reclassement
                                    </button>
                                )}
                                <button
                                    type="button"
                                    onClick={() => setReclassifySummary(null)}
                                    className="touch-target min-h-11 px-2 text-meta text-ink-300 underline underline-offset-2 focus-ring rounded-sm"
                                >
                                    Fermer
                                </button>
                            </div>
                        </section>
                    )}

                    {/* [REFONTE-NAV-L5] Ancre du deep-link Budget → Transactions : usePendingFocus scrolle
                        vers `category:<nom>` — l'attribut suit la catégorie filtrée (posée à l'arrivée). */}
                    <div data-focus-section={`category:${selectedCategory}`} className="flex flex-col gap-4">
                    <section aria-label="Historique des transactions" className={etroit ? 'flex flex-col gap-3' : 'gf-terminal-card rounded-2xl bg-surface border border-bordure overflow-hidden'}>
                        <div className={etroit ? 'flex flex-col gap-3' : 'flex items-center gap-2.5 px-4 py-3.5 border-b border-bordure bg-surface-douce/30 flex-wrap'}>
                            <label className={`gf-omnibox-pill flex items-center gap-2.5 min-h-11 px-3.5 text-ink-400 ${etroit ? 'w-full' : 'flex-1 min-w-[220px]'}`}>
                                <Icon name="search" size={16} />
                                <input
                                    type="search"
                                    placeholder="Rechercher un marchand, un montant…"
                                    aria-label="Rechercher dans les transactions"
                                    className="champ-nu flex-1 min-w-0 bg-transparent border-0 text-body text-ink-100 placeholder-ink-400 outline-hidden"
                                    value={filterText}
                                    onChange={(e) => vueFiltree(() => setFilterText(e.target.value))}
                                />
                            </label>
                            <div className={`flex items-center gap-2 overflow-x-auto no-scrollbar ${etroit ? '-mx-6 px-6 scrollbar-hide' : 'shrink-0'}`}>
                                <span className="relative shrink-0">
                                    <select
                                        aria-label="Filtre par catégorie"
                                        className={`champ-nu gf-chip touch-target appearance-none min-h-11 pl-3.5 pr-7 rounded-full border text-[13px] max-w-[240px] cursor-pointer focus-ring ${selectedCategory !== 'All' ? 'gf-chip-active bg-primary/15 border-primary/60 text-ink-50' : 'bg-surfaceHighlight border-bordure text-ink-100'}`}
                                        value={selectedCategory}
                                        onChange={(e) => vueFiltree(() => setSelectedCategory(e.target.value))}
                                    >
                                        <option value="All">Toutes catégories</option>
                                        <option value="Uncategorized">À classer</option>
                                        <option value="Transfert">Transferts</option>
                                        {availableCategories.map(c => <option key={c} value={c}>{c}</option>)}
                                    </select>
                                    <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[10px] text-ink-300" aria-hidden="true">▾</span>
                                </span>
                                <button
                                    type="button"
                                    onClick={() => vueFiltree(() => setQuickFilter(quickFilter === 'TO_REVIEW' ? 'NONE' : 'TO_REVIEW'))}
                                    aria-pressed={quickFilter === 'TO_REVIEW'}
                                    className={`${pastille} ${quickFilter === 'TO_REVIEW' ? 'bg-warning-400 border-warning-400 text-dark font-semibold' : 'gf-delta-amber border-warning-400/35 text-warning-400 font-semibold'}`}
                                >
                                    À vérifier · {aVerifier}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => vueFiltree(() => setMasquerVirements((m) => !m))}
                                    aria-pressed={masquerVirements}
                                    className={`${pastille} ${masquerVirements ? 'gf-chip-active bg-ink-50 border-ink-50 text-dark font-semibold' : 'border-bordure text-ink-200'}`}
                                >
                                    Masquer les virements
                                </button>
                                {markedDuplicateCount > 0 && (
                                    <button
                                        type="button"
                                        onClick={() => vueFiltree(() => setShowDuplicates(p => !p))}
                                        aria-pressed={showDuplicates}
                                        title={showDuplicates
                                            ? 'Masquer à nouveau les transactions exclues des calculs'
                                            : 'Ces transactions existent toujours : elles sont seulement exclues des calculs et cachées de la liste'}
                                        className={`touch-target gf-chip inline-flex items-center px-3 py-1.5 rounded-full text-meta font-bold transition-colors border whitespace-nowrap ${showDuplicates ? 'bg-warning-500/20 border-warning-500 text-warning-400' : 'bg-surface-douce border-bordure text-ink-300'}`}
                                    >
                                        {markedDuplicateCount} exclue{markedDuplicateCount > 1 ? 's' : ''} — {showDuplicates ? 'masquer' : 'afficher'}
                                    </button>
                                )}
                                {/* [REFONTE-NAV-L5] Cross-link sobre : la catégorie filtrée a un poste budget
                                    du même nom → ouvrir le Budget scrollé sur ce poste (navigateWithFocus).
                                    Affiché SEULEMENT si le poste existe (pas de lien vers un poste absent). */}
                                {selectedCategory !== 'All' && budgetItems.some(b => b.name === selectedCategory) && (
                                    <button
                                        type="button"
                                        onClick={() => navigateWithFocus(Tab.BUDGET, `poste:${selectedCategory}`)}
                                        title={`Ouvrir le poste « ${selectedCategory} » dans le Budget`}
                                        className="touch-target gf-chip inline-flex items-center px-3 py-1.5 rounded-full text-meta font-medium border border-info-500/30 bg-info-500/10 text-info-400 hover:text-texte transition-colors whitespace-nowrap focus-ring"
                                    >
                                        Voir au budget →
                                    </button>
                                )}
                                {/* [A11Y-PRIVACY-TXN-TOTALS] Σ de la vue filtrée : agrégat = donnée privée. */}
                                {!etroit && (
                                    <PrivateAmount className="px-2.5 py-1 rounded-full gf-delta-neutral font-mono text-[12px] font-semibold text-ink-200 whitespace-nowrap tabular-nums">{`Σ ${formatCAD(filteredSum, { decimals: 2 })}`}</PrivateAmount>
                                )}
                            </div>
                        </div>

                        {etroit && resumeMois}
                        {etroit && aClasser}

                        {/* [TX-SELECTION-SANS-ACTION] La sélection multiple existait (case par ligne,
                            plage au Maj-clic, « tout sélectionner » de la page) mais ne pouvait RIEN faire
                            d'autre que re-catégoriser : aucun libellé ne disait ce qu'elle permettait, et
                            aucune action d'exclusion ne s'y branchait. Or `markTransactionsAsDuplicate` est
                            PUR et accepte n'importe quels ids — la capacité existait dans le modèle, il
                            manquait le point d'entrée. Mesuré le 2026-09-14 : le SEUL chemin vers
                            `isDuplicate` était `DuplicatesPanel`, qui n'affiche que les groupes trouvés par
                            le DÉTECTEUR — donc une ligne au montant faux, doublon de RIEN, était
                            définitivement inatteignable (44 lignes réelles dans ce cas).
                            ⚠️ Le libellé dit l'EFFET (« exclure des calculs »), pas le nom du champ : la
                            raison d'exclure n'est pas toujours un doublon. L'annulation reste celle qui
                            existe déjà (« Annuler tous les marquages » du panneau Doublons). */}
                        {selectedIds.size > 0 && (
                            <div
                                role="region"
                                aria-label="Actions sur la sélection"
                                className={`flex flex-wrap items-center gap-2 px-3 py-2 rounded-xl border border-primary/30 bg-primary/10 ${etroit ? '' : 'mx-4 my-3'}`}
                            >
                                <span className="text-meta font-bold text-ink-100">
                                    {selectedIds.size} sélectionnée{selectedIds.size > 1 ? 's' : ''}
                                </span>
                                {selectedIds.size < filteredTransactions.length && (
                                    <button
                                        type="button"
                                        onClick={() => setSelectedIds(new Set(filteredTransactions.map(t => t.id)))}
                                        className="touch-target gf-chip px-3 py-1.5 rounded-full text-meta font-bold bg-surface-douce border border-bordure text-ink-200 hover:text-ink-50 transition-colors focus-ring"
                                    >
                                        Sélectionner les {filteredTransactions.length} filtrées
                                    </button>
                                )}
                                <button
                                    type="button"
                                    onClick={() => { handleMarkDuplicates([...selectedIds]); setSelectedIds(new Set()); }}
                                    title="Les lignes restent dans l'historique mais sortent du solde, du budget et des revenus. Réversible."
                                    className="touch-target gf-chip px-3 py-1.5 rounded-full text-meta font-bold bg-warning-600 text-dark focus-ring"
                                >
                                    Exclure des calculs
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setSelectedIds(new Set())}
                                    className="touch-target gf-chip px-3 py-1.5 rounded-full text-meta bg-surface-douce border border-bordure text-ink-300 hover:text-ink-100 transition-colors focus-ring"
                                >
                                    Désélectionner
                                </button>
                                <span className="text-meta text-ink-400 basis-full">
                                    Rien n&apos;est effacé : les lignes restent visibles, simplement hors du solde,
                                    du budget et des revenus. Annulable dans le panneau « Doublons ».
                                </span>
                            </div>
                        )}

                        {filteredTransactions.length === 0 ? (
                            <EmptyState
                                variant="subtle"
                                icon={<Icon name="search" size={30} />}
                                title="Aucune transaction"
                                description={transactions.length === 0
                                    ? (onImport
                                        ? 'Aucune transaction pour l’instant — importe un relevé bancaire (CSV/PDF) via « Import manuel » en haut de page.'
                                        : 'Aucune transaction enregistrée pour l’instant.')
                                    : 'Aucune transaction ne correspond aux filtres actuels.'}
                                cta={transactions.length > 0 && (
                                    <button
                                        type="button"
                                        onClick={() => { setFilterText(''); setSelectedCategory('All'); setQuickFilter('NONE'); setMasquerVirements(false); setPlus(0); }}
                                        className="gf-chip px-3 py-1.5 rounded-full text-meta font-bold bg-surface-douce border border-bordure text-ink-200 hover:text-ink-50 transition-colors focus-ring"
                                    >
                                        Réinitialiser les filtres
                                    </button>
                                )}
                            />
                        ) : etroit ? (
                            <div className="flex flex-col">
                                <div className="flex items-center justify-between py-2 text-[11px] font-semibold tracking-[0.06em] uppercase text-ink-400">
                                    <span>{visiblesTx.length} sur {filteredTransactions.length}</span>
                                    <PrivateAmount className="font-mono normal-case tracking-normal tabular-nums">{`Σ ${formatCAD(filteredSum, { decimals: 2 })}`}</PrivateAmount>
                                </div>
                                <ul role="list" aria-label={`${filteredTransactions.length} transactions`}>
                                    {jours.map((j) => (
                                        <li key={j.date}>
                                            <div className="flex items-center justify-between pt-3 pb-2 border-b border-bordure text-meta">
                                                <span className="font-semibold text-ink-200">{j.libelle}</span>
                                                <PrivateAmount className="font-mono text-ink-400 tabular-nums">{formatSigned(j.total, { withCurrency: true, decimals: 2 })}</PrivateAmount>
                                            </div>
                                            <ul>
                                                {j.lignes.map((t) => {
                                                    const isUncat = isUncategorizedCategory(t.category);
                                                    const needsReview = isTransactionNeedsReview(t);
                                                    return (
                                                        <li key={t.id} className={`gf-row gf-cv-row flex items-center gap-3 py-2.5 px-2 -mx-2 rounded-lg border-b border-bordure transition-colors ${selectedIds.has(t.id) ? 'bg-primary/10' : ''}`}>
                                                            {modeSelection && (
                                                                <input
                                                                    type="checkbox"
                                                                    checked={selectedIds.has(t.id)}
                                                                    onChange={() => handleSelectOne(t.id, false)}
                                                                    aria-label={rowControlLabel('Sélectionner', t.payee, t.date, t.id, isPrivacyMode)}
                                                                    className="rounded-sm bg-surfaceHighlight shrink-0"
                                                                />
                                                            )}
                                                            <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ background: couleurCategorie(t.category) }} aria-hidden="true" />
                                                            <span className="flex-1 min-w-0 flex flex-col">
                                                                <PrivateText className="text-body font-medium text-ink-50 truncate">{t.payee}</PrivateText>
                                                                <span className="flex items-center gap-1 text-meta text-ink-400">
                                                                    {/* ⚠️ [PRIV-CATEGORIE-MASQUEE] `PrivateSelect` : la catégorie s'ÉDITE (toucher le libellé ouvre la liste). */}
                                                                    <PrivateSelect
                                                                        aria-label={rowControlLabel('Catégorie de', t.payee, t.date, t.id, isPrivacyMode)}
                                                                        className={`champ-nu appearance-none field-sizing-content bg-transparent border-0 p-0 text-meta cursor-pointer max-w-[60%] truncate ${needsReview ? 'text-warning-400' : 'text-ink-400'}`}
                                                                        value={t.category}
                                                                        onChange={(e) => updateCategory(t.id, e.target.value)}
                                                                    >
                                                                        {!availableCategories.includes(t.category) && <option value={t.category}>{t.category}</option>}
                                                                        {availableCategories.map(c => <option key={c} value={c}>{c}</option>)}
                                                                    </PrivateSelect>
                                                                    {!isUncat && needsReview && (
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => handleVerifyTransaction(t.id)}
                                                                            aria-label={rowControlLabel('Confirmer la catégorie de', t.payee, t.date, t.id, isPrivacyMode)}
                                                                            title="Proposition automatique — cliquer pour confirmer"
                                                                            className="touch-target min-h-11 px-1.5 text-[11px] font-semibold text-warning-400 hover:text-success-400 focus-ring rounded-sm shrink-0"
                                                                        >
                                                                            À vérifier ✓
                                                                        </button>
                                                                    )}
                                                                    {/* [PH4E-OWNER-EDIT] attribution couple — dépenses seulement. */}
                                                                    {isCouple && t.amount < 0 && !t.isTransfer && (
                                                                        <>
                                                                            <span aria-hidden="true">·</span>
                                                                            <select
                                                                                aria-label={rowControlLabel('Conjoint propriétaire de', t.payee, t.date, t.id, isPrivacyMode)}
                                                                                className="champ-nu appearance-none field-sizing-content bg-transparent border-0 p-0 text-meta text-ink-400 cursor-pointer"
                                                                                value={t.ownerId === 0 ? '0' : t.ownerId === 1 ? '1' : 'auto'}
                                                                                onChange={(e) => updateOwner(t.id, e.target.value === 'auto' ? undefined : (e.target.value === '0' ? 0 : 1))}
                                                                            >
                                                                                <option value="auto">Auto</option>
                                                                                <option value="0">{ownerFirstName(0)}</option>
                                                                                <option value="1">{ownerFirstName(1)}</option>
                                                                            </select>
                                                                        </>
                                                                    )}
                                                                </span>
                                                            </span>
                                                            <span className="inline-flex items-center gap-1.5 shrink-0">
                                                                {renderRecurringButton(t, true)}
                                                                <PrivateAmount className={`font-mono font-bold whitespace-nowrap tabular-nums ${t.isTransfer ? 'px-2 py-0.5 rounded-full gf-delta-neutral text-ink-300 text-[12px]' : t.amount > 0 ? 'px-2 py-0.5 rounded-full gf-delta-up text-success-400 text-[12px]' : 'text-ink-50'}`}>
                                                                    {`${signe(t.amount)}${formatCAD(t.amount, { decimals: 2 })}`}
                                                                </PrivateAmount>
                                                            </span>
                                                        </li>
                                                    );
                                                })}
                                            </ul>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        ) : (
                            <table className="w-full text-left border-collapse text-body">
                                <caption className="sr-only">Liste des {filteredTransactions.length} transactions filtrees</caption>
                                <thead>
                                    <tr className="text-[11px] font-semibold tracking-[0.06em] uppercase text-ink-400 bg-surface-douce/40">
                                        {modeSelection && (
                                            <th className="pl-4 w-8">
                                                <input
                                                    type="checkbox"
                                                    aria-label="Sélectionner toutes les transactions de la page"
                                                    className="rounded-sm bg-surfaceHighlight border-bordure"
                                                    checked={selectedIds.size > 0 && selectedIds.size >= visiblesTx.length}
                                                    ref={(el) => {
                                                        if (el) el.indeterminate = selectedIds.size > 0 && selectedIds.size < visiblesTx.length;
                                                    }}
                                                    onChange={(e) => setSelectedIds(e.target.checked ? new Set(visiblesTx.map(t => t.id)) : new Set())}
                                                />
                                            </th>
                                        )}
                                        {([['date', 'Date', 'px-4'], ['payee', 'Marchand', 'px-2'], ['category', 'Catégorie', 'px-2']] as const).map(([k, label, pad]) => (
                                            <th key={k} className={`${pad} h-10 font-semibold`} aria-sort={sortKey === k ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                                {/* PH4-TX — tri par colonne ; la flèche n'apparaît que hors du tri par défaut (date, récent d'abord). */}
                                                <button type="button" onClick={() => toggleSort(k)} className="uppercase tracking-[0.06em] font-semibold hover:text-ink-50 focus-ring rounded-sm">
                                                    {label}{sortKey === k && !(k === 'date' && sortDir === 'desc') && <span aria-hidden="true"> {sortDir === 'asc' ? '▲' : '▼'}</span>}
                                                </button>
                                            </th>
                                        ))}
                                        {isCouple && <th className="px-2 font-semibold">Conjoint</th>}
                                        <th className="px-4 font-semibold text-right" aria-sort={sortKey === 'amount' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                                            <button type="button" onClick={() => toggleSort('amount')} className="uppercase tracking-[0.06em] font-semibold hover:text-ink-50 focus-ring rounded-sm">
                                                Montant{sortKey === 'amount' && <span aria-hidden="true"> {sortDir === 'asc' ? '▲' : '▼'}</span>}
                                            </button>
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {visiblesTx.map((t) => {
                                        const isUncat = isUncategorizedCategory(t.category);
                                        const needsReview = isTransactionNeedsReview(t);
                                        return (
                                            <tr
                                                key={t.id}
                                                className={`gf-row gf-cv-row h-12 border-t border-bordure transition-colors ${selectedIds.has(t.id) ? 'bg-primary/10' : ''}`}
                                                // En mode sélection, un clic sur la ligne la coche (Maj-clic = plage), sauf sur ses contrôles.
                                                onClick={modeSelection ? (e) => { if (!['BUTTON', 'SELECT', 'OPTION', 'INPUT'].includes((e.target as HTMLElement).tagName)) handleSelectOne(t.id, e.shiftKey); } : undefined}
                                            >
                                                {modeSelection && (
                                                    <td className="pl-4">
                                                        {/* UI6 (a11y) : checkbox pilotable au clavier ; shiftKey lu sur onClick pour la
                                                            sélection par plage (Maj-clic). onChange no-op = input contrôlé sans warning. */}
                                                        <input
                                                            type="checkbox"
                                                            checked={selectedIds.has(t.id)}
                                                            onChange={() => { /* géré par onClick (porte shiftKey) */ }}
                                                            onClick={(e) => { e.stopPropagation(); handleSelectOne(t.id, e.shiftKey); }}
                                                            aria-label={rowControlLabel('Sélectionner', t.payee, t.date, t.id, isPrivacyMode)}
                                                            className="rounded-sm bg-surfaceHighlight"
                                                        />
                                                    </td>
                                                )}
                                                <td className="px-4 font-mono text-[13px] text-ink-400 whitespace-nowrap tabular-nums">{t.date}</td>
                                                <td className="px-2 text-ink-100 max-w-0 w-full truncate font-medium"><PrivateText>{t.payee}</PrivateText></td>
                                                <td className="px-2">
                                                    {/* ⚠️ [PRIV-CATEGORIE-MASQUEE] `PrivateSelect`, pas `PrivateText` : la
                                                        catégorie s'ÉDITE — la pastille de la maquette EST la liste. */}
                                                    <span className="inline-flex items-center gap-1.5">
                                                        <span className="relative inline-flex items-center">
                                                            <span className="pointer-events-none absolute left-2.5 w-2 h-2 rounded-sm" style={{ background: couleurCategorie(t.category) }} aria-hidden="true" />
                                                            <PrivateSelect
                                                                aria-label={rowControlLabel('Catégorie de', t.payee, t.date, t.id, isPrivacyMode)}
                                                                className={`champ-nu touch-target appearance-none field-sizing-content min-h-11 pl-6 pr-2.5 rounded-full border bg-surfaceHighlight text-[13px] cursor-pointer max-w-[220px] ${needsReview ? 'border-warning-400/50 text-warning-400' : 'border-bordure text-ink-200'}`}
                                                                value={t.category}
                                                                onChange={(e) => updateCategory(t.id, e.target.value)}
                                                            >
                                                                {!availableCategories.includes(t.category) && <option value={t.category}>{t.category}</option>}
                                                                {availableCategories.map(c => <option key={c} value={c}>{c}</option>)}
                                                            </PrivateSelect>
                                                        </span>
                                                        {!isUncat && needsReview && (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleVerifyTransaction(t.id)}
                                                                aria-label={rowControlLabel('Confirmer la catégorie de', t.payee, t.date, t.id, isPrivacyMode)}
                                                                title="Catégorie incertaine — cliquer pour confirmer"
                                                                className="touch-target min-h-11 px-2 text-[11px] font-semibold text-warning-400 hover:text-success-400 focus-ring rounded-sm whitespace-nowrap shrink-0"
                                                            >
                                                                À vérifier ✓
                                                            </button>
                                                        )}
                                                    </span>
                                                </td>
                                                {isCouple && (
                                                    <td className="px-2">
                                                        {/* [PH4E-OWNER-EDIT] override de l'attribution couple ; « Auto » = par type de poste.
                                                            SEULEMENT sur les DÉPENSES : revenus/transferts ignorés par le calcul. */}
                                                        {t.amount < 0 && !t.isTransfer ? (
                                                            <select
                                                                aria-label={rowControlLabel('Conjoint propriétaire de', t.payee, t.date, t.id, isPrivacyMode)}
                                                                className="champ-nu touch-target appearance-none bg-transparent border-0 min-h-11 text-meta text-ink-300 cursor-pointer focus-ring rounded-sm"
                                                                value={t.ownerId === 0 ? '0' : t.ownerId === 1 ? '1' : 'auto'}
                                                                onChange={(e) => updateOwner(t.id, e.target.value === 'auto' ? undefined : (e.target.value === '0' ? 0 : 1))}
                                                            >
                                                                <option value="auto">Auto</option>
                                                                <option value="0">{ownerFirstName(0)}</option>
                                                                <option value="1">{ownerFirstName(1)}</option>
                                                            </select>
                                                        ) : (
                                                            <span className="text-meta text-ink-400" title="L'attribution par conjoint ne s'applique qu'aux dépenses">—</span>
                                                        )}
                                                    </td>
                                                )}
                                                <td className="px-4 text-right whitespace-nowrap">
                                                    <span className="inline-flex items-center justify-end gap-2">
                                                        {renderRecurringButton(t, false)}
                                                        <PrivateAmount className={`font-mono tabular-nums ${t.isTransfer ? 'px-2 py-0.5 rounded-full gf-delta-neutral text-ink-300 text-[12px] font-semibold' : t.amount > 0 ? 'px-2 py-0.5 rounded-full gf-delta-up text-success-400 text-[12px] font-semibold' : 'font-semibold text-ink-50'}`}>
                                                            {`${signe(t.amount)}${formatCAD(t.amount, { decimals: 2 })}`}
                                                        </PrivateAmount>
                                                    </span>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}

                        {filteredTransactions.length > 0 && (
                            <div className={`flex items-center justify-between gap-3 ${etroit ? 'justify-center pt-3' : 'px-4 py-3 border-t border-bordure bg-surface-douce/20'}`}>
                                {!etroit && <span className="font-mono text-meta text-ink-400">{visiblesTx.length} sur {filteredTransactions.length}</span>}
                                {visiblesTx.length < filteredTransactions.length && (
                                    <button type="button" onClick={() => setPlus((n) => n + 1)} className="min-h-11 px-2 text-[13px] text-ink-100 underline underline-offset-2 focus-ring rounded-sm">
                                        Afficher plus
                                    </button>
                                )}
                            </div>
                        )}
                    </section>
                    </div>
                    {etroit && outils}
                </div>

                {!etroit && (
                    <div className="flex flex-col gap-5 min-w-0">
                        {resumeMois}
                        {outils}
                        {aClasser}
                    </div>
                )}
            </div>
        </div>
    );
};
