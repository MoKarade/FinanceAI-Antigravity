// utils/categoryMatching.ts
// Module neutre partagé pour le rapprochement sans faux positifs des catégories Budget ↔ Transactions.
// Zéro import local : évite tout cycle d'import entre `utils/budget.ts`, `utils/budgetSync.ts`
// et `services/transactions/budgetCategoryResolver.ts`.

/** Clé de comparaison insensible à la casse et aux accents (« epicerie » ≡ « Épicerie »). */
export function stripCategoryKey(s: string): string {
    return (s ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim();
}

/** Normalise une chaîne en mots alphanumériques minuscules sans accents séparés par des espaces simples. */
export function normalizeCategoryWords(s: string): string {
    return stripCategoryKey(s).replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Ramène un mot français courant au singulier de façon prudente sans tronquer les mots courts
 * ni les mots en -ais/-ois/-us/-ss (ex. « assurances » → « assurance », « frais » → « frais »).
 */
export function stemFrenchWord(word: string): string {
    if (word.length < 4) return word;
    if (/(?:ais|ois|ss|us)$/.test(word)) return word;
    if (word.endsWith('s') || word.endsWith('x')) return word.slice(0, -1);
    return word;
}

/** Normalise une catégorie en syntagme de lemmes singuliers sans accents. */
export function stemCategoryPhrase(s: string): string {
    const norm = normalizeCategoryWords(s);
    if (!norm) return '';
    return norm
        .split(' ')
        .map(stemFrenchWord)
        .filter(Boolean)
        .join(' ');
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Vérifie si `haystack` contient le syntagme entier `needle` (bornes sur mots/espaces). */
export function containsWholeWords(haystackWords: string, needleWords: string): boolean {
    if (!haystackWords || !needleWords) return false;
    const rx = new RegExp(`(?:^| )${escapeRegExp(needleWords)}(?: |$)`);
    return rx.test(haystackWords);
}

/**
 * Groupes de synonymes maîtrisés QC/FR pour rapprocher libellés Budget et catégories Transactions
 * dans les deux sens sans faux positifs (ex. Assurance ↔ Assurances, Épicerie ↔ Alimentation).
 */
export const BUDGET_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
    epicerie: ['alimentation', 'nourriture', 'supermarche', 'depanneur', 'marche', 'aliments'],
    logement: ['habitation', 'loyer', 'hypotheque', 'hydro', 'electricite', 'maison', 'residence', 'condo'],
    transport: ['auto', 'voiture', 'essence', 'carburant', 'mobilite', 'deplacement', 'vehicule', 'transit'],
    restaurants: ['restaurant', 'resto', 'cafes', 'cafe', 'repas', 'bistro'],
    magasinage: ['achats', 'shopping', 'vetements', 'habillement', 'quincaillerie'],
    sante: ['pharmacie', 'bien etre', 'soins', 'medecin', 'gym', 'dentiste', 'medical'],
    abonnements: ['abonnement', 'telecom', 'telecoms', 'internet', 'cellulaire', 'forfaits', 'telephone', 'medias'],
    loisirs: ['loisir', 'divertissement', 'culture', 'sport', 'jeux', 'sorties'],
    voyages: ['voyage', 'vacances', 'hotel', 'avion'],
    assurances: ['assurance', 'assureur'],
    'frais bancaires': ['frais', 'banque', 'bancaire'],
    enfants: ['enfant', 'garderie', 'cpe', 'ecole'],
};

const SYNONYM_STEM_GROUPS: ReadonlyArray<ReadonlyArray<string>> = Object.entries(BUDGET_SYNONYMS).map(
    ([canon, syns]) => Array.from(new Set([canon, ...syns].map(stemCategoryPhrase).filter(Boolean))),
);

function matchesExactSynonymGroup(stemA: string, stemB: string): boolean {
    if (!stemA || !stemB) return false;
    return SYNONYM_STEM_GROUPS.some((group) => group.includes(stemA) && group.includes(stemB));
}

function matchesSynonymGroup(stemA: string, stemB: string): boolean {
    if (!stemA || !stemB) return false;
    for (const group of SYNONYM_STEM_GROUPS) {
        const aHit = group.some((g) => containsWholeWords(stemA, g));
        if (!aHit) continue;
        const bHit = group.some((g) => containsWholeWords(stemB, g));
        if (bHit) return true;
    }
    return false;
}

/**
 * Rapproche une catégorie candidate contre une liste d'éléments nommés, dans l'ordre strict :
 * 1) égalité exacte ;
 * 2) égalité sans casse ni accents ;
 * 3) égalité après lemmatisation singulier/pluriel (ex. Assurance ≡ Assurances) ;
 * 4) synonyme exact sur la catégorie complète (ex. Auto ↔ Transport avant Assurance auto) ou préfixe tête (Assurances ↔ Assurance auto) ;
 * 5) inclusion par mot/lemme entier (évite Sport ⊂ Transport) ;
 * 6) synonymes partiels bidirectionnels QC/FR (ex. Épicerie & Alimentation ↔ Alimentation).
 */
export function findBestMatchingCategoryItem<T>(
    category: string | undefined | null,
    items: readonly T[],
    getName: (item: T) => string | undefined | null,
): T | undefined {
    const rawCat = category?.trim();
    if (!rawCat || items.length === 0) return undefined;

    const nonEmpty = items
        .map((item) => ({ item, name: (getName(item) ?? '').trim() }))
        .filter((entry) => entry.name.length > 0);
    if (nonEmpty.length === 0) return undefined;

    // 1. Exact
    const exact = nonEmpty.find((e) => e.name === category);
    if (exact) return exact.item;

    // 2. Sans casse ni accents
    const catKey = stripCategoryKey(rawCat);
    const keyMatch = nonEmpty.find((e) => stripCategoryKey(e.name) === catKey);
    if (keyMatch) return keyMatch.item;

    // 3. Lemmatisation exacte (singulier/pluriel : Assurance ≡ Assurances)
    const catStem = stemCategoryPhrase(rawCat);
    if (catStem) {
        const stemMatch = nonEmpty.find((e) => stemCategoryPhrase(e.name) === catStem);
        if (stemMatch) return stemMatch.item;

        // 4a. Synonyme exact de catégorie entière (évite qu'Auto tombe dans Assurance auto avant Transport)
        const exactSynMatch = nonEmpty.find((e) => matchesExactSynonymGroup(catStem, stemCategoryPhrase(e.name)));
        if (exactSynMatch) return exactSynMatch.item;

        // 4b. Préfixe par mot tête (ex. Assurances → Assurance auto, Loyer appartement → Loyer)
        const headPrefixMatch = nonEmpty.find((e) => {
            const nameStem = stemCategoryPhrase(e.name);
            return nameStem.startsWith(`${catStem} `)
                || (nameStem.length >= 4 && catStem.startsWith(`${nameStem} `));
        });
        if (headPrefixMatch) return headPrefixMatch.item;

        // 5. Inclusion par mot/lemme entier (évite les faux positifs sous-chaîne comme Sport ⊂ Transport)
        const wholeWordMatch = nonEmpty.find((e) => {
            const nameStem = stemCategoryPhrase(e.name);
            return containsWholeWords(nameStem, catStem)
                || (nameStem.length >= 4 && containsWholeWords(catStem, nameStem));
        });
        if (wholeWordMatch) return wholeWordMatch.item;

        // 6. Synonymes partiels bidirectionnels QC/FR
        const synMatch = nonEmpty.find((e) => matchesSynonymGroup(catStem, stemCategoryPhrase(e.name)));
        if (synMatch) return synMatch.item;
    }

    return undefined;
}
