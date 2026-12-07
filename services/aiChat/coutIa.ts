// services/aiChat/coutIa.ts
//
// [COUT-IA-MESURE] Coût RÉEL des appels Google Gemini de l'app, mesuré AU POINT DE CONTACT SDK
// (`services/gemini.ts` : chaque `messages.create(` / `messages.stream(`), avec le tarif de
// `pricing.ts`. Le cumul à vie (`aiChatCostUsdTotal`) alimente le bloc `usage` du résumé :
// sans écrivain il restait figé à 0 $ pendant que catégorisation, Planning, Impôts et lecture de
// talon coûtaient de vrais dollars (FinanceAI#50) — un chiffre non mesuré, donc faux.
//
// Module PUR et léger (boot-safe) : il ne connaît ni le store ni le réseau. Le store s'y abonne
// (`brancherCoutIa`) ; sans abonné (tests, Node), la mesure est calculée puis ignorée.

import { chatCostUsd, type AiTokenUsage } from './pricing';

/** Forme minimale de `response.usage` du SDK Anthropic (champs de cache absents sur certaines réponses). */
export interface UsageSdk {
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
}

/** Usage du SDK → tokens de `pricing.ts`. `null` si la réponse ne porte aucun usage (jamais un 0 inventé). */
export function usageDepuisSdk(usage: UsageSdk | null | undefined): AiTokenUsage | null {
    if (!usage) return null;
    const n = (v: number | null | undefined): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    return {
        inputTokens: n(usage.input_tokens),
        outputTokens: n(usage.output_tokens),
        cacheWriteTokens: n(usage.cache_creation_input_tokens),
        cacheReadTokens: n(usage.cache_read_input_tokens),
    };
}

type Abonne = (coutUsd: number) => void;
const abonnes = new Set<Abonne>();

/** Branche un écrivain du cumul (en production : le store seul). Rend la fonction de débranchement. */
export function brancherCoutIa(fn: Abonne): () => void {
    abonnes.add(fn);
    return () => {
        abonnes.delete(fn);
    };
}

/**
 * À appeler UNE fois par réponse du modèle. Coût inconnu (modèle sans tarif) ou usage absent :
 * trace dans la console, rien n'est cumulé — jamais un coût fabriqué (no-fake-data).
 * Un échec de l'abonné ne doit jamais faire échouer l'appel Gemini payé : il est journalisé, pas avalé.
 */
export function signalerUsageIa(modelId: string, usageSdk: UsageSdk | null | undefined): void {
    const usage = usageDepuisSdk(usageSdk);
    if (!usage) {
        console.warn(`[coutIa] réponse sans usage (modèle ${modelId}) : coût non mesuré`);
        return;
    }
    const cout = chatCostUsd(usage, modelId);
    if (cout === null) {
        console.warn(`[coutIa] modèle sans tarif (${modelId}) : coût non mesuré`);
        return;
    }
    if (cout <= 0) return;
    for (const fn of abonnes) {
        try {
            fn(cout);
        } catch (err) {
            console.error('[coutIa] le cumul du coût a échoué', err);
        }
    }
}

/** Plafond mensuel par défaut pour protéger la facture Gemini (en $ CAD). */
export const DEFAULT_AI_MONTHLY_CAP_CAD = 5;

export interface EtatBudgetIaMensuel {
    monthKey: string;
    spentUsd: number;
    spentCad: number;
    capCad: number;
    remainingCad: number;
    pctUsed: number;
    exceeded: boolean;
}

export class BudgetIaMensuelAtteintError extends Error {
    readonly spentCad: number;
    readonly capCad: number;
    readonly monthKey: string;

    constructor(spentCad: number, capCad: number, monthKey: string) {
        super(`Plafond mensuel IA atteint pour ${monthKey}.`);
        this.name = 'BudgetIaMensuelAtteintError';
        this.spentCad = spentCad;
        this.capCad = capCad;
        this.monthKey = monthKey;
    }
}

const TORONTO_MONTH_FMT = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto',
    year: 'numeric',
    month: '2-digit',
});

/** Retourne le mois courant au format `YYYY-MM` (heure du Québec / America/Toronto). */
export function moisCourantToronto(now: Date = new Date()): string {
    const parts = TORONTO_MONTH_FMT.formatToParts(now);
    const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
    const m = parts.find((p) => p.type === 'month')?.value ?? '01';
    return `${y}-${m}`;
}

/** Additionne les coûts USD du mois courant à partir de `aiChatCostUsdByDay`. */
export function coutIaMoisCourantUsd(
    byDay: Record<string, number> | undefined,
    now: Date = new Date(),
): number {
    if (!byDay || typeof byDay !== 'object') return 0;
    const prefix = `${moisCourantToronto(now)}-`;
    let sum = 0;
    for (const [day, val] of Object.entries(byDay)) {
        if (!day.startsWith(prefix)) continue;
        if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
            sum += val;
        }
    }
    return Number(sum.toFixed(6));
}

/** Calcule l'état du budget mensuel IA (dépense convertie en CAD via le taux USD du store). */
export function calculerEtatBudgetIaMensuel(
    byDay: Record<string, number> | undefined,
    capCad: number | undefined,
    usdToCadRate: number | undefined,
    now: Date = new Date(),
): EtatBudgetIaMensuel {
    const monthKey = moisCourantToronto(now);
    const resolvedCap =
        typeof capCad === 'number' && Number.isFinite(capCad) && capCad >= 0
            ? capCad
            : DEFAULT_AI_MONTHLY_CAP_CAD;
    const rate =
        typeof usdToCadRate === 'number' && Number.isFinite(usdToCadRate) && usdToCadRate > 0
            ? usdToCadRate
            : 1;
    const spentUsd = coutIaMoisCourantUsd(byDay, now);
    const spentCad = Number((spentUsd * rate).toFixed(4));
    const remainingCad = Math.max(0, Number((resolvedCap - spentCad).toFixed(4)));
    const exceeded = resolvedCap <= 0 || spentCad >= resolvedCap;
    const pctUsed = resolvedCap > 0 ? Math.min(100, Math.round((spentCad / resolvedCap) * 100)) : 100;
    return {
        monthKey,
        spentUsd,
        spentCad,
        capCad: resolvedCap,
        remainingCad,
        pctUsed,
        exceeded,
    };
}

let lecteurEtatBudget: (() => EtatBudgetIaMensuel) | null = null;

/** Branche le lecteur d'état du budget IA mensuel (appelé par le store). */
export function brancherGardeBudgetIa(fn: () => EtatBudgetIaMensuel): () => void {
    lecteurEtatBudget = fn;
    return () => {
        if (lecteurEtatBudget === fn) {
            lecteurEtatBudget = null;
        }
    };
}

/** Lit l'état courant du budget IA mensuel si branché, sinon `null`. */
export function lireEtatBudgetIaMensuel(): EtatBudgetIaMensuel | null {
    return lecteurEtatBudget ? lecteurEtatBudget() : null;
}

/** Bloque immédiatement tout nouvel appel Gemini si le plafond mensuel est atteint. */
export function verifierBudgetIaMensuel(): void {
    const etat = lireEtatBudgetIaMensuel();
    if (etat?.exceeded) {
        throw new BudgetIaMensuelAtteintError(etat.spentCad, etat.capCad, etat.monthKey);
    }
}
