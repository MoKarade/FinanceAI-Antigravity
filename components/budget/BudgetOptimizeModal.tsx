import React, { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import type { BudgetCategory } from '../../types';
import { useFinanceStore } from '../../store/useFinanceStore';
import { chatStream, safeJsonValidate } from '../../services/gemini';
import { cleGemini } from '../../services/geminiAssistant';
import { cleanGeminiApiKey } from '../../services/aiChat/geminiCore';
import { saveApiKeys } from '../../services/secureKeyStore';
import { MODEL_IDS, modelLabelFromId } from '../../services/aiChat/models';
import { logError } from '../../services/errorLogger';
import { causeErreurIa, messageErreurIa } from '../../services/messageErreurIa';
import { matchTransactionToCategory } from '../../utils/budget';
import { formatCAD, formatSigned } from '../../utils/format';
import { PROMPT_DATA_ISOLATION_NOTE, sanitizePromptText, wrapUserData } from '../../utils/promptSafety';
import { Modal } from '../ui/Modal';
import { Icon } from '../ui/Icon';
import { PrivateAmount } from '../ui/PrivateAmount';
import { MESSAGE_DIAGNOSTIC_MODE_DISCRET } from './BudgetAiModal';

export type BudgetOptimizeGoal = 'equilibre' | 'epargne' | 'reel';

interface GoalOption {
    id: BudgetOptimizeGoal;
    label: string;
    description: string;
    promptDirective: string;
}

export const BUDGET_OPTIMIZE_GOALS: ReadonlyArray<GoalOption> = [
    {
        id: 'equilibre',
        label: 'Équilibré',
        description: 'Ajuste ton budget prévu de façon réaliste tout en protégeant ton épargne.',
        promptDirective: 'Trouve un équilibre réaliste : ajuste les postes manifestement sous-estimés au vu du rythme réel et réduis modérément les envies flexibles pour préserver l’épargne.',
    },
    {
        id: 'epargne',
        label: "Maximiser l'épargne",
        description: 'Réduit les envies non essentielles pour libérer plus d’épargne chaque mois.',
        promptDirective: 'Priorise la hausse du surplus d’épargne mensuel : propose des cibles plus disciplinées sur les envies et dépenses variables tout en gardant les besoins essentiels réalistes.',
    },
    {
        id: 'reel',
        label: 'Coller au réel',
        description: 'Aligne ton budget prévu sur tes vraies dépenses actuelles.',
        promptDirective: 'Aligne prioritairement chaque poste prévu sur le rythme réel observé (sans inventer de coupes irréalistes sur les charges fixes), afin que le budget soit fidèle au train de vie.',
    },
];

export interface BudgetOptimizeProposal {
    id: string;
    category: string;
    nature: BudgetCategory['nature'];
    currentMonthlyTarget: number;
    proposedMonthlyTarget: number;
    spendingPace: number | null;
    currentSpent: number;
    reason: string;
}

export interface BudgetOptimizeModalProps {
    isOpen: boolean;
    onClose: () => void;
    apiKey: string;
    monthlyNetIncome: number | null;
    budgetItems: readonly BudgetCategory[];
    spendingPaceByName: Readonly<Record<string, number>>;
    currentSpentByName: Readonly<Record<string, number>>;
    onApplyProposals: (updates: Array<{ id: string; monthlyTarget: number }>) => void;
}

const ProposalItemSchema = z.preprocess(
    (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
        const o = raw as Record<string, unknown>;
        return {
            category: o.category ?? o.categorie ?? o.name ?? o.poste,
            proposedMonthlyTarget:
                o.proposedMonthlyTarget ?? o.proposedTarget ?? o.monthlyTarget ?? o.target ?? o.montant,
            reason: o.reason ?? o.raison ?? o.explication ?? 'Ajustement suggéré selon tes dépenses.',
        };
    },
    z.object({
        category: z.string().min(1),
        proposedMonthlyTarget: z.coerce.number().finite().min(0),
        reason: z.string().min(1),
    }),
);

const BudgetOptimizationSchema = z.preprocess(
    (raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
        const o = raw as Record<string, unknown>;
        return {
            summary: o.summary ?? o.resume ?? o['résumé'] ?? 'Optimisation du budget proposée selon tes priorités.',
            proposals: o.proposals ?? o.propositions ?? o.ajustements ?? [],
        };
    },
    z.object({
        summary: z.string().min(1),
        proposals: z.array(ProposalItemSchema).max(20),
    }),
);

function normalizeCategoryText(value: string): string {
    return value
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase();
}

function findBudgetItemByAiCategory(
    rawCategory: string,
    budgetItems: readonly BudgetCategory[],
): BudgetCategory | undefined {
    const direct = matchTransactionToCategory(rawCategory, budgetItems);
    if (direct) return direct;
    const needle = normalizeCategoryText(rawCategory);
    if (!needle) return undefined;
    return budgetItems.find((item) => {
        const hay = normalizeCategoryText(item.name);
        return hay === needle || hay.includes(needle) || needle.includes(hay);
    });
}

const OPTIMIZE_SYSTEM = `Tu es un conseiller financier québécois rigoureux. Tu aides l'utilisateur à optimiser "Mon budget prévu" mensuel à partir des dépenses observées, de son revenu net et de son objectif.

${PROMPT_DATA_ISOLATION_NOTE}`;

function monthlyTargetOfItem(item: BudgetCategory): number {
    if (item.frequency === 'Yearly') return item.target / 12;
    if (item.frequency === 'Weekly') return item.target * 4.33;
    if (item.frequency === 'Quarterly') return item.target / 3;
    return item.target;
}

function buildOptimizationPrompt(params: {
    goal: GoalOption;
    instruction: string;
    monthlyNetIncome: number | null;
    budgetItems: readonly BudgetCategory[];
    spendingPaceByName: Readonly<Record<string, number>>;
    currentSpentByName: Readonly<Record<string, number>>;
}): string {
    const incomeText =
        typeof params.monthlyNetIncome === 'number' && Number.isFinite(params.monthlyNetIncome) && params.monthlyNetIncome > 0
            ? `${formatCAD(params.monthlyNetIncome) /* MONTANT-HORS-ECRAN : prompt IA */}/mois`
            : 'non disponible';

    const lines = params.budgetItems.map((item) => {
        const planned = Math.round(monthlyTargetOfItem(item));
        const pace = params.spendingPaceByName[item.name];
        const spent = Math.round(params.currentSpentByName[item.name] ?? 0);
        const paceText =
            typeof pace === 'number' && Number.isFinite(pace) && pace > 0
                ? `${formatCAD(Math.round(pace)) /* MONTANT-HORS-ECRAN */}/mois`
                : 'inconnu';
        return `- ${sanitizePromptText(item.name, 48)} (${sanitizePromptText(item.nature, 16)}): prévu=${formatCAD(planned) /* MONTANT-HORS-ECRAN */}, rythme_dépenses=${paceText}, réel_mois=${formatCAD(spent) /* MONTANT-HORS-ECRAN */}`;
    });

    const userNote = params.instruction.trim()
        ? `\nConsigne utilisateur : ${sanitizePromptText(params.instruction.trim(), 220)}`
        : '';

    const dataBlock = wrapUserData(
        `OBJECTIF CHOISI : ${params.goal.label} — ${params.goal.promptDirective}${userNote}\n`
        + `REVENU NET MENSUEL : ${incomeText}\n\n`
        + `POSTES ACTUELS DU BUDGET :\n${lines.join('\n')}`,
    );

    return `Propose des ajustements mensuels concrets uniquement pour les postes où un changement d'au moins 10 $ est pertinent (utilise le nom EXACT de la catégorie). Ne modifie pas arbitrairement des charges fixes incompressibles sauf écart manifeste.

${dataBlock}

RÉPONDS UNIQUEMENT en JSON valide (sans markdown) selon ce format exact :
{
  "summary": "Résumé en 1-2 phrases des optimisations proposées",
  "proposals": [
    {
      "category": "Nom exact du poste",
      "proposedMonthlyTarget": 450,
      "reason": "Explication concise en 1 phrase"
    }
  ]
}`;
}

type OptimizationResult =
    | { forme: 'validee'; summary: string; proposals: BudgetOptimizeProposal[] }
    | { forme: 'brute'; texte: string };

export const BudgetOptimizeModal: React.FC<BudgetOptimizeModalProps> = ({
    isOpen,
    onClose,
    apiKey,
    monthlyNetIncome,
    budgetItems,
    spendingPaceByName,
    currentSpentByName,
    onApplyProposals,
}) => {
    const isPrivacyMode = useFinanceStore((s) => s.isPrivacyMode);
    const storeGeminiKey = useFinanceStore((s) => cleGemini(s));
    const updateApiKeys = useFinanceStore((s) => s.updateApiKeys);
    const effectiveApiKey = cleanGeminiApiKey(apiKey) || storeGeminiKey;

    const [goal, setGoal] = useState<BudgetOptimizeGoal>('equilibre');
    const [instruction, setInstruction] = useState('');
    const [isStreaming, setIsStreaming] = useState(false);
    const [result, setResult] = useState<OptimizationResult | null>(null);
    const [erreur, setErreur] = useState<string | null>(null);
    const [showKeySetup, setShowKeySetup] = useState(false);
    const [saisieCle, setSaisieCle] = useState('');
    const [savingKey, setSavingKey] = useState(false);
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const abortRef = useRef<AbortController | null>(null);
    const instructionInputRef = useRef<HTMLInputElement | null>(null);

    const targetModelId = MODEL_IDS.sonnet;
    const modelName = modelLabelFromId(targetModelId);

    useEffect(() => {
        if (!isOpen) {
            abortRef.current?.abort();
            abortRef.current = null;
            return;
        }
        setErreur(null);
        setShowKeySetup(!effectiveApiKey);
    }, [isOpen, effectiveApiKey]);

    useEffect(() => () => {
        abortRef.current?.abort();
    }, []);

    const activeGoal = useMemo(
        () => BUDGET_OPTIMIZE_GOALS.find((g) => g.id === goal) ?? BUDGET_OPTIMIZE_GOALS[0],
        [goal],
    );

    const totalCurrentPlanned = useMemo(
        () => budgetItems.reduce((sum, item) => sum + Math.round(monthlyTargetOfItem(item)), 0),
        [budgetItems],
    );

    const handleSaveKey = async (e: React.FormEvent) => {
        e.preventDefault();
        const clean = cleanGeminiApiKey(saisieCle);
        if (!clean || savingKey) return;
        setSavingKey(true);
        try {
            updateApiKeys({ gemini: clean });
            try {
                await saveApiKeys(useFinanceStore.getState().apiKeys);
            } catch {
                // La clé reste active en mémoire pour la session courante.
            }
            setSaisieCle('');
            setShowKeySetup(false);
            setErreur(null);
        } finally {
            setSavingKey(false);
        }
    };

    const handleLaunch = async () => {
        if (isPrivacyMode) {
            setErreur(MESSAGE_DIAGNOSTIC_MODE_DISCRET);
            return;
        }
        if (!effectiveApiKey) {
            setShowKeySetup(true);
            setErreur(messageErreurIa(null, { cleAbsente: true }));
            return;
        }
        if (budgetItems.length === 0) {
            setErreur('Ajoute d’abord au moins une catégorie dans ton budget.');
            return;
        }

        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;

        setIsStreaming(true);
        setResult(null);
        setErreur(null);

        let accumulator = '';
        try {
            const prompt = buildOptimizationPrompt({
                goal: activeGoal,
                instruction,
                monthlyNetIncome,
                budgetItems,
                spendingPaceByName,
                currentSpentByName,
            });
            for await (const chunk of chatStream(
                [{ role: 'user', content: prompt }],
                effectiveApiKey,
                { model: targetModelId, system: OPTIMIZE_SYSTEM, maxTokens: 6144, timeoutMs: 45_000, signal: controller.signal },
            )) {
                if (controller.signal.aborted) return;
                accumulator += chunk;
            }

            if (controller.signal.aborted) return;
            const validated = safeJsonValidate(accumulator, BudgetOptimizationSchema);
            if (validated) {
                const seenIds = new Set<string>();
                const proposals: BudgetOptimizeProposal[] = [];
                for (const rawProp of validated.proposals) {
                    const matched = findBudgetItemByAiCategory(rawProp.category, budgetItems);
                    if (!matched) continue;
                    const itemId = matched.id ?? matched.name;
                    if (seenIds.has(itemId)) continue;
                    const currentMonthly = Math.round(monthlyTargetOfItem(matched));
                    const proposedMonthly = Math.max(0, Math.round(rawProp.proposedMonthlyTarget));
                    if (Math.abs(proposedMonthly - currentMonthly) < 5) continue;
                    seenIds.add(itemId);
                    const rawPace = spendingPaceByName[matched.name];
                    proposals.push({
                        id: itemId,
                        category: matched.name,
                        nature: matched.nature,
                        currentMonthlyTarget: currentMonthly,
                        proposedMonthlyTarget: proposedMonthly,
                        spendingPace: typeof rawPace === 'number' && Number.isFinite(rawPace) ? Math.round(rawPace) : null,
                        currentSpent: Math.round(currentSpentByName[matched.name] ?? 0),
                        reason: rawProp.reason,
                    });
                }
                setSelectedIds(new Set(proposals.map((p) => p.id)));
                setResult({ forme: 'validee', summary: validated.summary, proposals });
            } else {
                setResult({ forme: 'brute', texte: accumulator });
            }
        } catch (err) {
            if (controller.signal.aborted) return;
            logError({ source: 'ai', severity: 'error', message: 'Optimisation budget IA : échec du streaming', error: err });
            if (causeErreurIa(err) === 'cle-refusee') {
                setShowKeySetup(true);
            }
            setErreur(messageErreurIa(err));
        } finally {
            if (!controller.signal.aborted) {
                setIsStreaming(false);
            }
        }
    };

    const toggleProposal = (id: string) => {
        setSelectedIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const selectedProposals = useMemo(() => {
        if (result?.forme !== 'validee') return [];
        return result.proposals.filter((p) => selectedIds.has(p.id));
    }, [result, selectedIds]);

    const selectedMonthlyDelta = useMemo(
        () => selectedProposals.reduce((sum, p) => sum + (p.proposedMonthlyTarget - p.currentMonthlyTarget), 0),
        [selectedProposals],
    );

    const handleApply = () => {
        if (selectedProposals.length === 0) return;
        const updates = selectedProposals.map((p) => ({
            id: p.id,
            monthlyTarget: p.proposedMonthlyTarget,
        }));
        onApplyProposals(updates);
        onClose();
    };

    return (
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            title="Optimiser mon budget prévu avec l'IA"
            subtitle={`Modèle : ${modelName}`}
            icon={<span className="text-repere inline-flex"><Icon name="sparkles" size={20} /></span>}
            size="lg"
            initialFocusRef={instructionInputRef}
        >
            {isPrivacyMode ? (
                <div className="space-y-4">
                    <div className="rounded-xl border border-alerte-texte/30 bg-alerte-fond px-4 py-3 text-body text-alerte-texte">
                        {MESSAGE_DIAGNOSTIC_MODE_DISCRET}
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="touch-target min-h-11 w-full py-2.5 px-4 rounded-xl bg-surface-douce hover:bg-bordure text-ink-100 font-semibold transition-colors focus-ring"
                    >
                        Fermer
                    </button>
                </div>
            ) : (
                <div className="space-y-4">
                    <div className="space-y-2">
                        <p className="text-meta font-semibold text-ink-200">Priorité d&apos;optimisation</p>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2" role="radiogroup" aria-label="Objectif d'optimisation du budget">
                            {BUDGET_OPTIMIZE_GOALS.map((g) => {
                                const selected = goal === g.id;
                                return (
                                    <button
                                        key={g.id}
                                        type="button"
                                        role="radio"
                                        aria-checked={selected}
                                        onClick={() => setGoal(g.id)}
                                        className={`touch-target min-h-11 rounded-xl border px-3 py-2.5 text-left transition-colors focus-ring ${
                                            selected
                                                ? 'border-bordure-champ bg-repere-doux text-ink-50'
                                                : 'border-bordure bg-surface-douce/70 text-ink-300 hover:bg-surface-douce hover:text-ink-100'
                                        }`}
                                    >
                                        <div className="text-body font-semibold">{g.label}</div>
                                        <div className="text-tiny text-ink-400 mt-0.5 leading-snug">{g.description}</div>
                                    </button>
                                );
                            })}
                        </div>
                    </div>

                    <label className="flex flex-col gap-1.5">
                        <span className="text-meta font-medium text-ink-300">Précision optionnelle pour l&apos;IA</span>
                        <input
                            ref={instructionInputRef}
                            type="text"
                            value={instruction}
                            onChange={(e) => setInstruction(e.target.value)}
                            placeholder="Ex : réduire les sorties de 150 $/mois pour mon projet maison"
                            className="touch-target min-h-11 w-full px-3 py-2 text-body text-ink-50 placeholder:text-ink-400"
                        />
                    </label>

                    {showKeySetup && (
                        <form onSubmit={handleSaveKey} className="rounded-xl border border-bordure-champ bg-surface-douce px-3.5 py-3 space-y-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-meta font-semibold text-ink-50">Clé API Google Gemini requise</span>
                                <a
                                    href="https://aistudio.google.com/apikey"
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="touch-target min-h-11 inline-flex items-center text-tiny text-repere hover:underline focus-ring rounded-sm"
                                >
                                    Créer une clé gratuite
                                </a>
                            </div>
                            <div className="flex flex-col sm:flex-row gap-2">
                                <input
                                    type="password"
                                    value={saisieCle}
                                    onChange={(e) => setSaisieCle(e.target.value)}
                                    placeholder="Colle ta clé Google Gemini (AIza…)"
                                    aria-label="Clé API Google Gemini"
                                    className="touch-target min-h-11 flex-1 px-3 py-2 text-body text-ink-50 placeholder:text-ink-400"
                                />
                                <button
                                    type="submit"
                                    disabled={!cleanGeminiApiKey(saisieCle) || savingKey}
                                    className="touch-target min-h-11 px-4 py-2 rounded-xl bg-accent hover:bg-accent-fonce text-sur-accent text-meta font-semibold disabled:opacity-50 focus-ring cursor-pointer shrink-0"
                                >
                                    {savingKey ? 'Enregistrement…' : 'Enregistrer'}
                                </button>
                            </div>
                        </form>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-bordure bg-fond/70 px-3.5 py-2.5 text-meta">
                        <span className="text-ink-300">
                            Budget prévu actuel : <PrivateAmount className="font-mono font-semibold text-ink-50">{formatCAD(totalCurrentPlanned)}</PrivateAmount>/mois
                        </span>
                        <button
                            type="button"
                            onClick={handleLaunch}
                            disabled={isStreaming}
                            className="touch-target min-h-11 inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-accent hover:bg-accent-fonce text-sur-accent font-semibold gf-btn-spring disabled:opacity-50 focus-ring cursor-pointer"
                        >
                            <Icon name="sparkles" size={16} aria-hidden="true" />
                            {isStreaming ? 'Analyse en cours…' : (result ? 'Relancer l’optimisation IA' : "Lancer l'optimisation IA")}
                        </button>
                    </div>

                    {isStreaming && (
                        <div className="bg-surface-douce border border-bordure rounded-xl px-3.5 py-3 flex items-center gap-3">
                            <div className="w-4 h-4 border-2 border-repere border-t-transparent rounded-full animate-spin shrink-0" aria-hidden="true" />
                            <p className="text-meta text-ink-200">{modelName} analyse ton budget et tes dépenses…</p>
                        </div>
                    )}

                    {erreur && (
                        <div className="rounded-xl border border-erreur-texte/30 bg-erreur-fond px-4 py-3 text-body text-erreur-texte">
                            {erreur}
                        </div>
                    )}

                    {result?.forme === 'validee' && (
                        <div className="space-y-3">
                            <div className="rounded-xl border border-bordure-champ bg-surface-douce px-3.5 py-3 text-body text-ink-100 leading-relaxed">
                                {result.summary}
                            </div>

                            {result.proposals.length === 0 ? (
                                <p className="text-meta text-ink-300 px-1">
                                    Ton budget prévu actuel est déjà cohérent avec cet objectif : aucune modification majeure suggérée.
                                </p>
                            ) : (
                                <>
                                    <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                                        {result.proposals.map((prop) => {
                                            const checked = selectedIds.has(prop.id);
                                            const delta = prop.proposedMonthlyTarget - prop.currentMonthlyTarget;
                                            const deltaClass = delta < 0 ? 'text-succes-texte' : 'text-alerte-texte';
                                            return (
                                                <label
                                                    key={prop.id}
                                                    className={`touch-target min-h-11 flex items-start gap-3 rounded-xl border p-3 cursor-pointer transition-colors ${
                                                        checked
                                                            ? 'border-bordure-champ bg-surface-douce'
                                                            : 'border-bordure bg-fond/60 opacity-70 hover:opacity-100'
                                                    }`}
                                                >
                                                    <input
                                                        type="checkbox"
                                                        checked={checked}
                                                        onChange={() => toggleProposal(prop.id)}
                                                        className="mt-1 rounded-sm shrink-0"
                                                        aria-label={`Appliquer l'ajustement pour ${prop.category}`}
                                                    />
                                                    <div className="flex-1 min-w-0 space-y-1">
                                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                                            <span className="text-body font-semibold text-ink-50">{prop.category}</span>
                                                            <span className="font-mono text-meta tabular-nums flex items-center gap-1.5">
                                                                <PrivateAmount className="text-ink-400">{formatCAD(prop.currentMonthlyTarget)}</PrivateAmount>
                                                                <span className="text-ink-400" aria-hidden="true">→</span>
                                                                <PrivateAmount className="font-bold text-ink-50">{formatCAD(prop.proposedMonthlyTarget)}</PrivateAmount>
                                                                <PrivateAmount className={`text-tiny font-semibold ${deltaClass}`}>
                                                                    {`(${formatSigned(delta, { withCurrency: true })})`}
                                                                </PrivateAmount>
                                                            </span>
                                                        </div>
                                                        <p className="text-tiny text-ink-300 leading-snug">{prop.reason}</p>
                                                        {prop.spendingPace !== null && (
                                                            <p className="text-tiny text-ink-400 font-mono">
                                                                Rythme dépenses : <PrivateAmount>{formatCAD(prop.spendingPace)}</PrivateAmount>/mois
                                                            </p>
                                                        )}
                                                    </div>
                                                </label>
                                            );
                                        })}
                                    </div>

                                    <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-bordure">
                                        <span className="text-meta text-ink-300">
                                            Impact sélectionné :{' '}
                                            <PrivateAmount className={`font-mono font-bold ${selectedMonthlyDelta <= 0 ? 'text-succes-texte' : 'text-alerte-texte'}`}>
                                                {formatSigned(selectedMonthlyDelta, { withCurrency: true })}
                                            </PrivateAmount>
                                            /mois
                                        </span>
                                        <button
                                            type="button"
                                            onClick={handleApply}
                                            disabled={selectedProposals.length === 0}
                                            className="touch-target min-h-11 px-4 py-2 rounded-xl bg-accent hover:bg-accent-fonce text-sur-accent font-semibold gf-btn-spring disabled:opacity-50 focus-ring cursor-pointer"
                                        >
                                            Appliquer ({selectedProposals.length})
                                        </button>
                                    </div>
                                </>
                            )}
                        </div>
                    )}

                    {result?.forme === 'brute' && (
                        <div className="bg-surface-douce border border-dashed border-bordure-champ rounded-xl p-4 space-y-2">
                            <p className="text-tiny text-ink-400 italic">
                                Réponse texte de l&apos;IA (non appliquée automatiquement) :
                            </p>
                            <p className="text-body text-ink-200 leading-relaxed whitespace-pre-wrap">{result.texte}</p>
                        </div>
                    )}
                </div>
            )}
        </Modal>
    );
};
