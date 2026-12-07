// components/settings/sections/IntegrationsSection.tsx
// G22-N4 — extrait de Settings.tsx : clés API & services externes (Google Gemini,
// Finnhub). Comportement identique ; props apiKeys/setApiKeys threadées.

import React, { useState } from 'react';
import { Card } from '../../ui/Card';
import { CollapsibleSection } from '../../ui/CollapsibleSection';
import { PrivateAmount } from '../../ui/PrivateAmount';
import { PrivateNumberInput } from '../../ui/PrivateNumberInput';
import { DEFAULT_FX_RATES } from '../../../constants';
import { MODEL_IDS, modelLabelFromId } from '../../../services/aiChat/models';
import { calculerEtatBudgetIaMensuel } from '../../../services/aiChat/coutIa';
import { testerCleApiGemini, type TestCleGeminiResult } from '../../../services/geminiClientAdapter';
import { useFinanceStore } from '../../../store/useFinanceStore';
import { formatCAD } from '../../../utils/format';
import type { AppState } from '../../../types';

interface IntegrationsSectionProps {
  apiKeys: AppState['apiKeys'];
  setApiKeys: (keys: AppState['apiKeys']) => void;
}

export const IntegrationsSection: React.FC<IntegrationsSectionProps> = ({ apiKeys, setApiKeys }) => {
  const [afficherCle, setAfficherCle] = useState(false);
  const [testEnCours, setTestEnCours] = useState(false);
  const [resultatTest, setResultatTest] = useState<TestCleGeminiResult | null>(null);
  const [draftCap, setDraftCap] = useState<string | null>(null);

  const isPrivacyMode = useFinanceStore((s) => s.isPrivacyMode);
  const aiChatCostUsdByDay = useFinanceStore((s) => s.aiChatCostUsdByDay);
  const aiMonthlyBudgetCapCad = useFinanceStore((s) => s.aiMonthlyBudgetCapCad);
  const usdRate = useFinanceStore((s) => s.fxRates?.USD ?? DEFAULT_FX_RATES.USD);
  const setAppState = useFinanceStore((s) => s.setAppState);
  const etatBudgetIa = calculerEtatBudgetIaMensuel(aiChatCostUsdByDay, aiMonthlyBudgetCapCad, usdRate);

  const cleIa = (apiKeys?.gemini || '').replace(/^["'\s]+|["'\s]+$/g, '');
  const formatValide = cleIa.startsWith('AIza') && cleIa.length >= 20;

  const commitCap = (rawVal: number) => {
    if (!Number.isFinite(rawVal) || rawVal < 0) return;
    setAppState({ aiMonthlyBudgetCapCad: Math.round(rawVal * 100) / 100 });
  };

  const lancerTestCle = async () => {
    if (!cleIa || testEnCours) return;
    setTestEnCours(true);
    setResultatTest(null);
    try {
      const res = await testerCleApiGemini(cleIa);
      setResultatTest(res);
    } finally {
      setTestEnCours(false);
    }
  };

  return (
    <div className="space-y-6">
    <Card title="Clé API Google Gemini">
      <div className="space-y-4">
        <div data-focus-section="apiKeys-gemini">
          <label htmlFor="apikey-gemini" className="block text-body text-ink-300 mb-1">Clé API Google Gemini (IA — Gemini 4 Neon, Hydrogen & Carbon)</label>
          <div className="flex flex-wrap items-center gap-2">
            <input
              id="apikey-gemini"
              type={afficherCle ? 'text' : 'password'}
              value={cleIa}
              onChange={(e) => {
                setResultatTest(null);
                setApiKeys({ ...apiKeys, gemini: e.target.value.replace(/^["'\s]+|["'\s]+$/g, '') });
              }}
              className="touch-target flex-1 min-w-[220px] bg-dark border border-border rounded-sm px-3 py-2 text-white focus:border-primary outline-hidden font-mono"
              placeholder="AIzaSy..."
              aria-describedby="apikey-gemini-format"
            />
            <button
              type="button"
              onClick={() => setAfficherCle((v) => !v)}
              aria-pressed={afficherCle}
              className="touch-target px-3 py-2 rounded-sm bg-surface-douce border border-bordure text-xs font-medium text-ink-200 hover:text-ink-50 focus-ring shrink-0"
            >
              {afficherCle ? 'Masquer' : 'Afficher'}
            </button>
            <button
              type="button"
              onClick={() => { void lancerTestCle(); }}
              disabled={!cleIa || testEnCours}
              className="touch-target px-3.5 py-2 rounded-sm bg-surface-douce border border-bordure-champ text-xs font-semibold text-ink-50 hover:bg-bordure disabled:opacity-50 focus-ring shrink-0"
            >
              {testEnCours ? 'Test en cours…' : 'Tester la clé'}
            </button>
          </div>
          {resultatTest && (
            <div
              role="status"
              aria-live="polite"
              className={`text-meta mt-1.5 font-medium ${resultatTest.ok ? 'text-succes-texte' : 'text-erreur-texte'}`}
            >
              {resultatTest.ok
                ? `Clé active — connectée à ${modelLabelFromId(resultatTest.model ?? MODEL_IDS.sonnet)}.`
                : `Échec du test (${resultatTest.cause ?? 'erreur'}) : ${resultatTest.message ?? 'requête refusée par Google.'}`}
            </div>
          )}
          {cleIa && (
            <div id="apikey-gemini-format" className="text-meta mt-1" role="status" aria-live="polite">
              {formatValide
                ? <span className="text-green-400">Format valide (Gemini 4 Neon, Hydrogen & Carbon prêts)</span>
                : <span className="text-yellow-400">Format inattendu (devrait commencer par <code className="bg-white/10 px-1 rounded-sm">AIza</code>)</span>
              }
            </div>
          )}
          <p className="text-meta text-ink-400 mt-1">
            Pour Google Gemini 4 Neon, Gemini 4 Hydrogen et Gemini 4 Carbon — conseiller patrimonial connecté, catégorisation, fiscalité et vision PDF/image. Obtiens ta clé sur{' '}
            <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer" className="text-repere underline">aistudio.google.com/apikey</a>
          </p>
        </div>
        <CollapsibleSection
          title="Cours boursiers avancés (Finnhub — optionnel)"
          subtitle="Facultatif : Yahoo Finance fonctionne déjà sans clé"
          headingLevel={3}
          defaultOpen={Boolean(apiKeys?.finnhub)}
        >
          <div className="space-y-3 pt-1">
            <div>
              <label htmlFor="apikey-finnhub" className="block text-body text-ink-300 mb-1">Finnhub API Key (Données boursières)</label>
              <input
                id="apikey-finnhub"
                type="password"
                value={apiKeys?.finnhub || ''}
                onChange={(e) => setApiKeys({ ...apiKeys, finnhub: e.target.value })}
                className="w-full bg-dark border border-border rounded-sm px-3 py-2 text-white focus:border-primary outline-hidden"
                placeholder="d12abc..."
                aria-describedby="apikey-finnhub-format"
              />
              {apiKeys?.finnhub && (
                <div id="apikey-finnhub-format" className="text-meta mt-1" role="status" aria-live="polite">
                  {/^[a-z0-9]{15,}$/i.test(apiKeys.finnhub)
                    ? <span className="text-green-400">Format valide</span>
                    : <span className="text-yellow-400">Format inattendu (alphanumeric ≥ 15 chars)</span>
                  }
                </div>
              )}
              <p className="text-meta text-ink-400 mt-1">
                Ajoute des cotes en direct complémentaires via{' '}
                <a href="https://finnhub.io/register" target="_blank" rel="noopener noreferrer" className="text-repere underline">finnhub.io</a>{' '}
                (gratuit, 60 req/min). Optionnel : sans clé, les cotes publiques fonctionnent déjà.
              </p>
            </div>
            <div className="p-3 bg-info-bg rounded-sm border border-info-border">
              <div className="text-meta text-repere font-bold mb-1">ℹ️ Source de données active</div>
              <p className="text-tiny text-ink-300">
                {apiKeys?.finnhub
                  ? <>Finnhub configuré → cotes et profils d'actifs en direct activés.</>
                  : <>Mode standard actif → Yahoo Finance suffit pour suivre tes titres.</>
                }
              </p>
            </div>
          </div>
        </CollapsibleSection>
      </div>
    </Card>

    <div data-focus-section="apiKeys-budget-ia">
      <Card title="Budget IA mensuel">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-body text-ink-200">
              Dépensé ce mois-ci :{' '}
              <span className="font-mono font-semibold text-ink-50">
                <PrivateAmount>{formatCAD(etatBudgetIa.spentCad, { decimals: 2 })}</PrivateAmount>
                {' / '}
                <PrivateAmount>{formatCAD(etatBudgetIa.capCad, { decimals: 2 })}</PrivateAmount>
              </span>
            </div>
            <span
              className={`inline-flex items-center px-2.5 py-1 rounded-full border text-tiny font-semibold ${
                etatBudgetIa.exceeded
                  ? 'border-erreur-texte/30 bg-erreur-fond text-erreur-texte'
                  : etatBudgetIa.pctUsed >= 80
                    ? 'border-alerte-texte/30 bg-alerte-fond text-alerte-texte'
                    : 'border-succes-texte/30 bg-succes-fond text-succes-texte'
              }`}
            >
              {etatBudgetIa.exceeded
                ? 'Plafond atteint'
                : etatBudgetIa.pctUsed >= 80
                  ? 'Presque atteint'
                  : 'Actif'}
            </span>
          </div>

          <div
            className="h-2.5 w-full rounded-full bg-surface-douce border border-bordure overflow-hidden"
            aria-hidden="true"
          >
            <div
              className={`h-full rounded-full transition-[width] ${
                etatBudgetIa.exceeded
                  ? 'bg-erreur-texte'
                  : etatBudgetIa.pctUsed >= 80
                    ? 'bg-alerte-texte'
                    : 'bg-repere'
              }`}
              style={{ width: `${isPrivacyMode ? 0 : etatBudgetIa.pctUsed}%` }}
            />
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <label htmlFor="ai-monthly-cap-cad" className="flex flex-col gap-1 min-w-[180px] flex-1">
              <span className="text-meta text-ink-300">Plafond mensuel ($ CAD)</span>
              <PrivateNumberInput
                id="ai-monthly-cap-cad"
                type="number"
                min={0}
                step={1}
                aria-label="Plafond mensuel IA ($ CAD)"
                value={draftCap !== null ? draftCap : String(etatBudgetIa.capCad)}
                onFocus={() => setDraftCap(String(etatBudgetIa.capCad))}
                onChange={(e) => {
                  const raw = e.target.value;
                  setDraftCap(raw);
                  if (raw.trim() === '') return;
                  const n = parseFloat(raw);
                  if (Number.isFinite(n) && n >= 0) commitCap(n);
                }}
                onBlur={() => {
                  if (draftCap !== null) {
                    const n = parseFloat(draftCap);
                    commitCap(Number.isFinite(n) && n >= 0 ? n : 0);
                    setDraftCap(null);
                  }
                }}
                className="touch-target min-h-11 bg-fond border border-bordure rounded-lg px-3 py-2 text-body text-ink-50 font-mono focus-ring"
              />
            </label>
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Raccourcis de plafond IA">
              {[2, 5, 10].map((preset) => {
                const actif = Math.abs(etatBudgetIa.capCad - preset) < 0.01;
                return (
                  <button
                    key={preset}
                    type="button"
                    aria-pressed={actif}
                    onClick={() => {
                      setDraftCap(null);
                      commitCap(preset);
                    }}
                    className={`touch-target min-h-11 px-3.5 rounded-lg border text-meta font-semibold focus-ring cursor-pointer ${
                      actif
                        ? 'bg-repere-fond text-repere border-bordure-lien'
                        : 'bg-surface-douce text-ink-200 border-bordure hover:text-ink-50'
                    }`}
                  >
                    {preset} $
                  </button>
                );
              })}
            </div>
          </div>

          <p className="text-meta text-ink-400">
            L&apos;app bloque automatiquement les nouveaux appels Google Gemini dès ce montant atteint (remise à zéro le 1er de chaque mois). Pour une limite stricte côté Google, tu peux aussi configurer une alerte de budget dans{' '}
            <a
              href="https://console.cloud.google.com/billing"
              target="_blank"
              rel="noopener noreferrer"
              className="touch-target min-h-11 inline-flex items-center text-repere underline focus-ring rounded-sm"
            >
              Google Cloud Billing
            </a>.
          </p>
        </div>
      </Card>
    </div>
    </div>
  );
};
