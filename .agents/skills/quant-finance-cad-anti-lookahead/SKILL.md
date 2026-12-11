---
name: quant-finance-cad-anti-lookahead
description: Normes de finance quantitative en dollars canadiens ($ CAD) avec zéro biais de vision du futur (Zero Look-Ahead Bias), préservation de Black-Litterman, Merton Jump-Diffusion (CVaR 99 %), Monte Carlo 10k et Event-Study CAR.
---

# Quant Finance $ CAD & Anti-Lookahead

1. **Parité monétaire stricte en `$ CAD`** :
   - Convertir toutes les valeurs USD et EUR en `$ CAD` via les taux Banque du Canada actifs (`fxRates.USD`, `fxRates.EUR`, avec repli sur `DEFAULT_FX_TO_CAD` uniquement si absent/non fini).
   - Préférer les aides existantes de FinanceAI (`utils/format.ts`: `formatCAD`, `formatPercent`, `formatNumber`) et ne jamais afficher `0` pour une donnée absente/non finie (`—` ou `null`, règle `no-fake-data`).
2. **Zéro biais de vision du futur (Zero Look-Ahead Bias)** :
   - Dans `aiTimeMachineEngine.ts` (horizons `1M`, `1A`, `5A`, `10A` et synthèse 4 époques) :
     * Filtrer systématiquement les séries historiques par `pt.date <= cutoffDate`.
     * Filtrer strictement toute actualité, métrique macroéconomique et donnée d'entraînement à `date <= cutoffDate`.
     * Maintenir intact `runAiTimeMachineSelfCheck()` et vérifier que sa passe d'auto-contrôle reste à `100 %`.
3. **Pureté mathématique des moteurs (`services/valoria/*.ts`)** :
   - Zéro dépendance DOM, zéro import React/Zustand, zéro appel réseau dans les moteurs purs.
   - Conserver à l'identique Black-Litterman, Merton Jump-Diffusion (`CVaR 99 %`), Monte Carlo `10 000` trajectoires (`Box-Muller` + PRNG déterministe `Mulberry32`) et Event-Study `CAR`.
