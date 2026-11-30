// services/assistant/homeAffordability.ts
//
// Moteur pur d'évaluation immobilière et de bilan patrimonial complet (Québec / Canada)
// utilisé par le Conseiller IA unifié pour répondre concrètement aux questions stratégiques :
// « Quand puis-je acheter une maison et à quel prix selon ma vraie situation ? ».
//
// Sources uniques réutilisées :
//  - services/realEstate.ts (SCHL, taxe de bienvenue Montréal / reste QC, OSFI B-20, mensualité)
//  - services/portfolio.ts & assetValueCad (placements CAD, liquidités, dettes)
//  - utils/budgetSync.ts (revenus/dépenses réels observés sur mois pleins)
//  - services/recurringBills.ts (détection réelle du loyer et des charges fixes)
//  - utils/tax.ts (fiscalité ARC + Revenu Québec)

import type { AppState, Municipality } from '../../types';
import { computeMonthlyActualAverages } from '../../utils/budgetSync';
import { formatCAD } from '../../utils/format';
import { calculateFiscalReport } from '../../utils/tax';
import { placementsFaisantAutorite } from '../fintable/placementsAutorite';
import { syncHealthFromState } from '../fintable/syncHealth';
import {
    assetValueCad,
    computeAssetBreakdown,
    computeCurrentLiquidity,
    computeMonthlyBudgetAggregates,
    computePresentNetWorth,
    computeTotalDebt,
} from '../portfolio';
import { monthsSince, presentTermesOfGoal } from '../projection/pastPurchaseInit';
import { todayIsoLocal } from '../projection/dailyRefine';
import {
    calculateB20StressTest,
    calculateMinDownPayment,
    calculateMortgagePayment,
    calculatePurchaseCosts,
    calculateSchlPremium,
    calculateWelcomeTax,
} from '../realEstate';
import { classifyRecurringKind, detectRecurringBills } from '../recurringBills';
import type { BlocRiche } from './blocsRiches';

const PLAFOND_RAP_INDIVIDU_CAD = 60_000;
const TAUX_TAXES_ASSURANCE_ANNUEL = 0.0115; // Taxes municipales + scolaires + assurance habitation ~1,15 %/an
const CHAUFFAGE_MENSUEL_ESTIME_CAD = 150;
const RENDEMENT_EPARGNE_PRUDENT_ANNUEL = 0.04;

export interface OptionsEvaluationImmo {
    prixCibleCad?: number;
    tauxHypothecairePct?: number;
    amortissementAns?: number;
    municipalite?: Municipality;
    premierAcheteur?: boolean;
    refDate?: Date;
}

export interface ScenarioHorizonImmo {
    horizonId: 'maintenant' | '1an' | '2ans' | '3ans';
    label: string;
    moisAttente: number;
    capitalMobilisable: number;
    prixConfortable: number | null;
    prixMaxB20: number | null;
    prixSansSchl20Pct: number | null;
    mensualiteConfortable: number | null;
    facteurLimitant: 'mise_de_fonds' | 'revenu_b20' | 'equilibre' | 'donnees_manquantes';
}

export interface AnalysePrixCible {
    prixCible: number;
    faisableMaintenant: boolean;
    miseDeFondsMinimale: number;
    fraisDemarrageEstimes: number;
    tresorerieTotaleRequiseMin: number;
    tresorerieTotale20Pct: number;
    manquePourAchatMin: number;
    manquePour20Pct: number;
    moisPourAchatMin: number | null;
    moisPour20Pct: number | null;
    passesB20AvecMinDown: boolean;
    passesB20Avec20Pct: boolean;
    gdsPctMinDown: number;
    tdsPctMinDown: number;
    mensualiteContractuelleEstimee: number;
    raisonBlocage: string | null;
}

export interface HomeAffordabilityReport {
    donneesSuffisantes: boolean;
    donneesManquantes: string[];
    devise: 'CAD';
    parametres: {
        tauxHypothecairePct: number;
        amortissementAns: number;
        municipalite: Municipality;
        premierAcheteur: boolean;
    };
    situationActuelle: {
        revenuBrutMensuel: number;
        revenuNetMensuel: number;
        sourceRevenu: 'transactions' | 'declare' | 'absent';
        depensesMensuellesReelles: number;
        loyerActuelMensuel: number;
        epargneMensuelleReelle: number;
        dettesMensuellesMin: number;
        dettesTotales: number;
        coussinUrgenceCible: number;
    };
    capitalAchat: {
        liquidites: number;
        celiapp: number;
        celi: number;
        nonEnregistre: number;
        rapDisponible: number;
        totalBrutDisponible: number;
        mobilisableApresCoussin: number;
    };
    scenarios: ScenarioHorizonImmo[];
    analysePrixCible: AnalysePrixCible | null;
    horizonRecommande: string;
    recommandationPrincipale: string;
}

const arrondir1000 = (v: number): number => Math.max(0, Math.floor(v / 1000) * 1000);

