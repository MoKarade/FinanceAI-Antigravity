// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { scanForSecretsAndPii } from '../../cloudrun/proxy/mcp-core/index.mjs';
import { reinitialiserLimites, traiter } from '../../cloudrun/proxy/relais.mjs';

const TEST_OWNER_EMAIL = 'proprietaire@example.com';
const TEST_OWNER_UID = 'u1';
const TEST_PROJECT_ID = 'demo-financeai';
const TEST_DB_ID = 'financeai';
const TEST_MCP_TOKEN = 'test-mcp-token-secret-48chars-minimum-value-1234';
const NOW_MS = 1_800_000_000_000;

const BASE_OPTS = {
    projectId: TEST_PROJECT_ID,
    firestoreDatabaseId: TEST_DB_ID,
    ownerUid: TEST_OWNER_UID,
    ownerEmail: TEST_OWNER_EMAIL,
    mcpToken: TEST_MCP_TOKEN,
    fintableToken: 'test-fintable-tok',
    geminiApiKey: 'test-server-gemini-secret-key',
    now: () => NOW_MS,
};

function pkcePair() {
    const verifier = 'verifier_secret_value_for_pkce_s256_validation_0123456789';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
}

function makeSignedFirebaseJwt(opts: {
    uid?: string;
    email?: string;
    projectId?: string;
    nowSec?: number;
}) {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' });
    const kid = 'test-kid-1';
    const nowSec = opts.nowSec ?? Math.floor(NOW_MS / 1000);
    const projectId = opts.projectId ?? TEST_PROJECT_ID;
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
    const payload = Buffer.from(
        JSON.stringify({
            iss: `https://securetoken.google.com/${projectId}`,
            aud: projectId,
            sub: opts.uid ?? TEST_OWNER_UID,
            user_id: opts.uid ?? TEST_OWNER_UID,
            email: opts.email ?? TEST_OWNER_EMAIL,
            email_verified: true,
            iat: nowSec - 60,
            exp: nowSec + 3600,
        }),
    ).toString('base64url');
    const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url');
    return {
        jwt: `${header}.${payload}.${signature}`,
        jwks: { keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] },
    };
}

function encodeFsValue(v: unknown): Record<string, unknown> {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
    if (typeof v === 'string') return { stringValue: v };
    if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeFsValue) } };
    if (typeof v === 'object') {
        const fields: Record<string, Record<string, unknown>> = {};
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
            if (val !== undefined) fields[k] = encodeFsValue(val);
        }
        return { mapValue: { fields } };
    }
    return { stringValue: String(v) };
}

function encodeFsDoc(name: string, data: Record<string, unknown>, updateTime = '2027-01-15T18:00:00Z') {
    const fields: Record<string, Record<string, unknown>> = {};
    for (const [k, v] of Object.entries(data)) {
        if (v !== undefined) fields[k] = encodeFsValue(v);
    }
    return { name, fields, updateTime };
}

