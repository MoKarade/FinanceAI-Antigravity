// services/messageErreurIa.ts
//
// [AI-BUDGETMODAL-ERROR-COLLAPSE] Ce que l'app DIT quand un appel à Google Gemini échoue.
//
// ⚠️ LE DÉFAUT : quatre écrans affichaient « Vérifie ta clé Google Gemini » quelle que soit la cause.
// Une coupure de réseau, un quota atteint, un service indisponible et une clé réellement refusée
// donnaient la même phrase — celle qui n'est vraie que dans le dernier cas. C'est un message de
// DIAGNOSTIC : il envoie l'utilisateur regarder le mauvais endroit, et une clé parfaitement valide
// se retrouve accusée. Le dépôt a déjà nommé cette classe : un correctif de diagnostic se relit
// comme un correctif de calcul, parce qu'un texte affiché est une AFFIRMATION.
//
// ⚠️ Deux des quatre écrans écrivaient `catch { }` — sans lier l'erreur. Ils ne pouvaient donc pas
// dire autre chose, quoi qu'on écrive ici : la première moitié du correctif est de CAPTURER.
//
// ⚠️ CE MODULE NE RE-CLASSIFIE RIEN. `services/gemini.ts` porte déjà `httpStatusOf` et
// `classifyCategorizeError` — mais ses trois catégories répondent à « faut-il réessayer ce
// chunk ? », pas à « que dire à quelqu'un ». `retryable` fusionne le réseau et le 429, qui ne se
// racontent pas pareil ; `fatal` ne dit rien d'utile à un humain. On dérive donc du MÊME statut
// HTTP, pas d'une seconde lecture de l'erreur, et les deux fonctions restent distinctes parce
// qu'elles répondent à deux questions distinctes.
import { httpStatusOf, VisionTronqueeError, VisionReponseInvalideError } from './gemini';
import { BudgetIaMensuelAtteintError } from './aiChat/coutIa';
import { formatCAD } from '../utils/format';

/** [AI-PRIVACY-CONSEILS-NON-GATES] (décision Marc 2026-09-05 : MASQUER — audit 2026-09-07) Le seul
 *  texte du refus des trois cartes de conseil (couple, immobilier, rééquilibrage) en mode discret :
 *  leur prompt porte des montants en clair (`promptCad`), il ne se construit même pas. */
export const MESSAGE_IA_MODE_DISCRET =
    'Mode discret actif : cette analyse enverrait tes montants à l’assistant. Désactive le mode discret pour la lancer.';

/** Ce que l'utilisateur peut faire, dérivé de ce qui a réellement échoué. */
type CauseErreurIa =
    | 'cle-absente'      // aucune clé configurée : l'appel n'a même pas été tenté
    | 'cle-refusee'      // 401 / 403 : la clé existe et le service la rejette
    | 'session-access'   // 401 de session expirée : la session de connexion a expiré, la clé n'y est pour rien
    | 'quota'            // 429 : trop de requêtes, ou crédit épuisé
    | 'plafond-mensuel'  // budget mensuel IA ($ CAD) défini par l'utilisateur atteint
    | 'reseau'           // aucun statut HTTP : coupure, DNS, timeout client
    | 'service'          // 5xx : c'est Google Gemini qui est en panne, pas nous
    | 'requete'          // autre 4xx : la requête elle-même est refusée
    | 'tronque'          // stop_reason max_tokens : le document a été LU puis COUPÉ (Vision)
    | 'reponse-invalide' // réponse reçue (200) mais inexploitable : JSON cassé, refus du classificateur
    | 'annule';          // AbortError : l'utilisateur a fermé — ce n'est PAS une erreur

/**
 * [SESSION-AUTH] Texte porté par un 401 quand la session d'authentification manque ou expire.
 * Sans cette distinction, une session expirée s'affichait « Clé Google Gemini refusée » et poussait à supprimer une clé valide.
 */
export const MARQUEUR_SESSION_ACCESS = 'session du hub';

