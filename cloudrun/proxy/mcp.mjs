// cloudrun/proxy/mcp.mjs
// Serveur MCP Streamable HTTP (2025-11-25) + OAuth 2.1 (PKCE S256 + DCR + oauthReplay)
// basé sur `@ecosystem-hubperso/mcp-core` et les moteurs TS purs (`engines.bundle.mjs`).
// Zéro lecture de `process.env` ici : les secrets/configs sont injectés via `opts`.

import { createHash } from 'node:crypto';
import {
    MCP_PROTOCOL_LATEST,
    MCP_PROTOCOL_VERSIONS,
    handleMcpRequest,
    redirectUriAdmises,
    sanitizeAgainstPromptInjection,
} from './mcp-core/index.mjs';
import * as engines from './engines.bundle.mjs';

export { MCP_PROTOCOL_LATEST, MCP_PROTOCOL_VERSIONS };
export const redirectUriAdmisesFinance = redirectUriAdmises;

export function resetMcpTestState() {
    // Géré par oauth-mcp-core.mjs via resetOauthTestState() si appelé depuis relais.mjs.
}

export const FINANCEAI_MCP_TOOLS = [
    {
        name: 'financeai_overview',
        description:
            'Vue globale en direct des finances : liquidités bancaires (CAD), valeur du portefeuille de placements avec variations, flux du mois, opérations à classer, objectif retraite, coûts IA (aiSpendGuard), ponts CarAI/DriveAI et alertes écosystème.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'financeai_holdings',
        description:
            'Liste complète des placements avec cours en direct, quantité, devise et valeur convertie en dollars canadiens.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'financeai_bank_accounts',
        description:
            'Comptes bancaires en direct depuis Fintable (soldes chèques, épargne, crédit, placement) et solde manuel éventuel.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'financeai_transactions',
        description:
            'Recherche les transactions récentes par texte (marchand/catégorie/note), catégorie exacte, statut non vérifié (unverifiedOnly) ou plage de dates YYYY-MM-DD (max 50 résultats).',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                category: { type: 'string' },
                from: { type: 'string' },
                to: { type: 'string' },
                unverifiedOnly: { type: 'boolean' },
                limit: { type: 'number' },
            },
        },
    },
    {
        name: 'financeai_budget',
        description:
            'Postes du budget configurés, dépenses réelles du mois en cours par catégorie et prévision mensuelle complète (computeMonthlyBudgetForecast).',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'financeai_debts_and_bills',
        description:
            'Dettes, prêts, taux d’intérêt et abonnements ou factures récurrentes épinglées.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'financeai_plan_and_tax',
        description:
            'Plan financier complet : objectif retraite (RRQ/PSV), objectifs financiers, immobilier, voyages, événements de vie, soldes initiaux et hypothèses de projection.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'financeai_market_and_valoria',
        description:
            'Cours boursier / crypto en direct (Yahoo Finance converti en CAD), taux Banque du Canada, courbe GoC 2Y/10Y, dépôts SEC EDGAR officiels, indice Valoria et calcul PBR/ACB des comptes imposables.',
        inputSchema: {
            type: 'object',
            properties: {
                symbol: { type: 'string' },
                tickers: { type: 'array', items: { type: 'string' } },
            },
        },
    },
    {
        name: 'financeai_tax_and_room',
        description:
            'Calcule la situation fiscale Québec/Canada 2026 par contribuable (impôt fédéral/QC, RRQ, RQAP, AE, taux marginal/moyen) et les droits de cotisation CELI / REER / CELIAPP disponibles.',
        inputSchema: {
            type: 'object',
            properties: {
                year: { type: 'number' },
                birthYear: { type: 'number' },
                arrivalYear: { type: 'number' },
                currentCeliBalance: { type: 'number' },
            },
        },
    },
    {
        name: 'financeai_simulate_trajectory',
        description:
            'Simule la trajectoire patrimoniale complète (BASE, LIBERTE_55, STRESS, COMPOUND_STRESS) avec Monte Carlo optionnel, scénarios what-if et calculateur de décision immobilière (evaluateRealEstateDecision).',
        inputSchema: {
            type: 'object',
            properties: {
                years: { type: 'number' },
                scenario: { type: 'string', enum: ['BASE', 'LIBERTE_55', 'STRESS', 'COMPOUND_STRESS'] },
                monteCarlo: { type: 'boolean' },
                includeSeries: { type: 'boolean' },
                whatIfChanges: { type: 'array', items: { type: 'object' } },
                realEstateScenario: { type: 'object' },
            },
        },
    },
    {
        name: 'financeai_manage_transaction',
        description:
            '[FinanceAI] ÉCRIT. Créer une transaction manuelle (create), modifier catégorie/marchand/note/vérification (update), valider un lot (mark_reviewed) ou supprimer une transaction manuelle (delete).',
        inputSchema: {
            type: 'object',
            properties: {
                action: { type: 'string', enum: ['create', 'update', 'mark_reviewed', 'delete'] },
                id: { type: 'string' },
                ids: { type: 'array', items: { type: 'string' } },
                date: { type: 'string' },
                payee: { type: 'string' },
                amount: { type: 'number' },
                category: { type: 'string' },
                note: { type: 'string' },
                accountName: { type: 'string' },
                isVerified: { type: 'boolean' },
                isTransfer: { type: 'boolean' },
            },
            required: ['action'],
        },
    },
    {
        name: 'financeai_manage_budget_or_bill',
        description:
            '[FinanceAI] ÉCRIT. Ajouter, modifier ou supprimer un poste de budget mensuel (target: budget) ou une facture/abonnement épinglé (target: bill).',
        inputSchema: {
            type: 'object',
            properties: {
                target: { type: 'string', enum: ['budget', 'bill'] },
                action: { type: 'string', enum: ['upsert', 'delete'] },
                id: { type: 'string' },
                category: { type: 'string' },
                name: { type: 'string' },
                monthlyTarget: { type: 'number' },
                amount: { type: 'number' },
                frequency: { type: 'string' },
            },
            required: ['target', 'action'],
        },
    },
    {
        name: 'financeai_manage_wealth',
        description:
            '[FinanceAI] ÉCRIT. Mettre à jour ou supprimer un placement (asset), une dette (debt), retraite (retirement), objectif (goal), immobilier (real_estate), événement de vie (life_event), enfant (child), voyage (travel), configuration (config) ou solde cash manuel (manual_cash).',
        inputSchema: {
            type: 'object',
            properties: {
                target: {
                    type: 'string',
                    enum: [
                        'asset',
                        'debt',
                        'retirement',
                        'goal',
                        'real_estate',
                        'life_event',
                        'child',
                        'travel',
                        'config',
                        'manual_cash',
                    ],
                },
                action: { type: 'string', enum: ['upsert', 'delete'] },
                id: { type: 'string' },
                symbol: { type: 'string' },
                name: { type: 'string' },
                quantity: { type: 'number' },
                currentPrice: { type: 'number' },
                currency: { type: 'string' },
                account: { type: 'string' },
                balance: { type: 'number' },
                interestRate: { type: 'number' },
                minimumPayment: { type: 'number' },
                useManualBalances: { type: 'boolean' },
                manualCash: { type: 'number' },
                patch: { type: 'object' },
            },
            required: ['target', 'action'],
        },
    },
    {
        name: 'financeai_batch_ingest',
        description:
            '[FinanceAI] ÉCRIT. Ingestion par lot sécurisée en 2 étapes (dryRun: true génère un confirmToken puis dryRun: false applique) pour CSV bancaire (bank_csv), CSV courtier (broker_csv) ou document structuré applyDocument (payslip, bank_statement, broker_statement, tax_slip, debt, cash_balance, budget_item, delete_item).',
        inputSchema: {
            type: 'object',
            properties: {
                mode: { type: 'string', enum: ['bank_csv', 'broker_csv', 'document'] },
                csv: { type: 'string' },
                document: { type: 'object' },
                dryRun: { type: 'boolean' },
                confirmToken: { type: 'string' },
            },
        },
    },
];

