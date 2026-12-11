---
name: d3-financial-visualization
description: Conception et maintenance des 16 visualisations SVG/Canvas D3.js v7 (force, shape, scale, bisector, cônes P10-P90, jauges, heatmaps, graphes causaux) avec ResizeObserver, cleanup au démontage et accessibilité WCAG dans FinanceAI.
---

# D3.js v7 Financial Visualization

1. **Cycle de vie & Responsivité** :
   - Chaque composant D3 observe son conteneur via `ResizeObserver` avec garde `width > 0 && height > 0`.
   - Nettoyer systématiquement les simulations et timers au démontage (`simulation.stop()`, déconnexion `ResizeObserver`, suppression listeners).
   - Toujours borner (`clamp`) les positions `left`/`top` des tooltips dans le viewport (Desktop `1440×900` et Mobile `390×844` sans débordement horizontal).
2. **Séparation des palettes couleurs (`socleVisuel.test.ts`)** :
   - Ne JAMAIS écrire de littéraux hexadécimaux (`#...`) ni de classes Tailwind palette (`slate-*`, `emerald-*`, `blue-*`, `bg-white`...) dans `components/valoria/**/*.tsx`.
   - Centraliser les palettes SVG/Canvas D3 dans `services/valoria/valoriaPalettes.ts` (hors `components/`) ou lire les variables CSS `--fond`, `--surface`, `--texte`, `--accent`, `--succes-texte`, `--alerte-texte`, `--erreur-texte`.
3. **Accessibilité & Mode Discret** :
   - Dotation systématique d'attributs ARIA (`role="img"`, `aria-label` descriptif) sur les `<svg>` D3, et masquage des montants personnels affichés en légende/tooltip via `<PrivateAmount>` / `isPrivacyMode`.
   - Ne jamais placer `<ComposedChart>`/`<PieChart>` Recharts sans `role="img"` et `ChartDataTable` (règle `chartAlternativeTexteGuard.test.ts`).
