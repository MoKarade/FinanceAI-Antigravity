---
name: gemini-genai-server-sdk
description: Intégration hybride sécurisée de @google/genai et des routes /api/* pour Valoria dans FinanceAI (clés IndexedDB chiffrées en prod + routes serveur en local + anonymisation ACTIF_01..12 + fallbacks déterministes).
---

# Gemini GenAI SDK & Hybrid Backend Routes

1. **SDK officiel `@google/genai` uniquement** :
   - Utiliser `GoogleGenAI`, `Type`, `ThinkingLevel` (`@google/genai`) côté serveur local dans `server.ts` / `services/valoria/serverRoutes.ts` quand `process.env.GEMINI_API_KEY` est configuré.
   - **Garde critique (`tests/aiTools/anthropicCallsiteGuard.test.ts` & `tests/services/coutIaMesure.test.ts`)** : Ne jamais ajouter d'appels `messages.create` ni `tools:` ailleurs dans `services/`, et ne pas modifier `services/gemini.ts` de manière à casser `coutIaMesure.test.ts`. Réutiliser les exports publics `chat` et `safeJsonValidate` de `services/gemini.ts` dans `services/valoria/valoriaAiClient.ts` avec `apiKeys.gemini` (IndexedDB chiffré `AES-256-GCM`).
2. **Anonymisation stricte du test historique à l'aveugle (`/api/ai/time-machine-blind-test`)** :
   - Masquer tous les noms réels et tickers sous `ACTIF_01..ACTIF_12`.
   - Aucune mention de date future ni d'événement postérieur à `cutoffDate` ne doit fuiter dans le prompt envoyé au modèle.
3. **Parité Cloud Run & Repli Déterministe** :
   - Exposer les 7 routes publiques marché/actualités/bridge à la fois dans `server.ts` ET dans `cloudrun/proxy/` (`server.mjs` + `relais.mjs`) en respectant `ORIGINES_AUTORISEES`, validation des paramètres et rate-limiting.
   - Si ni la route `/api/*` locale ni `apiKeys.gemini` ne peuvent appeler Gemini, `valoriaAiClient.ts` doit retourner une synthèse quantitative déterministe propre (jamais d'erreur 500 non gérée ni d'écran blanc).
