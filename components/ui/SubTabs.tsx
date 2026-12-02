// components/ui/SubTabs.tsx
// [A11Y-SUBTABS-TABPANEL] Le patron de sous-onglets du dépôt, en UN seul endroit.
//
// ⚠️ POURQUOI CE COMPOSANT EXISTE. Trois écrans (`Profile`, `Retirement`, `budget/BudgetWorkspace`)
// avaient recopié le même balisage : un `role="tablist"` et des boutons `role="tab"`. Le motif ARIA
// était INCOMPLET dans les trois — ni `role="tabpanel"`, ni `aria-controls`, ni `aria-labelledby`.
// Un lecteur d'écran annonçait donc « onglet » sans pouvoir relier l'onglet à son contenu.
//
// Corriger trois copies aurait garanti qu'elles divergent : la 4e surface à sous-onglets aurait
// recopié celle qu'elle avait sous les yeux, correcte ou non. Le correctif durable est de retirer
// la copie, pas de la réparer trois fois.
//
// ⚠️ CE QUE LE MOTIF EXIGE, et que le balisage précédent ne donnait pas :
//   • chaque `tab` porte un `id` et un `aria-controls` qui pointe vers son panneau ;
//   • chaque panneau porte `role="tabpanel"`, son `id`, et un `aria-labelledby` qui repointe vers
//     l'onglet — c'est ce lien RÉCIPROQUE qui permet à un lecteur d'écran de dire « panneau X, de
//     l'onglet X », et d'y naviguer directement ;
//   • le panneau est focalisable (`tabIndex={0}`) : sans ça, la touche qui mène « du bandeau
//     d'onglets au contenu » n'a nulle part où atterrir.
//
// ⚠️ [A11Y-TABLIST-NO-PANEL] LE CLAVIER FAIT PARTIE DU MOTIF, et il manquait aux quatre bandeaux.
// Le motif ARIA « tabs » ne dit pas seulement comment étiqueter : il dit que le bandeau se parcourt
// aux FLÈCHES, pas à la touche de tabulation. Concrètement, `tabIndex` roving — un seul onglet dans
// l'ordre de tabulation, celui qui est actif — plus Gauche/Droite (avec bouclage), Début et Fin.
// Sans ça, atteindre le 4e onglet coûte quatre tabulations et traverse tout le bandeau ; avec, la
// tabulation sort du bandeau vers le CONTENU, ce qui est le geste utile.
//
// ⚠️ Le clavier vit ICI, exporté, parce qu'un cinquième bandeau le recopierait sinon — c'est
// exactement l'histoire de ce fichier, né de trois copies divergentes. `FutureProjection` garde son
// bandeau à lui (libellés en emoji, autre habillage) mais consomme la MÊME logique de touches.
//
// ⚠️ Seul le panneau ACTIF est rendu (les écrans montaient déjà leur contenu conditionnellement, et
// certains panneaux sont lourds). C'est conforme au motif ARIA : les panneaux inactifs peuvent être
// absents du DOM plutôt que masqués.
import React from 'react';
import type { IconName } from './Icon';

export interface SubTabDef<Id extends string> {
    id: Id;
    label: string;
    icon: IconName;
    /** [S5-REFONTE-REGLAGES] Pastille à droite du libellé (ex. « 93 % », « à faire »). */
    badge?: React.ReactNode;
}

interface SubTabsProps<Id extends string> {
    /** Préfixe des `id` DOM — doit être unique par écran, sinon deux écrans montés en même temps
     *  produiraient des `id` en double et `aria-controls` deviendrait ambigu. */
    idPrefix: string;
    /** Nom du groupe d'onglets, annoncé par les lecteurs d'écran (ex. « Sections Profil »). */
    label: string;
    tabs: ReadonlyArray<SubTabDef<Id>>;
    active: Id;
    onSelect: (id: Id) => void;
    /** [S5-REFONTE-REGLAGES] Colonne verticale (menu de gauche des Réglages) : flèches haut/bas. */
    orientation?: 'horizontal' | 'vertical';
}

