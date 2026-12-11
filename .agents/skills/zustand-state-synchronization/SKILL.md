---
name: zustand-state-synchronization
description: Connexion réactive bidirectionnelle au store persisté Zustand v7 de FinanceAI (assets, fxRates, transactions, budgetItems, initialBalances, fintableBrokerBalances, projection, valoriaWatchlist, valoriaRiskProfile) sans re-rendus inutiles ni écrasement des données réelles.
---

# Zustand State Synchronization (FinanceAI v4.0 <-> Valoria)

1. **Frontière stricte `services/` ↔ `store/`** :
   - Vérifiée automatiquement par `tests/services/storeCouplingBoundary.test.ts` et `.dependency-cruiser.cjs`.
   - Aucun fichier sous `services/valoria/` ne doit importer `store/useFinanceStore` ni aucun fichier de `store/`.
   - Tous les hooks réactifs lisant le store vivent dans `hooks/` (ex. `hooks/useValoriaBridge.ts`).
2. **Mémoïsation pour 10 000+ transactions** :
   - Utiliser `useShallow` (`zustand/react/shallow`) ou des sélecteurs atomiques par tranche (`s => s.assets`, `s => s.fxRates`, `s => s.transactions`, `s => s.budgetItems`, `s => s.initialBalances`, `s => s.fintableBrokerBalances`, `s => s.projection`, `s => s.isPrivacyMode`).
   - Dériver les cashflows mensuels dans `useMemo` sans jamais cloner, trier en place ni tronquer `state.transactions`.
3. **Isolation des simulations (ADR-V3)** :
   - `simLots` et `simCashCad` s'initialisent en lecture seule depuis `state.assets` + `state.fxRates` + `state.initialBalances.LIQUIDITE`.
   - Aucune action de trade/recommandation dans Valoria ne doit modifier `state.assets`, `state.transactions`, `state.brokerLedger`, `state.fintableBrokerBalances` ni `state.initialBalances`.
   - Règle `no-fake-data` : si `state.assets` est vide, exposer `realAssetsEmpty: true` et un tableau de lots vide (`[]`), jamais `DEMO_PORTFOLIO_LOTS` au démarrage (chargement explicite sur clic utilisateur uniquement).
4. **Champs persistés additifs (sans bump v7)** :
   - `valoriaWatchlist?: string[]` et `valoriaRiskProfile?: 'prudent' | 'equilibre' | 'dynamique' | 'offensif'`.
   - Chaque clé textuelle/littérale persistée doit figurer dans `CHAMPS_TEXTE` (`services/verifierTypesRestaures.ts`) et dans `services/assistant/tranches.ts` (`TRANCHES_EXCLUES` avec justification > 5 caractères pour passer `tests/assistant/couvertureStore.test.ts`).
