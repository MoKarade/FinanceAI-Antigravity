// services/assistant/clientGemini.ts
//
// Client RÉEL de la boucle agentique : route tous les appels via `/api/ai/generate`
// (Firebase Auth Bearer JWT -> aiSpendGuard, ZERO appel direct navigateur à Gemini).
// Coût : chaque réponse payée est signalée au compteur unique (`signalerUsageIa`).

import { auth } from '../firebase/firebaseClient';
import { BudgetIaMensuelAtteintError, signalerUsageIa, verifierBudgetIaMensuel } from '../aiChat/coutIa';
import {
    buildGeminiModelCandidates,
    isGeminiAuthError,
    isGeminiAuthHttpError,
} from '../aiChat/geminiCore';
import { callAiGenerateProxy } from '../geminiClientAdapter';
import type { ClientGemini, RequeteGemini, ReponseGemini } from './agentLoop';
import type { DeclarationOutil } from './actionRegistry';

const NOMS_OUTILS_ESSENTIELS = new Set<string>([
    'afficher_bloc',
    'naviguer_vers_onglet',
    'lancer_projection',
    'get_financial_summary',
    'get_projection',
    'list_assets',
    'list_transactions',
    'list_debts',
    'get_budget',
    'lister_transactions',
    'lister_placements',
    'lister_postes_budget',
    'lister_dettes',
    'consulter_diagnostic_valoria',
    'analyser_opportunite_placement',
    'consulter_bilan_complet',
    'evaluer_achat_immobilier',
    'ajouter_transaction',
    'ajouter_dette',
    'modifier_poste_budget',
    'modifier_objectif_retraite',
    'modifier_configuration_menage',
]);

export function creerClientGemini(apiKey = ''): ClientGemini {
    if (!apiKey.trim() && !auth?.currentUser) {
        throw new Error('Session Google ou accès IA requis.');
    }
    return {
        async generer(req: RequeteGemini): Promise<ReponseGemini> {
            verifierBudgetIaMensuel();

            const appeler = async (modele: string, outils: DeclarationOutil[]): Promise<ReponseGemini> => {
                const res = await callAiGenerateProxy(
                    {
                        model: modele,
                        contents: req.contenus,
                        ...(req.instructionSysteme
                            ? { systemInstruction: { parts: [{ text: req.instructionSysteme }] } }
                            : {}),
                        generationConfig: { maxOutputTokens: 8192 },
                        ...(outils.length > 0 ? { tools: [{ functionDeclarations: outils }] } : {}),
                    },
                    req.signal,
                );
                if (!res.ok) {
                    let detail = `HTTP ${res.status}`;
                    let errorType: string | undefined;
                    try {
                        const errJson = (await res.json()) as { error?: { message?: string; type?: string } };
                        if (errJson?.error?.message) detail = errJson.error.message;
                        if (errJson?.error?.type) errorType = errJson.error.type;
                    } catch {
                        // ignore
                    }
                    if (res.status === 429 && errorType === 'budget_cap_reached') {
                        throw new BudgetIaMensuelAtteintError(0, 5, new Date().toISOString().slice(0, 7));
                    }
                    const err = Object.assign(new Error(detail), { status: res.status });
                    if (isGeminiAuthHttpError(res.status, detail)) throw err;
                    throw err;
                }
                const raw = (await res.json()) as {
                    response?: {
                        candidates?: Array<{ content?: unknown; finishReason?: string }>;
                        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
                    };
                    candidates?: Array<{ content?: unknown; finishReason?: string }>;
                    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
                };
                const rep = raw?.response ?? raw;
                const usage = rep.usageMetadata;
                signalerUsageIa(modele, usage
                    ? { input_tokens: usage.promptTokenCount ?? null, output_tokens: usage.candidatesTokenCount ?? null }
                    : null);
                const candidat = rep.candidates?.[0];
                return { contenu: (candidat?.content as ReponseGemini['contenu']) ?? null, raisonFin: candidat?.finishReason ?? null };
            };

            const outilsEssentiels = req.outils.filter((o) => NOMS_OUTILS_ESSENTIELS.has(o.name));
            const modeles = buildGeminiModelCandidates(req.modele);
            let derniereErreur: unknown;

            try {
                return await appeler(req.modele, req.outils);
            } catch (err) {
                if (req.signal?.aborted || isGeminiAuthError(err) || err instanceof BudgetIaMensuelAtteintError) throw err;
                derniereErreur = err;
            }

            for (const modele of modeles) {
                try {
                    return await appeler(modele, outilsEssentiels);
                } catch (err) {
                    if (req.signal?.aborted || isGeminiAuthError(err) || err instanceof BudgetIaMensuelAtteintError) throw err;
                    derniereErreur = err;
                }
            }

            for (const modele of modeles) {
                try {
                    return await appeler(modele, []);
                } catch (err) {
                    if (req.signal?.aborted || isGeminiAuthError(err) || err instanceof BudgetIaMensuelAtteintError) throw err;
                    derniereErreur = err;
                }
            }

            throw derniereErreur;
        },
    };
}
