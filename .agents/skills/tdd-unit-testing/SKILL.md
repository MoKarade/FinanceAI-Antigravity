---
name: tdd-unit-testing
description: Exécution rigoureuse des suites unitaires Vitest (8 083+ tests FinanceAI, 17 suites Valoria, runAiTimeMachineSelfCheck, pont Zustand, routes /api/* et 16 gardes de conformité).
---

# TDD & Unit Testing Protocol

1. **Aucune simplification ni suppression de test** :
   - Migrer intégralement les **17 suites `*.test.ts`** de Valoria vers `tests/valoria/` en gardant 100 % des assertions et cas limites, y compris `runAiTimeMachineSelfCheck()`.
   - Ne jamais utiliser `.skip`, `.only`, `eslint-disable`, `@ts-ignore` ni affaiblir une assertion ou un seuil dans `qualite/` ou `tests/guards/`.
2. **Couverture des contrats d'intégration** :
   - Tester `hooks/useValoriaBridge.ts` : conversion `$ CAD`, mémoïsation, état vide honnête (`realAssetsEmpty: true`), et preuve stricte que `addSimLot`/`executeSimSingleOrder`/`applySimFullAdvisoryPlan` ne modifient jamais `state.assets`.
   - Tester les routes `/api/*` (`server.ts` et `cloudrun/proxy/relais.mjs`) : statut `200 OK`, anonymisation `ACTIF_01..12` et repli déterministe sans clé.
   - Tester l'accessibilité et les gardes UI avec `vitest-axe`.
3. **Gate complet après chaque jalon** :
   - `npm run typecheck && npm run lint && npm run test && npm run build` et `node qualite/portes.mjs --statique` + `npm run check-contrast`.