export const tabId = (idPrefix: string, id: string): string => `${idPrefix}-tab-${id}`;
export const panelId = (idPrefix: string, id: string): string => `${idPrefix}-panel-${id}`;

/**
 * Le clavier du motif ARIA « tabs » : Gauche/Droite avec bouclage, Début, Fin.
 *
 * ⚠️ Rendre un `onKeyDown` à poser sur le CONTENEUR, pas sur chaque onglet : posé sur l'onglet, il
 * ne se déclenche que si cet onglet a le focus — ce qui est vrai ici, mais devient faux dès qu'un
 * bandeau contient autre chose qu'des onglets. Le conteneur est le porteur du motif.
 *
 * ⚠️ L'activation est AUTOMATIQUE (la flèche sélectionne, elle ne fait pas que déplacer le focus) :
 * c'est le comportement par défaut du motif, et le seul cohérent avec des panneaux dont un seul est
 * monté — un focus sans sélection laisserait l'utilisateur devant le panneau d'un autre onglet.
 */
function clavierTablist<Id extends string>(
    idPrefix: string,
    ids: ReadonlyArray<Id>,
    actif: Id,
    onSelect: (id: Id) => void,
    orientation: 'horizontal' | 'vertical' = 'horizontal',
): (e: React.KeyboardEvent) => void {
    const [suivante, precedente] = orientation === 'vertical' ? ['ArrowDown', 'ArrowUp'] : ['ArrowRight', 'ArrowLeft'];
    return (e) => {
        const courant = ids.indexOf(actif);
        if (courant < 0 || ids.length === 0) return;
        let cible: number;
        if (e.key === suivante) cible = (courant + 1) % ids.length;
        else if (e.key === precedente) cible = (courant - 1 + ids.length) % ids.length;
        else if (e.key === 'Home') cible = 0;
        else if (e.key === 'End') cible = ids.length - 1;
        else return;
        e.preventDefault();
        const suivant = ids[cible];
        onSelect(suivant);
        // Le focus SUIT la sélection : sans ça, la flèche suivante repartirait de l'ancien onglet.
        // Différé d'une frame — l'onglet cible n'a pas encore été re-rendu au moment de la touche.
        requestAnimationFrame(() => document.getElementById(tabId(idPrefix, suivant))?.focus());
    };
}