function buildNormalizedAppState(extracted) {
    const raw = extracted?.rawState && typeof extracted.rawState === 'object' ? extracted.rawState : {};
    const pick = (a, b) => (a !== undefined && a !== null ? a : b !== undefined && b !== null ? b : undefined);
    const partial = { ...raw };
    const entries = [
        ['transactions', Array.isArray(extracted?.transactions) ? extracted.transactions : raw.transactions],
        ['budgetItems', Array.isArray(extracted?.budgetItems) ? extracted.budgetItems : raw.budgetItems],
        ['assets', Array.isArray(extracted?.assets) ? extracted.assets : raw.assets],
        ['fxRates', extracted?.fxRates && Object.keys(extracted.fxRates).length > 0 ? extracted.fxRates : raw.fxRates],
        ['debts', Array.isArray(extracted?.debts) ? extracted.debts : raw.debts],
        ['subscriptions', Array.isArray(extracted?.subscriptions) ? extracted.subscriptions : raw.subscriptions],
        ['realEstateGoals', pick(extracted?.realEstateGoals, raw.realEstateGoals)],
        ['travelGoals', pick(extracted?.travelGoals, raw.travelGoals)],
        ['lifeEvents', pick(extracted?.lifeEvents, raw.lifeEvents)],
        ['childGoals', pick(extracted?.childGoals, raw.childGoals)],
        ['financialGoals', pick(extracted?.financialGoals, raw.financialGoals)],
        ['retirementGoal', pick(extracted?.retirementGoal, raw.retirementGoal)],
        ['projection', pick(extracted?.projection, raw.projection)],
        ['initialBalances', pick(extracted?.initialBalances, raw.initialBalances)],
        ['config', pick(extracted?.config, raw.config)],
    ];
    for (const [k, v] of entries) {
        if (v !== undefined && v !== null) partial[k] = v;
        else if (partial[k] === null) delete partial[k];
    }
    const normalized = engines.normalizeAppState(partial);
    delete normalized.apiKeys;
    return normalized;
}

function computePbrAndAcbSummary(assets, fxRates, initialBalances) {
    const taxable = (Array.isArray(assets) ? assets : []).filter((a) => {
        const reg = String(a?.accountType ?? a?.account ?? a?.regime ?? '').toUpperCase();
        return reg === 'NON-ENREG' || reg === 'CRYPTO';
    });
    const acbs = engines.derivePortfolioStartingACBs(assets ?? [], fxRates ?? {}, {
        nonReg: initialBalances?.nonReg,
        crypto: initialBalances?.crypto,
    });
    let totalMarketCad = 0;
    let totalAcbCad = 0;
    const holdings = taxable.map((a) => {
        const valCad = engines.assetValueCad(a, fxRates ?? {});
        const fx = engines.toCurrencyFactor(fxRates ?? {}, a.currency || 'CAD');
        const purchases = Array.isArray(a.purchases) && a.purchases.length > 0
            ? a.purchases
            : (Number.isFinite(Number(a.buyPrice)) && Number(a.buyPrice) > 0 && Number.isFinite(Number(a.quantity))
                ? [{ quantity: Number(a.quantity), price: Number(a.buyPrice) }]
                : []);
        const acbCad = purchases.length > 0
            ? purchases.reduce((sum, p) => sum + Math.max(0, Number(p.quantity) || 0) * Math.max(0, Number(p.price) || 0), 0) * fx
            : valCad;
        const unrealizedGainCad = Number((valCad - acbCad).toFixed(2));
        totalMarketCad += valCad;
        totalAcbCad += acbCad;
        return {
            symbol: a.symbol ?? null,
            accountType: a.accountType ?? a.account ?? null,
            marketValueCad: Number(valCad.toFixed(2)),
            acbCad: Number(acbCad.toFixed(2)),
            unrealizedGainCad,
            taxableCapitalGainCad: Number(engines.computeTaxableCapitalGain(Math.max(0, unrealizedGainCad)).toFixed(2)),
        };
    });
    const unrealizedGainTotalCad = Number((totalMarketCad - totalAcbCad).toFixed(2));
    return {
        nonRegAcbCad: Number(acbs.nonRegACB.toFixed(2)),
        cryptoAcbCad: Number(acbs.cryptoACB.toFixed(2)),
        totalTaxableMarketCad: Number(totalMarketCad.toFixed(2)),
        totalTaxableAcbCad: Number(totalAcbCad.toFixed(2)),
        unrealizedGainTotalCad,
        taxableGainIfRealizedCad: Number(engines.computeTaxableCapitalGain(Math.max(0, unrealizedGainTotalCad)).toFixed(2)),
        holdingsCount: holdings.length,
        holdings: holdings.slice(0, 25),
    };
}

function upsertByIdOrName(list, item, matchFn) {
    const arr = Array.isArray(list) ? [...list] : [];
    const idx = arr.findIndex(matchFn);
    if (idx >= 0) arr[idx] = { ...arr[idx], ...item };
    else arr.push(item);
    return arr;
}

function deleteByIdOrName(list, matchFn) {
    const arr = Array.isArray(list) ? [...list] : [];
    const idx = arr.findIndex(matchFn);
    const removed = idx >= 0 ? arr.splice(idx, 1)[0] : null;
    return { nextList: arr, deleted: Boolean(removed), removed };
}

function mergeTransactionsIntoShards(existingStateTxs, newTxs) {
    const byId = new Set((existingStateTxs ?? []).map((t) => String(t?.id ?? '')));
    const additions = newTxs.filter((t) => !byId.has(String(t?.id ?? '')));
    return [...additions, ...(existingStateTxs ?? [])];
}

