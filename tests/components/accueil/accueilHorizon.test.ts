import { describe, expect, it } from 'vitest';
import type { ProjectionChartPoint } from '../../../services/projection/types';
import {
    calculerBornesHorizonAccueil,
    calculerVariationFenetreAccueil,
    trancherFenetreQuotidienneExacte,
} from '../../../components/accueil/accueilHelpers';

function ptsQuotidiens(indices: number[]): ProjectionChartPoint[] {
    return indices.map((monthIndex) => ({ monthIndex }) as unknown as ProjectionChartPoint);
}

describe('accueilHelpers — bornes et variation des horizons Accueil', () => {
    it('borne 1M et 3M strictement au passé réel jusqu’à aujourd’hui dès qu’un historique existe', () => {
        const res1M = calculerBornesHorizonAccueil({
            horizon: '1M',
            pastStartIndex: -24,
            lastMonthIndex: 120,
            xAuj: 0.4,
            startYear: 2026,
            startMonth: 11,
        });
        expect(res1M).toEqual({
            bornes: [-0.6, 0.4],
            estPasseSeul: true,
            borneHauteExacte: true,
        });

        const res3M = calculerBornesHorizonAccueil({
            horizon: '3M',
            pastStartIndex: -24,
            lastMonthIndex: 120,
            xAuj: 0.4,
            startYear: 2026,
            startMonth: 11,
        });
        expect(res3M.bornes[0]).toBeCloseTo(-2.6, 6);
        expect(res3M.bornes[1]).toBeCloseTo(0.4, 6);
        expect(res3M.estPasseSeul).toBe(true);
        expect(res3M.borneHauteExacte).toBe(true);
    });

    it('bascule 1M et 3M sur les 1 ou 3 prochains mois projetés seulement s’il n’y a aucun passé réel', () => {
        const res3M = calculerBornesHorizonAccueil({
            horizon: '3M',
            pastStartIndex: 0.4,
            lastMonthIndex: 120,
            xAuj: 0.4,
            startYear: 2026,
            startMonth: 11,
        });
        expect(res3M.bornes[0]).toBeCloseTo(0.4, 6);
        expect(res3M.bornes[1]).toBeCloseTo(3.4, 6);
        expect(res3M.estPasseSeul).toBe(false);
        expect(res3M.borneHauteExacte).toBe(true);
    });

    it('calcule correctement les fenêtres longues (1A, 5A, 10A, 2025, MAX)', () => {
        const r1A = calculerBornesHorizonAccueil({
            horizon: '1A',
            pastStartIndex: -24,
            lastMonthIndex: 120,
            xAuj: 0.5,
            startYear: 2026,
            startMonth: 11,
        });
        expect(r1A).toEqual({ bornes: [-11.5, 12.5], estPasseSeul: false, borneHauteExacte: true });

        const r2025 = calculerBornesHorizonAccueil({
            horizon: '2025',
            pastStartIndex: -36,
            lastMonthIndex: 120,
            xAuj: 0.5,
            startYear: 2026,
            startMonth: 11,
        });
        expect(r2025).toEqual({ bornes: [-23, 36.5], estPasseSeul: false, borneHauteExacte: true });

        const rMax = calculerBornesHorizonAccueil({
            horizon: 'MAX',
            pastStartIndex: -24,
            lastMonthIndex: 360,
            xAuj: 0.5,
            startYear: 2026,
            startMonth: 11,
        });
        expect(rMax).toEqual({ bornes: [-24, 360], estPasseSeul: false, borneHauteExacte: false });
    });

    it('coupe les points quotidiens sans fuite future sur 1M/3M mais garde le dernier mois sur MAX', () => {
        const indices: number[] = [];
        for (let m = -40; m <= 29; m++) {
            indices.push(Number((m / 10).toFixed(1)));
        }
        const daily = ptsQuotidiens(indices);

        const [fromExact, toExact] = trancherFenetreQuotidienneExacte(daily, -2.6, 0.4, true);
        const trancheExacte = daily.slice(fromExact, toExact);
        expect(trancheExacte[0]!.monthIndex).toBeCloseTo(-2.6, 5);
        expect(trancheExacte[trancheExacte.length - 1]!.monthIndex).toBeCloseTo(0.4, 5);
        expect(trancheExacte.some((p) => p.monthIndex > 0.4001)).toBe(false);

        const [fromMax, toMax] = trancherFenetreQuotidienneExacte(daily, -4, 2, false);
        const trancheMax = daily.slice(fromMax, toMax);
        expect(trancheMax[trancheMax.length - 1]!.monthIndex).toBeCloseTo(2.9, 5);

        expect(trancherFenetreQuotidienneExacte([], -1, 0, true)).toEqual([0, 0]);
        expect(trancherFenetreQuotidienneExacte(daily, Number.NaN, 0, true)).toEqual([0, 0]);
    });

    it('unifie le badge du haut et le résumé du bas sur 3M réel (Liquidités)', () => {
        const variation = calculerVariationFenetreAccueil({
            horizon: '3M',
            estPasseSeul: true,
            xAuj: 0.4,
            valeurAncre: 22_323,
            points: [
                { monthIndex: -2.6, valeur: 30_000 },
                { monthIndex: -1.2, valeur: 20_000 },
                { monthIndex: 0.4, valeur: 22_323 },
            ],
        });

        expect(variation).not.toBeNull();
        expect(variation!.min).toBe(20_000);
        expect(variation!.max).toBe(30_000);
        expect(variation!.debut).toBe(30_000);
        expect(variation!.fin).toBe(22_323);
        expect(variation!.diff).toBe(-7_677);
        expect(variation!.pct).toBeCloseTo((-7_677 / 30_000) * 100, 6);
        expect(variation!.estProjete).toBe(false);
        expect(variation!.libelleBadge).toBe('3M');
        expect(variation!.libelleResume).toBe('sur 3M');
    });

    it('mentionne explicitement « projeté » sur les horizons projetés (3M sans passé, 1A, MAX, 2025→)', () => {
        const res3MProj = calculerVariationFenetreAccueil({
            horizon: '3M',
            estPasseSeul: false,
            xAuj: 0.4,
            valeurAncre: 22_323,
            points: [
                { monthIndex: 0.4, valeur: 22_323 },
                { monthIndex: 3.4, valeur: 25_323 },
            ],
        });
        expect(res3MProj?.diff).toBe(3_000);
        expect(res3MProj?.estProjete).toBe(true);
        expect(res3MProj?.libelleBadge).toBe('3M projeté');
        expect(res3MProj?.libelleResume).toBe('projeté sur 3M');

        const res1A = calculerVariationFenetreAccueil({
            horizon: '1A',
            estPasseSeul: false,
            xAuj: 0.4,
            valeurAncre: 100_000,
            points: [
                { monthIndex: -11.6, valeur: 92_000 },
                { monthIndex: 0.4, valeur: 100_000 },
                { monthIndex: 12.4, valeur: 112_000 },
            ],
        });
        expect(res1A?.min).toBe(92_000);
        expect(res1A?.max).toBe(112_000);
        expect(res1A?.debut).toBe(100_000);
        expect(res1A?.fin).toBe(112_000);
        expect(res1A?.diff).toBe(12_000);
        expect(res1A?.libelleBadge).toBe('1A projeté');
        expect(res1A?.libelleResume).toBe('projeté sur 1A');

        const resMax = calculerVariationFenetreAccueil({
            horizon: 'MAX',
            estPasseSeul: false,
            xAuj: 0.4,
            valeurAncre: 100_000,
            points: [
                { monthIndex: -12, valeur: 80_000 },
                { monthIndex: 120, valeur: 500_000 },
            ],
        });
        expect(resMax?.libelleBadge).toBe('MAX projeté');
        expect(resMax?.libelleResume).toBe('projeté (MAX)');

        const res2025 = calculerVariationFenetreAccueil({
            horizon: '2025',
            estPasseSeul: false,
            xAuj: 0.4,
            valeurAncre: 100_000,
            points: [
                { monthIndex: -22, valeur: 75_000 },
                { monthIndex: 36, valeur: 150_000 },
            ],
        });
        expect(res2025?.diff).toBe(75_000);
        expect(res2025?.libelleBadge).toBe('2025→ projeté');
        expect(res2025?.libelleResume).toBe('projeté depuis 2025');

        expect(
            calculerVariationFenetreAccueil({
                horizon: '3M',
                estPasseSeul: true,
                xAuj: 0.4,
                valeurAncre: 22_323,
                points: [{ monthIndex: 0.4, valeur: 22_323 }],
            }),
        ).toBeNull();
    });
});