function projeterCapitalEpargne(capitalInitial: number, epargneMensuelle: number, mois: number): number {
    if (mois <= 0) return Math.max(0, capitalInitial);
    const r = RENDEMENT_EPARGNE_PRUDENT_ANNUEL / 12;
    let total = Math.max(0, capitalInitial);
    const apport = Math.max(0, epargneMensuelle);
    for (let i = 0; i < mois; i += 1) {
        total = total * (1 + r) + apport;
    }
    return Math.round(total);
}

interface QualificationAtPrice {
    ok: boolean;
    reason: 'cash' | 'b20' | 'ok';
    downPayment: number;
    monthlyMortgage: number;
    gds: number;
    tds: number;
}

function qualifierPrix(
    price: number,
    capitalDisponible: number,
    revenuBrutMensuel: number,
    revenuNetMensuel: number,
    depensesHorsLoyer: number,
    dettesMensuellesMin: number,
    tauxPct: number,
    amortissement: number,
    municipalite: Municipality,
    premierAcheteur: boolean,
    mode: 'max_b20' | 'confortable' | 'sans_schl',
): QualificationAtPrice {
    if (!Number.isFinite(price) || price <= 0) {
        return { ok: false, reason: 'cash', downPayment: 0, monthlyMortgage: 0, gds: 0, tds: 0 };
    }
    const closingCostsWithoutDown = calculateWelcomeTax(price, municipalite) + 1500 + 800;
    const minDown = mode === 'sans_schl' ? price * 0.2 : calculateMinDownPayment(price);
    const maxDownWithCash = capitalDisponible - closingCostsWithoutDown;
    if (maxDownWithCash < minDown) {
        return { ok: false, reason: 'cash', downPayment: minDown, monthlyMortgage: 0, gds: 0, tds: 0 };
    }

    const downPayment = maxDownWithCash;
    const schl = calculateSchlPremium({ price, downPayment, isFirstTimeBuyer: premierAcheteur });
    if (downPayment < price * 0.2 && !schl.available) {
        return { ok: false, reason: 'cash', downPayment, monthlyMortgage: 0, gds: 0, tds: 0 };
    }
    const loanAmount = Math.max(0, price - downPayment + schl.premium);
    const chargesMensuellesImmo = (price * TAUX_TAXES_ASSURANCE_ANNUEL) / 12 + CHAUFFAGE_MENSUEL_ESTIME_CAD;

    const b20 = calculateB20StressTest({
        contractRate: tauxPct,
        loanAmount,
        amortization: amortissement,
        monthlyHousingChargesExclMortgage: chargesMensuellesImmo,
        monthlyGrossIncome: revenuBrutMensuel,
        otherDebtMonthly: dettesMensuellesMin,
    });

    const contractPmt = calculateMortgagePayment({
        price: price + schl.premium,
        downPayment,
        rate: tauxPct,
        amortization: amortissement,
    }).monthlyMortgage;

    if (mode === 'confortable') {
        const gdsOk = b20.gds <= 0.32;
        const tdsOk = b20.tds <= 0.38;
        const coutTotalLogement = contractPmt + chargesMensuellesImmo;
        const margeVieOk =
            revenuNetMensuel > 0
                ? coutTotalLogement + Math.max(0, depensesHorsLoyer) <= revenuNetMensuel * 0.92
                : true;
        return {
            ok: b20.passes && gdsOk && tdsOk && margeVieOk,
            reason: b20.passes && gdsOk && tdsOk && margeVieOk ? 'ok' : 'b20',
            downPayment,
            monthlyMortgage: Math.round(contractPmt),
            gds: b20.gds,
            tds: b20.tds,
        };
    }

    return {
        ok: b20.passes,
        reason: b20.passes ? 'ok' : 'b20',
        downPayment,
        monthlyMortgage: Math.round(contractPmt),
        gds: b20.gds,
        tds: b20.tds,
    };
}

