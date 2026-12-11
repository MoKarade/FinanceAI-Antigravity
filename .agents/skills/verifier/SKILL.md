---
name: verifier
description: Lancer les vérifications complètes de FinanceAI (typecheck, lint, tests, build) et résumer le verdict simplement.
---

# /verifier — Contrôle complet FinanceAI

1. Depuis la racine du dépôt, exécuter :
   `npm run typecheck && npm run lint && npm run test && npm run build`
2. Vérifier rapidement qu'aucune règle non négociable de `GEMINI.md` n'est violée (aucune donnée factice, aucun secret, aucune donnée personnelle, accents français préservés).
3. En cas d'échec, identifier la cause exacte sans contourner ni désactiver aucun test.
4. Résumer le résultat à Marc en 5 à 8 puces simples sans jargon (vert / rouge + ce qui reste à corriger s'il y a un souci).