async function executerOutilFinance(name, args, ctx) {
    const state = await ctx.loadFinanceState();
    const { extracted, updatedAt, summary, today, weekStart, month } = state;
    const fxRates = extracted.fxRates ?? {};

    if (name === 'financeai_overview') {
        const cashMetric = summary?.highlights?.find((h) => h.label === 'Liquidités (banque)') ?? null;
        const portfolioMetric = summary?.highlights?.find((h) => h.label === 'Placements') ?? null;
        const futureMetric = summary?.highlights?.find((h) => h.label === 'Impact avenir') ?? null;
        const txs = Array.isArray(extracted.transactions) ? extracted.transactions : [];
        const latestTransactionDate = txs
            .map((t) => (typeof t?.date === 'string' ? t.date.slice(0, 10) : ''))
            .filter(Boolean)
            .sort()
            .pop() ?? null;

        const [caraiBridge, driveaiBridge, ecosystemAlerts, aiSpendGuard] = await Promise.all([
            typeof ctx.readCarAiBridge === 'function'
                ? ctx.readCarAiBridge().catch(() => ({ available: false }))
                : Promise.resolve({ available: false }),
            typeof ctx.readDriveAiBridge === 'function'
                ? ctx.readDriveAiBridge().catch(() => ({ available: false }))
                : Promise.resolve({ available: false }),
            typeof ctx.readEcosystemAlerts === 'function'
                ? ctx.readEcosystemAlerts().catch(() => ({ cached: false, count: 0, alerts: [] }))
                : Promise.resolve({ cached: false, count: 0, alerts: [] }),
            typeof ctx.readAiSpendGuard === 'function'
                ? ctx.readAiSpendGuard().catch(() => ({ available: false }))
                : Promise.resolve({ available: false }),
        ]);

        return {
            updatedAt,
            latestTransactionDate,
            firestoreQuotaLimited: Boolean(extracted.firestoreQuotaLimited),
            liquiditesBanqueCad: extracted.liveBank?.balanceCad ?? null,
            liquiditesResume: cashMetric,
            placementsResume: portfolioMetric,
            impactAvenirResume: futureMetric,
            metriques: summary?.metrics ?? [],
            alertes: summary?.alerts ?? [],
            tauxUsdCad: fxRates.USD ?? null,
            coutsIaUsd: {
                aujourdhui: extracted.byDay?.[today] ?? 0,
                moisTotal: extracted.totalUsd ?? null,
            },
            aiSpendGuard,
            bridges: {
                carai: caraiBridge,
                driveai: driveaiBridge,
            },
            ecosystemAlerts,
            activite: {
                aujourdHui: summary?.activityToday ?? null,
                septJours: summary?.activityWeek ?? null,
                mois: summary?.activityMonth ?? null,
                semaineDepuis: weekStart,
            },
        };
    }

    if (name === 'financeai_holdings') {
        const assets = Array.isArray(extracted.assets) ? extracted.assets : [];
        let totalCad = 0;
        const holdings = assets
            .filter((a) => a && typeof a === 'object')
            .map((a) => {
                const qty = Number(a.quantity) || 0;
                const price = Number(a.currentPrice) || 0;
                const fx = ctx.fxToCad(a, fxRates) ?? 1;
                const valueCad = Number((qty * price * fx).toFixed(2));
                totalCad += valueCad;
                return {
                    symbol: a.symbol ?? null,
                    name: a.name ?? null,
                    account: a.account ?? a.accountType ?? a.regime ?? null,
                    quantity: qty,
                    currency: a.currency ?? 'CAD',
                    currentPrice: price,
                    valueCad,
                };
            })
            .sort((a, b) => b.valueCad - a.valueCad);
        return {
            updatedAt,
            totalCad: Number(totalCad.toFixed(2)),
            count: holdings.length,
            holdings,
        };
    }

    if (name === 'financeai_bank_accounts') {
        const hasManualCash =
            extracted.projection?.useManualBalances === true &&
            Number.isFinite(Number(extracted.projection?.manualCash));
        return {
            updatedAt,
            source: extracted.liveBank ? 'fintable_live' : hasManualCash ? 'manual' : 'firestore_snapshot',
            manualCashCad: hasManualCash ? Number(extracted.projection.manualCash) : null,
            liveDepositoryTotalCad: extracted.liveBank?.balanceCad ?? null,
            accounts: extracted.liveBank?.accounts ?? [],
        };
    }

    if (name === 'financeai_transactions') {
        const txs = Array.isArray(extracted.transactions) ? extracted.transactions : [];
        const q = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
        const catFilter = typeof args?.category === 'string' ? args.category.trim().toLowerCase() : '';
        const from = typeof args?.from === 'string' ? args.from.trim().slice(0, 10) : '';
        const to = typeof args?.to === 'string' ? args.to.trim().slice(0, 10) : '';
        const unverifiedOnly = args?.unverifiedOnly === true;
        const reviewedSet = new Set(Array.isArray(extracted.reviewedIds) ? extracted.reviewedIds.map(String) : []);
        const capRaw = Number(args?.limit);
        const cap = Number.isFinite(capRaw) && capRaw > 0 ? Math.min(50, Math.floor(capRaw)) : 25;

        const filtered = txs
            .filter((t) => t && typeof t === 'object' && !t.isDuplicate)
            .filter((t) => {
                const d = typeof t.date === 'string' ? t.date.slice(0, 10) : '';
                if (from && (!d || d < from)) return false;
                if (to && (!d || d > to)) return false;
                const cat = typeof t.category === 'string' ? t.category : '';
                if (catFilter && cat.toLowerCase() !== catFilter) return false;
                if (unverifiedOnly) {
                    const already =
                        t.source === 'fintable_live' ||
                        Boolean(t.isVerified) ||
                        t.status === 'manual' ||
                        (t.id !== undefined && t.id !== null && reviewedSet.has(String(t.id)));
                    const uncat = !cat || /^(non[- ]?cat|uncategorized|inconnu|unknown|à classer)/i.test(cat);
                    if (already || !uncat) return false;
                }
                if (q) {
                    const hay = `${t.payee ?? ''} ${cat} ${t.notes ?? t.note ?? ''}`.toLowerCase();
                    if (!hay.includes(q)) return false;
                }
                return true;
            })
            .sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')));

        const latestTransactionDate =
            typeof filtered[0]?.date === 'string' ? filtered[0].date.slice(0, 10) : null;
        const slice = filtered.slice(0, cap).map((t) => ({
            id: t.id ?? null,
            date: typeof t.date === 'string' ? t.date.slice(0, 10) : null,
            payee: sanitizeAgainstPromptInjection(String(t.payee ?? ''), 120) || null,
            amount: t.amount ?? null,
            category: t.category ?? null,
            accountName: t.accountName ?? null,
            txSource: t.source ?? 'firestore',
            isTransfer: Boolean(t.isTransfer),
            isVerified: Boolean(t.isVerified),
            status: t.status ?? null,
        }));
        return {
            updatedAt,
            latestTransactionDate,
            source: extracted.firestoreQuotaLimited ? 'fintable_live' : 'fintable_live+firestore',
            totalMatched: filtered.length,
            returned: slice.length,
            transactions: slice,
        };
    }

    if (name === 'financeai_budget') {
        const txs = Array.isArray(extracted.transactions) ? extracted.transactions : [];
        const spendByCat = new Map();
        let totalSpentCurrentMonth = 0;
        let salary = 0;
        let refunds = 0;
        let otherIncome = 0;

        for (const t of txs) {
            if (!t || typeof t !== 'object' || t.isDuplicate || t.isTransfer) continue;
            const d = typeof t.date === 'string' ? t.date.slice(0, 10) : '';
            if (!d.startsWith(month)) continue;
            const amt = Number(t.amount);
            if (!Number.isFinite(amt)) continue;
            if (amt < 0) {
                const abs = Math.abs(amt);
                totalSpentCurrentMonth += abs;
                const cat = (typeof t.category === 'string' && t.category.trim()) || 'Non catégorisé';
                spendByCat.set(cat, Number(((spendByCat.get(cat) ?? 0) + abs).toFixed(2)));
            } else if (amt > 0) {
                const cat = String(t.category ?? '').toLowerCase();
                if (/salaire|paie|salary|payroll/.test(cat)) salary += amt;
                else if (/remboursement|refund/.test(cat)) refunds += amt;
                else otherIncome += amt;
            }
        }
        const items = Array.isArray(extracted.budgetItems) ? extracted.budgetItems : [];
        const actualsMap = Object.fromEntries(spendByCat.entries());
        const pastAvgs = engines.computeMonthlyActualAverages(txs);
        let budgetForecast = null;
        try {
            const refDate = DATE_STR_RE.test(today) ? new Date(`${today}T12:00:00Z`) : new Date();
            budgetForecast = engines.computeMonthlyBudgetForecast({
                transactions: txs,
                budgetItems: items,
                avg12ByItem: {},
                actualsMap,
                totalSpentCurrentMonth,
                currentIncomeBreakdown: { salary, refunds, other: otherIncome, total: salary + refunds + otherIncome },
                pastAverages: {
                    incomeAvg: pastAvgs.incomeAvg,
                    salaryAvg: pastAvgs.incomeAvg,
                    refundAvg: 0,
                    otherAvg: 0,
                    expenseAvgHorsComparaison: pastAvgs.expenseAvg,
                    fullMonths: pastAvgs.fullMonths,
                },
                subscriptions: Array.isArray(extracted.subscriptions) ? extracted.subscriptions : [],
                refDate,
            });
        } catch {
            budgetForecast = null;
        }

        return {
            month,
            updatedAt,
            firestoreQuotaLimited: Boolean(extracted.firestoreQuotaLimited),
            budgetItems: items,
            monthSpendByCategoryCad: Object.fromEntries(
                Array.from(spendByCat.entries()).sort((a, b) => b[1] - a[1]),
            ),
            budgetForecast,
        };
    }

    if (name === 'financeai_debts_and_bills') {
        const debts = Array.isArray(extracted.debts) ? extracted.debts : [];
        const subscriptions = Array.isArray(extracted.subscriptions) ? extracted.subscriptions : [];
        const totalDebtCad = Number(
            debts.reduce((acc, d) => acc + (Number(d?.balance ?? d?.currentBalance ?? 0) || 0), 0).toFixed(2),
        );
        return {
            updatedAt,
            totalDebtCad,
            debtsCount: debts.length,
            debts,
            subscriptionsCount: subscriptions.length,
            subscriptions,
        };
    }

    if (name === 'financeai_plan_and_tax') {
        return {
            updatedAt,
            retirementGoal: extracted.retirementGoal ?? null,
            projection: extracted.projection ?? null,
            initialBalances: extracted.initialBalances ?? null,
            financialGoals: Array.isArray(extracted.financialGoals) ? extracted.financialGoals : [],
            realEstateGoals: Array.isArray(extracted.realEstateGoals) ? extracted.realEstateGoals : [],
            travelGoals: Array.isArray(extracted.travelGoals) ? extracted.travelGoals : [],
            lifeEvents: Array.isArray(extracted.lifeEvents) ? extracted.lifeEvents : [],
            childGoals: Array.isArray(extracted.childGoals) ? extracted.childGoals : [],
            config: extracted.config ?? null,
        };
    }

    if (name === 'financeai_market_and_valoria') {
        const symbol = typeof args?.symbol === 'string' ? args.symbol.trim().toUpperCase() : '';
        const extraTickers = Array.isArray(args?.tickers)
            ? args.tickers.map((t) => String(t ?? '').trim().toUpperCase()).filter(Boolean)
            : [];
        const holdingSymbols = (Array.isArray(extracted.assets) ? extracted.assets : [])
            .map((a) => String(a?.symbol ?? '').trim().toUpperCase())
            .filter(Boolean)
            .slice(0, 6);
        const instTickers = Array.from(new Set([...(symbol ? [symbol] : []), ...extraTickers, ...holdingSymbols])).slice(0, 8);

        const [quote, secEdgarAndBocYields] = await Promise.all([
            symbol && typeof ctx.lookupMarketQuote === 'function'
                ? ctx.lookupMarketQuote(symbol).catch(() => null)
                : Promise.resolve(null),
            typeof ctx.lookupInstitutionalCorrelated === 'function'
                ? ctx.lookupInstitutionalCorrelated(instTickers).catch(() => null)
                : Promise.resolve(null),
        ]);
        const valoria = typeof ctx.valoriaBenchmark === 'function' ? ctx.valoriaBenchmark() : null;
        const pbrAndAcb = computePbrAndAcbSummary(extracted.assets, fxRates, extracted.initialBalances);
        return {
            quote,
            valoria,
            secEdgarAndBocYields,
            pbrAndAcb,
        };
    }

    if (name === 'financeai_tax_and_room') {
        const appState = buildNormalizedAppState(extracted);
        const yearRaw = Number(args?.year);
        const year = Number.isInteger(yearRaw) && yearRaw >= 2024 && yearRaw <= 2050 ? yearRaw : engines.TAX_BASE_YEAR;
        const users = Array.isArray(appState.config?.users) ? appState.config.users : [];
        const activeUsers = users.filter((u) => u && (u.grossSalary || u.netSalary));
        const grossAnnual = engines.computeBaseGrossAnnual(users, year);
        const placementParProp = engines.estimateTaxableInvestmentIncomeByOwner(
            appState.assets ?? [],
            appState.fxRates ?? {},
            engines.isCoupleMode(users),
        );
        const partPlacementDe = (i) => (i === 0 ? placementParProp.user1 : i === 1 ? placementParProp.user2 : 0);

        const perUserReports = users
            .map((u, i) => ({ user: u, i, grossAnnual: u ? (Number(u.grossSalary) || 0) * 12 : 0 }))
            .filter(({ user: u, grossAnnual: g }) => Boolean(u) && g > 0)
            .map(({ user: u, i, grossAnnual: g }) => {
                const taxableBase = g + partPlacementDe(i);
                const report = engines.calculateFiscalReport(
                    taxableBase,
                    Number(u.rrspContributed) || 0,
                    Math.min(Number(u.fhsaBalance) || 0, engines.FHSA_ANNUAL_LIMIT_PER_USER),
                    year,
                    true,
                    undefined,
                    g,
                );
                return {
                    name: u.name || null,
                    grossAnnual: Math.round(g),
                    taxableBase: Math.round(taxableBase),
                    report,
                };
            });

        const sum = (f) => perUserReports.reduce((s, r) => s + f(r), 0);
        const totalTax = sum((r) => r.report.totalTax);
        const totalTaxableIncome = sum((r) => r.taxableBase);
        const topMarginal = perUserReports.reduce((m, r) => Math.max(m, r.report.marginalRate), 0);
        const netSalaryAnnual = Math.max(
            0,
            grossAnnual - totalTax - sum((r) => r.report.rrq) - sum((r) => r.report.rqap) - sum((r) => r.report.ae),
        );

        const room = engines.computeHistoricalContributionRoom(activeUsers, grossAnnual, year);
        const breakdown = engines.computeAssetBreakdown(appState.assets ?? [], appState.fxRates ?? {});
        const celiRoomRemaining = Math.max(0, room.totalHistoricalCeliRoom - breakdown.celi);
        const reerRoomRemaining = Math.max(0, room.totalHistoricalRrspRoom - breakdown.reer);
        const realAverages = engines.computeMonthlyActualAverages(appState.transactions ?? []);

        const standaloneCeli =
            Number.isInteger(Number(args?.birthYear)) && Number.isInteger(Number(args?.arrivalYear))
                ? {
                      totalRoom: engines.calculateCeliRoom(Number(args.birthYear), Number(args.arrivalYear), year),
                      availableRoom: engines.calculateCeliAvailableRoom(
                          Number(args.birthYear),
                          Number(args.arrivalYear),
                          year,
                          Number(args?.currentCeliBalance) || 0,
                      ),
                  }
                : null;

        return {
            currency: 'CAD',
            year,
            taxBaseYear: engines.TAX_BASE_YEAR,
            grossAnnualIncome: Math.round(grossAnnual),
            taxableInvestmentIncome: Math.round(Math.max(0, totalTaxableIncome - sum((r) => r.grossAnnual))),
            taxFederal: Math.round(sum((r) => r.report.fedTax)),
            taxQuebec: Math.round(sum((r) => r.report.qcTax)),
            totalTax: Math.round(totalTax),
            marginalRatePct: Number((topMarginal * 100).toFixed(1)),
            averageRatePct: totalTaxableIncome > 0 ? Number(((totalTax / totalTaxableIncome) * 100).toFixed(1)) : 0,
            netSalaryIncome: Math.round(netSalaryAnnual),
            netSalaryMonthly: Math.round(netSalaryAnnual / 12),
            payrollDeductions: {
                rrq: Math.round(sum((r) => r.report.rrq)),
                rqap: Math.round(sum((r) => r.report.rqap)),
                ae: Math.round(sum((r) => r.report.ae)),
            },
            perUser: perUserReports.map((r) => ({
                name: r.name,
                grossAnnual: r.grossAnnual,
                totalTax: Math.round(r.report.totalTax),
                marginalRatePct: Number((r.report.marginalRate * 100).toFixed(1)),
                averageRatePct: Number(r.report.averageRate.toFixed(1)),
                withholdings: {
                    federal: Math.round(r.report.fedTax),
                    quebec: Math.round(r.report.qcTax),
                    rrq: Math.round(r.report.rrq),
                    rqap: Math.round(r.report.rqap),
                    ae: Math.round(r.report.ae),
                },
            })),
            celiRoomRemaining: Math.round(celiRoomRemaining),
            reerRoomRemaining: Math.round(reerRoomRemaining),
            currentBalances: {
                celi: Math.round(breakdown.celi),
                reer: Math.round(breakdown.reer),
                celiapp: Math.round(breakdown.celiapp),
            },
            realMonthlyAverages: realAverages,
            standaloneCeli,
        };
    }

    if (name === 'financeai_simulate_trajectory') {
        const appState = buildNormalizedAppState(extracted);
        const yearsRaw = Number(args?.years);
        const years = Number.isInteger(yearsRaw) && yearsRaw >= 1 && yearsRaw <= 50 ? yearsRaw : 20;
        const scenario = ['BASE', 'LIBERTE_55', 'STRESS', 'COMPOUND_STRESS'].includes(String(args?.scenario))
            ? String(args.scenario)
            : 'BASE';
        const stratType = scenario === 'STRESS' ? 'COMPOUND_STRESS' : scenario;
        const monteCarlo = args?.monteCarlo === true;
        const includeSeries = args?.includeSeries === true;

        const baseParams = engines.buildSimulationParamsFromState(appState);
        baseParams.projection = { ...baseParams.projection, years };
        const baseResult = engines.calculateFutureProjection(
            baseParams,
            monteCarlo,
            0,
            stratType === 'BASE' ? undefined : [stratType],
        );
        const chartData = baseResult.chartData ?? [];
        const last = chartData[chartData.length - 1];
        const fireAge = engines.fireAgeOf(chartData);

        let whatIfComparison = null;
        if (Array.isArray(args?.whatIfChanges) && args.whatIfChanges.length > 0) {
            const applied = engines.applyWhatIfChanges(appState, args.whatIfChanges);
            const wfInputs = engines.deriveSimulationInputsFromState(applied.state);
            const wfParams = engines.buildSimulationParams({
                ...wfInputs,
                calculatedMonthlySavings: wfInputs.calculatedMonthlySavings + applied.monthlySavingsDelta,
            });
            wfParams.projection = { ...wfParams.projection, years };
            const wfResult = engines.calculateFutureProjection(
                wfParams,
                monteCarlo,
                0,
                stratType === 'BASE' ? undefined : [stratType],
            );
            const wfChart = wfResult.chartData ?? [];
            const wfLast = wfChart[wfChart.length - 1];
            const wfNom = Math.round(wfLast?.NetWorth ?? wfResult.finalNetWorth ?? 0);
            const baseNom = Math.round(last?.NetWorth ?? baseResult.finalNetWorth ?? 0);
            whatIfComparison = {
                applied: applied.applied,
                assumptions: applied.assumptions,
                baselineFinalNetWorthNominal: baseNom,
                whatIfFinalNetWorthNominal: wfNom,
                deltaNominal: wfNom - baseNom,
                whatIfFireAge: engines.fireAgeOf(wfChart),
                whatIfSurvivalRatePct: monteCarlo ? (wfResult.survivalRatePct ?? null) : null,
            };
        }

        let realEstateEvaluation = null;
        if (args?.realEstateScenario && typeof args.realEstateScenario === 'object') {
            try {
                const sc = args.realEstateScenario;
                if (sc.goal && typeof sc.goal === 'object') {
                    realEstateEvaluation = engines.evaluateRealEstateDecision({
                        lastProjection: baseResult,
                        debts: appState.debts ?? [],
                        monthlyGrossIncome: (baseParams.baseGrossAnnual ?? 0) > 0 ? baseParams.baseGrossAnnual / 12 : null,
                        retirementGoal: appState.retirementGoal ?? null,
                        currentDateIso: DATE_STR_RE.test(today) ? today : undefined,
                        ...sc,
                    });
                } else {
                    const price = Number(sc.price ?? sc.propertyPrice ?? 0);
                    const downPayment = Number(sc.downPayment ?? 0);
                    const mortgageRate = Number(sc.mortgageRate ?? sc.annualInterestRate ?? 4.5);
                    const amortization = Number(sc.amortization ?? 25);
                    const currentRentMonthly = Number(sc.monthlyRent ?? sc.currentRentMonthly ?? 0);
                    const purchaseDate = typeof sc.purchaseDate === 'string' && sc.purchaseDate
                        ? sc.purchaseDate
                        : `${(DATE_STR_RE.test(today) ? today : '2027-01-15').slice(0, 4)}-07-01`;
                    const goal = {
                        id: 'mcp_re_eval',
                        name: typeof sc.name === 'string' ? sc.name : 'Scénario immobilier',
                        isActive: true,
                        isOwned: false,
                        purchaseDate,
                        price,
                        downPayment,
                        mortgageRate,
                        amortization,
                        totalClosingCosts: Number(sc.totalClosingCosts ?? 0),
                        monthlyPayment: Number(sc.monthlyPayment ?? 0),
                        unrecoverableMonthly: Number(sc.unrecoverableMonthly ?? 0),
                        isPrimaryResidence: sc.isPrimaryResidence !== false,
                        municipality: sc.municipality ?? 'montreal',
                        isFirstTimeBuyer: sc.isFirstTimeBuyer === true,
                        isNewConstruction: sc.isNewConstruction === true,
                    };
                    realEstateEvaluation = engines.evaluateRealEstateDecision({
                        goal,
                        lastProjection: baseResult,
                        debts: appState.debts ?? [],
                        monthlyGrossIncome: (baseParams.baseGrossAnnual ?? 0) > 0 ? baseParams.baseGrossAnnual / 12 : null,
                        currentRentMonthly,
                        retirementGoal: appState.retirementGoal ?? null,
                        currentDateIso: DATE_STR_RE.test(today) ? today : undefined,
                    });
                }
            } catch (err) {
                realEstateEvaluation = { error: err instanceof Error ? err.message : 'invalid_real_estate_scenario' };
            }
        }

        return {
            currency: 'CAD',
            scenario,
            horizonYears: years,
            strategyName: baseResult.strategyName ?? null,
            finalNetWorthNominal: Math.round(last?.NetWorth ?? baseResult.finalNetWorth ?? 0),
            finalNetWorthReal: Math.round(last?.realNetWorth ?? baseResult.finalNetWorth ?? 0),
            estateNetWorth: Math.round(baseResult.estateNetWorth ?? baseResult.finalNetWorth ?? 0),
            fireNumber: Math.round(baseResult.fireNumber ?? 0),
            fireAge,
            minNetWorth: Math.round(baseResult.minNetWorth ?? 0),
            shortfallRate: Number((baseResult.shortfallRate ?? 0).toFixed(3)),
            monteCarlo: monteCarlo
                ? {
                      successProbabilityPct: baseResult.survivalRatePct ?? null,
                      financialVitalityIndex: baseResult.fvi ?? null,
                  }
                : null,
            whatIfComparison,
            realEstateEvaluation,
            ...(includeSeries ? { yearlySeries: engines.extractYearlySeries(chartData) } : {}),
        };
    }

    if (name === 'financeai_manage_transaction') {
        if (typeof ctx.mutateWorkspace !== 'function') {
            throw new Error('mutation_unavailable');
        }
        const action = String(args?.action ?? '');
        if (!['create', 'update', 'mark_reviewed', 'delete'].includes(action)) {
            throw new Error('Action transaction invalide.');
        }
        return await ctx.mutateWorkspace(async ({ stateObj, transactionsSharded, monthContext, nowMs, nowIso }) => {
            if (action === 'mark_reviewed') {
                const ids = Array.isArray(args?.ids)
                    ? args.ids.map(String)
                    : args?.id !== undefined
                        ? [String(args.id)]
                        : [];
                if (ids.length === 0) throw new Error('id ou ids requis.');
                const rev = stateObj.categoryReview && typeof stateObj.categoryReview === 'object'
                    ? stateObj.categoryReview
                    : { reviewedIds: [] };
                const nextSet = new Set(Array.isArray(rev.reviewedIds) ? rev.reviewedIds.map(String) : []);
                for (const tid of ids) nextSet.add(tid);
                stateObj.categoryReview = { ...rev, reviewedIds: Array.from(nextSet), lastReviewedAt: nowIso };
                return { action, reviewedCount: ids.length };
            }

            const dateStr = typeof args?.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(args.date.trim())
                ? args.date.trim().slice(0, 10)
                : new Date(nowMs).toISOString().slice(0, 10);
            const monthKey = dateStr.slice(0, 7);

            const applyToList = (list) => {
                const arr = Array.isArray(list) ? [...list] : [];
                if (action === 'create') {
                    const payee = String(args?.payee ?? '').trim();
                    const amount = Number(args?.amount);
                    if (!payee || !Number.isFinite(amount)) {
                        throw new Error('payee et amount valides requis.');
                    }
                    const autoCat = engines.ruleCategorize(payee) ?? 'Non catégorisé';
                    const category = typeof args?.category === 'string' && args.category.trim()
                        ? args.category.trim()
                        : autoCat;
                    const tx = {
                        id: args?.id ? String(args.id) : `mcp_${nowMs}_${Math.floor(Math.random() * 1000)}`,
                        date: dateStr,
                        payee,
                        amount,
                        category,
                        note: typeof args?.note === 'string' ? args.note.trim() : '',
                        accountName: typeof args?.accountName === 'string' ? args.accountName.trim() : 'Manuel',
                        source: 'manual',
                        status: 'manual',
                        isVerified: args?.isVerified !== false,
                        isTransfer: args?.isTransfer !== undefined ? Boolean(args.isTransfer) : category === 'Transfert',
                    };
                    arr.unshift(tx);
                    return { nextList: arr, item: tx };
                }

                const targetId = String(args?.id ?? '');
                if (!targetId) throw new Error('id requis.');
                const idx = arr.findIndex((t) => String(t?.id ?? '') === targetId);
                if (idx === -1) throw new Error(`Transaction introuvable (${targetId}).`);
                if (action === 'delete') {
                    const [removed] = arr.splice(idx, 1);
                    return { nextList: arr, item: removed };
                }
                const prev = arr[idx];
                const updated = {
                    ...prev,
                    ...(typeof args?.payee === 'string' ? { payee: args.payee.trim() } : {}),
                    ...(typeof args?.category === 'string' ? { category: args.category.trim() } : {}),
                    ...(typeof args?.note === 'string' ? { note: args.note.trim() } : {}),
                    ...(typeof args?.amount === 'number' && Number.isFinite(args.amount) ? { amount: args.amount } : {}),
                    ...(typeof args?.isVerified === 'boolean' ? { isVerified: args.isVerified } : {}),
                    ...(typeof args?.isTransfer === 'boolean' ? { isTransfer: args.isTransfer } : {}),
                };
                arr[idx] = updated;
                return { nextList: arr, item: updated };
            };

            if (transactionsSharded) {
                if (action === 'create') {
                    const mData = await monthContext.loadMonth(monthKey);
                    const res = applyToList(mData.transactions);
                    await monthContext.saveMonth(monthKey, res.nextList, mData.updateTime);
                    return { action, storage: 'sharded', monthKey, item: res.item };
                }
                const targetId = String(args?.id ?? '');
                if (!targetId) throw new Error('id requis.');
                const keys = [];
                if (typeof args?.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(args.date.trim())) {
                    keys.push(monthKey);
                }
                if (typeof monthContext.listMonthKeys === 'function') {
                    for (const k of await monthContext.listMonthKeys()) {
                        if (!keys.includes(k)) keys.push(k);
                    }
                } else if (!keys.includes(monthKey)) {
                    keys.push(monthKey);
                }
                for (const k of keys) {
                    const mData = await monthContext.loadMonth(k);
                    if (!mData.exists) continue;
                    if (mData.transactions.some((t) => String(t?.id ?? '') === targetId)) {
                        const res = applyToList(mData.transactions);
                        await monthContext.saveMonth(k, res.nextList, mData.updateTime);
                        return { action, storage: 'sharded', monthKey: k, item: res.item };
                    }
                }
                if (Array.isArray(stateObj.transactions) && stateObj.transactions.some((t) => String(t?.id ?? '') === targetId)) {
                    const res = applyToList(stateObj.transactions);
                    stateObj.transactions = res.nextList;
                    return { action, storage: 'workspace', item: res.item };
                }
                throw new Error(`Transaction introuvable (${targetId}).`);
            }
            const res = applyToList(stateObj.transactions);
            stateObj.transactions = res.nextList;
            return { action, storage: 'workspace', item: res.item };
        });
    }

    if (name === 'financeai_manage_budget_or_bill') {
        if (typeof ctx.mutateWorkspace !== 'function') {
            throw new Error('mutation_unavailable');
        }
        const target = String(args?.target ?? '');
        const action = String(args?.action ?? 'upsert');
        if (!['budget', 'bill'].includes(target) || !['upsert', 'delete'].includes(action)) {
            throw new Error('Paramètres target/action invalides.');
        }
        return await ctx.mutateWorkspace(async ({ stateObj }) => {
            if (target === 'budget') {
                const lookupId = args?.id ? String(args.id).trim() : '';
                const cat = String(args?.category ?? args?.name ?? lookupId).trim();
                if (!cat) throw new Error('category ou name requis.');
                const list = Array.isArray(stateObj.budgetItems) ? [...stateObj.budgetItems] : [];
                const idx = list.findIndex(
                    (b) =>
                        (lookupId && String(b?.id ?? '').trim() === lookupId) ||
                        String(b?.name ?? b?.category ?? '').trim().toLowerCase() === cat.toLowerCase(),
                );
                if (action === 'delete') {
                    const removed = idx >= 0 ? list.splice(idx, 1)[0] : null;
                    stateObj.budgetItems = list;
                    return { target, action, category: cat, deleted: Boolean(removed) };
                }
                const targetVal = Number(args?.monthlyTarget ?? args?.amount);
                if (!Number.isFinite(targetVal) || targetVal < 0) throw new Error('monthlyTarget positif requis.');
                const existing = idx >= 0 ? list[idx] : null;
                const item = {
                    ...(existing ?? {}),
                    id: existing?.id ?? (lookupId || `cat_${Date.now()}`),
                    name: String(args?.name ?? args?.category ?? existing?.name ?? cat).trim(),
                    target: targetVal,
                    frequency:
                        typeof args?.frequency === 'string' && args.frequency.trim()
                            ? args.frequency.trim()
                            : (existing?.frequency ?? 'Monthly'),
                };
                if (idx >= 0) list[idx] = item;
                else list.push(item);
                stateObj.budgetItems = list;
                return { target, action, item };
            }

            const list = Array.isArray(stateObj.subscriptions) ? [...stateObj.subscriptions] : [];
            const billId = String(args?.id ?? args?.name ?? '').trim();
            if (!billId) throw new Error('id ou name requis pour bill.');
            const idx = list.findIndex(
                (s) => String(s?.id ?? '') === billId || String(s?.name ?? '').toLowerCase() === billId.toLowerCase(),
            );
            if (action === 'delete') {
                if (idx >= 0) list.splice(idx, 1);
                stateObj.subscriptions = list;
                return { target, action, id: billId };
            }
            const amount = Number(args?.amount ?? args?.monthlyTarget);
            if (!Number.isFinite(amount)) throw new Error('amount requis pour bill.');
            const billName = String(args?.name ?? args?.category ?? billId).trim();
            const item = {
                ...(idx >= 0 ? list[idx] : { id: args?.id ? String(args.id) : `bill_${Date.now()}` }),
                name: billName,
                amount,
                ...(typeof args?.frequency === 'string' ? { frequency: args.frequency } : {}),
                ...(typeof args?.category === 'string' ? { category: args.category } : {}),
            };
            if (idx >= 0) list[idx] = item;
            else list.push(item);
            stateObj.subscriptions = list;
            return { target, action, item };
        });
    }

    if (name === 'financeai_manage_wealth') {
        if (typeof ctx.mutateWorkspace !== 'function') {
            throw new Error('mutation_unavailable');
        }
        const target = String(args?.target ?? '');
        const action = String(args?.action ?? 'upsert');
        const allowedTargets = [
            'asset',
            'debt',
            'retirement',
            'goal',
            'real_estate',
            'life_event',
            'child',
            'travel',
            'config',
            'manual_cash',
        ];
        if (!allowedTargets.includes(target)) {
            throw new Error('target wealth invalide.');
        }
        if (!['upsert', 'delete'].includes(action)) {
            throw new Error('action wealth invalide.');
        }

        return await ctx.mutateWorkspace(async ({ stateObj }) => {
            const patch = args?.patch && typeof args.patch === 'object' ? args.patch : {};
            const lookupKey = String(args?.id ?? args?.name ?? patch?.id ?? patch?.name ?? '').trim();

            if (target === 'retirement') {
                stateObj.retirementGoal = { ...(stateObj.retirementGoal ?? {}), ...patch };
                return { target, action: 'upsert', retirementGoal: stateObj.retirementGoal };
            }
            if (target === 'config') {
                const prevCfg = stateObj.config && typeof stateObj.config === 'object' ? stateObj.config : {};
                stateObj.config = {
                    ...prevCfg,
                    ...patch,
                    ...(Array.isArray(patch.users) ? { users: patch.users } : {}),
                };
                return { target, action: 'upsert', config: stateObj.config };
            }
            if (target === 'manual_cash') {
                const prevProj = stateObj.projection && typeof stateObj.projection === 'object' ? stateObj.projection : {};
                const manualCashVal = args?.manualCash !== undefined ? Number(args.manualCash) : Number(patch?.manualCash);
                const useManual = args?.useManualBalances !== undefined
                    ? Boolean(args.useManualBalances)
                    : (patch?.useManualBalances !== undefined ? Boolean(patch.useManualBalances) : true);
                if (useManual && !Number.isFinite(manualCashVal)) {
                    throw new Error('manualCash valide requis.');
                }
                stateObj.projection = {
                    ...prevProj,
                    useManualBalances: useManual,
                    ...(Number.isFinite(manualCashVal) ? { manualCash: manualCashVal } : {}),
                };
                return {
                    target,
                    action: 'upsert',
                    useManualBalances: stateObj.projection.useManualBalances,
                    manualCash: stateObj.projection.manualCash ?? null,
                };
            }

            if (target === 'real_estate') {
                const list = Array.isArray(stateObj.realEstateGoals) ? [...stateObj.realEstateGoals] : [];
                const match = (g) => (lookupKey && (String(g?.id ?? '') === lookupKey || String(g?.name ?? '') === lookupKey));
                if (action === 'delete') {
                    const res = deleteByIdOrName(list, match);
                    stateObj.realEstateGoals = res.nextList;
                    return { target, action, id: lookupKey, deleted: res.deleted };
                }
                const item = {
                    id: lookupKey || `re_${Date.now()}`,
                    ...(typeof args?.name === 'string' ? { name: args.name } : {}),
                    ...patch,
                };
                stateObj.realEstateGoals = upsertByIdOrName(list, item, match);
                return { target, action, item };
            }

            if (target === 'life_event') {
                const list = Array.isArray(stateObj.lifeEvents) ? [...stateObj.lifeEvents] : [];
                const match = (ev) => (lookupKey && (String(ev?.id ?? '') === lookupKey || String(ev?.name ?? '') === lookupKey));
                if (action === 'delete') {
                    const res = deleteByIdOrName(list, match);
                    stateObj.lifeEvents = res.nextList;
                    return { target, action, id: lookupKey, deleted: res.deleted };
                }
                const item = {
                    id: lookupKey || `le_${Date.now()}`,
                    ...(typeof args?.name === 'string' ? { name: args.name } : {}),
                    ...patch,
                };
                stateObj.lifeEvents = upsertByIdOrName(list, item, match);
                return { target, action, item };
            }

            if (target === 'child') {
                const list = Array.isArray(stateObj.childGoals) ? [...stateObj.childGoals] : [];
                const match = (c) => (lookupKey && (String(c?.id ?? '') === lookupKey || String(c?.name ?? '') === lookupKey));
                if (action === 'delete') {
                    const res = deleteByIdOrName(list, match);
                    stateObj.childGoals = res.nextList;
                    return { target, action, id: lookupKey, deleted: res.deleted };
                }
                const item = {
                    id: lookupKey || `child_${Date.now()}`,
                    ...(typeof args?.name === 'string' ? { name: args.name } : {}),
                    ...patch,
                };
                stateObj.childGoals = upsertByIdOrName(list, item, match);
                if (stateObj.childGoals.length > 0) stateObj.childGoal = stateObj.childGoals[0];
                return { target, action, item };
            }

            if (target === 'travel') {
                const list = Array.isArray(stateObj.travelGoals) ? [...stateObj.travelGoals] : [];
                const match = (tr) => (lookupKey && (String(tr?.id ?? '') === lookupKey || String(tr?.name ?? '') === lookupKey));
                if (action === 'delete') {
                    const res = deleteByIdOrName(list, match);
                    stateObj.travelGoals = res.nextList;
                    return { target, action, id: lookupKey, deleted: res.deleted };
                }
                const item = {
                    id: lookupKey || `travel_${Date.now()}`,
                    ...(typeof args?.name === 'string' ? { name: args.name } : {}),
                    ...patch,
                };
                stateObj.travelGoals = upsertByIdOrName(list, item, match);
                return { target, action, item };
            }

            if (target === 'goal') {
                const list = Array.isArray(stateObj.financialGoals) ? [...stateObj.financialGoals] : [];
                const match = (g) => (lookupKey && (String(g?.id ?? '') === lookupKey || String(g?.name ?? '') === lookupKey));
                if (action === 'delete') {
                    const res = deleteByIdOrName(list, match);
                    stateObj.financialGoals = res.nextList;
                    return { target, action, id: lookupKey, deleted: res.deleted };
                }
                const item = {
                    id: lookupKey || `goal_${Date.now()}`,
                    ...(typeof args?.name === 'string' ? { name: args.name } : {}),
                    ...patch,
                };
                stateObj.financialGoals = upsertByIdOrName(list, item, match);
                return { target, action, item };
            }

            if (target === 'debt') {
                const list = Array.isArray(stateObj.debts) ? [...stateObj.debts] : [];
                const match = (d) => (lookupKey && (String(d?.id ?? '') === lookupKey || String(d?.name ?? '') === lookupKey));
                if (action === 'delete') {
                    const res = deleteByIdOrName(list, match);
                    stateObj.debts = res.nextList;
                    return { target, action, id: lookupKey, deleted: res.deleted };
                }
                const item = {
                    id: lookupKey || `debt_${Date.now()}`,
                    ...(typeof args?.name === 'string' ? { name: args.name } : {}),
                    ...(typeof args?.balance === 'number' ? { balance: args.balance } : {}),
                    ...(typeof args?.interestRate === 'number' ? { interestRate: args.interestRate } : {}),
                    ...(typeof args?.minimumPayment === 'number' ? { minimumPayment: args.minimumPayment } : {}),
                    ...patch,
                };
                stateObj.debts = upsertByIdOrName(list, item, match);
                return { target, action, item };
            }

            const list = Array.isArray(stateObj.assets) ? [...stateObj.assets] : [];
            const sym = String(args?.symbol ?? args?.id ?? '').trim().toUpperCase();
            if (!sym) throw new Error('symbol ou id requis.');
            const idx = list.findIndex(
                (a) =>
                    String(a?.id ?? '').toUpperCase() === sym ||
                    (String(a?.symbol ?? '').toUpperCase() === sym && (!args?.account || a?.account === args.account)),
            );
            if (action === 'delete') {
                if (idx >= 0) list.splice(idx, 1);
                stateObj.assets = list;
                return { target, action, symbol: sym };
            }
            const item = {
                ...(idx >= 0 ? list[idx] : { id: args?.id ? String(args.id) : `ast_${Date.now()}` }),
                symbol: sym,
                ...(typeof args?.name === 'string' ? { name: args.name } : {}),
                ...(typeof args?.quantity === 'number' ? { quantity: args.quantity } : {}),
                ...(typeof args?.currentPrice === 'number' ? { currentPrice: args.currentPrice } : {}),
                ...(typeof args?.currency === 'string' ? { currency: args.currency } : {}),
                ...(typeof args?.account === 'string' ? { account: args.account } : {}),
                ...patch,
            };
            if (idx >= 0) list[idx] = item;
            else list.push(item);
            stateObj.assets = list;
            return { target, action, item };
        });
    }

    if (name === 'financeai_batch_ingest') {
        const dryRun = args?.dryRun !== false;
        const mode = args?.mode ?? (args?.document ? 'document' : undefined);
        if (!['bank_csv', 'broker_csv', 'document'].includes(String(mode))) {
            throw new Error('mode requis : bank_csv, broker_csv ou document.');
        }

        let preview;
        let canonicalPayload;
        if (mode === 'bank_csv') {
            const csv = typeof args?.csv === 'string' ? args.csv : '';
            if (!csv.trim()) throw new Error('csv requis pour mode=bank_csv.');
            const parsed = engines.parseBankCsv(csv);
            const categorized = (parsed.transactions ?? []).map((t) => {
                const ruleCat = engines.ruleCategorize(t.payee || '');
                const category = ruleCat ?? t.category ?? 'Non catégorisé';
                return {
                    ...t,
                    category,
                    isTransfer: category === 'Transfert' || Boolean(t.isTransfer),
                };
            });
            const transferDet = engines.applyTransferDetection(categorized);
            canonicalPayload = { mode, csv };
            preview = {
                mode,
                parsedCount: transferDet.transactions.length,
                skippedLines: parsed.skipped,
                transfersMarkedCount: transferDet.report.markedCount,
                sample: transferDet.transactions.slice(0, 10).map((t) => ({
                    date: t.date,
                    payee: t.payee,
                    amount: t.amount,
                    category: t.category,
                    isTransfer: t.isTransfer,
                })),
            };
        } else if (mode === 'broker_csv') {
            const csv = typeof args?.csv === 'string' ? args.csv : '';
            if (!csv.trim()) throw new Error('csv requis pour mode=broker_csv.');
            const parsed = engines.parseBrokerCsv(csv);
            const newAssets = engines.holdingsToAssets(parsed.holdings ?? []);
            canonicalPayload = { mode, csv };
            preview = {
                mode,
                holdingsCount: newAssets.length,
                skippedLines: parsed.skipped,
                sample: newAssets.slice(0, 10).map((a) => ({
                    symbol: a.symbol,
                    accountType: a.accountType,
                    quantity: a.quantity,
                    currentPrice: a.currentPrice,
                    currency: a.currency,
                })),
            };
        } else {
            const doc = args?.document;
            if (!doc || typeof doc !== 'object' || typeof doc.kind !== 'string') {
                throw new Error('document.kind requis pour mode=document.');
            }
            const appState = buildNormalizedAppState(extracted);
            const sim = engines.applyDocument(appState, doc);
            canonicalPayload = { mode, document: doc };
            preview = {
                mode,
                kind: doc.kind,
                summary: sim.summary,
                changes: sim.changes,
            };
        }

        const argsHash = createHash('sha256').update(JSON.stringify(canonicalPayload)).digest('hex');

        if (dryRun) {
            if (typeof ctx.issueConfirmToken !== 'function') {
                throw new Error('confirm_token_unavailable');
            }
            const issued = await ctx.issueConfirmToken({
                action: 'financeai_batch_ingest',
                argsHash,
                appId: 'financeai',
                ttlSeconds: 180,
            });
            return {
                dryRun: true,
                confirmToken: issued.confirmToken,
                ttlSeconds: issued.ttlSeconds,
                expiresAtIso: issued.expiresAtIso,
                preview,
            };
        }

        const confirmToken = String(args?.confirmToken ?? '').trim();
        if (!confirmToken) {
            throw new Error('confirmToken requis lorsque dryRun=false (exécute d’abord dryRun=true).');
        }
        if (typeof ctx.verifyAndConsumeConfirmToken !== 'function') {
            throw new Error('confirm_token_unavailable');
        }
        const verified = await ctx.verifyAndConsumeConfirmToken({
            confirmToken,
            action: 'financeai_batch_ingest',
            argsHash,
            appId: 'financeai',
        });
        if (!verified.ok) {
            throw new Error(`confirmToken invalide ou expiré (${verified.reason}).`);
        }

        if (typeof ctx.mutateWorkspace !== 'function') {
            throw new Error('mutation_unavailable');
        }
        const mutation = await ctx.mutateWorkspace(async ({ stateObj, transactionsSharded, monthContext }) => {
            if (mode === 'bank_csv') {
                const parsed = engines.parseBankCsv(canonicalPayload.csv);
                const categorized = (parsed.transactions ?? []).map((t) => {
                    const ruleCat = engines.ruleCategorize(t.payee || '');
                    const category = ruleCat ?? t.category ?? 'Non catégorisé';
                    return {
                        ...t,
                        category,
                        isTransfer: category === 'Transfert' || Boolean(t.isTransfer),
                    };
                });
                const transferDet = engines.applyTransferDetection(categorized);
                if (transactionsSharded) {
                    const byMonth = new Map();
                    for (const tx of transferDet.transactions) {
                        const mk = String(tx.date ?? '').slice(0, 7);
                        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mk)) continue;
                        const bucket = byMonth.get(mk) ?? [];
                        bucket.push(tx);
                        byMonth.set(mk, bucket);
                    }
                    let addedCount = 0;
                    for (const [mk, txs] of byMonth.entries()) {
                        const mData = await monthContext.loadMonth(mk);
                        const merged = mergeTransactionsIntoShards(mData.transactions, txs);
                        addedCount += merged.length - mData.transactions.length;
                        await monthContext.saveMonth(mk, merged, mData.updateTime);
                    }
                    return { mode, storage: 'sharded', addedCount, monthsUpdated: byMonth.size };
                }
                const prev = Array.isArray(stateObj.transactions) ? stateObj.transactions : [];
                const merged = mergeTransactionsIntoShards(prev, transferDet.transactions);
                stateObj.transactions = merged;
                return { mode, storage: 'workspace', addedCount: merged.length - prev.length };
            }

            if (mode === 'broker_csv') {
                const parsed = engines.parseBrokerCsv(canonicalPayload.csv);
                const newAssets = engines.holdingsToAssets(parsed.holdings ?? []);
                let list = Array.isArray(stateObj.assets) ? [...stateObj.assets] : [];
                for (const a of newAssets) {
                    const sym = String(a.symbol ?? '').toUpperCase();
                    list = upsertByIdOrName(
                        list,
                        a,
                        (x) => String(x?.symbol ?? '').toUpperCase() === sym && String(x?.accountType ?? '') === String(a.accountType ?? ''),
                    );
                }
                stateObj.assets = list;
                return { mode, importedHoldings: newAssets.length };
            }

            const appState = buildNormalizedAppState({ rawState: stateObj });
            const applied = engines.applyDocument(appState, canonicalPayload.document);
            Object.assign(stateObj, applied.nextState);
            delete stateObj.apiKeys;
            return {
                mode,
                kind: canonicalPayload.document.kind,
                summary: applied.summary,
                changes: applied.changes,
            };
        });

        return {
            dryRun: false,
            applied: true,
            ...mutation,
        };
    }

    return null;
}

const DATE_STR_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function traiterMcpFinance(request, opts = {}, ctx = {}) {
    return handleMcpRequest(
        request,
        {
            ...opts,
            appId: 'financeai',
            appName: 'FinanceAI',
            version: '2.0.0',
            tokenPrefix: 'fa',
            defaultHost: 'finance.hubperso.com',
            tools: FINANCEAI_MCP_TOOLS,
            callTool: (toolName, toolArgs) => executerOutilFinance(toolName, toolArgs, ctx),
        },
        {
            appId: 'financeai',
            appName: 'FinanceAI',
            version: '2.0.0',
            tokenPrefix: 'fa',
            defaultHost: 'finance.hubperso.com',
            tools: FINANCEAI_MCP_TOOLS,
            callTool: (toolName, toolArgs) => executerOutilFinance(toolName, toolArgs, ctx),
        },
    );
}