function chercherPrixMax(
    capitalDisponible: number,
    revenuBrutMensuel: number,
    revenuNetMensuel: number,
    depensesHorsLoyer: number,
    dettesMensuellesMin: number,
    tauxPct: number,
    amortissement: number,
    municipalite: Municipality,
    premierAcheteur: boolean,
    mode: 'max_b20' | 'confortable' | 'sans_schl',
): { prix: number | null; mensualite: number | null; goulot: 'mise_de_fonds' | 'revenu_b20' | 'equilibre' } {
    const testBas = qualifierPrix(
        80_000,
        capitalDisponible,
        revenuBrutMensuel,
        revenuNetMensuel,
        depensesHorsLoyer,
        dettesMensuellesMin,
        tauxPct,
        amortissement,
        municipalite,
        premierAcheteur,
        mode,
    );
    if (!testBas.ok) {
        return {
            prix: null,
            mensualite: null,
            goulot: testBas.reason === 'cash' ? 'mise_de_fonds' : 'revenu_b20',
        };
    }

    let low = 80_000;
    let high = 3_500_000;
    let best = low;
    let bestMensualite = testBas.monthlyMortgage;

    for (let i = 0; i < 36; i += 1) {
        const mid = (low + high) / 2;
        const q = qualifierPrix(
            mid,
            capitalDisponible,
            revenuBrutMensuel,
            revenuNetMensuel,
            depensesHorsLoyer,
            dettesMensuellesMin,
            tauxPct,
            amortissement,
            municipalite,
            premierAcheteur,
            mode,
        );
        if (q.ok) {
            best = mid;
            bestMensualite = q.monthlyMortgage;
            low = mid;
        } else {
            high = mid;
        }
    }

    const prixArrondi = arrondir1000(best);
    // Détermine le facteur limitant immédiatement au-dessus du plafond
    const auDessus = qualifierPrix(
        prixArrondi + 15_000,
        capitalDisponible,
        revenuBrutMensuel,
        revenuNetMensuel,
        depensesHorsLoyer,
        dettesMensuellesMin,
        tauxPct,
        amortissement,
        municipalite,
        premierAcheteur,
        mode,
    );
    const goulot =
        auDessus.reason === 'cash'
            ? 'mise_de_fonds'
            : auDessus.reason === 'b20'
              ? 'revenu_b20'
              : 'equilibre';

    return { prix: prixArrondi, mensualite: bestMensualite, goulot };
}

function extraireSituationBase(state: AppState, refDate: Date) {
    const users = (state.config?.users ?? []).filter((u) => u && (u.name || u.grossSalary || u.netSalary || u.salary));
    const nbAdultes = Math.max(1, users.length);
    const anneeFiscale = refDate.getFullYear();

    let revenuBrutMensuel = 0;
    let netFiscalMensuel = 0;
    let impotAnnuelEstime = 0;
    let tauxMarginalMaxPct = 0;

    for (const u of users) {
        const brut = Number(u?.grossSalary);
        const brutValide = Number.isFinite(brut) && brut > 0 ? brut : 0;
        revenuBrutMensuel += brutValide;
        const rapport = calculateFiscalReport(brutValide * 12, 0, 0, anneeFiscale);
        impotAnnuelEstime += rapport.totalTax;
        if (rapport.marginalRate * 100 > tauxMarginalMaxPct) {
            tauxMarginalMaxPct = Math.round(rapport.marginalRate * 1000) / 10;
        }
        const netDecl = Number(u?.netSalary ?? u?.salary);
        if (Number.isFinite(netDecl) && netDecl > 0) {
            netFiscalMensuel += netDecl;
        } else if (brutValide > 0) {
            netFiscalMensuel += rapport.netIncome / 12;
        }
    }

    const transactions = state.transactions ?? [];
    const avg = computeMonthlyActualAverages(transactions, refDate, false);
    const budgetAgg = computeMonthlyBudgetAggregates(state.config ?? { users: [] }, state.budgetItems ?? []);

    let revenuNetMensuel = 0;
    let sourceRevenu: 'transactions' | 'declare' | 'absent' = 'absent';
    if (avg.fullMonths > 0 && avg.incomeAvg > 0) {
        revenuNetMensuel = avg.incomeAvg;
        sourceRevenu = 'transactions';
    } else if (netFiscalMensuel > 0) {
        revenuNetMensuel = netFiscalMensuel;
        sourceRevenu = 'declare';
    } else if (budgetAgg.income > 0) {
        revenuNetMensuel = budgetAgg.income;
        sourceRevenu = 'declare';
    }

    if (revenuBrutMensuel <= 0 && revenuNetMensuel > 0) {
        // Repli conservateur brut si seul le net observé existe (≈ net / 0,72 au QC)
        revenuBrutMensuel = Math.round(revenuNetMensuel / 0.72);
    }

    const depensesMensuellesReelles =
        avg.fullMonths > 0 && avg.expenseAvg > 0 ? avg.expenseAvg : budgetAgg.expenses;

    const recurringBills = detectRecurringBills(transactions, refDate);
    let loyerActuelMensuel = 0;
    for (const b of recurringBills) {
        if (classifyRecurringKind(b) !== 'fixe') continue;
        const txt = `${b.payee} ${b.category}`.toLowerCase();
        const estLoyer = /\b(loyer|rent|appart|logement|habitation)\b/i.test(b.payee);
        const estLogementHorsService =
            (b.category ?? '').toLowerCase() === 'logement' &&
            !/hydro|électric|electric|energir|bell|videotron|fizz|telus|internet|assurance/i.test(txt);
        if (estLoyer || estLogementHorsService) {
            loyerActuelMensuel += Math.round((b.yearlyCost || b.averageAmount * 12) / 12);
        }
    }
    if (loyerActuelMensuel <= 0) {
        const loyerBudget = (state.budgetItems ?? []).find((item) =>
            /loyer|rent|logement/i.test(item.name ?? ''),
        );
        if (loyerBudget && Number.isFinite(loyerBudget.target) && loyerBudget.target > 0) {
            loyerActuelMensuel = loyerBudget.target;
        }
    }

    const fx = state.fxRates ?? { USD: 1, EUR: 1, CAD: 1 };
    const assets = state.assets ?? [];
    const breakdown = computeAssetBreakdown(assets, fx);
    let celiapp = 0;
    for (const a of assets) {
        if ((a.accountType ?? '').toUpperCase() === 'CELIAPP') {
            celiapp += assetValueCad(a, fx);
        }
    }
    const celiSeul = Math.max(0, breakdown.celi - celiapp);
    const nonEnregistre = breakdown.nonReg + breakdown.reee + breakdown.crypto;
    const liquidites = computeCurrentLiquidity(state.initialBalances ?? {}, transactions);

    const debts = state.debts ?? [];
    const dettesMensuellesMin = debts.reduce((s, d) => s + (Number.isFinite(d.minimumPayment) ? d.minimumPayment : 0), 0);
    const dettesTotales = computeTotalDebt(debts, todayIsoLocal(), transactions);

    return {
        nbAdultes,
        revenuBrutMensuel: Math.round(revenuBrutMensuel),
        revenuNetMensuel: Math.round(revenuNetMensuel),
        sourceRevenu,
        impotAnnuelEstime: Math.round(impotAnnuelEstime),
        tauxMarginalMaxPct,
        depensesMensuellesReelles: Math.round(depensesMensuellesReelles),
        loyerActuelMensuel: Math.round(loyerActuelMensuel),
        epargneMensuelleReelle: Math.round(Math.max(0, revenuNetMensuel - depensesMensuellesReelles)),
        dettesMensuellesMin: Math.round(dettesMensuellesMin),
        dettesTotales: Math.round(dettesTotales),
        liquidites: Math.round(liquidites),
        celiapp: Math.round(celiapp),
        celi: Math.round(celiSeul),
        reer: Math.round(breakdown.reer),
        nonEnregistre: Math.round(nonEnregistre),
        recurringBills,
    };
}

