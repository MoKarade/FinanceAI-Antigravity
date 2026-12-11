import { initializeApp, getApps, getApp } from 'firebase/app';
import { initializeAppCheck, ReCaptchaV3Provider } from 'firebase/app-check';
import { getAuth, GoogleAuthProvider, browserLocalPersistence, setPersistence } from 'firebase/auth';
import {
    getFirestore,
    doc,
    getDocFromServer,
    type Firestore,
} from 'firebase/firestore';

export interface FirebaseClientConfig {
    projectId: string;
    appId: string;
    apiKey: string;
    authDomain: string;
    firestoreDatabaseId: string;
    storageBucket: string;
    messagingSenderId: string;
    measurementId: string;
    oAuthClientId: string;
    recaptchaSiteKey: string;
}

const isTestEnv = typeof import.meta !== 'undefined' && import.meta.env?.MODE === 'test';
const envProjectId = (import.meta.env.VITE_FIREBASE_PROJECT_ID ?? '').trim();
const resolvedProjectId = envProjectId || (isTestEnv ? 'financeai-test' : 'ecosystem-hubperso');
const firestoreDatabaseId = (import.meta.env.VITE_FIRESTORE_DB_ID ?? '').trim() || 'financeai';
const recaptchaSiteKey = (import.meta.env.VITE_RECAPTCHA_SITE_KEY ?? '').trim();

export const firebaseConfig: FirebaseClientConfig = {
    projectId: resolvedProjectId,
    appId: (import.meta.env.VITE_FIREBASE_APP_ID ?? '').trim() || (isTestEnv ? '1:000000000000:web:test000000000000' : ''),
    apiKey: (import.meta.env.VITE_FIREBASE_API_KEY ?? '').trim() || (isTestEnv ? 'test-firebase-api-key' : ''),
    authDomain: (import.meta.env.VITE_FIREBASE_AUTH_DOMAIN ?? '').trim() || `${resolvedProjectId}.firebaseapp.com`,
    firestoreDatabaseId,
    storageBucket: (import.meta.env.VITE_FIREBASE_STORAGE_BUCKET ?? '').trim() || `${resolvedProjectId}.firebasestorage.app`,
    messagingSenderId: (import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID ?? '').trim(),
    measurementId: (import.meta.env.VITE_FIREBASE_MEASUREMENT_ID ?? '').trim(),
    oAuthClientId: (import.meta.env.VITE_FIREBASE_OAUTH_CLIENT_ID ?? '').trim(),
    recaptchaSiteKey,
};

export const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

if (recaptchaSiteKey && typeof window !== 'undefined' && !isTestEnv) {
    try {
        initializeAppCheck(app, {
            provider: new ReCaptchaV3Provider(recaptchaSiteKey),
            isTokenAutoRefreshEnabled: true,
        });
    } catch {
        // App Check optionnel si clé reCAPTCHA absente ou environnement restreint
    }
}

export const db: Firestore = getFirestore(app, import.meta.env.VITE_FIRESTORE_DB_ID || 'financeai');
export const auth = getAuth(app);
if (typeof setPersistence === 'function' && browserLocalPersistence) {
    void setPersistence(auth, browserLocalPersistence).catch(() => {
        // Ignoré en environnement de test ou hors navigateur
    });
}
export const googleProvider = new GoogleAuthProvider();
googleProvider.addScope('https://www.googleapis.com/auth/userinfo.email');

export enum OperationType {
    CREATE = 'create',
    UPDATE = 'update',
    DELETE = 'delete',
    LIST = 'list',
    GET = 'get',
    WRITE = 'write',
}

export interface FirestoreErrorInfo {
    error: string;
    operationType: OperationType;
    path: string | null;
    authInfo: {
        userId?: string | null;
        email?: string | null;
        emailVerified?: boolean | null;
        isAnonymous?: boolean | null;
        tenantId?: string | null;
        providerInfo?: {
            providerId?: string | null;
            email?: string | null;
        }[];
    };
}

/**
 * Formate et relance toute erreur de permission ou d'accès Firestore avec le contexte complet
 * d'authentification (`FirestoreErrorInfo`), conformément au contrat de sécurité Firebase.
 */
export function handleFirestoreError(
    error: unknown,
    operationType: OperationType,
    path: string | null,
): never {
    const errInfo: FirestoreErrorInfo = {
        error: error instanceof Error ? error.message : String(error),
        authInfo: {
            userId: auth.currentUser?.uid,
            email: auth.currentUser?.email ? '[masqué]' : undefined,
            emailVerified: auth.currentUser?.emailVerified,
            isAnonymous: auth.currentUser?.isAnonymous,
            tenantId: auth.currentUser?.tenantId,
            providerInfo:
                auth.currentUser?.providerData?.map((provider) => ({
                    providerId: provider.providerId,
                    email: provider.email ? '[masqué]' : null,
                })) || [],
        },
        operationType,
        path,
    };
    console.error('Firestore Error: ', JSON.stringify(errInfo));
    throw new Error(JSON.stringify(errInfo));
}

let connectionTested = false;

/**
 * Vérifie la connectivité initiale avec le serveur Cloud Firestore et la configuration
 * Firebase au démarrage, en journalisant le succès ou l'erreur en console.
 */
export async function testFirestoreConnection(force = false): Promise<boolean> {
    if (connectionTested && !force) return true;
    connectionTested = true;

    if (!firebaseConfig.projectId || !firebaseConfig.firestoreDatabaseId) {
        console.error(
            '[FirestoreDiagnostic] Configuration Firebase incomplète. Please check your Firebase configuration.',
        );
        return false;
    }

    try {
        await getDocFromServer(doc(db, 'test', 'connection'));
        // eslint-disable-next-line no-console
        console.info(
            `[FirestoreDiagnostic] Connexion Cloud Firestore établie avec succès (${firebaseConfig.projectId} / ${firebaseConfig.firestoreDatabaseId}).`,
        );
        return true;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = (error as { code?: string })?.code ?? '';
        if (
            code === 'permission-denied' ||
            message.includes('permission-denied') ||
            message.includes('Missing or insufficient permissions')
        ) {
            // eslint-disable-next-line no-console
            console.info(
                `[FirestoreDiagnostic] Connexion Cloud Firestore vérifiée (${firebaseConfig.projectId} / ${firebaseConfig.firestoreDatabaseId} · règles de sécurité actives).`,
            );
            return true;
        }
        if (message.includes('the client is offline')) {
            console.error(
                `[FirestoreDiagnostic] Échec de connexion Cloud Firestore (${firebaseConfig.projectId}) : client hors-ligne. Please check your Firebase configuration.`,
            );
        } else {
            console.error(
                `[FirestoreDiagnostic] Échec de connexion Cloud Firestore (${firebaseConfig.projectId}) : ${message}`,
            );
        }
        return false;
    }
}
