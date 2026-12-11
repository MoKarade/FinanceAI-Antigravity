// @vitest-environment node
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { reinitialiserLimites, traiter } from '../../cloudrun/proxy/relais.mjs';

const TEST_OWNER_EMAIL = 'proprietaire@example.com';
const TEST_PROJECT_ID = 'demo-financeai';
const TEST_DB_ID = 'demo-db';
const TEST_MCP_TOKEN = 'test-mcp-token-secret-48chars-minimum-value-1234';
const NOW_MS = 1_800_000_000_000;

const BASE_OPTS = {
    hubOwnerEmail: TEST_OWNER_EMAIL,
    financeaiProjectId: TEST_PROJECT_ID,
    firestoreDatabaseId: TEST_DB_ID,
    mcpToken: TEST_MCP_TOKEN,
    fintableToken: 'test-fintable-tok',
    now: () => NOW_MS,
};

function pkcePair() {
    const verifier = 'verifier_secret_value_for_pkce_s256_validation_0123456789';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
}

function makeWorkspaceFetch() {
    const stateJson = JSON.stringify({
        aiChatCostUsdTotal: 3.25,
        aiChatCostUsdByDay: { '2027-01-15': 0.5 },
        fxRates: { USD: 1.4, CAD: 1 },
        budgetItems: [{ category: 'Épicerie', target: 800 }],
        assets: [
            { symbol: 'VFV', name: 'Vanguard S&P 500', quantity: 10, currency: 'CAD', currentPrice: 120 },
        ],
        transactions: [
            { id: 1, date: '2027-01-15', payee: 'IGA', amount: -120, category: 'Épicerie', isVerified: true },
            { id: 2, date: '2027-01-10', payee: 'Hydro', amount: -90, category: 'Logement', isVerified: true },
        ],
    });
    const wDoc = {
        updateTime: '2027-01-15T18:00:00Z',
        fields: {
            statePayload: {
                mapValue: {
                    fields: {
                        _packedFormat: { stringValue: 'json_v1' },
                        jsonChunks: { arrayValue: { values: [{ stringValue: stateJson }] } },
                    },
                },
            },
        },
    };
    return (async (url) => {
        const u = String(url);
        if (u.includes('metadata.google.internal')) {
            return new Response(JSON.stringify({ access_token: 'adc-tok', expires_in: 600 }), { status: 200 });
        }
        if (u.includes(':runQuery')) {
            return new Response(JSON.stringify([{ document: { name: 'users/u1', fields: { uid: { stringValue: 'u1' } } } }]), { status: 200 });
        }
        if (u.includes('/workspaces/u1')) {
            return new Response(JSON.stringify(wDoc), { status: 200 });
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
        if (u.includes('bankofcanada.ca/valet/observations') || u.includes('query1.finance.yahoo.com')) {
            return new Response('{}', { status: 404 });
        }
        return new Response('{}', { status: 404 });
    });
}

describe('FinanceAI Streamable HTTP MCP & OAuth 2.1', () => {
    beforeEach(() => {
        reinitialiserLimites();
    });

    it('renvoie 503 sans MCP_TOKEN et 401 avec WWW-Authenticate sans autorisation', async () => {
        const r503 = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
            }),
            { ...BASE_OPTS, mcpToken: '' },
        );
        expect(r503.status).toBe(503);

        const r401 = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                headers: { host: 'finance.hubperso.com' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
            }),
            BASE_OPTS,
        );
        expect(r401.status).toBe(401);
        expect(r401.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource');
    });

    it('expose .well-known metadata et le flux OAuth 2.1 DCR + PKCE S256 pour Gemini et refuse une origine piège', async () => {
        const rPrm = await traiter(
            new Request('https://finance.hubperso.com/.well-known/oauth-protected-resource/api/mcp', {
                headers: { host: 'finance.hubperso.com' },
            }),
            BASE_OPTS,
        );
        expect(rPrm.status).toBe(200);
        const prm = await rPrm.json();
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
                    ],
                }),
            }),
            BASE_OPTS,
        );
        expect(rBad.status).toBe(400);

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
            BASE_OPTS,
        );
        expect(rVertex.status).toBe(201);

        const rReg = await traiter(
            new Request('https://finance.hubperso.com/api/mcp/oauth/register', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ redirect_uris: ['https://oauth-redirect.googleusercontent.com/cb'] }),
            }),
            BASE_OPTS,
        );
        expect(rReg.status).toBe(201);
        const client = await rReg.json();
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
            BASE_OPTS,
        );
        expect(rAuth.status).toBe(302);
        const code = new URL(rAuth.headers.get('location')).searchParams.get('code');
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
                    code: code,
                    code_verifier: verifier,
                }).toString(),
            }),
            BASE_OPTS,
        );
        expect(rTok.status).toBe(200);
        const tokens = await rTok.json();
        expect(tokens.access_token).toMatch(/^fa1\./);

        const rInit = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                headers: { authorization: `Bearer ${tokens.access_token}` },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'initialize',
                    params: { protocolVersion: '2025-03-26' },
                }),
            }),
            BASE_OPTS,
        );
        expect(rInit.status).toBe(200);
        expect((await rInit.json()).result.serverInfo.name).toBe('financeai');
    });

    it('exécute tools/list et tools/call (overview, bank_accounts, transactions) avec Bearer MCP_TOKEN', async () => {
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
        const tools = (await rList.json()).result.tools.map((t) => t.name);
        expect(tools).toEqual([
            'financeai_overview',
            'financeai_holdings',
            'financeai_bank_accounts',
            'financeai_transactions',
            'financeai_budget',
            'financeai_debts_and_bills',
            'financeai_plan_and_tax',
            'financeai_market_and_valoria',
            'financeai_manage_transaction',
            'financeai_manage_budget_or_bill',
            'financeai_manage_wealth',
        ]);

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
        const ovData = JSON.parse((await rOv.json()).result.content[0].text);
        expect(ovData.liquiditesBanqueCad).toBe(23900);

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
        const txData = JSON.parse((await rTx.json()).result.content[0].text);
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
        const allTxData = JSON.parse((await rAllTx.json()).result.content[0].text);
        expect(allTxData.latestTransactionDate).toBe('2027-01-16');
        expect(allTxData.transactions[0].payee).toBe('Metro Supermarche');
        expect(allTxData.transactions[0].accountName).toBe('Chèque');
        expect(ovData.metriques.find((m) => m.label === 'À vérifier')?.value).toBe('0');
    });

    it('survit à un quota Firestore 429 en servant les comptes et transactions Fintable en direct', async () => {
        const fetchQuota429 = async (url) => {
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
        const body = JSON.parse((await rTx.json()).result.content[0].text);
        expect(body.source).toBe('fintable_live');
        expect(body.latestTransactionDate).toBe('2026-11-30');
        expect(body.transactions[0].payee).toBe('Café Québec');
        expect(body.transactions[0].accountName).toBe('Desjardins Chèque');
    });

    it('exécute les nouveaux outils de lecture (dettes/plan/Valoria) et écrit avec currentDocument.updateTime sans fuiter apiKeys', async () => {
        let lastPatchUrl = '';
        let lastPatchBody = null;
        const baseFetch = makeWorkspaceFetch();
        const fetchWithPatch = async (url, init) => {
            if (init?.method === 'PATCH') {
                lastPatchUrl = String(url);
                lastPatchBody = JSON.parse(String(init.body));
                return new Response(JSON.stringify({ updateTime: '2027-01-16T00:00:00Z' }), { status: 200 });
            }
            return baseFetch(url, init);
        };
        const opts = { ...BASE_OPTS, fetchImpl: fetchWithPatch };

        const rVal = await traiter(
            new Request('https://finance.hubperso.com/api/mcp', {
                method: 'POST',
                headers: { authorization: `Bearer ${TEST_MCP_TOKEN}` },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 7,
                    method: 'tools/call',
                    params: { name: 'financeai_market_and_valoria', arguments: {} },
                }),
            }),
            opts,
        );
        const valJson = JSON.parse((await rVal.json()).result.content[0].text);
        expect(valJson.valoria.assetsCount).toBeGreaterThan(10);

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
            opts,
        );
        expect(rMut.status).toBe(200);
        const mutBody = JSON.parse((await rMut.json()).result.content[0].text);
        expect(mutBody.result.item.name).toBe('Transport');
        expect(mutBody.result.item.target).toBe(350);
        expect(lastPatchUrl).toContain('currentDocument.updateTime=');
        const packedRaw = lastPatchBody.fields.statePayload.mapValue.fields.jsonChunks.arrayValue.values
            .map((v) => v.stringValue)
            .join('');
        const repacked = JSON.parse(packedRaw);
        expect(repacked.apiKeys).toBeUndefined();
        expect(repacked.budgetItems.some((b) => b.name === 'Transport' && b.target === 350)).toBe(true);
    });

    it('met à jour une transaction sharded dans un autre mois même sans date fournie', async () => {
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
        let patchedMonthTxs = null;
        const fetchSharded = async (url, init) => {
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
                    const body = JSON.parse(String(init.body));
                    const raw = body.fields.jsonChunks.arrayValue.values.map((v) => v.stringValue).join('');
                    patchedMonthTxs = JSON.parse(raw);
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
        const body = JSON.parse((await rUpd.json()).result.content[0].text);
        expect(body.result.monthKey).toBe('2026-11');
        expect(patchedMonthUrl).toContain('/transactionMonths/2026-11');
        expect(patchedMonthTxs[0].isVerified).toBe(true);
        expect(patchedMonthTxs[0].note).toBe('Validé');
    });
});