function makeWorkspaceFetch(overrides?: {
    aiSpendDoc?: Record<string, unknown> | null;
    jwks?: Record<string, unknown>;
    geminiResponse?: Record<string, unknown>;
}) {
    const busDocs = new Map<string, { data: Record<string, unknown>; fields: Record<string, unknown>; updateTime: string }>();

    const seedBusDoc = (relPath: string, data: Record<string, unknown>) => {
        const doc = encodeFsDoc(`projects/${TEST_PROJECT_ID}/databases/ecosystem-bus/documents/${relPath}`, data);
        busDocs.set(relPath, { data, fields: doc.fields, updateTime: doc.updateTime });
    };

    seedBusDoc('snapshots/carai', {
        appId: 'carai',
        schemaVersion: '1',
        updatedAt: '2027-01-15T12:00:00Z',
        payload: {
            vehicleName: 'Toyota Corolla Cross 2025',
            monthlyTotalCad: 685,
            estimatedResaleCad: 29500,
        },
    });
    seedBusDoc('snapshots/driveai', {
        appId: 'driveai',
        schemaVersion: '1',
        updatedAt: '2027-01-15T12:05:00Z',
        payload: {
            tripsThisMonth: 14,
            fuelAndChargingMonthlyCad: 145,
        },
    });
    if (overrides?.aiSpendDoc) {
        seedBusDoc('governance/aiSpendGuard', overrides.aiSpendDoc);
    }

    const stateObj: Record<string, unknown> = {
        aiChatCostUsdTotal: 3.25,
        aiChatCostUsdByDay: { '2027-01-15': 0.5 },
        fxRates: { USD: 1.4, CAD: 1 },
        budgetItems: [{ id: 'b_epi', name: 'Épicerie', category: 'Épicerie', target: 800, frequency: 'Monthly' }],
        assets: [
            {
                id: 'ast_vfv',
                symbol: 'VFV',
                name: 'Vanguard S&P 500',
                quantity: 10,
                currency: 'CAD',
                currentPrice: 120,
                buyPrice: 100,
                accountType: 'NON-ENREG',
            },
        ],
        transactions: [
            { id: 1, date: '2027-01-15', payee: 'IGA', amount: -120, category: 'Épicerie', isVerified: true },
            { id: 2, date: '2027-01-10', payee: 'Hydro', amount: -90, category: 'Logement', isVerified: true },
        ],
        config: {
            taxpayers: [
                { id: 'tp_1', name: 'Contribuable 1', grossSalary: 110000, rrspContribution: 8000, tfsaContribution: 7000 },
            ],
            reerRoom: 25000,
            celiappRoom: 8000,
            targetMonthlySpending: 4500,
            inflationRate: 2.1,
            expectedReturnRate: 6.5,
        },
        projection: {
            currentAge: 34,
            retirementAge: 55,
            monthlyBudget: 4500,
        },
    };

    const currentWorkspaceDoc = () => ({
        updateTime: '2027-01-15T18:00:00Z',
        fields: {
            statePayload: {
                mapValue: {
                    fields: {
                        _packedFormat: { stringValue: 'json_v1' },
                        jsonChunks: { arrayValue: { values: [{ stringValue: JSON.stringify(stateObj) }] } },
                    },
                },
            },
        },
    });

    return async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = String(init?.method ?? 'GET').toUpperCase();

        if (u.includes('metadata.google.internal')) {
            return new Response(JSON.stringify({ access_token: 'adc-tok', expires_in: 600 }), { status: 200 });
        }
        if (u.includes('service_account/v1/jwk/securetoken')) {
            return new Response(JSON.stringify(overrides?.jwks ?? { keys: [] }), { status: 200 });
        }
        if (u.includes('robot/v1/metadata/x509/securetoken')) {
            return new Response('{}', { status: 404 });
        }
        if (u.includes('generativelanguage.googleapis.com')) {
            return new Response(
                JSON.stringify(
                    overrides?.geminiResponse ?? {
                        candidates: [{ content: { parts: [{ text: 'Réponse proxy serveur OK' }] } }],
                        usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 45 },
                    },
                ),
                { status: 200 },
            );
        }

        if (u.includes('/databases/ecosystem-bus/documents')) {
            const afterDocs = u.split('/databases/ecosystem-bus/documents')[1] ?? '';
            const [rawPath, rawQuery = ''] = afterDocs.split('?');
            const relPath = decodeURIComponent(rawPath.replace(/^\/+/, ''));

            if (relPath === ':runQuery' || afterDocs.startsWith(':runQuery')) {
                return new Response(JSON.stringify([]), { status: 200 });
            }
            if (method === 'GET') {
                const existing = busDocs.get(relPath);
                if (!existing) return new Response(JSON.stringify({ error: { code: 404 } }), { status: 404 });
                return new Response(
                    JSON.stringify({
                        name: `projects/${TEST_PROJECT_ID}/databases/ecosystem-bus/documents/${relPath}`,
                        fields: existing.fields,
                        updateTime: existing.updateTime,
                    }),
                    { status: 200 },
                );
            }
            if (method === 'POST') {
                const qp = new URLSearchParams(rawQuery);
                const docId = qp.get('documentId') ?? `doc_${Date.now()}`;
                const targetPath = relPath ? `${relPath}/${docId}` : docId;
                const body = JSON.parse(String(init?.body ?? '{}')) as { fields?: Record<string, unknown> };
                const newUpdate = `2027-01-15T18:00:${String(busDocs.size + 1).padStart(2, '0')}Z`;
                busDocs.set(targetPath, { data: {}, fields: body.fields ?? {}, updateTime: newUpdate });
                return new Response(
                    JSON.stringify({
                        name: `projects/${TEST_PROJECT_ID}/databases/ecosystem-bus/documents/${targetPath}`,
                        fields: body.fields ?? {},
                        updateTime: newUpdate,
                    }),
                    { status: 200 },
                );
            }
            if (method === 'PATCH') {
                const body = JSON.parse(String(init?.body ?? '{}')) as { fields?: Record<string, unknown> };
                const newUpdate = `2027-01-15T18:01:${String(busDocs.size + 1).padStart(2, '0')}Z`;
                busDocs.set(relPath, { data: {}, fields: body.fields ?? {}, updateTime: newUpdate });
                return new Response(
                    JSON.stringify({
                        name: `projects/${TEST_PROJECT_ID}/databases/ecosystem-bus/documents/${relPath}`,
                        fields: body.fields ?? {},
                        updateTime: newUpdate,
                    }),
                    { status: 200 },
                );
            }
        }

        if (u.includes(':runQuery')) {
            return new Response(
                JSON.stringify([{ document: { name: 'users/u1', fields: { uid: { stringValue: 'u1' } } } }]),
                { status: 200 },
            );
        }
        if (u.includes('/workspaces/u1')) {
            if (method === 'PATCH') {
                const body = JSON.parse(String(init?.body ?? '{}')) as {
                    fields?: { statePayload?: { mapValue?: { fields?: { jsonChunks?: { arrayValue?: { values?: Array<{ stringValue?: string }> } } } } } };
                };
                const chunks = body.fields?.statePayload?.mapValue?.fields?.jsonChunks?.arrayValue?.values ?? [];
                const raw = chunks.map((v) => v.stringValue ?? '').join('');
                if (raw) {
                    Object.assign(stateObj, JSON.parse(raw));
                }
                return new Response(JSON.stringify({ updateTime: '2027-01-16T00:00:00Z' }), { status: 200 });
            }
            return new Response(JSON.stringify(currentWorkspaceDoc()), { status: 200 });
        }
        if (u === 'https://fintable.io/api/v2/accounts') {
            return new Response(
                JSON.stringify({
                    data: [
                        { id: 'a1', name: 'Chèque', type: 'depository / checking', currency: 'CAD', balance: '500.00', enabled: true },
                        { id: 'a2', name: 'Épargne', type: 'depository / savings', currency: 'CAD', balance: '23400.00', enabled: true },
                    ],
                }),
                { status: 200 },
            );
        }
        if (u.startsWith('https://fintable.io/api/v2/transactions')) {
            return new Response(
                JSON.stringify({
                    data: [
                        { id: 'ft1', date: '2027-01-16', description: 'Metro Supermarche', amount: -45.2, currency: 'CAD', account_id: 'a1' },
                        { id: 'ft2', date: '2027-01-15', merchant_name: 'IGA', amount: -120.0, currency: 'CAD', account_id: 'a1' },
                    ],
                    next_cursor: '',
                }),
                { status: 200 },
            );
        }
        if (u.includes('bankofcanada.ca/valet/observations/BD.CDN.2YR.DQ.YLD')) {
            return new Response(
                JSON.stringify({
                    observations: [
                        {
                            d: '2027-01-15',
                            'BD.CDN.2YR.DQ.YLD': { v: '3.12' },
                            'BD.CDN.10YR.DQ.YLD': { v: '3.48' },
                        },
                    ],
                }),
                { status: 200 },
            );
        }
        if (u.includes('data.sec.gov/submissions/CIK')) {
            return new Response(
                JSON.stringify({
                    name: 'Microsoft Corp',
                    filings: {
                        recent: {
                            form: ['10-K', '8-K'],
                            filingDate: ['2026-07-30', '2026-10-25'],
                            accessionNumber: ['0000789019-26-000010', '0000789019-26-000011'],
                            primaryDocument: ['msft-10k.htm', 'msft-8k.htm'],
                        },
                    },
                }),
                { status: 200 },
            );
        }
        if (u.includes('bankofcanada.ca/valet/observations') || u.includes('query1.finance.yahoo.com')) {
            return new Response('{}', { status: 404 });
        }
        return new Response('{}', { status: 404 });
    };
}

