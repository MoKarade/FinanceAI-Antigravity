import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, within, screen } from '@testing-library/react';
import { Budget } from '../../components/Budget';
import { useFinanceStore } from '../../store/useFinanceStore';
import type { BudgetConfig, BudgetCategory, User, Transaction } from '../../types';
import { formatCAD } from '../../utils/format';

// Mock recharts (jsdom n'a pas SVG dimensions)
vi.mock('recharts', async () => {
    const React = await import('react');
    const Passthrough = ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children);
    return {
        ResponsiveContainer: Passthrough,
        PieChart: Passthrough,
        Pie: () => null,
        Cell: () => null,
        Tooltip: () => null,
        Legend: () => null,
        BarChart: Passthrough,
        Bar: () => null,
        XAxis: () => null,
        YAxis: () => null,
        CartesianGrid: () => null,
        ReferenceLine: () => null,
        LineChart: Passthrough,
        Line: () => null,
    };
});

const defaultConfig: BudgetConfig = {
    users: [
        { name: 'Marc', grossSalary: 7000, netSalary: 5000, color: '#10b981', age: 35, birthYear: 1991, canadaArrivalYear: 1991, hasOwnedPropertyLast4Years: false, celiContributed: 0, rrspContributed: 0 } as unknown as User,
        { name: 'Anna', grossSalary: 5500, netSalary: 4000, color: '#3b82f6', age: 33, birthYear: 1993, canadaArrivalYear: 1993, hasOwnedPropertyLast4Years: false, celiContributed: 0, rrspContributed: 0 } as unknown as User,
    ],
    splitMode: '50/50',
};

const defaultBudget: BudgetCategory[] = [
    { id: 'cat1', name: 'Loyer', target: 1500, frequency: 'Monthly', type: 'Commun', nature: 'Besoin' },
    { id: 'cat2', name: 'Restaurants', target: 200, frequency: 'Monthly', type: 'Commun', nature: 'Envie' },
    { id: 'cat3', name: 'CELI', target: 500, frequency: 'Monthly', type: 'Commun', nature: 'Epargne' },
];

/** [S5-REFONTE-BUDGET] La tuile KPI par son libellé (`data-kpi`) : réel, prévu, objectif y sont balisés. */
const tuileKpi = (c: HTMLElement, libelle: string) => c.querySelector(`[data-kpi="${libelle}"]`) as HTMLElement;
/** L'édition d'un poste est repliée (maquettes) : on la déplie en cliquant son nom. */
const deplier = (nom: string) => fireEvent.click(screen.getByRole('button', { name: nom }));
/** Sections repliées (grand livre, outils) : dépliées avant d'y lire quoi que ce soit. */
const ouvrir = (titre: RegExp) => fireEvent.click(screen.getByRole('button', { name: titre }));

/**
 * [BUDGET-TEST-FUSEAU-FUITE] Fuseau EFFECTIF du processus, lu au chargement du fichier, avant que
 * le moindre test ne touche `process.env.TZ`. Les tests qui changent de fuseau le RÉASSIGNENT à
 * cette valeur en sortie, au lieu de faire `delete process.env.TZ`. MESURÉ le 2026-09-30 sous
 * vitest : après `process.env.TZ = 'Australia/Sydney'` puis `delete process.env.TZ`, le décalage
 * reste −600 min (Sydney). Node ne relit le fuseau que sur une ASSIGNATION, pas sur une
 * suppression. Tout le reste du fichier tournait donc à l'heure de Sydney, et le bandeau des
 * dépassements échouait le dernier jour du mois dès ~10 h au Québec : il est alors déjà le 1er du
 * mois suivant à Sydney, et la transaction « du mois courant » tombait hors période.
 */
const FUSEAU_INITIAL = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
const restaurerFuseau = () => { process.env.TZ = FUSEAU_INITIAL; };

const baseProps = {
    transactions: [],
    config: defaultConfig,
    budgetItems: defaultBudget,
    setBudgetItems: () => {},
    apiKey: '',
};