export function SubTabs<Id extends string>({ idPrefix, label, tabs, active, onSelect, orientation = 'horizontal' }: SubTabsProps<Id>) {
    const vertical = orientation === 'vertical';
    const tablistRef = React.useRef<HTMLDivElement>(null);
    const [indicator, setIndicator] = React.useState<{ left: number; top: number; width: number; height: number }>({
        left: 0,
        top: 0,
        width: 0,
        height: 0,
    });

    const mesurerOngletActif = React.useCallback(() => {
        if (vertical) {
            setIndicator({ left: 0, top: 0, width: 0, height: 0 });
            return;
        }
        const barre = tablistRef.current;
        const btn = typeof document !== 'undefined' ? document.getElementById(tabId(idPrefix, active)) : null;
        if (!barre || !btn || btn.offsetWidth <= 0 || btn.offsetHeight <= 0) {
            setIndicator((prev) => (prev.width === 0 ? prev : { left: 0, top: 0, width: 0, height: 0 }));
            return;
        }
        const left = btn.offsetLeft;
        const top = btn.offsetTop;
        const width = btn.offsetWidth;
        const height = btn.offsetHeight;
        setIndicator((prev) => (
            prev.left === left && prev.top === top && prev.width === width && prev.height === height
                ? prev
                : { left, top, width, height }
        ));
    }, [active, idPrefix, vertical]);

    React.useLayoutEffect(() => {
        mesurerOngletActif();
        const barre = tablistRef.current;
        if (vertical || !barre || typeof ResizeObserver === 'undefined') return;
        const obs = new ResizeObserver(() => mesurerOngletActif());
        obs.observe(barre);
        window.addEventListener('resize', mesurerOngletActif);
        return () => {
            obs.disconnect();
            window.removeEventListener('resize', mesurerOngletActif);
        };
    }, [mesurerOngletActif, tabs, vertical]);

    const glissiereActive = !vertical && indicator.width > 0;

    return (
        <div
            ref={tablistRef}
            className={
                vertical
                    ? 'flex flex-col gap-0.5 w-full'
                    : `gf-subtab-bar relative flex gap-1 w-fit max-w-full overflow-x-auto ${glissiereActive ? 'gf-subtab-bar-sliding' : ''}`
            }
            role="tablist"
            aria-label={label}
            aria-orientation={orientation}
            onKeyDown={clavierTablist(idPrefix, tabs.map((t) => t.id), active, onSelect, orientation)}
        >
            {glissiereActive && (
                <span
                    aria-hidden="true"
                    className="gf-subtab-indicator"
                    style={{
                        width: `${indicator.width}px`,
                        height: `${indicator.height}px`,
                        transform: `translate3d(${indicator.left}px, ${indicator.top}px, 0)`,
                    }}
                />
            )}
            {tabs.map((s) => (
                <button
                    key={s.id}
                    type="button"
                    role="tab"
                    id={tabId(idPrefix, s.id)}
                    aria-controls={panelId(idPrefix, s.id)}
                    aria-selected={active === s.id}
                    // `tabIndex` roving : un SEUL onglet dans l'ordre de tabulation. La tabulation
                    // sort alors du bandeau vers le contenu, et les flèches parcourent les onglets.
                    tabIndex={active === s.id ? 0 : -1}
                    onClick={() => onSelect(s.id)}
                    // [A11Y-SUBTABS-TOUCH-TARGET] `touch-target` (44×44, index.css) : sans lui, `py-1.5`
                    // + une interligne de 16 px donnent 28 px de haut — sous le plancher WCAG 2.5.5.
                    // Le correctif vit ICI parce que les trois écrans à sous-onglets passent par ce
                    // composant : une seule ligne, trois surfaces.
                    className={`touch-target inline-flex items-center gap-1.5 px-3.5 py-1.5 text-body whitespace-nowrap active:scale-[0.98] transition-[background-color,color,border-color,transform] duration-150 focus-ring ${
                        vertical ? 'h-10 w-full justify-between rounded-[10px]' : 'gf-subtab-pill shrink-0 justify-center rounded-lg'
                    } ${active === s.id
                        ? (vertical ? 'gf-nav-item-active bg-primary/10 text-ink-50 font-semibold' : 'gf-subtab-pill-active bg-surfaceHighlight text-ink-50 font-semibold')
                        : 'text-ink-300 hover:text-ink-50 hover:bg-white/5'}`}
                >
                    {/* [S5-REFONTE-R2] onglets texte seul (maquettes) */}{s.label}
                    {s.badge != null && <span className="font-mono text-meta text-ink-400">{s.badge}</span>}
                </button>
            ))}
        </div>
    );
}

interface TabPanelProps {
    idPrefix: string;
    /** Identifiant de l'onglet auquel ce panneau appartient. */
    tab: string;
    /** Rendu seulement si vrai — le panneau inactif est ABSENT du DOM, pas masqué. */
    when: boolean;
    className?: string;
    children: React.ReactNode;
}

export const TabPanel: React.FC<TabPanelProps> = ({ idPrefix, tab, when, className, children }) => {
    if (!when) return null;
    return (
        <div
            role="tabpanel"
            id={panelId(idPrefix, tab)}
            aria-labelledby={tabId(idPrefix, tab)}
            tabIndex={0}
            className={className ? `${className} animate-tab-in stagger-in` : 'space-y-6 focus-ring rounded-card animate-tab-in stagger-in'}
        >
            {children}
        </div>
    );
};
