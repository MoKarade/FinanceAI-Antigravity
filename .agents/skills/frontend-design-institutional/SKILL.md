---
name: frontend-design-institutional
description: Design system institutionnel de Valoria harmonisé avec les variables sémantiques et les 16 gardes visuelles/a11y de FinanceAI (zéro hex dans components/, cibles >= 44 px, formatCAD, <PrivateAmount>).
---

# Institutional Design System & FinanceAI Guards

1. **Variables CSS sémantiques obligatoires (`tests/guards/socleVisuel.test.ts`)** :
   - Dans tous les `.tsx` sous `components/`, utiliser UNIQUEMENT les tokens sémantiques de FinanceAI : `bg-fond`, `bg-surface`, `bg-surface-douce`, `border-bordure`, `border-bordure-champ`, `text-texte`, `text-texte-doux`, `bg-accent`, `text-sur-accent`, `bg-succes-fond`, `text-succes-texte`, `bg-alerte-fond`, `text-alerte-texte`, `bg-erreur-fond`, `text-erreur-texte`, `text-repere`.
   - Interdiction absolue des classes `slate-*`, `gray-*`, `zinc-*`, `neutral-*`, `emerald-*`, `red-*`, `blue-*`, `amber-*`, `white`, `black` et des `#hex` dans `components/`.
   - Ne jamais modifier `index.html` (chemin protégé).
2. **Cibles tactiles, Focus & Sémantique ARIA** :
   - Chaque bouton, lien, onglet et contrôle interactif porte `min-h-11` (ou `touch-target`, `>= 44 px`) et un libellé accessible (`aria-label` sur icônes seules).
   - Aucune action cachée uniquement au survol (`opacity-0 group-hover:opacity-100`).
   - Toujours coupler `outline-none` avec `focus-visible:ring-2 focus-visible:ring-accent`.
   - Utiliser `components/ui/Modal.tsx` (`role="dialog" aria-modal="true"`) pour les modales et `components/ui/SubTabs.tsx` pour les onglets internes.
   - Discipline typographique : `font-mono tabular-nums` sur tous les montants `$ CAD`, `%` et ratios ; pas de pilules décoratives superflues ; navigation sur `onClick` (jamais `onMouseDown`).
3. **Mode Discret & Formatage** :
   - Tous les montants `$` et `%` du portefeuille passent par `formatCAD` / `formatPercent` (`utils/format.ts`) et `<PrivateAmount>` (jamais `title={...}` interpolé sur `<PrivateAmount>`).
   - Zéro émoji décoratif dans l'UI.