describe('Budget — refonte UI (Phase C3)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('se rend sans crash avec props minimales', () => {
        const { container } = render(<Budget {...baseProps} />);
        expect(container.firstChild).toBeTruthy();
    });

    it('[REFONTE-NAV-L5] pas de second h1 : l\'en-tête de page vit dans BudgetWorkspace, Budget garde la barre de pilotage sans Outils du budget', () => {
        const { container } = render(<Budget {...baseProps} />);
        // L'ancien h1 « Pilotage Budget » est demoté (un seul h1 par destination, porté par le workspace).
        expect(container.querySelector('h1')).toBeNull();
        expect(container.textContent).not.toContain('Pilotage Budget');
        expect(screen.getByRole('radiogroup', { name: 'Période' })).toBeTruthy();
        expect(screen.queryByText(/Outils du budget/i)).toBeNull();
        expect(screen.queryByRole('button', { name: /Diagnostic/i })).toBeNull();
    });

    it('Phase D\'.5 — affiche les 4 tuiles dual prévu/réel (Revenus / Dépenses / Fin de mois / Restant)', () => {
        const { container } = render(<Budget {...baseProps} />);
        // [S5-REFONTE-BUDGET] Chaque tuile : le réel en grand, puis « Prévu ».
        for (const libelle of ['Revenus', 'Dépenses', 'Fin de mois (projection)', 'Restant']) {
            const tile = tuileKpi(container, libelle);
            expect(tile, libelle).toBeTruthy();
            expect(tile.querySelector('[data-kpi-reel]'), libelle).toBeTruthy();
            expect(tile.querySelector('[data-kpi-prevu]')?.textContent, libelle).toMatch(/^Prévu/);
        }
    });

    // [BUDGET-REEL-PREVISIONNEL-OBJECTIF] les 4 tuiles passent de Réel/Prévu à Réel/Prévu/OBJECTIF.
    // Discriminant : sans `objectif` sur DualKPIStat, aucun libellé « Objectif : » n'existe et
    // le label reste "Réel / Prévu" seul (perturbation : retirer les props `objectif` fait rougir
    // ce test — vérifié en local).
    it('[BUDGET-REEL-PREVISIONNEL-OBJECTIF] les 4 tuiles affichent une 3e valeur Objectif', () => {
        const { container } = render(<Budget {...baseProps} />);
        // [S5-REFONTE-BUDGET] « Objectif » est désormais un libellé VISIBLE à côté de « Prévu ».
        const objectifs = [...container.querySelectorAll('[data-kpi-objectif]')];
        expect(objectifs.length).toBe(4);
        for (const o of objectifs) expect(o.parentElement?.textContent).toMatch(/Obj(ectif|\.)/);
    });

    it('[BUDGET-REEL-PREVISIONNEL-OBJECTIF] Objectif Dépenses = somme des cibles de catégorie, Objectif Restant = Objectif Revenus − Objectif Dépenses', () => {
        const { container } = render(<Budget {...baseProps} />);
        const parseObjectif = (label: string): number => {
            const raw = tuileKpi(container, label).querySelector('[data-kpi-objectif]')!.textContent ?? '';
            return Number(raw.replace(/[^\d.,-]/g, '').replace(',', '.'));
        };
        const revenus = parseObjectif('Revenus');
        const depenses = parseObjectif('Dépenses');
        const restant = parseObjectif('Restant');
        // 1500 (Loyer, Besoin) + 200 (Restaurants, Envie). Le poste CELI (500, nature Épargne) est
        // EXCLU : le « réel » d'en face filtre `isTransfer`, donc une cotisation d'épargne ne peut
        // structurellement jamais y apparaître — l'inclure comparait deux assiettes différentes
        // (finding financial-integrity MESURÉ : « sous le budget » permanent de 500 $/mois).
        expect(depenses).toBeCloseTo(1700, 0);
        expect(revenus).toBeGreaterThan(0);
        expect(restant).toBeCloseTo(revenus - depenses, 0);
    });

    // [BUDGET-REEL-PREVISIONNEL-OBJECTIF] no-fake-data — findings financial-integrity MESURÉS.
    it('grossSalary absent (paie importée en NET seul) → PAS d\'objectif de revenu, jamais un « 0 $ » crédible', () => {
        // `fiscalBreakdown` dérive le net du SEUL grossSalary : sans lui, l'objectif valait 0 $ et
        // l'objectif de reste-à-vivre était NÉGATIF. Chemin réel : mcp/ingest/applyDocument.ts
        // écrit netSalary sans toucher grossSalary quand la fiche ne porte que le net.
        const netOnly = {
            ...baseProps,
            config: {
                ...defaultConfig,
                users: [
                    { ...defaultConfig.users[0], grossSalary: 0, netSalary: 5000 },
                    { ...defaultConfig.users[1], grossSalary: 0, netSalary: 0 },
                ],
            } as BudgetConfig,
        };
        const { container } = render(<Budget {...netOnly} />);
        const objectifs = [...container.querySelectorAll('[data-kpi-objectif]')];
        // Dépenses + Fin de mois gardent leur objectif (cibles saisies) ; Revenus et Restant l'OMETTENT.
        expect(tuileKpi(container, 'Revenus').querySelector('[data-kpi-objectif]')).toBeNull();
        expect(tuileKpi(container, 'Restant').querySelector('[data-kpi-objectif]')).toBeNull();
        expect(tuileKpi(container, 'Revenus').textContent).not.toMatch(/Obj/);
        expect(objectifs.length).toBeGreaterThan(0); // les tuiles de dépenses en ont toujours un
        expect(container.textContent).not.toMatch(/Objectif\s*0\s?\$/);
    });

    it('[BUDGET-REEL-PREVISIONNEL-OBJECTIF] l\'Objectif est une cible SAISIE et les outils inutiles en bas de page sont retirés', () => {
        const { container } = render(<Budget {...baseProps} />);
        const depensesObj = Number((tuileKpi(container, 'Dépenses').querySelector('[data-kpi-objectif]')!.textContent ?? '')
            .replace(/[^\d.,-]/g, '').replace(',', '.'));
        expect(depensesObj).toBeCloseTo(1700, 0);
        expect(container.querySelector('input[type="range"]')).toBeNull();
        expect(screen.queryByText(/Simulateur d'inflation/i)).toBeNull();
    });

    it('affiche la carte Épargne possible', () => {
        const { container } = render(<Budget {...baseProps} />);
        expect(screen.getByText('Épargne possible')).toBeInTheDocument();
        expect(container.textContent || '').toContain('Épargne possible');
    });

    it('[PH4E-OWNER-EDIT] mode COUPLE (user2 nommé) : section « Revenus et impôts du couple » présente', () => {
        const { container } = render(<Budget {...baseProps} />);
        expect(container.textContent || '').toContain('du couple');
    });

    it('[PH4E-OWNER-EDIT] mode SOLO (user2 SANS nom) : section « du Couple » ABSENTE (isSolo basé sur le nom, pas length)', () => {
        // Régression : `config.users` est un tuple [User,User] → length toujours 2 → isSolo était toujours faux,
        // la section couple s'affichait en solo (et un ownerId orphelin y montrait un montant inexpliqué).
        const soloConfig: BudgetConfig = { ...defaultConfig, users: [defaultConfig.users[0], { ...defaultConfig.users[1], name: '' } as User] };
        const { container } = render(<Budget {...baseProps} config={soloConfig} />);
        const text = container.textContent || '';
        expect(text).toContain('Revenus et impôts'); // la carte existe (titre solo)
        expect(text).not.toContain('du couple');     // mais pas la variante couple
    });

    it('[BUDGET-LEDGER-POSITIFS-EXCLUS-NOMMES] le grand livre et le KPI Revenus incluent tous les positifs (salaire + retours + non classés) au même total', () => {
        const now = new Date();
        const iso = (d: Date) => d.toISOString().split('T')[0];
        const curDate = iso(new Date(now.getFullYear(), now.getMonth(), 1));
        const tx = (id: string, category: string, amount: number): Transaction =>
            ({ id, date: curDate, description: category, category, amount } as unknown as Transaction);
        const transactions = [tx('s1', 'Salaire', 6000), tx('m1', 'Magasinage', 200), tx('u1', 'Uncategorized', 500)];

        const { container } = render(<Budget {...baseProps} transactions={transactions} />);
        ouvrir(/Réel par mois/);
        const norm = (s: string | null) => (s ?? '').replace(/\u00a0/g, ' ');
        const rowByHeader = (texte: string): HTMLElement => {
            const th = (Array.from(container.querySelectorAll('th')) as HTMLElement[])
                .find((el) => norm(el.textContent).trim() === texte);
            expect(th, `ligne « ${texte} » introuvable`).toBeTruthy();
            return th!.closest('tr') as HTMLElement;
        };
        // Le KPI Revenus (tuile) et le « Total revenus » du grand livre disent tous deux 6 700 $.
        const kpiReel = tuileKpi(container, 'Revenus').querySelector('[data-kpi-reel]') as HTMLElement;
        expect(norm(kpiReel.textContent)).toContain(norm(formatCAD(6700)));
        expect(norm(rowByHeader('Total revenus').textContent)).toContain(norm(formatCAD(6700)));
        expect(norm(rowByHeader('Salaire').textContent)).toContain(norm(formatCAD(6000)));
        expect(norm(rowByHeader('Magasinage').textContent)).toContain(norm(formatCAD(200)));
        expect(norm(rowByHeader('Non classées').textContent)).toContain(norm(formatCAD(500)));
    });

    it('[BUDGET-IMPOTS-HORS-COMPARAISON] la tuile « Dépenses » exclut les impôts de son réel ET le dit, montant à l’appui', () => {
        // Décision Marc 2026-09-05 (3a). Sur l'ancien code, la réel valait 1 700 (impôts inclus) et rien ne
        // le disait ; les cibles, elles, n'ont jamais eu de poste Impôts → deux assiettes comparées.
        const now = new Date();
        const iso = (d: Date) => d.toISOString().split('T')[0];
        const curDate = iso(new Date(now.getFullYear(), now.getMonth(), 1));
        const tx = (id: string, category: string, amount: number): Transaction =>
            ({ id, date: curDate, description: category, category, amount } as unknown as Transaction);
        const transactions = [tx('r1', 'Restaurants', -1000), tx('i1', 'Impôts', -700)];

        const { container } = render(<Budget {...baseProps} transactions={transactions} />);
        const tile = tuileKpi(container, 'Dépenses');
        const reel = tile.querySelector('[data-kpi-reel]') as HTMLElement;
        expect((reel.textContent ?? '').replace(/[^\d]/g, '')).toBe('1000');
        const texte = (tile.textContent ?? '').replace(/\u00a0/g, ' ');
        expect(texte).toContain('hors impôts');
        // Le montant exclu est NOMMÉ, composé par le formateur (espace insécable normalisée ci-dessus).
        expect(texte).toContain(`exclus : ${formatCAD(700).replace(/\u00a0/g, ' ')}`);
    });

    it('[BUDGET-MONTH-NAV] naviguer vers le mois précédent RECALCULE les dépenses RÉELLES (régression periodOffset)', () => {
        // Bug Marc 2026-07-16 : le memo `actualsMap` (dépenses réelles par poste) omettait `periodOffset`
        // dans ses deps → naviguer vers un autre mois NE recalculait pas les réels (« ça s'actualise pas »).
        // Discriminant : on scope la RÉEL de la tuile « Dépenses » (pas la prévu = moyenne passée). Sur
        // l'ancien code, la réel reste figée sur le mois courant (1000) après clic ; le fix la passe à 9999.
        const now = new Date();
        const iso = (d: Date) => d.toISOString().split('T')[0];
        const curDate = iso(new Date(now.getFullYear(), now.getMonth(), 1));       // mois courant
        const prevDate = iso(new Date(now.getFullYear(), now.getMonth() - 1, 15)); // mois précédent
        const tx = (id: string, date: string, amount: number): Transaction =>
            ({ id, date, description: 'Resto', category: 'Restaurants', amount } as unknown as Transaction);
        const transactions = [tx('c1', curDate, -1000), tx('p1', prevDate, -9999)];

        const { container, getByLabelText } = render(<Budget {...baseProps} transactions={transactions} />);

        // La RÉEL de la tuile « Dépenses » = premier montant (.text-kpi), la prévu = second (moy. passée).
        // On cible la tuile KPI via `.kpi-label` (« Dépenses » apparaît aussi ailleurs : en-tête du grand livre).
        const reelDigits = (): string => {
            const tile = tuileKpi(container, 'Dépenses');
            const reel = tile.querySelector('[data-kpi-reel]') as HTMLElement;
            return (reel.textContent ?? '').replace(/[^\d]/g, '');
        };

        expect(reelDigits()).toBe('1000'); // mois courant : 1000 dépensé

        fireEvent.click(getByLabelText('Période précédente')); // periodOffset → -1

        expect(reelDigits()).toBe('9999'); // mois précédent : le memo a bien recalculé (échoue sur l'ancien code)
    });

    it('[BUDGET-3-VUES] la table des postes suit la période (×12 en Année) sans la colonne redondante Moy. 12 mois', () => {
        const now = new Date();
        const iso = (d: Date) => d.toISOString().split('T')[0];
        const prevDate = iso(new Date(now.getFullYear(), now.getMonth() - 1, 15));
        const transactions = [
            { id: 'p1', date: prevDate, description: 'Resto', category: 'Restaurants', amount: -123 } as unknown as Transaction,
        ];
        const { getByText } = render(<Budget {...baseProps} transactions={transactions} />);

        expect(screen.queryByText(/Moy\. 12 mois/i)).toBeNull();
        const cad = (n: number) => formatCAD(n).replace(/[\u00a0\u202f]/g, ' ');
        const row = () => screen.getByRole('button', { name: 'Restaurants' }).closest('tr') as HTMLElement;
        expect(within(row()).getByDisplayValue('200')).toBeInTheDocument();

        // Vue Année : la cible suit la normalisation de période (×12).
        fireEvent.click(getByText('Année'));
        expect(within(row()).getByText(cad(200 * 12))).toBeInTheDocument();
    });

    it('[BUDGET-INCOME-REAL] Revenus = toutes les rentrées (salaire + remboursements + autres), avec ventilation', () => {
        const now = new Date();
        const cur = new Date(now.getFullYear(), now.getMonth(), 3).toISOString().split('T')[0];
        const tx = (id: string, amount: number, category: string): Transaction =>
            ({ id, date: cur, payee: 'X', amount, category } as unknown as Transaction);
        const transactions = [
            tx('s1', 2000, 'Salaire'),         // paie
            tx('d1', 500, 'Revenus divers'),   // autres
            tx('r1', 100, 'Remboursement'),    // remboursement → inclus dans Revenus
            tx('e1', -300, 'Restaurants'),     // dépense
        ];
        const { container } = render(<Budget {...baseProps} transactions={transactions} />);

        const tile = tuileKpi(container, 'Revenus');
        const reel = (tile.querySelector('[data-kpi-reel]') as HTMLElement).textContent?.replace(/[^\d]/g, '');
        expect(reel).toBe('2600'); // 2000 + 500 + 100
        // Ventilation Salaire / Remb. / Autres visible
        expect(tile.textContent).toMatch(/Salaire/);
        expect(tile.textContent).toMatch(/Remb\./);
        expect(tile.textContent).toMatch(/Autres/);
    });

    // [BUDGET-INCOME-WINDOW-UTC-OFFBYONE] `incomeBreakdown` comparait `new Date(t.date)` (ancré UTC
    // minuit) à `start`/`end` (ancrés en heure LOCALE) — sous un fuseau NÉGATIF, ça excluait le 1er
    // jour de la période. Invisible en CI (conteneur en UTC, où les deux ancrages coïncident) : le
    // fuseau est un PARAMÈTRE du test, pas un détail d'environnement (leçon
    // `UN-CONTENEUR-EN-UTC-NE-PEUT-PAS-DEPARTAGER-LOCAL-ET-UTC`).
    describe('[BUDGET-INCOME-WINDOW-UTC-OFFBYONE] fenêtre revenus vs fuseau horaire', () => {
        beforeEach(() => { process.env.TZ = 'America/Toronto'; });
        // [finding financial-integrity #751] `process.env.TZ = undefined` écrit la CHAÎNE
        // "undefined", pas une absence. Et `delete` ne remet PAS le fuseau (mesuré, voir
        // `FUSEAU_INITIAL`) : on réassigne le fuseau effectif lu au chargement du fichier.
        afterEach(restaurerFuseau);

        it('un revenu daté du 1er du mois compte, même sous un fuseau à décalage négatif', () => {
            const now = new Date();
            const y = now.getFullYear();
            const m = String(now.getMonth() + 1).padStart(2, '0');
            const firstOfMonth = `${y}-${m}-01`;
            const transactions: Transaction[] = [
                { id: 'i1', date: firstOfMonth, payee: 'X', amount: 500, category: 'Revenus divers' } as unknown as Transaction,
            ];
            const { container } = render(<Budget {...baseProps} transactions={transactions} />);
            const tile = tuileKpi(container, 'Revenus');
            const reel = (tile.querySelector('[data-kpi-reel]') as HTMLElement).textContent?.replace(/[^\d]/g, '');
            expect(reel).toBe('500'); // pas '0' : le 1er du mois n'est plus perdu
        });

        it('une plage PERSONNALISÉE compte les deux bornes, même sous un fuseau à décalage négatif', () => {
            // Vérifie la COHÉRENCE entre `parseLocalDateStr` (bloc CUSTOM) et `toLocalDateStr`
            // (`getDateRangeStrings`), pas un bug observable en isolation sur CUSTOM : avant ce lot,
            // `getDateRange` CUSTOM ancrait DÉJÀ en UTC (`new Date(customStart)`), comme le faisait
            // `incomeBreakdown` — les deux ancrages UTC coïncidaient, donc un `git stash` du fichier
            // ENTIER laisse ce test VERT (les deux défauts s'annulent, mesuré). La preuve qui compte
            // est la perturbation CIBLÉE : reverter SEULEMENT `parseLocalDateStr` (en gardant
            // `toLocalDateStr`) rougit ce test à 300 $ (la borne de fin perdue) — c'est CETTE
            // combinaison-là (nouveau `toLocalDateStr` + ancien ancrage UTC de CUSTOM) qui aurait pu
            // exister si les deux correctifs avaient été faits en deux lots séparés.
            // `new Date('2026-08-01')` ancre à UTC minuit ; relu en heure locale sous Toronto
            // (UTC-4), ça redevenait le 31 juillet AVANT ce correctif (`parseLocalDateStr`).
            const transactions: Transaction[] = [
                { id: 'i1', date: '2026-08-01', payee: 'X', amount: 300, category: 'Revenus divers' } as unknown as Transaction,
                { id: 'i2', date: '2026-08-31', payee: 'X', amount: 200, category: 'Revenus divers' } as unknown as Transaction,
            ];
            const { container, getByText, getByLabelText } = render(<Budget {...baseProps} transactions={transactions} />);
            fireEvent.click(getByText('Dates'));
            fireEvent.change(getByLabelText('Date de début'), { target: { value: '2026-08-01' } });
            fireEvent.change(getByLabelText('Date de fin'), { target: { value: '2026-08-31' } });
            const tile = tuileKpi(container, 'Revenus');
            const reel = (tile.querySelector('[data-kpi-reel]') as HTMLElement).textContent?.replace(/[^\d]/g, '');
            expect(reel).toBe('500'); // 300 + 200, pas '0' ou '300' (une borne perdue)
        });

        it('[finding financial-integrity #751] le multiplicateur Custom compte des jours CIVILS, pas un delta d\'heures autour d\'un changement d\'heure', () => {
            // Nov 2026 : le passage à l'heure d'hiver a lieu le 1er novembre en Amérique du Nord —
            // un delta de MILLISECONDES entre deux `Date` locales (1er → 30 novembre) inclut
            // l'heure ajoutée par le retour à l'heure normale, arrondi vers le haut par `Math.ceil`.
            // [BUDGET-TRANSACTIONS-SYNC-AUDIT] La borne « juste » a changé depuis #751 : la fenêtre
            // de sélection est INCLUSIVE des deux bornes (29 jours d'écart + 1 = 30 jours réels), donc
            // le multiplicateur correct est 30/30.44 ≈ 986 $ — qui coïncide numériquement, pour CETTE
            // plage précise, avec l'ancien delta d'heures buggué (30 jours lui aussi, par un mécanisme
            // sans rapport). Cette plage ne peut donc plus, à elle seule, discriminer une régression
            // ms-delta : c'est le test DST-libre juste après (Août) qui prouve le +1 inclusif.
            const now = new Date();
            const past = new Date(now.getFullYear(), now.getMonth() - 1, 15);
            const py = past.getFullYear();
            const pm = String(past.getMonth() + 1).padStart(2, '0');
            const transactions: Transaction[] = [
                { id: 's1', date: `${py}-${pm}-15`, payee: 'X', amount: 1000, category: 'Salaire' } as unknown as Transaction,
            ];
            const { getByText, getByLabelText, container } = render(<Budget {...baseProps} transactions={transactions} />);
            fireEvent.click(getByText('Dates'));
            fireEvent.change(getByLabelText('Date de début'), { target: { value: '2026-11-01' } });
            fireEvent.change(getByLabelText('Date de fin'), { target: { value: '2026-11-30' } });
            const tile = tuileKpi(container, 'Revenus');
            const prevuEl = tile.querySelector('[data-kpi-prevu]') as HTMLElement;
            const prevu = Number(prevuEl.textContent?.replace(/[^\d]/g, ''));
            // 1000 × 30/30.44 ≈ 986 $ (30 jours civils INCLUSIFS, DST-safe).
            expect(prevu).toBeGreaterThan(970);
            expect(prevu).toBeLessThan(1000);
        });

        // [BUDGET-TRANSACTIONS-SYNC-AUDIT] Plage SANS changement d'heure (Août) : isole le défaut
        // d'inclusivité (finding A8) de toute question de DST. La fenêtre de sélection retient les
        // DEUX bornes (`t.date >= startStr && t.date <= endStr`), donc 01→31 août = 31 jours réels
        // de transactions, pas 30 (civilDaysBetween exclusif). Discriminant : revenir à
        // `civilDaysBetween(start, end)` seul (sans le `+ 1`) rend ce test rouge à ~986 $ au lieu de
        // ~1 018 $ (mesuré, écart −3,2 % correspondant exactement au tableau de l'audit).
        it('[BUDGET-TRANSACTIONS-SYNC-AUDIT] le multiplicateur Custom compte les jours INCLUSIFS des deux bornes (01→31 août = 31 jours, pas 30)', () => {
            const now = new Date();
            const past = new Date(now.getFullYear(), now.getMonth() - 1, 15);
            const py = past.getFullYear();
            const pm = String(past.getMonth() + 1).padStart(2, '0');
            const transactions: Transaction[] = [
                { id: 's1', date: `${py}-${pm}-15`, payee: 'X', amount: 1000, category: 'Salaire' } as unknown as Transaction,
            ];
            const { getByText, getByLabelText, container } = render(<Budget {...baseProps} transactions={transactions} />);
            fireEvent.click(getByText('Dates'));
            fireEvent.change(getByLabelText('Date de début'), { target: { value: '2026-08-01' } });
            fireEvent.change(getByLabelText('Date de fin'), { target: { value: '2026-08-31' } });
            const tile = tuileKpi(container, 'Revenus');
            const prevuEl = tile.querySelector('[data-kpi-prevu]') as HTMLElement;
            const prevu = Number(prevuEl.textContent?.replace(/[^\d]/g, ''));
            // 1000 × 31/30.44 ≈ 1 018 $ (inclusif, correct) — pas 1000 × 30/30.44 ≈ 986 $ (exclusif, bug).
            expect(prevu).toBeGreaterThan(1000);
            expect(prevu).toBeLessThan(1035);
        });

        // [finding financial-integrity, MOYEN] Le plancher `Math.max(0.1, …)` protégeait contre
        // `diffDays === 0` AVANT le `+1` ci-dessus ; depuis le `+1`, `diffDays` vaut toujours ≥ 1,
        // donc le plancher n'a plus de rôle et ne fait plus qu'écraser les petites plages vers 0,1 —
        // 1, 2 ET 3 jours affichaient tous le MÊME « prévu » (jusqu'à +204 % d'erreur sur 1 jour).
        // Retiré. Discriminant : réintroduire `Math.max(0.1, ...)` fait échouer ce test (100 $ au
        // lieu de ~33 $).
        it('[BUDGET-TRANSACTIONS-SYNC-AUDIT] une plage Custom d\'UN SEUL jour n\'est plus écrasée vers le plancher 0,1', () => {
            const now = new Date();
            const past = new Date(now.getFullYear(), now.getMonth() - 1, 15);
            const py = past.getFullYear();
            const pm = String(past.getMonth() + 1).padStart(2, '0');
            const transactions: Transaction[] = [
                { id: 's1', date: `${py}-${pm}-15`, payee: 'X', amount: 1000, category: 'Salaire' } as unknown as Transaction,
            ];
            const { getByText, getByLabelText, container } = render(<Budget {...baseProps} transactions={transactions} />);
            fireEvent.click(getByText('Dates'));
            fireEvent.change(getByLabelText('Date de début'), { target: { value: '2026-08-15' } });
            fireEvent.change(getByLabelText('Date de fin'), { target: { value: '2026-08-15' } });
            const tile = tuileKpi(container, 'Revenus');
            const prevuEl = tile.querySelector('[data-kpi-prevu]') as HTMLElement;
            const prevu = Number(prevuEl.textContent?.replace(/[^\d]/g, ''));
            // 1000 × 1/30.44 ≈ 33 $ (correct, sans plancher) — pas 1000 × 0,1 = 100 $ (plancher).
            expect(prevu).toBeLessThan(50);
        });

        // [BUDGET-CUSTOM-PLAGE-INVERSEE] finding code-reviewer : une date de fin saisie AVANT la
        // date de début (faute de frappe bénigne) laissait `civilDaysBetween` rendre un nombre
        // positif (il fait `Math.abs`) pendant que le filtre par chaîne ne matchait jamais rien —
        // « réel » toujours 0 $. Les deux bornes sont maintenant permutées silencieusement.
        it('une plage Custom INVERSÉE (fin avant début) est permutée silencieusement, pas vidée à 0 $', () => {
            const transactions: Transaction[] = [
                { id: 'i1', date: '2026-08-15', payee: 'X', amount: 500, category: 'Revenus divers' } as unknown as Transaction,
            ];
            const { getByText, getByLabelText, container } = render(<Budget {...baseProps} transactions={transactions} />);
            fireEvent.click(getByText('Dates'));
            // Fin AVANT début, à l'envers.
            fireEvent.change(getByLabelText('Date de début'), { target: { value: '2026-08-31' } });
            fireEvent.change(getByLabelText('Date de fin'), { target: { value: '2026-08-01' } });
            const tile = tuileKpi(container, 'Revenus');
            const reel = (tile.querySelector('[data-kpi-reel]') as HTMLElement).textContent?.replace(/[^\d]/g, '');
            expect(reel).toBe('500'); // pas '0' : la transaction du 15 août est bien dans la plage permutée.
        });
    });

    // [finding code-reviewer #751] Les tests ci-dessus couvrent un fuseau NÉGATIF (Toronto). Le
    // même helper (`toLocalDateStr`) doit aussi tenir sous un fuseau POSITIF (Sydney), où le piège
    // s'inverse : minuit local peut reculer d'un jour en UTC au lieu d'avancer.
    describe('[BUDGET-INCOME-WINDOW-UTC-OFFBYONE] défauts Custom vs fuseau à décalage POSITIF', () => {
        afterEach(() => {
            vi.useRealTimers();
            // [BUDGET-TEST-FUSEAU-FUITE] Réassigner, jamais `delete` : ce test pose Sydney, et un
            // `delete` le laissait en place pour tout le reste du fichier.
            restaurerFuseau();
        });

        it('les valeurs par défaut de la plage Custom reflètent le jour LOCAL juste après minuit', () => {
            // `.toISOString().split('T')[0]` (l'ancien code) aurait donné « 2026-07-31 » ici : minuit
            // local + 30 min à Sydney (UTC+10, hiver austral, pas de DST à cette date) tombe encore la
            // veille en UTC (14h30 le 31 juillet).
            process.env.TZ = 'Australia/Sydney';
            vi.useFakeTimers();
            vi.setSystemTime(new Date(2026, 7, 1, 0, 30)); // 1er août 2026, 00 h 30 LOCAL
            const { getByText, getByLabelText } = render(<Budget {...baseProps} />);
            fireEvent.click(getByText('Dates'));
            expect((getByLabelText('Date de fin') as HTMLInputElement).value).toBe('2026-08-01');
        });
    });

    // [BUDGET-TRANSACTIONS-SYNC-AUDIT] Le champ nom d'un poste est un input CONTRÔLÉ qui écrit à
    // CHAQUE frappe (`onChange`) : vider entièrement le nom propagerait `category: ''` à toutes ses
    // transactions, et retaper un nom ensuite ne les récupérerait jamais (`oldItem.name` devient ''
    // → la garde de rename ne se redéclenche plus). Discriminant : retirer la garde ajoutée dans
    // `handleUpdateItem` (un `git stash` ciblé sur ce bloc) fait échouer le 1er `expect` ci-dessous
    // (`setBudgetItems` serait appelé avec `name: ''`).
    describe('[BUDGET-TRANSACTIONS-SYNC-AUDIT] vider le nom d\'un poste est refusé', () => {
        it('un nom vidé (Backspace jusqu\'à \'\') n\'écrit RIEN — ni le poste, ni ses transactions', () => {
            const setBudgetItemsMock = vi.fn();
            const transactions: Transaction[] = [
                { id: 't1', date: '2026-06-01', payee: 'X', amount: -40, category: 'Restaurants' } as unknown as Transaction,
            ];
            const { getByDisplayValue } = render(
                <Budget {...baseProps} transactions={transactions} setBudgetItems={setBudgetItemsMock} />
            );
            // [finding silent-failure-hunter, ÉLEVÉ] Le refus doit être SIGNALÉ (toast), pas
            // seulement silencieux — sinon l'utilisateur voit juste son clavier « ne pas marcher ».
            const toastSpy = vi.fn();
            window.addEventListener('app-toast', toastSpy);
            deplier('Restaurants');
            const input = getByDisplayValue('Restaurants') as HTMLInputElement;
            fireEvent.change(input, { target: { value: '' } });
            expect(setBudgetItemsMock).not.toHaveBeenCalled();
            // Input contrôlé par le prop `budgetItems` (inchangé) → reste affiché tel quel.
            expect(input.value).toBe('Restaurants');
            expect(toastSpy).toHaveBeenCalledTimes(1);
            window.removeEventListener('app-toast', toastSpy);
        });

        it('un nom fait uniquement d\'espaces est traité comme vide (même refus)', () => {
            const setBudgetItemsMock = vi.fn();
            const { getByDisplayValue } = render(
                <Budget {...baseProps} setBudgetItems={setBudgetItemsMock} />
            );
            deplier('Restaurants');
            const input = getByDisplayValue('Restaurants') as HTMLInputElement;
            fireEvent.change(input, { target: { value: '   ' } });
            expect(setBudgetItemsMock).not.toHaveBeenCalled();
        });
    });

    // [BUDGET-RENAME-ECRIT-A-CHAQUE-FRAPPE] Renommer un poste déclenchait une réécriture complète
    // du tableau de transactions (+ un toast) à CHAQUE frappe — jusqu'à 5 pour « Resto » →
    // « Restaurant ». Débouncé : aucune propagation avant une pause de frappe, une seule ensuite,
    // partant du VRAI nom encore présent dans les transactions (pas d'une valeur intermédiaire).
    describe('[BUDGET-RENAME-ECRIT-A-CHAQUE-FRAPPE] la propagation aux transactions est débouncée', () => {
        beforeEach(() => { vi.useFakeTimers(); });
        afterEach(() => {
            useFinanceStore.setState({ transactions: [] });
            vi.useRealTimers();
        });

        it('plusieurs frappes rapides ne propagent RIEN avant la pause, puis UNE seule fois vers la valeur finale', () => {
            const transactions: Transaction[] = [
                { id: 't1', date: '2026-06-01', payee: 'X', amount: -40, category: 'Restaurants' } as unknown as Transaction,
            ];
            useFinanceStore.setState({ transactions });
            const toastSpy = vi.fn();
            window.addEventListener('app-toast', toastSpy);
            const { getByDisplayValue } = render(<Budget {...baseProps} transactions={transactions} />);
            deplier('Restaurants');
            const input = getByDisplayValue('Restaurants') as HTMLInputElement;

            // 3 « frappes » successives, comme un input contrôlé les enverrait une par une.
            fireEvent.change(input, { target: { value: 'Restauran' } });
            fireEvent.change(input, { target: { value: 'Restaurant' } });
            fireEvent.change(input, { target: { value: 'Restaurants!' } });

            // Rien avant la pause : ni écriture au store, ni toast.
            expect(useFinanceStore.getState().transactions[0].category).toBe('Restaurants');
            expect(toastSpy).not.toHaveBeenCalled();

            vi.advanceTimersByTime(500);

            // Une seule propagation, du nom ORIGINAL ('Restaurants') vers la valeur FINALE tapée —
            // jamais un renommage intermédiaire ('Restauran' ou 'Restaurant').
            expect(useFinanceStore.getState().transactions[0].category).toBe('Restaurants!');
            expect(toastSpy).toHaveBeenCalledTimes(1);
            window.removeEventListener('app-toast', toastSpy);
        });

        // [finding CRITIQUE code-reviewer + silent-failure-hunter, trouvé indépendamment par les
        // deux] Supprimer un poste PENDANT qu'un renommage débouncé est en vol pour ce MÊME poste :
        // `itemToDelete.name` porte déjà la frappe partielle (budgetItems mis à jour à chaque
        // frappe), pas le nom réellement présent dans `transactions`. Chercher par la frappe
        // abandonnée manquerait la transaction réelle (catégorie fantôme jamais nettoyée) ET
        // laisserait le timer se déclencher plus tard sur un poste qui n'existe plus.
        it('supprimer un poste pendant son propre renommage en vol réassigne au VRAI nom, pas à la frappe abandonnée', () => {
            const transactions: Transaction[] = [
                { id: 't1', date: '2026-06-01', payee: 'X', amount: -40, category: 'Restaurants' } as unknown as Transaction,
            ];
            useFinanceStore.setState({ transactions });
            // `setBudgetItems` STATEFUL (pas le no-op de `baseProps`) : `budgetItems` doit VRAIMENT
            // refléter la frappe partielle au moment de la suppression, comme en production — sinon
            // `itemToDelete.name` lirait toujours le nom ORIGINAL et ce test ne discriminerait rien.
            const Wrapper = () => {
                const [items, setItems] = useState(defaultBudget);
                return <Budget {...baseProps} budgetItems={items} setBudgetItems={setItems} transactions={transactions} />;
            };
            const { getByDisplayValue, getByText } = render(<Wrapper />);
            deplier('Restaurants');
            const input = getByDisplayValue('Restaurants') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Restaurant' } }); // frappe partielle, PAS flushée
            fireEvent.click(screen.getByRole('button', { name: 'Supprimer le poste' }));
            fireEvent.click(getByText('Supprimer')); // confirme dans la modale
            // Réassignée au nom RÉELLEMENT présent dans `transactions` ('Restaurants'), pas à la
            // frappe abandonnée ('Restaurant', qui n'existe dans AUCUNE transaction).
            expect(useFinanceStore.getState().transactions[0].category).toBe('Uncategorized');
            // Le timer annulé ne doit RIEN faire de plus après coup (poste déjà supprimé).
            vi.advanceTimersByTime(1000);
            expect(useFinanceStore.getState().transactions[0].category).toBe('Uncategorized');
        });

        // [finding ÉLEVÉ code-reviewer] Le nettoyage au démontage doit FLUSHER, pas seulement
        // annuler — sinon un renommage tapé juste avant de changer d'onglet se perd en silence.
        it('démonter le composant PENDANT le debounce flushe le renommage au lieu de le perdre', () => {
            const transactions: Transaction[] = [
                { id: 't1', date: '2026-06-01', payee: 'X', amount: -40, category: 'Restaurants' } as unknown as Transaction,
            ];
            useFinanceStore.setState({ transactions });
            const { getByDisplayValue, unmount } = render(<Budget {...baseProps} transactions={transactions} />);
            deplier('Restaurants');
            const input = getByDisplayValue('Restaurants') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Restaurant' } });
            unmount(); // AVANT que le timer de 500 ms n'ait eu la chance de se déclencher
            expect(useFinanceStore.getState().transactions[0].category).toBe('Restaurant');
        });

        // [finding ÉLEVÉ silent-failure-hunter] Le timer capturait `transactions` par fermeture au
        // moment de la PLANIFICATION — une écriture concurrente (import/sync) pendant la fenêtre de
        // 500 ms aurait été ÉCRASÉE au déclenchement. `transactionsRef` lit toujours la DERNIÈRE
        // valeur, jamais un instantané figé.
        it('une écriture concurrente sur les transactions pendant le debounce n\'est pas écrasée au flush', () => {
            const transactions: Transaction[] = [
                { id: 1, date: '2026-06-01', payee: 'X', amount: -40, category: 'Restaurants' } as unknown as Transaction,
            ];
            useFinanceStore.setState({ transactions });
            const { getByDisplayValue, rerender } = render(<Budget {...baseProps} transactions={transactions} />);
            deplier('Restaurants');
            const input = getByDisplayValue('Restaurants') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Restaurant' } });

            // Écriture CONCURRENTE (ex. import Fintable en tâche de fond) : une nouvelle transaction
            // apparaît, sans rapport avec le renommage en cours.
            const concurrentTransactions: Transaction[] = [
                ...transactions,
                { id: 2, date: '2026-06-02', payee: 'Y', amount: -20, category: 'Loyer' } as unknown as Transaction,
            ];
            useFinanceStore.setState({ transactions: concurrentTransactions });
            rerender(<Budget {...baseProps} transactions={concurrentTransactions} />);

            vi.advanceTimersByTime(500);
            const final = useFinanceStore.getState().transactions;
            expect(final).toHaveLength(2); // la transaction concurrente n'a PAS disparu
            expect(final.find(t => t.id === 2)).toBeDefined();
            expect(final.find(t => t.id === 1)?.category).toBe('Restaurant'); // le renommage a eu lieu
        });
    });

    /**
     * [A11Y-PRIVACY-CHAINES-RESTANTES] La liste des dépassements était un `string[]` — « Restaurants
     * (800 $ dépassé) » — avec TROIS consommateurs aux règles opposées : le bandeau à l'écran (qui
     * doit masquer), la carte du contexte de chat et le prompt du diagnostic IA (qui ont besoin du
     * chiffre). Une chaîne unique ne peut pas servir les trois. Elle porte maintenant le poste et le
     * dépassement séparément.
     */
    describe('bandeau « Dépassements détectés » et mode discret', () => {
        // `isPrivacyMode` est un état de MODULE : sans remise à zéro il contamine les tests suivants.
        afterEach(() => { useFinanceStore.setState({ isPrivacyMode: false }); });
        const cur = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-05`;
        const depassement = [
            { id: 'd1', date: cur, payee: 'Resto', amount: -1000, category: 'Restaurants' } as unknown as Transaction,
        ];
        const bandeau = (): string => {
            const el = Array.from(document.querySelectorAll('p'))
                .find((p) => /dépassé/.test(p.textContent ?? ''));
            return (el?.textContent ?? '').replace(/[\s\u00A0\u202F]+/g, ' ').trim();
        };

        it('mode NORMAL : le poste ET le montant du dépassement sont annoncés', () => {
            render(<Budget {...baseProps} transactions={depassement} />);
            // Cible 200 $, réel 1 000 $ → 800 $ de dépassement.
            expect(bandeau()).toMatch(/Restaurants/);
            expect(bandeau()).toMatch(/800/);
        });

        it('mode DISCRET : le POSTE reste nommé, le montant disparaît', () => {
            useFinanceStore.setState({ isPrivacyMode: true });
            render(<Budget {...baseProps} transactions={depassement} />);
            // Le fait « Restaurants dépasse » est ce qui rend le bandeau utile : le masquer
            // reviendrait à afficher une alerte qui ne dit pas de quoi elle parle.
            expect(bandeau()).toMatch(/Restaurants/);
            expect(bandeau()).not.toMatch(/800/);
        });
    });

    it('ignore complètement les transferts (isTransfer et catégorie Transfert) dans les dépenses et postes', () => {
        const now = new Date();
        const curDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-05`;
        const transactions: Transaction[] = [
            { id: 't1', date: curDate, payee: 'Resto', amount: -200, category: 'Restaurants', isTransfer: false } as unknown as Transaction,
            { id: 't2', date: curDate, payee: 'Virement CELI', amount: -500, category: 'CELI', isTransfer: true } as unknown as Transaction,
            { id: 't3', date: curDate, payee: 'Virement externe', amount: -300, category: 'Transfert', isTransfer: false } as unknown as Transaction,
        ];
        const { container } = render(<Budget {...baseProps} transactions={transactions} />);
        const tile = tuileKpi(container, 'Dépenses');
        const reel = (tile.querySelector('[data-kpi-reel]') as HTMLElement).textContent?.replace(/[^\d]/g, '');
        expect(reel).toBe('200'); // uniquement Restaurants (t2 et t3 ignorés)
    });

    it('garde une vue unique épurée avec édition en ligne, optimisation IA et alignement sur les dépenses', () => {
        const setBudgetItems = vi.fn();
        const now = new Date();
        const ymOffset = (delta: number) => {
            const d = new Date(now.getFullYear(), now.getMonth() + delta, 10);
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-10`;
        };
        const txs: Transaction[] = [
            { id: 's1', date: ymOffset(-2), payee: 'IGA', amount: -600, category: 'Épicerie', isTransfer: false } as unknown as Transaction,
            { id: 's2', date: ymOffset(-1), payee: 'IGA', amount: -620, category: 'Épicerie', isTransfer: false } as unknown as Transaction,
        ];
        const items: BudgetCategory[] = [
            { id: 'ep1', name: 'Épicerie', target: 400, frequency: 'Monthly', type: 'Commun', nature: 'Besoin', autoTarget: false },
            { id: 'cel1', name: 'CELI', target: 500, frequency: 'Monthly', type: 'Commun', nature: 'Epargne', autoTarget: false },
        ];
        render(<Budget {...baseProps} transactions={txs} budgetItems={items} setBudgetItems={setBudgetItems} />);

        // Plus de sélecteur multi-vues « Mode de budget »
        expect(screen.queryByRole('radiogroup', { name: 'Mode de budget' })).toBeNull();
        expect(screen.getAllByText('Cible / mois').length).toBeGreaterThan(0);

        // Édition en ligne directe sur Épicerie
        const input = screen.getByLabelText('Budget prévu — Épicerie') as HTMLInputElement;
        fireEvent.focus(input);
        fireEvent.change(input, { target: { value: '550' } });
        fireEvent.blur(input);
        expect(setBudgetItems).toHaveBeenCalled();
        const afterEdit = setBudgetItems.mock.calls[setBudgetItems.mock.calls.length - 1][0] as BudgetCategory[];
        expect(afterEdit.find((i) => i.id === 'ep1')?.target).toBe(550);

        // Bouton Optimiser avec l'IA ouvre le modal
        fireEvent.click(screen.getByRole('button', { name: /Optimiser avec l'IA/i }));
        expect(screen.getByText(/Optimiser mon budget prévu avec l'IA/i)).toBeInTheDocument();

        // Aligner sur mes dépenses copie le rythme réel dans Épicerie sans écraser CELI
        fireEvent.click(screen.getByRole('button', { name: /Aligner sur mes dépenses/i }));
        const afterAlign = setBudgetItems.mock.calls[setBudgetItems.mock.calls.length - 1][0] as BudgetCategory[];
        expect(afterAlign.find((i) => i.id === 'ep1')?.target).toBeGreaterThan(400);
        expect(afterAlign.find((i) => i.id === 'cel1')?.target).toBe(500);
    });
});