const MESSAGES: Record<CauseErreurIa, string> = {
    'cle-absente': 'Aucune clé Google Gemini configurée. Ajoute-la dans Configuration pour utiliser l\'IA.',
    'cle-refusee': 'Clé Google Gemini refusée par le service. Vérifie-la dans Configuration.',
    'session-access': 'Ta session de connexion a expiré. Recharge la page pour te reconnecter — ta clé Google Gemini n\'est pas en cause.',
    quota: 'Quota Google Gemini atteint (trop de requêtes ou crédit épuisé). Réessaie dans quelques minutes.',
    'plafond-mensuel': 'Plafond mensuel IA atteint. Les appels Google Gemini sont mis en pause jusqu’au 1er du mois prochain (modifiable dans Réglages → IA).',
    reseau: 'Connexion au service interrompue. Vérifie ton accès Internet, puis réessaie.',
    service: 'Le service Google Gemini est momentanément indisponible. Réessaie dans quelques minutes.',
    requete: 'Le service a refusé la requête. Rien à corriger de ton côté — c\'est un défaut de l\'app.',
    tronque: 'Le document est trop long pour être lu en une seule fois : il a été coupé avant la fin. Réimporte-le en plusieurs parties (une page ou un mois à la fois).',
    'reponse-invalide': 'Le service a bien reçu le document mais sa réponse est inexploitable (format inattendu ou refus). Réessaie ; si ça persiste, c\'est un défaut de l\'app, pas de ta connexion.',
    annule: '',
};

/**
 * ⚠️ Un `AbortError` n'est pas un échec : il arrive quand l'utilisateur ferme la fenêtre pendant le
 * streaming, et l'app le provoque ELLE-MÊME (`controller.abort()` au démontage). L'afficher en
 * rouge accuserait le service d'une action volontaire.
 */
const estAnnulation = (err: unknown): boolean => {
    const nom = (err as { name?: unknown } | null)?.name;
    return nom === 'AbortError' || nom === 'AbortSignalError';
};

/** La cause, telle qu'elle intéresse quelqu'un qui lit un écran. */
export function causeErreurIa(err: unknown, opts: { cleAbsente?: boolean } = {}): CauseErreurIa {
    if (opts.cleAbsente) return 'cle-absente';
    if (err instanceof BudgetIaMensuelAtteintError) return 'plafond-mensuel';
    if (estAnnulation(err)) return 'annule';
    // [AI-STOPREASON-JETE] Une réponse TRONQUÉE n'a pas de statut HTTP d'erreur (200) : sans ce cas,
    // elle tombait dans « réseau », ou pire, dans « aucune transaction reconnue » chez l'appelant.
    if (err instanceof VisionTronqueeError) return 'tronque';
    if (err instanceof VisionReponseInvalideError) return 'reponse-invalide';
    const status = httpStatusOf(err);
    // ⚠️ `undefined` veut dire « pas de réponse HTTP du tout » — donc réseau. Le confondre avec un
    // 4xx enverrait vérifier une clé alors que rien n'a quitté la machine.
    if (status === undefined) return 'reseau';
    const msg = String((err as { message?: unknown } | null)?.message ?? '');
    if (status === 401 && msg.includes(MARQUEUR_SESSION_ACCESS)) return 'session-access';
    if (status === 401 || status === 403 || (status === 400 && /API_KEY_INVALID|API key not valid/i.test(msg))) return 'cle-refusee';
    if (status === 429) return 'quota';
    if (status === 408) return 'reseau';
    if (status >= 500 && status < 600) return 'service';
    return 'requete';
}

/**
 * Le message à afficher, ou `null` quand il n'y a rien d'honnête à dire (annulation).
 *
 * Rendre `null` plutôt qu'une chaîne vide OBLIGE l'appelant à décider quoi faire du cas « pas
 * d'erreur à montrer » — une chaîne vide se rend en silence dans un `<p>` et laisse un bloc rouge
 * vide à l'écran.
 */
export function messageErreurIa(err: unknown, opts: { cleAbsente?: boolean } = {}): string | null {
    if (!opts.cleAbsente && err instanceof BudgetIaMensuelAtteintError) {
        return `Plafond mensuel IA atteint (${formatCAD(err.spentCad, { decimals: 2 })} / ${formatCAD(err.capCad, { decimals: 2 })} ce mois-ci). Les appels Google Gemini sont mis en pause jusqu’au 1er du mois prochain (modifiable dans Réglages → IA).`;
    }
    const cause = causeErreurIa(err, opts);
    return cause === 'annule' ? null : MESSAGES[cause];
}