/**
 * Évalue la capacité d'achat immobilier et les horizons optimaux (Québec / Canada)
 * à partir des vraies données financières de l'utilisateur.
 */
export function evaluerCapaciteAchatMaison(
    state: AppState,
    opts: OptionsEvaluationImmo = {},
): HomeAffordabilityReport {
    const refDate = opts.refDate ?? new Date();
    const premierAcheteur = opts.premierAcheteur ?? true;
    const tauxHypothecairePct = Number.isFinite(opts.tauxHypothecairePct) && (opts.tauxHypothecairePct ?? 0) > 0
        ? (opts.tauxHypothecairePct as number)
        : 4.5;
    const amortissementAns = Number.isFinite(opts.amortissementAns) && (opts.amortissementAns ?? 0) >= 5
        ? Math.min(30, Math.round(opts.amortissementAns as number))
        : premierAcheteur ? 30 : 25;
    const municipalite: Municipality = opts.municipalite ?? 'montreal';

    const sit = extraireSituationBase(state, refDate);
    const donneesManquantes: string[] = [];
    if (sit.revenuBrutMensuel <= 0 && sit.revenuNetMensuel <= 0) {
        donneesManquantes.push('Revenus mensuels bruts ou nets (Profil ou transactions importées)');
    }

    const rapDisponible = premierAcheteur ? Math.min(sit.reer, PLAFOND_RAP_INDIVIDU_CAD * sit.nbAdultes) : 0;
    const totalBrutDisponible = Math.max(0, sit.liquidites) + sit.celiapp + sit.celi + sit.nonEnregistre + rapDisponible;
    const baseCoussinDepenses = sit.depensesMensuellesReelles > 0 ? sit.depensesMensuellesReelles * 3 : 0;
    const coussinUrgenceCible = Math.round(baseCoussinDepenses);
    const mobilisableApresCoussin = Math.max(0, Math.round(totalBrutDisponible - coussinUrgenceCible));
    const depensesHorsLoyer = Math.max(0, sit.depensesMensuellesReelles - sit.loyerActuelMensuel);

    if (donneesManquantes.length > 0) {
        return {
            donneesSuffisantes: false,
            donneesManquantes,
            devise: 'CAD',
            parametres: { tauxHypothecairePct, amortissementAns, municipalite, premierAcheteur },
            situationActuelle: {
                revenuBrutMensuel: sit.revenuBrutMensuel,
                revenuNetMensuel: sit.revenuNetMensuel,
                sourceRevenu: sit.sourceRevenu,
                depensesMensuellesReelles: sit.depensesMensuellesReelles,
                loyerActuelMensuel: sit.loyerActuelMensuel,
                epargneMensuelleReelle: sit.epargneMensuelleReelle,
                dettesMensuellesMin: sit.dettesMensuellesMin,
                dettesTotales: sit.dettesTotales,
                coussinUrgenceCible,
            },
            capitalAchat: {
                liquidites: sit.liquidites,
                celiapp: sit.celiapp,
                celi: sit.celi,
                nonEnregistre: sit.nonEnregistre,
                rapDisponible,
                totalBrutDisponible,
                mobilisableApresCoussin,
            },
            scenarios: [],
            analysePrixCible: null,
            horizonRecommande: 'Données de revenus requises avant de calculer une fourchette d’achat.',
            recommandationPrincipale:
                'Renseigne d’abord ton revenu dans Profil (ou importe tes relevés bancaires) pour obtenir ton prix d’achat réaliste.',
        };
    }

    const horizons: Array<{ id: ScenarioHorizonImmo['horizonId']; label: string; mois: number }> = [
        { id: 'maintenant', label: 'Maintenant', mois: 0 },
        { id: '1an', label: 'Dans 1 an', mois: 12 },
        { id: '2ans', label: 'Dans 2 ans', mois: 24 },
        { id: '3ans', label: 'Dans 3 ans', mois: 36 },
    ];

    const scenarios: ScenarioHorizonImmo[] = horizons.map((h) => {
        const cap = projeterCapitalEpargne(mobilisableApresCoussin, sit.epargneMensuelleReelle, h.mois);
        const maxB20 = chercherPrixMax(
            cap,
            sit.revenuBrutMensuel,
            sit.revenuNetMensuel,
            depensesHorsLoyer,
            sit.dettesMensuellesMin,
            tauxHypothecairePct,
            amortissementAns,
            municipalite,
            premierAcheteur,
            'max_b20',
        );
        const confort = chercherPrixMax(
            cap,
            sit.revenuBrutMensuel,
            sit.revenuNetMensuel,
            depensesHorsLoyer,
            sit.dettesMensuellesMin,
            tauxHypothecairePct,
            amortissementAns,
            municipalite,
            premierAcheteur,
            'confortable',
        );
        const sansSchl = chercherPrixMax(
            cap,
            sit.revenuBrutMensuel,
            sit.revenuNetMensuel,
            depensesHorsLoyer,
            sit.dettesMensuellesMin,
            tauxHypothecairePct,
            amortissementAns,
            municipalite,
            premierAcheteur,
            'sans_schl',
        );
        return {
            horizonId: h.id,
            label: h.label,
            moisAttente: h.mois,
            capitalMobilisable: cap,
            prixConfortable: confort.prix,
            prixMaxB20: maxB20.prix,
            prixSansSchl20Pct: sansSchl.prix,
            mensualiteConfortable: confort.mensualite,
            facteurLimitant: maxB20.prix === null ? maxB20.goulot : confort.goulot,
        };
    });

    const projetImmoExistant = (state.realEstateGoals ?? []).find((g) => g.isActive && !g.isOwned && g.price > 0);
    const prixCible = opts.prixCibleCad ?? projetImmoExistant?.price;
    let analysePrixCible: AnalysePrixCible | null = null;

    if (typeof prixCible === 'number' && Number.isFinite(prixCible) && prixCible > 0) {
        const miseDeFondsMinimale = Math.round(calculateMinDownPayment(prixCible));
        const costsMin = calculatePurchaseCosts({ price: prixCible, downPayment: miseDeFondsMinimale, municipality: municipalite });
        const miseDeFonds20 = Math.round(prixCible * 0.2);
        const costs20 = calculatePurchaseCosts({ price: prixCible, downPayment: miseDeFonds20, municipality: municipalite });
        const fraisDemarrageEstimes = Math.round(costsMin.welcomeTax + costsMin.notaryFees + costsMin.inspectionFees);
        const manqueMin = Math.max(0, Math.round(costsMin.totalCashNeeded - mobilisableApresCoussin));
        const manque20 = Math.max(0, Math.round(costs20.totalCashNeeded - mobilisableApresCoussin));

        const schlMin = calculateSchlPremium({ price: prixCible, downPayment: miseDeFondsMinimale, isFirstTimeBuyer: premierAcheteur });
        const miseDeFondsEffective = Math.max(
            miseDeFondsMinimale,
            Math.min(prixCible * 0.8, Math.round(mobilisableApresCoussin - fraisDemarrageEstimes)),
        );
        const schlEff = calculateSchlPremium({ price: prixCible, downPayment: miseDeFondsEffective, isFirstTimeBuyer: premierAcheteur });
        const chargesMensuelles = (prixCible * TAUX_TAXES_ASSURANCE_ANNUEL) / 12 + CHAUFFAGE_MENSUEL_ESTIME_CAD;
        const b20Min = calculateB20StressTest({
            contractRate: tauxHypothecairePct,
            loanAmount: Math.max(0, prixCible - miseDeFondsMinimale + schlMin.premium),
            amortization: amortissementAns,
            monthlyHousingChargesExclMortgage: chargesMensuelles,
            monthlyGrossIncome: sit.revenuBrutMensuel,
            otherDebtMonthly: sit.dettesMensuellesMin,
        });
        const b20Eff = calculateB20StressTest({
            contractRate: tauxHypothecairePct,
            loanAmount: Math.max(0, prixCible - miseDeFondsEffective + schlEff.premium),
            amortization: amortissementAns,
            monthlyHousingChargesExclMortgage: chargesMensuelles,
            monthlyGrossIncome: sit.revenuBrutMensuel,
            otherDebtMonthly: sit.dettesMensuellesMin,
        });
        const b2020 = calculateB20StressTest({
            contractRate: tauxHypothecairePct,
            loanAmount: Math.max(0, prixCible - miseDeFonds20),
            amortization: amortissementAns,
            monthlyHousingChargesExclMortgage: chargesMensuelles,
            monthlyGrossIncome: sit.revenuBrutMensuel,
            otherDebtMonthly: sit.dettesMensuellesMin,
        });
        const mensEff = Math.round(
            calculateMortgagePayment({
                price: prixCible + schlEff.premium,
                downPayment: miseDeFondsEffective,
                rate: tauxHypothecairePct,
                amortization: amortissementAns,
            }).monthlyMortgage,
        );

        const calcMois = (manque: number): number | null => {
            if (manque <= 0) return 0;
            if (sit.epargneMensuelleReelle <= 0) return null;
            return Math.ceil(manque / sit.epargneMensuelleReelle);
        };

        const raisons: string[] = [];
        if (manqueMin > 0) raisons.push(`manque ${formatCAD(manqueMin)} de mise de fonds/frais`);
        if (!b20Eff.passes && b20Eff.failReason) raisons.push(`stress test B-20 (${b20Eff.failReason})`);

        analysePrixCible = {
            prixCible: Math.round(prixCible),
            faisableMaintenant: manqueMin === 0 && b20Eff.passes,
            miseDeFondsMinimale,
            fraisDemarrageEstimes,
            tresorerieTotaleRequiseMin: Math.round(costsMin.totalCashNeeded),
            tresorerieTotale20Pct: Math.round(costs20.totalCashNeeded),
            manquePourAchatMin: manqueMin,
            manquePour20Pct: manque20,
            moisPourAchatMin: calcMois(manqueMin),
            moisPour20Pct: calcMois(manque20),
            passesB20AvecMinDown: b20Min.passes,
            passesB20Avec20Pct: b2020.passes,
            gdsPctMinDown: Math.round(b20Eff.gds * 1000) / 10,
            tdsPctMinDown: Math.round(b20Eff.tds * 1000) / 10,
            mensualiteContractuelleEstimee: mensEff,
            raisonBlocage: raisons.length > 0 ? raisons.join(' et ') : null,
        };
    }

    const s0 = scenarios[0]!;
    const s1 = scenarios[1]!;
    const s2 = scenarios[2]!;
    let horizonRecommande: string;
    let recommandationPrincipale: string;

    if (s0.prixConfortable !== null && s0.prixMaxB20 !== null) {
        if (sit.dettesTotales > 0 && sit.dettesMensuellesMin >= 350 && s1.prixConfortable && s1.prixConfortable > s0.prixConfortable + 35_000) {
            horizonRecommande = 'Dans 12 à 18 mois (après réduction des dettes et bonification du CELIAPP)';
            recommandationPrincipale = `Tu qualifies déjà jusqu’à ${formatCAD(s0.prixMaxB20)} (confortable ${formatCAD(s0.prixConfortable)}), mais rembourser tes ${formatCAD(sit.dettesTotales)} de dettes et épargner 1 an ferait passer ton prix confortable à ${formatCAD(s1.prixConfortable)}.`;
        } else if (s0.facteurLimitant === 'mise_de_fonds' && s1.prixConfortable && s1.prixConfortable > s0.prixConfortable + 40_000) {
            horizonRecommande = 'Dans 12 mois (accumulation de mise de fonds via CELIAPP)';
            recommandationPrincipale = `Achetable dès maintenant autour de ${formatCAD(s0.prixConfortable)} (max B-20 ${formatCAD(s0.prixMaxB20)}), mais attendre 1 an avec ${formatCAD(sit.epargneMensuelleReelle)}/mois d’épargne débloque ${formatCAD(s1.prixConfortable)} en réduisant la prime SCHL.`;
        } else {
            horizonRecommande = 'Dès maintenant possible — cible confortable recommandée';
            recommandationPrincipale = `Fourchette réaliste dès aujourd’hui : ${formatCAD(s0.prixConfortable)} confortable (~${formatCAD(s0.mensualiteConfortable ?? 0)}/mois d’hypothèque) et plafond bancaire B-20 à ${formatCAD(s0.prixMaxB20)}, en gardant ${formatCAD(coussinUrgenceCible)} de coussin d’urgence intact.`;
        }
    } else if (s1.prixConfortable !== null || s2.prixConfortable !== null) {
        const premierOk = scenarios.find((sc) => sc.prixConfortable !== null) ?? s2;
        horizonRecommande = `${premierOk.label} (environ ${premierOk.moisAttente} mois)`;
        recommandationPrincipale = `Aujourd’hui le dossier bloque (${s0.facteurLimitant === 'mise_de_fonds' ? 'mise de fonds + frais de démarrage insuffisants' : 'ratios de dette B-20'}). En maintenant ${formatCAD(sit.epargneMensuelleReelle)}/mois d’épargne (priorité CELIAPP), un achat devient confortable ${premierOk.label.toLowerCase()} autour de ${formatCAD(premierOk.prixConfortable ?? 0)}.`;
    } else {
        horizonRecommande = 'Horizon > 3 ans — augmenter l’épargne ou réduire les dettes';
        recommandationPrincipale = `Avec ${formatCAD(mobilisableApresCoussin)} mobilisables après coussin d’urgence et ${formatCAD(sit.epargneMensuelleReelle)}/mois d’épargne, vise d’abord la réduction des dettes (${formatCAD(sit.dettesTotales)}) et la constitution d’un CELIAPP avant l’achat.`;
    }

    return {
        donneesSuffisantes: true,
        donneesManquantes: [],
        devise: 'CAD',
        parametres: { tauxHypothecairePct, amortissementAns, municipalite, premierAcheteur },
        situationActuelle: {
            revenuBrutMensuel: sit.revenuBrutMensuel,
            revenuNetMensuel: sit.revenuNetMensuel,
            sourceRevenu: sit.sourceRevenu,
            depensesMensuellesReelles: sit.depensesMensuellesReelles,
            loyerActuelMensuel: sit.loyerActuelMensuel,
            epargneMensuelleReelle: sit.epargneMensuelleReelle,
            dettesMensuellesMin: sit.dettesMensuellesMin,
            dettesTotales: sit.dettesTotales,
            coussinUrgenceCible,
        },
        capitalAchat: {
            liquidites: sit.liquidites,
            celiapp: sit.celiapp,
            celi: sit.celi,
            nonEnregistre: sit.nonEnregistre,
            rapDisponible,
            totalBrutDisponible,
            mobilisableApresCoussin,
        },
        scenarios,
        analysePrixCible,
        horizonRecommande,
        recommandationPrincipale,
    };
}

