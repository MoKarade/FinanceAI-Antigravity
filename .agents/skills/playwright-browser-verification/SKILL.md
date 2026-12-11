---
name: playwright-browser-verification
description: Vérification bout-en-bout Playwright Desktop (1440x900) et Mobile (390x844) de Valoria dans FinanceAI sans erreur console/réseau, avec preuve d'isolation de portefeuille et gestion correcte du port 3000.
---

# Playwright Browser Verification

1. **Hygiène du port `3000` (`playwright.config.ts`)** :
   - `playwright.config.ts` lance `vite preview --port 3000` avec `reuseExistingServer: !process.env.CI`.
   - Ne jamais laisser un `vite dev` actif pendant l'exécution Playwright (les requêtes ESM non bundlées ralentissent Chromium). Libérer le port `3000` avant de lancer `npx playwright test`.
2. **Helper d'amorçage offline (`e2e/helpers/setup.ts`)** :
   - Utiliser `bypassAuth` / mode test de FinanceAI pour naviguer sans blocage `FirebaseAuthGate` vers l'onglet `Valoria · Quant IA`.
3. **Scénarios obligatoires Desktop (`1440×900`) & Mobile (`390×844`)** :
   - Parcourir les 6 sous-onglets principaux (*Ce que j'ai*, *Recommandé*, *Preuve IA*, *Discuter IA*, *Marché*, *Agents & Futur* + ses 4 sous-laboratoires) et ouvrir des vues du sélecteur des 8 laboratoires complémentaires.
   - Vérifier *Preuve IA* sur `1M`, `1A`, `5A`, `10A` (`runAiTimeMachine` / `$ CAD`).
   - Exécuter un ordre simulé et retourner dans l'onglet `Placements` pour prouver que `state.assets` réels restent **strictement intacts**.
   - Vérifier le Mode Discret, l'absence de débordement horizontal (`scrollWidth <= innerWidth` à `390×844`), `0` `console.error`, `0` `pageerror`, `0` erreur HTTP `5xx`.