describe('FinanceAI Streamable HTTP MCP & OAuth 2.1 (mcp-core)', () => {
    beforeEach(() => {
        reinitialiserLimites();
    });

    it('renvoie 503 sans MCP_TOKEN et 401 avec WWW-Authenticate sans autorisation', async () => {
        const r503 = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
            }),
            { ...BASE_OPTS, mcpToken: '', fetchImpl: makeWorkspaceFetch() },
        );
        expect(r503.status).toBe(503);

        const r401 = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                headers: { host: 'finance.hubperso.com' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
            }),
            { ...BASE_OPTS, fetchImpl: makeWorkspaceFetch() },
        );
        expect(r401.status).toBe(401);
        expect(r401.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource');
    });

    it('expose .well-known metadata et le flux OAuth 2.1 DCR + PKCE S256 pour Gemini et refuse claude.ai/claude.com et origines pièges', async () => {
        const opts = { ...BASE_OPTS, fetchImpl: makeWorkspaceFetch() };

        const rPrm = await traiter(
            new Request('https://finance.hubperso.com/.well-known/oauth-protected-resource/api/mcp', {
                headers: { host: 'finance.hubperso.com' },
            }),
            opts,
        );
        expect(rPrm.status).toBe(200);
        const prm = (await rPrm.json()) as { resource: string; authorization_servers: string[] };
        expect(prm.resource).toBe('https://finance.hubperso.com/api/mcp');
        expect(prm.authorization_servers).toEqual(['https://finance.hubperso.com']);

        const rBad = await traiter(
            new Request('https://finance.hubperso.com/api/mcp/oauth/register', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    redirect_uris: [
                        'https://gemini.google.com.evil.com/cb',
                        'https://evil.googleusercontent.com/cb',
                        'https://claude.ai/api/mcp/auth_callback',
                        'https://claude.com/cb',
                    ],
                }),
            }),
            opts,
        );
        expect(rBad.status).toBe(400);

        const rClaude = await traiter(
            new Request('https://finance.hubperso.com/api/mcp/oauth/register', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
                }),
            }),
            opts,
        );
        expect(rClaude.status).toBe(400);

        const rVertex = await traiter(
            new Request('https://finance.hubperso.com/api/mcp/oauth/register', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    redirect_uris: [
                        'https://vertexaisearch.cloud.google.com/oauth-redirect',
                        'https://oauth-redirect-sandbox.googleusercontent.com/r/abc',
                    ],
                }),
            }),
            opts,
        );
        expect(rVertex.status).toBe(201);

        const rReg = await traiter(
            new Request('https://finance.hubperso.com/api/mcp/oauth/register', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ redirect_uris: ['https://oauth-redirect.googleusercontent.com/cb'] }),
            }),
            opts,
        );
        expect(rReg.status).toBe(201);
        const client = (await rReg.json()) as { client_id: string; client_secret: string };
        const { verifier, challenge } = pkcePair();

        const rAuth = await traiter(
            new Request('https://finance.hubperso.com/api/mcp/oauth/authorize', {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    client_id: client.client_id,
                    redirect_uri: 'https://oauth-redirect.googleusercontent.com/cb',
                    state: 'st1',
                    code_challenge: challenge,
                    code_challenge_method: 'S256',
                    cle: TEST_MCP_TOKEN,
                }).toString(),
            }),
            opts,
        );
        expect(rAuth.status).toBe(302);
        const location = rAuth.headers.get('location') ?? '';
        const code = new URL(location).searchParams.get('code') ?? '';
        expect(code).toBeTruthy();

        const rTok = await traiter(
            new Request('https://finance.hubperso.com/api/mcp/oauth/token', {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    grant_type: 'authorization_code',
                    client_id: client.client_id,
                    client_secret: client.client_secret,
                    redirect_uri: 'https://oauth-redirect.googleusercontent.com/cb',
                    code,
                    code_verifier: verifier,
                }).toString(),
            }),
            opts,
        );
        expect(rTok.status).toBe(200);
        const tokens = (await rTok.json()) as { access_token: string };
        expect(tokens.access_token).toBeTruthy();

        const rInit = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                headers: { authorization: `Bearer ${tokens.access_token}` },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'initialize',
                    params: { protocolVersion: '2025-11-25' },
                }),
            }),
            opts,
        );
        expect(rInit.status).toBe(200);
        const initBody = (await rInit.json()) as { result: { serverInfo: { name: string } } };
        expect(initBody.result.serverInfo.name).toBe('financeai');
    });

    it('expose les 14 outils MCP, préfixe [FinanceAI] ÉCRIT. sur les outils d’écriture, et sert overview + ponts CarAI/DriveAI', async () => {
        const fetchImpl = makeWorkspaceFetch();
        const opts = { ...BASE_OPTS, fetchImpl };

        const rList = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                headers: { authorization: `Bearer ${TEST_MCP_TOKEN}` },
                body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
            }),
            opts,
        );
        expect(rList.status).toBe(200);
        const listed = ((await rList.json()) as { result: { tools: Array<{ name: string; description: string }> } }).result.tools;
        expect(listed.map((t) => t.name)).toEqual([
            'financeai_overview',
            'financeai_holdings',
            'financeai_bank_accounts',
            'financeai_transactions',
            'financeai_budget',
            'financeai_debts_and_bills',
            'financeai_plan_and_tax',
            'financeai_market_and_valoria',
            'financeai_tax_and_room',
            'financeai_simulate_trajectory',
            'financeai_manage_transaction',
            'financeai_manage_budget_or_bill',
            'financeai_manage_wealth',
            'financeai_batch_ingest',
        ]);

        const writeTools = listed.filter((t) =>
            [
                'financeai_manage_transaction',
                'financeai_manage_budget_or_bill',
                'financeai_manage_wealth',
                'financeai_batch_ingest',
            ].includes(t.name),
        );
        expect(writeTools).toHaveLength(4);
        for (const wt of writeTools) {
            expect(wt.description.startsWith('[FinanceAI] ÉCRIT.')).toBe(true);
        }

        const rOv = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                headers: { authorization: `Bearer ${TEST_MCP_TOKEN}` },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 3,
                    method: 'tools/call',
                    params: { name: 'financeai_overview', arguments: {} },
                }),
            }),
            opts,
        );
        expect(rOv.status).toBe(200);
        const ovData = JSON.parse(((await rOv.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text) as {
            liquiditesBanqueCad: number;
            bridges: { carai: { available: boolean }; driveai: { available: boolean } };
            ecosystemAlerts: { count: number };
            aiSpendGuard: { available: boolean; appId: string };
            metriques: Array<{ label: string; value: string }>;
        };
        expect(ovData.liquiditesBanqueCad).toBe(23900);
        expect(ovData.bridges.carai.available).toBe(true);
        expect(ovData.bridges.driveai.available).toBe(true);
        expect(ovData.ecosystemAlerts).toBeDefined();
        expect(ovData.aiSpendGuard.available).toBe(true);
        expect(ovData.aiSpendGuard.appId).toBe('financeai');
        expect(ovData.metriques.find((m) => m.label === 'À vérifier')?.value).toBe('0');

        const rTx = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                headers: { authorization: `Bearer ${TEST_MCP_TOKEN}` },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 4,
                    method: 'tools/call',
                    params: { name: 'financeai_transactions', arguments: { query: 'iga' } },
                }),
            }),
            opts,
        );
        const txData = JSON.parse(((await rTx.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text) as {
            totalMatched: number;
            transactions: Array<{ payee: string }>;
        };
        expect(txData.totalMatched).toBe(1);
        expect(txData.transactions[0].payee).toBe('IGA');

        const rAllTx = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                headers: { authorization: `Bearer ${TEST_MCP_TOKEN}` },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 5,
                    method: 'tools/call',
                    params: { name: 'financeai_transactions', arguments: { limit: 10 } },
                }),
            }),
            opts,
        );
        const allTxData = JSON.parse(((await rAllTx.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text) as {
            latestTransactionDate: string;
            transactions: Array<{ payee: string; accountName: string }>;
        };
        expect(allTxData.latestTransactionDate).toBe('2027-01-16');
        expect(allTxData.transactions[0].payee).toBe('Metro Supermarche');
        expect(allTxData.transactions[0].accountName).toBe('Chèque');
    });

    it('exécute les nouveaux moteurs (budget forecast, market GoC/SEC/PBR, tax_and_room, simulate_trajectory, batch_ingest 2 étapes)', async () => {
        const fetchImpl = makeWorkspaceFetch();
        const opts = { ...BASE_OPTS, fetchImpl };

        const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
            const r = await traiter(
                new Request('https://finance.hubperso.com/api/mcp', {
                    method: 'POST',
                    headers: { authorization: `Bearer ${TEST_MCP_TOKEN}` },
                    body: JSON.stringify({
                        jsonrpc: '2.0',
                        id,
                        method: 'tools/call',
                        params: { name, arguments: args },
                    }),
                }),
                opts,
            );
            expect(r.status).toBe(200);
            const payload = (await r.json()) as { result: { content: Array<{ text: string }> } };
            return JSON.parse(payload.result.content[0].text) as Record<string, unknown>;
        };

        const bud = await callTool(10, 'financeai_budget', {});
        expect(bud.budgetForecast).toBeTruthy();

        const mkt = await callTool(11, 'financeai_market_and_valoria', { tickers: ['MSFT'] });
        expect((mkt.valoria as { assetsCount: number }).assetsCount).toBeGreaterThan(10);
        const inst = mkt.secEdgarAndBocYields as {
            sourcesVerified?: string[];
            dispatches?: Array<{ id: string; sourceName: string }>;
        };
        expect(inst.sourcesVerified).toContain('Banque du Canada (Valet Obligations)');
        expect(inst.sourcesVerified).toContain('SEC EDGAR (data.sec.gov)');
        expect(inst.dispatches?.some((d) => d.id.startsWith('boc-yield-'))).toBe(true);
        expect(inst.dispatches?.some((d) => d.sourceName === 'SEC EDGAR Officiel')).toBe(true);
        expect((mkt.pbrAndAcb as { holdingsCount: number }).holdingsCount).toBe(1);

        const tax = await callTool(12, 'financeai_tax_and_room', { year: 2026 });
        expect(tax.year).toBe(2026);
        expect(tax.taxBaseYear).toBe(2026);
        expect(Array.isArray(tax.perUser)).toBe(true);
        expect(typeof tax.celiRoomRemaining).toBe('number');
        expect(typeof tax.reerRoomRemaining).toBe('number');

        const sim = await callTool(13, 'financeai_simulate_trajectory', {
            years: 10,
            scenario: 'BASE',
            realEstateScenario: {
                propertyPrice: 500000,
                downPayment: 100000,
                monthlyRent: 2200,
                annualInterestRate: 4.5,
            },
        });
        expect(sim.horizonYears).toBe(10);
        expect(typeof sim.finalNetWorthNominal).toBe('number');
        expect(sim.realEstateEvaluation).toBeTruthy();

        const csvPayload = 'Date,Description,Amount\n2027-01-18,IGA Supermarche,-64.25\n';
        const dryIngest = await callTool(14, 'financeai_batch_ingest', {
            mode: 'bank_csv',
            dryRun: true,
            csv: csvPayload,
        });
        expect(dryIngest.dryRun).toBe(true);
        expect(typeof dryIngest.confirmToken).toBe('string');

        const appliedIngest = await callTool(15, 'financeai_batch_ingest', {
            mode: 'bank_csv',
            dryRun: false,
            confirmToken: dryIngest.confirmToken,
            csv: csvPayload,
        });
        expect(appliedIngest.dryRun).toBe(false);
        expect(appliedIngest.applied).toBe(true);

        const wealthMut = await callTool(16, 'financeai_manage_wealth', {
            target: 'manual_cash',
            action: 'upsert',
            manualCash: 12500,
        });
        expect((wealthMut.result as { target: string; manualCash: number }).target).toBe('manual_cash');
        expect((wealthMut.result as { manualCash: number }).manualCash).toBe(12500);
    });

    it('survit à un quota Firestore 429 en servant les comptes et transactions Fintable en direct', async () => {
        const fetchQuota429 = async (url: string | URL | Request) => {
            const u = String(url);
            if (u.includes('metadata.google.internal')) {
                return new Response(JSON.stringify({ access_token: 'adc-tok', expires_in: 600 }), { status: 200 });
            }
            if (u.includes('firestore.googleapis.com')) {
                return new Response(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }), { status: 429 });
            }
            if (u === 'https://fintable.io/api/v2/accounts') {
                return new Response(
                    JSON.stringify({
                        data: [
                            { id: 'a1', name: 'Desjardins Chèque', type: 'depository / checking', currency: 'CAD', balance: '1234.56', enabled: true },
                        ],
                    }),
                    { status: 200 },
                );
            }
            if (u.startsWith('https://fintable.io/api/v2/transactions')) {
                return new Response(
                    JSON.stringify({
                        data: [
                            { id: 'ft99', date: '2026-11-30', description: 'Café Québec', amount: -5.75, currency: 'CAD', account_id: 'a1' },
                        ],
                    }),
                    { status: 200 },
                );
            }
            return new Response('{}', { status: 404 });
        };

        const rTx = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                headers: { authorization: `Bearer ${TEST_MCP_TOKEN}` },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 6,
                    method: 'tools/call',
                    params: { name: 'financeai_transactions', arguments: { limit: 5 } },
                }),
            }),
            { ...BASE_OPTS, fetchImpl: fetchQuota429 },
        );
        expect(rTx.status).toBe(200);
        const body = JSON.parse(((await rTx.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text) as {
            source: string;
            latestTransactionDate: string;
            transactions: Array<{ payee: string; accountName: string }>;
        };
        expect(body.source).toBe('fintable_live');
        expect(body.latestTransactionDate).toBe('2026-11-30');
        expect(body.transactions[0].payee).toBe('Café Québec');
        expect(body.transactions[0].accountName).toBe('Desjardins Chèque');
    });

    it('écrit budget/transaction avec currentDocument.updateTime sans fuiter apiKeys et supporte le sharding multi-mois', async () => {
        type PatchDocBody = {
            fields?: {
                statePayload?: {
                    mapValue?: {
                        fields?: {
                            jsonChunks?: {
                                arrayValue?: {
                                    values?: Array<{ stringValue?: string }>;
                                };
                            };
                        };
                    };
                };
            };
        };
        let lastPatchUrl = '';
        let lastPatchBody: PatchDocBody | null = null;
        const baseFetch = makeWorkspaceFetch();
        const fetchWithPatch = async (url: string | URL | Request, init?: RequestInit) => {
            const u = String(url);
            if (init?.method === 'PATCH' && u.includes('/workspaces/u1')) {
                lastPatchUrl = u;
                lastPatchBody = JSON.parse(String(init.body)) as PatchDocBody;
                return new Response(JSON.stringify({ updateTime: '2027-01-16T00:00:00Z' }), { status: 200 });
            }
            return baseFetch(url, init);
        };

        const rMut = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                headers: { authorization: `Bearer ${TEST_MCP_TOKEN}` },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 8,
                    method: 'tools/call',
                    params: {
                        name: 'financeai_manage_budget_or_bill',
                        arguments: { target: 'budget', action: 'upsert', category: 'Transport', monthlyTarget: 350 },
                    },
                }),
            }),
            { ...BASE_OPTS, fetchImpl: fetchWithPatch },
        );
        expect(rMut.status).toBe(200);
        const mutBody = JSON.parse(((await rMut.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text) as {
            result: { item: { name: string; target: number } };
        };
        expect(mutBody.result.item.name).toBe('Transport');
        expect(mutBody.result.item.target).toBe(350);
        expect(lastPatchUrl).toContain('currentDocument.updateTime=');
        const capturedPatchBody = lastPatchBody as PatchDocBody | null;
        const packedRaw = (capturedPatchBody?.fields?.statePayload?.mapValue?.fields?.jsonChunks?.arrayValue?.values ?? [])
            .map((v) => v.stringValue ?? '')
            .join('');
        const repacked = JSON.parse(packedRaw) as { apiKeys?: unknown; budgetItems: Array<{ name: string; target: number }> };
        expect(repacked.apiKeys).toBeUndefined();
        expect(repacked.budgetItems.some((b) => b.name === 'Transport' && b.target === 350)).toBe(true);

        const month2026_11 = JSON.stringify([
            { id: 'tx_nov_1', date: '2026-11-18', payee: 'STM', amount: -36.5, category: 'Transport', isVerified: false },
        ]);
        const stateJson = JSON.stringify({
            budgetItems: [{ id: 'cat_1', name: 'Abonnements', target: 500, frequency: 'Monthly' }],
        });
        const wDoc = {
            updateTime: '2027-01-15T18:00:00Z',
            fields: {
                statePayload: {
                    mapValue: {
                        fields: {
                            _packedFormat: { stringValue: 'json_v1' },
                            transactionsSharded: { booleanValue: true },
                            jsonChunks: { arrayValue: { values: [{ stringValue: stateJson }] } },
                        },
                    },
                },
            },
        };
        let patchedMonthUrl = '';
        let patchedMonthTxs: Array<{ isVerified?: boolean; note?: string }> = [];
        const fetchSharded = async (url: string | URL | Request, init?: RequestInit) => {
            const u = String(url);
            if (u.includes('metadata.google.internal')) {
                return new Response(JSON.stringify({ access_token: 'adc-tok', expires_in: 600 }), { status: 200 });
            }
            if (u.includes(':runQuery')) {
                return new Response(JSON.stringify([{ document: { name: 'users/u1', fields: { uid: { stringValue: 'u1' } } } }]), { status: 200 });
            }
            if (u.includes('/transactionMonths/2026-11')) {
                if (init?.method === 'PATCH') {
                    patchedMonthUrl = u;
                    const body = JSON.parse(String(init.body)) as { fields: { jsonChunks: { arrayValue: { values: Array<{ stringValue: string }> } } } };
                    const raw = body.fields.jsonChunks.arrayValue.values.map((v) => v.stringValue).join('');
                    patchedMonthTxs = JSON.parse(raw) as typeof patchedMonthTxs;
                    return new Response(JSON.stringify({ updateTime: '2027-01-16T01:00:00Z' }), { status: 200 });
                }
                return new Response(
                    JSON.stringify({
                        updateTime: '2026-11-20T00:00:00Z',
                        fields: { jsonChunks: { arrayValue: { values: [{ stringValue: month2026_11 }] } } },
                    }),
                    { status: 200 },
                );
            }
            if (u.includes('/transactionMonths?')) {
                return new Response(
                    JSON.stringify({
                        documents: [
                            { name: 'projects/p/databases/d/documents/workspaces/u1/transactionMonths/2027-01', fields: { month: { stringValue: '2027-01' } } },
                            { name: 'projects/p/databases/d/documents/workspaces/u1/transactionMonths/2026-11', fields: { month: { stringValue: '2026-11' } } },
                        ],
                    }),
                    { status: 200 },
                );
            }
            if (u.includes('/transactionMonths/2027-01')) {
                return new Response(
                    JSON.stringify({
                        updateTime: '2027-01-15T00:00:00Z',
                        fields: { jsonChunks: { arrayValue: { values: [{ stringValue: '[]' }] } } },
                    }),
                    { status: 200 },
                );
            }
            if (u.includes('/workspaces/u1')) {
                if (init?.method === 'PATCH') {
                    return new Response(JSON.stringify({ updateTime: '2027-01-16T01:00:01Z' }), { status: 200 });
                }
                return new Response(JSON.stringify(wDoc), { status: 200 });
            }
            return new Response('{}', { status: 404 });
        };

        const rUpd = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                headers: { authorization: `Bearer ${TEST_MCP_TOKEN}` },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 9,
                    method: 'tools/call',
                    params: {
                        name: 'financeai_manage_transaction',
                        arguments: { action: 'update', id: 'tx_nov_1', isVerified: true, note: 'Validé' },
                    },
                }),
            }),
            { ...BASE_OPTS, fetchImpl: fetchSharded },
        );
        expect(rUpd.status).toBe(200);
        const body = JSON.parse(((await rUpd.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text) as {
            result: { monthKey: string };
        };
        expect(body.result.monthKey).toBe('2026-11');
        expect(patchedMonthUrl).toContain('/transactionMonths/2026-11');
        expect(patchedMonthTxs[0].isVerified).toBe(true);
        expect(patchedMonthTxs[0].note).toBe('Validé');
    });

    it('route /api/ai/generate vérifie le JWT Firebase, applique aiSpendGuard (200 puis 429) et piiGuard détecte AIzaSy', async () => {
        const { jwt, jwks } = makeSignedFirebaseJwt({});
        const certsUrl = 'https://www.googleapis.com/service_account/v1/jwk/securetoken@system.gserviceaccount.com';
        const rOk = await traiter(
            new Request('https://finance.hubperso.com/api/ai/generate', {
                method: 'POST',
                headers: {
                    origin: 'https://finance.hubperso.com',
                    'content-type': 'application/json',
                    authorization: `Bearer ${jwt}`,
                },
                body: JSON.stringify({
                    model: 'gemini-2.5-flash',
                    contents: [{ role: 'user', parts: [{ text: 'Analyse mes dépenses' }] }],
                }),
            }),
            { ...BASE_OPTS, certsUrl, fetchImpl: makeWorkspaceFetch({ jwks }) },
        );
        expect(rOk.status).toBe(200);
        const okJson = (await rOk.json()) as {
            ok: boolean;
            response?: { candidates?: unknown[] };
            budget?: { totalCad: number };
        };
        expect(okJson.ok).toBe(true);
        expect(Array.isArray(okJson.response?.candidates)).toBe(true);
        expect(okJson.budget?.totalCad).toBeGreaterThanOrEqual(0);

        const nowDate = new Date(NOW_MS);
        const month = `${nowDate.getUTCFullYear()}-${String(nowDate.getUTCMonth() + 1).padStart(2, '0')}`;
        const rCap = await traiter(
            new Request('https://finance.hubperso.com/api/ai/generate', {
                method: 'POST',
                headers: {
                    origin: 'https://finance.hubperso.com',
                    'content-type': 'application/json',
                    authorization: `Bearer ${jwt}`,
                },
                body: JSON.stringify({
                    model: 'gemini-2.5-flash',
                    contents: [{ role: 'user', parts: [{ text: 'Nouvelle requête' }] }],
                }),
            }),
            {
                ...BASE_OPTS,
                certsUrl,
                fetchImpl: makeWorkspaceFetch({
                    jwks,
                    aiSpendDoc: {
                        month,
                        capCadGlobal: 10,
                        totalCad: 12,
                        byApp: { financeai: { spendCad: 12 } },
                    },
                }),
            },
        );
        expect(rCap.status).toBe(429);
        const capJson = (await rCap.json()) as { error?: { type?: string } };
        expect(capJson.error?.type).toBe('budget_cap_reached');

        const syntheticKey = ['AIzaSy', 'A'.repeat(33)].join('');
        const scan = scanForSecretsAndPii(`const key = "${syntheticKey}";`);
        expect(scan.ok).toBe(false);
        expect(scan.findings.some((f) => f.category === 'google_api_key')).toBe(true);
    });
});