export function buildHomeAffordabilityBloc(report: HomeAffordabilityReport): BlocRiche {
    if (!report.donneesSuffisantes || report.scenarios.length === 0) {
        return {
            type: 'liste',
            titre: 'Données requises pour estimer ton achat immobilier',
            ordonnee: false,
            elements: report.donneesManquantes.length > 0
                ? report.donneesManquantes
                : ['Renseigne tes revenus et tes soldes dans Profil pour lancer le calcul.'],
        };
    }

    return {
        type: 'tableau',
        titre: `Capacité d’achat immobilier (${report.parametres.tauxHypothecairePct.toFixed(1)} % · amort. ${report.parametres.amortissementAns} ans · après coussin d’urgence)`,
        colonnes: [
            { cle: 'horizon', libelle: 'Horizon', unite: 'texte' },
            { cle: 'capital', libelle: 'Mise de fonds + frais', unite: 'cad' },
            { cle: 'confortable', libelle: 'Prix confortable', unite: 'cad' },
            { cle: 'maxB20', libelle: 'Plafond B-20', unite: 'cad' },
            { cle: 'sansSchl', libelle: 'Sans SCHL (20 %)', unite: 'cad' },
        ],
        lignes: report.scenarios.map((sc) => ({
            horizon: sc.label,
            capital: sc.capitalMobilisable,
            confortable: sc.prixConfortable,
            maxB20: sc.prixMaxB20,
            sansSchl: sc.prixSansSchl20Pct,
        })),
    };
}

