// cloudrun/proxy/server.mjs — Adaptateur `node:http` <-> Request/Response Web via `mcp-core/server-core.mjs`.
// Cloud Run fournit PORT. Lecture du corps bornée à 2 * 1024 * 1024 octets (HTTP 413 payload_too_large).
import { BODY_MAX_BYTES, startMcpHttpServer } from './mcp-core/server-core.mjs';
import { traiter } from './relais.mjs';

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 413 payload_too_large enforced by mcp-core/server-core.mjs

const PROXY_OPTS = {
    projectId:
        process.env.ECOSYSTEM_PROJECT_ID ??
        process.env.FINANCEAI_PROJECT_ID ??
        process.env.GOOGLE_CLOUD_PROJECT ??
        'ecosystem-hubperso',
    financeaiProjectId:
        process.env.FINANCEAI_PROJECT_ID ??
        process.env.ECOSYSTEM_PROJECT_ID ??
        process.env.GOOGLE_CLOUD_PROJECT,
    firestoreDatabaseId:
        process.env.FIRESTORE_DB_ID ??
        process.env.FINANCEAI_FIRESTORE_DB_ID ??
        'financeai',
    firestoreBase: process.env.FINANCEAI_FIRESTORE_BASE,
    ownerUid: process.env.OWNER_UID ?? process.env.FINANCEAI_OWNER_UID,
    ownerEmail: process.env.OWNER_EMAIL,
    fintableToken: process.env.FINTABLE_TOKEN,
    mcpToken: process.env.MCP_TOKEN,
    geminiApiKey: process.env.GEMINI_API_KEY,
    appId: 'financeai',
    appName: 'FinanceAI',
    tokenPrefix: 'fa',
    defaultHost: 'finance.hubperso.com',
};

startMcpHttpServer(traiter, {
    ...PROXY_OPTS,
    maxBodyBytes: Math.min(BODY_MAX_BYTES, MAX_BODY_BYTES),
    onListen: () => {
        const port = Number(process.env.PORT) || 8080;
        console.error(`[proxy] à l'écoute sur ${port}`);
    },
});