/**
 * Agrège en 1 seule structure propre toutes les données réelles du dossier
 * (patrimoine, flux mensuels, charges fixes/abonnements, fiscalité, dettes,
 * projets immobiliers/retraite, projection et capacité immobilière).
 */
export function construireBilanComplet(
    state: AppState,
    refDate: Date = new Date(),
    chartDataOverride?: ReadonlyArray<Record<string, unknown>>,
) {
    const sit = extraireSituationBase(state, refDate);
    const fx = state.fxRates ?? { USD: 1, EUR: 1, CAD: 1 };
    const autorite = placementsFaisantAutorite(state);
    const nwHorsImmo = computePresentNetWorth(
        state.initialBalances ?? {},
        state.transactions ?? [],
        state.assets ?? [],
        fx,
        state.debts ?? [],
        autorite.ecart,
        todayIsoLocal(),
    );

    let immobilierValeur = 0;
    let immobilierHypotheque = 0;
    for (const g of state.realEstateGoals ?? []) {
        const termes = presentTermesOfGoal(g, monthsSince(g.purchaseDate, refDate));
        immobilierValeur += termes.valeur;
        immobilierHypotheque += termes.hypotheque;
    }
    for (const rp of state.rentalProperties ?? []) {
        immobilierValeur += Number.isFinite(rp.currentValue) ? rp.currentValue : 0;
        immobilierHypotheque += Number.isFinite(rp.mortgageBalance) ? rp.mortgageBalance : 0;
    }
    const entreprisesValeur = (state.privateBusinesses ?? []).reduce((sum, pb) => {
        const v = Number.isFinite(pb.estimatedValue) ? pb.estimatedValue : 0;
        const pct = Number.isFinite(pb.ownershipPct) ? pb.ownershipPct / 100 : 1;
        return sum + v * pct;
    }, 0);

    const patrimoineNet = Math.round(nwHorsImmo + (immobilierValeur - immobilierHypotheque) + entreprisesValeur);
    const totalPlacements = sit.celiapp + sit.celi + sit.reer + sit.nonEnregistre;
    const tauxEpargnePct =
        sit.revenuNetMensuel > 0
            ? Math.round((sit.epargneMensuelleReelle / sit.revenuNetMensuel) * 1000) / 10
            : null;

    const chartData =
        chartDataOverride ??
        (state as AppState & { lastProjection?: { chartData?: Array<Record<string, unknown>> } | null })
            .lastProjection?.chartData ??
        [];
    const jalonsProjection = [1, 3, 5, 10]
        .map((ans) => {
            const cibleAnnee = refDate.getFullYear() + ans;
            const pt = chartData.find((p) => Number(p.year) === cibleAnnee);
            const net = pt ? Number(pt.NetWorth ?? pt.Total) : Number.NaN;
            return Number.isFinite(net) ? { dansAns: ans, annee: cibleAnnee, patrimoineNet: Math.round(net) } : null;
        })
        .filter((x): x is { dansAns: number; annee: number; patrimoineNet: number } => x !== null);

    const immo = evaluerCapaciteAchatMaison(state, { refDate });
    const s0 = immo.scenarios[0];
    const s2 = immo.scenarios[2];

    return {
        devise: 'CAD',
        syncHealth: syncHealthFromState(state, refDate.getTime()),
        patrimoine: {
            patrimoineNet,
            liquidites: sit.liquidites,
            totalPlacements,
            celiapp: sit.celiapp,
            celi: sit.celi,
            reer: sit.reer,
            nonEnregistre: sit.nonEnregistre,
            immobilierNet: Math.round(immobilierValeur - immobilierHypotheque),
            entreprisesPrivees: Math.round(entreprisesValeur),
            dettesTotales: sit.dettesTotales,
        },
        fluxMensuels: {
            revenuBrutMensuel: sit.revenuBrutMensuel,
            revenuNetMensuel: sit.revenuNetMensuel,
            sourceRevenu: sit.sourceRevenu,
            depensesMensuellesReelles: sit.depensesMensuellesReelles,
            loyerActuelMensuel: sit.loyerActuelMensuel,
            epargneMensuelleReelle: sit.epargneMensuelleReelle,
            tauxEpargnePct,
            chargesFixesEtAbonnements: sit.recurringBills.slice(0, 15).map((b) => ({
                marchand: b.payee,
                montant: Math.round(b.averageAmount * 100) / 100,
                categorie: b.category,
                genre: classifyRecurringKind(b),
                cadence: b.cadence,
            })),
        },
        fiscalite: {
            impotAnnuelEstime: sit.impotAnnuelEstime,
            tauxMarginalMaxPct: sit.tauxMarginalMaxPct,
        },
        dettes: (state.debts ?? []).map((d) => ({
            nom: d.name,
            solde: Math.round(d.balance),
            tauxPct: d.interestRate,
            paiementMinimumMensuel: Math.round(d.minimumPayment),
        })),
        projetsEtRetraite: {
            ageActuel: Number(state.config?.users?.[0]?.age) || null,
            ageRetraiteCible: state.retirementGoal?.targetAge ?? null,
            revenuRetraiteCibleMensuel: state.retirementGoal?.targetMonthlyIncome ?? null,
            projetsImmobiliers: (state.realEstateGoals ?? []).map((g) => ({
                nom: g.name,
                actif: g.isActive,
                dejaPossede: Boolean(g.isOwned),
                prix: g.price,
                miseDeFonds: g.downPayment,
                dateAchat: g.purchaseDate,
            })),
            nbProjetsEnfant: (state.childGoals ?? []).filter((c) => c.isActive).length,
            nbProjetsVoyage: (state.travelGoals ?? []).length,
            jalonsProjection,
        },
        capaciteImmobiliereResume: {
            donneesSuffisantes: immo.donneesSuffisantes,
            mobilisableApresCoussin: immo.capitalAchat.mobilisableApresCoussin,
            prixConfortableMaintenant: s0?.prixConfortable ?? null,
            prixMaxB20Maintenant: s0?.prixMaxB20 ?? null,
            prixConfortableDans2Ans: s2?.prixConfortable ?? null,
            horizonRecommande: immo.horizonRecommande,
        },
    };
}
