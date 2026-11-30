// cloudrun/proxy/mcp.mjs
// Serveur MCP Streamable HTTP + OAuth 2.1 (PKCE S256 + DCR) sans dépendance pour FinanceAI.
// Compatible Antigravity (Bearer MCP_TOKEN), Gemini (web & mobile), Claude et boucle locale.
// Zéro lecture de `process.env` ici : `mcpToken` est injecté depuis `server.mjs` via `opts`.

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export const MCP_PROTOCOL_LATEST = '2025-11-25';
export const MCP_PROTOCOL_VERSIONS = [
    '2025-11-25',
    '2025-06-18',
    '2025-03-26',
    '2024-11-05',
    '2024-10-07',
];

const OAUTH_ALLOWED_ORIGINS = new Set([
    'https://claude.ai',
    'https://claude.com',
]);
const OAUTH_GOOGLEUSERCONTENT_RE = /^oauth-redirect(?:-[a-z0-9-]+)?\.googleusercontent\.com$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const PKCE_RE = /^[A-Za-z0-9_-]{43,128}$/;

/** Jeton consommé (usage unique des codes OAuth sur instance Cloud Run, borné en mémoire). */
const consumedCodes = new Map();

export function resetMcpTestState() {
    consumedCodes.clear();
}

export const FINANCEAI_MCP_TOOLS = [
    {
        name: 'financeai_overview',
        description:
            'Vue globale en direct des finances de Marc : liquidités bancaires (CAD), valeur du portefeuille de placements avec variations, flux du mois, opérations à classer, objectif retraite et coûts IA.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'financeai_holdings',
        description:
            'Liste complète des placements avec cours en direct, quantité, devise et valeur convertie en dollars canadiens.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'financeai_bank_accounts',
        description:
            'Comptes bancaires en direct depuis Fintable (soldes chèques, épargne, crédit, placement) et solde manuel éventuel.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'financeai_transactions',
        description:
            'Recherche les transactions récentes par texte (marchand/catégorie/note), catégorie exacte ou plage de dates YYYY-MM-DD (max 50 résultats).',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                category: { type: 'string' },
                from: { type: 'string' },
                to: { type: 'string' },
                limit: { type: 'number' },
            },
        },
    },
    {
        name: 'financeai_budget',
        description:
            'Postes du budget configurés et dépenses réelles du mois en cours par catégorie.',
        inputSchema: { type: 'object', properties: {} },
    },
];

function sha256Equal(a, b) {
    const ha = createHash('sha256').update(String(a)).digest();
    const hb = createHash('sha256').update(String(b)).digest();
    return timingSafeEqual(ha, hb);
}

function escapeHtml(raw) {
    return String(raw ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function mcpCorsHeaders() {
    return {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, X-Mcp-Token',
        'access-control-max-age': '3600',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
    };
}

function jsonOut(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            ...mcpCorsHeaders(),
            ...extraHeaders,
        },
    });
}

function resolverIssuer(request) {
    const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
    const rawHost = forwardedHost || request.headers.get('host') || new URL(request.url).host;
    const host = /^[a-z0-9.-]+(:\d{1,5})?$/i.test(rawHost) ? rawHost : 'finance.hubperso.com';
    const protoHeader = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    const hostname = host.split(':')[0].toLowerCase();
    const proto = hostname === 'localhost' || hostname === '127.0.0.1'
        ? (protoHeader === 'https' ? 'https' : 'http')
        : 'https';
    return `${proto}://${host}`;
}

export function redirectUriAdmisesFinance(rawUri) {
    if (typeof rawUri !== 'string' || !rawUri.trim()) return false;
    try {
        const u = new URL(rawUri);
        if (u.username || u.password) return false;
        const h = u.hostname.toLowerCase();
        if (u.protocol === 'http:' && LOOPBACK_HOSTS.has(h)) return true;
        if (u.protocol !== 'https:') return false;
        if (OAUTH_ALLOWED_ORIGINS.has(u.origin)) return true;
        return h === 'google.com' || h.endsWith('.google.com') || OAUTH_GOOGLEUSERCONTENT_RE.test(h);
    } catch {
        return false;
    }
}

function hmacSignKey(mcpToken) {
    return createHmac('sha256', mcpToken).update('financeai:mcp:oauth:v1').digest();
}

function signerCharge(mcpToken, charge) {
    const corps = Buffer.from(JSON.stringify(charge), 'utf8').toString('base64url');
    const sig = createHmac('sha256', hmacSignKey(mcpToken)).update(corps).digest('base64url');
    return `fa1.${corps}.${sig}`;
}

function verifierCharge(mcpToken, jeton, expectedType, nowMs) {
    const parts = String(jeton ?? '').split('.');
    if (parts.length !== 3 || parts[0] !== 'fa1' || !parts[1] || !parts[2]) return null;
    const expectedSig = createHmac('sha256', hmacSignKey(mcpToken)).update(parts[1]).digest();
    let givenSig;
    try {
        givenSig = Buffer.from(parts[2], 'base64url');
    } catch {
        return null;
    }
    if (givenSig.length !== expectedSig.length || !timingSafeEqual(givenSig, expectedSig)) return null;
    try {
        const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        if (!parsed || typeof parsed !== 'object') return null;
        if (parsed.t !== expectedType) return null;
        if (typeof parsed.exp !== 'number' || parsed.exp <= nowMs) return null;
        return parsed;
    } catch {
        return null;
    }
}

function verifierClientSecret(mcpToken, clientId) {
    return createHmac('sha256', hmacSignKey(mcpToken)).update(`client:${clientId}`).digest('base64url');
}

function marquerCodeConsomme(jti, expMs, nowMs) {
    for (const [k, exp] of consumedCodes.entries()) {
        if (exp <= nowMs) consumedCodes.delete(k);
    }
    if (consumedCodes.has(jti)) return false;
    if (consumedCodes.size >= 1000) {
        const oldest = consumedCodes.keys().next().value;
        if (oldest !== undefined) consumedCodes.delete(oldest);
    }
    consumedCodes.set(jti, expMs);
    return true;
}

function extraireJeton(request) {
    const auth = request.headers.get('authorization') ?? '';
    if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
    return request.headers.get('x-mcp-token')?.trim() ?? '';
}

function estAutoriseMcp(request, mcpToken, nowMs) {
    const token = extraireJeton(request);
    if (!token) return false;
    if (sha256Equal(token, mcpToken)) return true;
    return verifierCharge(mcpToken, token, 'acces', nowMs) !== null;
}

async function lireFormOuJson(request) {
    const ct = (request.headers.get('content-type') ?? '').toLowerCase();
    const raw = await request.text();
    if (raw.length > 64 * 1024) return null;
    if (ct.includes('application/json')) {
        try {
            return JSON.parse(raw || '{}');
        } catch {
            return null;
        }
    }
    const params = new URLSearchParams(raw);
    const out = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return out;
}

function htmlConsentement(params, errorMessage = '') {
    const fields = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method']
        .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(params[name] ?? '')}">`)
        .join('\n');
    const errBlock = errorMessage
        ? `<p role="alert" style="color:#fca5a5;margin:0 0 14px;font-weight:600">${escapeHtml(errorMessage)}</p>`
        : '';
    return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connexion MCP FinanceAI</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#0b162a;color:#f8fafc;margin:0;padding:24px;display:grid;place-items:center;min-height:100dvh">
<form method="POST" action="/api/mcp/oauth/authorize" style="width:min(100%,380px);background:#12233f;border:1px solid rgba(255,255,255,.16);border-radius:18px;padding:24px">
<h1 style="margin:0 0 8px;font-size:20px">Autoriser FinanceAI MCP</h1>
<p style="margin:0 0 18px;color:#cbd5e1;font-size:14px">Saisis ta clé d'accès personnelle pour autoriser la connexion à distance.</p>
${errBlock}
${fields}
<label style="display:block;font-size:13px;font-weight:600;margin-bottom:6px" for="cle">Clé d'accès</label>
<input id="cle" name="cle" type="password" required autocomplete="current-password" style="width:100%;box-sizing:border-box;min-height:44px;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.25);background:#091324;color:#fff;margin-bottom:16px">
<button type="submit" style="width:100%;min-height:44px;border:0;border-radius:10px;background:#10b981;color:#052e16;font-weight:700;font-size:15px;cursor:pointer">Autoriser</button>
</form>
</body>
</html>`;
}

function jsonRpcOk(id, result) {
    return { jsonrpc: '2.0', id, result };
}

function jsonRpcErr(id, code, message) {
    return { jsonrpc: '2.0', id, error: { code, message } };
}

async function executerOutilFinance(name, args, ctx) {
    const state = await ctx.loadFinanceState();
    const { extracted, updatedAt, summary, today, weekStart, month } = state;
    const fxRates = extracted.fxRates ?? {};

    if (name === 'financeai_overview') {
        const cashMetric = summary?.highlights?.find((h) => h.label === 'Liquidités (banque)') ?? null;
        const portfolioMetric = summary?.highlights?.find((h) => h.label === 'Placements') ?? null;
        const futureMetric = summary?.highlights?.find((h) => h.label === 'Impact avenir') ?? null;
        const txs = Array.isArray(extracted.transactions) ? extracted.transactions : [];
        const latestTransactionDate = txs
            .map((t) => (typeof t?.date === 'string' ? t.date.slice(0, 10) : ''))
            .filter(Boolean)
            .sort()
            .pop() ?? null;
        return {
            updatedAt,
            latestTransactionDate,
            firestoreQuotaLimited: Boolean(extracted.firestoreQuotaLimited),
            liquiditesBanqueCad: extracted.liveBank?.balanceCad ?? null,
            liquiditesResume: cashMetric,
            placementsResume: portfolioMetric,
            impactAvenirResume: futureMetric,
            metriques: summary?.metrics ?? [],
            alertes: summary?.alerts ?? [],
            tauxUsdCad: fxRates.USD ?? null,
            coutsIaUsd: {
                aujourdhui: extracted.byDay?.[today] ?? 0,
                moisTotal: extracted.totalUsd ?? null,
            },
            activite: {
                aujourdHui: summary?.activityToday ?? null,
                septJours: summary?.activityWeek ?? null,
                mois: summary?.activityMonth ?? null,
                semaineDepuis: weekStart,
            },
        };
    }

    if (name === 'financeai_holdings') {
        const assets = Array.isArray(extracted.assets) ? extracted.assets : [];
        let totalCad = 0;
        const holdings = assets
            .filter((a) => a && typeof a === 'object')
            .map((a) => {
                const qty = Number(a.quantity) || 0;
                const price = Number(a.currentPrice) || 0;
                const fx = ctx.fxToCad(a, fxRates) ?? 1;
                const valueCad = Number((qty * price * fx).toFixed(2));
                totalCad += valueCad;
                return {
                    symbol: a.symbol ?? null,
                    name: a.name ?? null,
                    account: a.account ?? a.regime ?? null,
                    quantity: qty,
                    currency: a.currency ?? 'CAD',
                    currentPrice: price,
                    valueCad,
                };
            })
            .sort((a, b) => b.valueCad - a.valueCad);
        return {
            updatedAt,
            totalCad: Number(totalCad.toFixed(2)),
            count: holdings.length,
            holdings,
        };
    }

    if (name === 'financeai_bank_accounts') {
        const hasManualCash =
            extracted.projection?.useManualBalances === true &&
            Number.isFinite(Number(extracted.projection?.manualCash));
        return {
            updatedAt,
            source: extracted.liveBank ? 'fintable_live' : hasManualCash ? 'manual' : 'firestore_snapshot',
            manualCashCad: hasManualCash ? Number(extracted.projection.manualCash) : null,
            liveDepositoryTotalCad: extracted.liveBank?.balanceCad ?? null,
            accounts: extracted.liveBank?.accounts ?? [],
        };
    }

    if (name === 'financeai_transactions') {
        const txs = Array.isArray(extracted.transactions) ? extracted.transactions : [];
        const q = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
        const catFilter = typeof args?.category === 'string' ? args.category.trim().toLowerCase() : '';
        const from = typeof args?.from === 'string' ? args.from.trim().slice(0, 10) : '';
        const to = typeof args?.to === 'string' ? args.to.trim().slice(0, 10) : '';
        const capRaw = Number(args?.limit);
        const cap = Number.isFinite(capRaw) && capRaw > 0 ? Math.min(50, Math.floor(capRaw)) : 25;

        const filtered = txs
            .filter((t) => t && typeof t === 'object' && !t.isDuplicate)
            .filter((t) => {
                const d = typeof t.date === 'string' ? t.date.slice(0, 10) : '';
                if (from && (!d || d < from)) return false;
                if (to && (!d || d > to)) return false;
                const cat = typeof t.category === 'string' ? t.category : '';
                if (catFilter && cat.toLowerCase() !== catFilter) return false;
                if (q) {
                    const hay = `${t.payee ?? ''} ${cat} ${t.notes ?? t.note ?? ''}`.toLowerCase();
                    if (!hay.includes(q)) return false;
                }
                return true;
            })
            .sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')));

        const latestTransactionDate =
            typeof filtered[0]?.date === 'string' ? filtered[0].date.slice(0, 10) : null;
        const slice = filtered.slice(0, cap).map((t) => ({
            id: t.id ?? null,
            date: typeof t.date === 'string' ? t.date.slice(0, 10) : null,
            payee: t.payee ?? null,
            amount: t.amount ?? null,
            category: t.category ?? null,
            accountName: t.accountName ?? null,
            txSource: t.source ?? 'firestore',
            isTransfer: Boolean(t.isTransfer),
            isVerified: Boolean(t.isVerified),
            status: t.status ?? null,
        }));
        return {
            updatedAt,
            latestTransactionDate,
            source: extracted.firestoreQuotaLimited ? 'fintable_live' : 'fintable_live+firestore',
            totalMatched: filtered.length,
            returned: slice.length,
            transactions: slice,
        };
    }

    if (name === 'financeai_budget') {
        const txs = Array.isArray(extracted.transactions) ? extracted.transactions : [];
        const spendByCat = new Map();
        for (const t of txs) {
            if (!t || typeof t !== 'object' || t.isDuplicate || t.isTransfer) continue;
            const d = typeof t.date === 'string' ? t.date.slice(0, 10) : '';
            if (!d.startsWith(month)) continue;
            const amt = Number(t.amount);
            if (!Number.isFinite(amt) || amt >= 0) continue;
            const cat = (typeof t.category === 'string' && t.category.trim()) || 'Non catégorisé';
            spendByCat.set(cat, Number(((spendByCat.get(cat) ?? 0) + Math.abs(amt)).toFixed(2)));
        }
        const items = Array.isArray(extracted.budgetItems) ? extracted.budgetItems : [];
        return {
            month,
            updatedAt,
            firestoreQuotaLimited: Boolean(extracted.firestoreQuotaLimited),
            budgetItems: items,
            monthSpendByCategoryCad: Object.fromEntries(
                Array.from(spendByCat.entries()).sort((a, b) => b[1] - a[1]),
            ),
        };
    }

    return null;
}

export async function traiterMcpFinance(request, opts = {}, ctx = {}) {
    const { pathname, searchParams } = new URL(request.url);
    if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: mcpCorsHeaders() });
    }

    const mcpToken = String(opts.mcpToken ?? '').trim();
    const nowMs = (opts.now ?? Date.now)();
    const issuer = resolverIssuer(request);

    if (
        pathname === '/.well-known/oauth-protected-resource' ||
        pathname === '/.well-known/oauth-protected-resource/api/mcp'
    ) {
        return jsonOut({
            resource: `${issuer}/api/mcp`,
            authorization_servers: [issuer],
            bearer_methods_supported: ['header'],
        });
    }

    if (pathname === '/.well-known/oauth-authorization-server') {
        return jsonOut({
            issuer,
            authorization_endpoint: `${issuer}/api/mcp/oauth/authorize`,
            token_endpoint: `${issuer}/api/mcp/oauth/token`,
            registration_endpoint: `${issuer}/api/mcp/oauth/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
            authorization_response_iss_parameter_supported: true,
        });
    }

    if (!mcpToken) {
        return jsonOut({ error: 'mcp_unconfigured' }, 503);
    }

    if (pathname === '/api/mcp/oauth/register') {
        if (request.method !== 'POST') return jsonOut({ error: 'method_not_allowed' }, 405);
        const body = await lireFormOuJson(request);
        const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
        if (redirectUris.length === 0 || !redirectUris.every(redirectUriAdmisesFinance)) {
            const rejectedOrigins = redirectUris
                .filter((u) => !redirectUriAdmisesFinance(u))
                .map((u) => {
                    try {
                        return new URL(String(u)).origin;
                    } catch {
                        return 'invalid-url';
                    }
                });
            console.warn('[financeai-mcp] DCR rejected redirect origins:', rejectedOrigins);
            return jsonOut({ error: 'invalid_redirect_uri' }, 400);
        }
        const clientId = randomUUID();
        const clientSecret = verifierClientSecret(mcpToken, clientId);
        return jsonOut(
            {
                client_id: clientId,
                client_secret: clientSecret,
                redirect_uris: redirectUris,
                grant_types: ['authorization_code', 'refresh_token'],
                response_types: ['code'],
                token_endpoint_auth_method: 'client_secret_post',
            },
            201,
        );
    }

    if (pathname === '/api/mcp/oauth/authorize') {
        const htmlHeaders = {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        };
        if (request.method === 'GET') {
            const p = {
                response_type: searchParams.get('response_type') ?? '',
                client_id: searchParams.get('client_id') ?? '',
                redirect_uri: searchParams.get('redirect_uri') ?? '',
                state: searchParams.get('state') ?? '',
                code_challenge: searchParams.get('code_challenge') ?? '',
                code_challenge_method: searchParams.get('code_challenge_method') ?? '',
            };
            if (
                p.response_type !== 'code' ||
                !p.client_id ||
                !redirectUriAdmisesFinance(p.redirect_uri) ||
                p.code_challenge_method !== 'S256' ||
                !PKCE_RE.test(p.code_challenge)
            ) {
                return jsonOut({ error: 'invalid_request' }, 400);
            }
            return new Response(htmlConsentement(p), { status: 200, headers: htmlHeaders });
        }
        if (request.method === 'POST') {
            const p = await lireFormOuJson(request);
            if (!p || !p.client_id || !redirectUriAdmisesFinance(p.redirect_uri) || p.code_challenge_method !== 'S256' || !PKCE_RE.test(String(p.code_challenge ?? ''))) {
                return jsonOut({ error: 'invalid_request' }, 400);
            }
            if (!p.cle || !sha256Equal(p.cle, mcpToken)) {
                return new Response(htmlConsentement(p, 'Clé d’accès invalide.'), { status: 401, headers: htmlHeaders });
            }
            const code = signerCharge(mcpToken, {
                t: 'code',
                cid: String(p.client_id),
                ru: String(p.redirect_uri),
                cc: String(p.code_challenge),
                jti: randomUUID(),
                exp: nowMs + CODE_TTL_MS,
            });
            const redir = new URL(String(p.redirect_uri));
            redir.searchParams.set('code', code);
            redir.searchParams.set('iss', issuer);
            if (p.state) redir.searchParams.set('state', String(p.state));
            return new Response(null, {
                status: 302,
                headers: { location: redir.toString(), 'cache-control': 'no-store' },
            });
        }
        return jsonOut({ error: 'method_not_allowed' }, 405);
    }

    if (pathname === '/api/mcp/oauth/token') {
        if (request.method !== 'POST') return jsonOut({ error: 'method_not_allowed' }, 405);
        const body = await lireFormOuJson(request);
        if (!body) return jsonOut({ error: 'invalid_request' }, 400);
        const grantType = String(body.grant_type ?? '');
        const clientId = String(body.client_id ?? '');
        if (!clientId) return jsonOut({ error: 'invalid_client' }, 400);
        if (body.client_secret) {
            const expectedSecret = verifierClientSecret(mcpToken, clientId);
            if (!sha256Equal(String(body.client_secret), expectedSecret)) {
                return jsonOut({ error: 'invalid_client' }, 401);
            }
        }

        if (grantType === 'authorization_code') {
            const code = verifierCharge(mcpToken, body.code, 'code', nowMs);
            if (!code || code.cid !== clientId || code.ru !== String(body.redirect_uri ?? '')) {
                return jsonOut({ error: 'invalid_grant' }, 400);
            }
            const verifier = String(body.code_verifier ?? '');
            const derivedChallenge = createHash('sha256').update(verifier).digest('base64url');
            if (!verifier || derivedChallenge !== code.cc) {
                return jsonOut({ error: 'invalid_grant' }, 400);
            }
            if (!marquerCodeConsomme(code.jti, code.exp, nowMs)) {
                return jsonOut({ error: 'invalid_grant' }, 400);
            }
            return jsonOut({
                access_token: signerCharge(mcpToken, { t: 'acces', cid: clientId, jti: randomUUID(), exp: nowMs + ACCESS_TTL_MS }),
                refresh_token: signerCharge(mcpToken, { t: 'rafraichissement', cid: clientId, jti: randomUUID(), exp: nowMs + REFRESH_TTL_MS }),
                token_type: 'Bearer',
                expires_in: Math.floor(ACCESS_TTL_MS / 1000),
            });
        }

        if (grantType === 'refresh_token') {
            const rt = verifierCharge(mcpToken, body.refresh_token, 'rafraichissement', nowMs);
            if (!rt || rt.cid !== clientId) {
                return jsonOut({ error: 'invalid_grant' }, 400);
            }
            return jsonOut({
                access_token: signerCharge(mcpToken, { t: 'acces', cid: clientId, jti: randomUUID(), exp: nowMs + ACCESS_TTL_MS }),
                refresh_token: signerCharge(mcpToken, { t: 'rafraichissement', cid: clientId, jti: randomUUID(), exp: nowMs + REFRESH_TTL_MS }),
                token_type: 'Bearer',
                expires_in: Math.floor(ACCESS_TTL_MS / 1000),
            });
        }

        return jsonOut({ error: 'unsupported_grant_type' }, 400);
    }

    if (pathname !== '/api/mcp') {
        return jsonOut({ error: 'not_found' }, 404);
    }

    if (request.method !== 'POST') {
        return jsonOut({ error: 'method_not_allowed' }, 405, { allow: 'POST, OPTIONS' });
    }

    if (!estAutoriseMcp(request, mcpToken, nowMs)) {
        return jsonOut(
            { error: 'unauthorized' },
            401,
            { 'www-authenticate': `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource"` },
        );
    }

    let rpc;
    try {
        rpc = JSON.parse(await request.text());
    } catch {
        return jsonOut(jsonRpcErr(null, -32700, 'Parse error'), 400);
    }
    if (!rpc || typeof rpc !== 'object' || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
        return jsonOut(jsonRpcErr(null, -32600, 'Invalid Request'), 400);
    }
    if (!('id' in rpc) || rpc.id === undefined) {
        return new Response(null, { status: 202, headers: mcpCorsHeaders() });
    }

    const id = rpc.id ?? null;
    if (rpc.method === 'initialize') {
        const reqVer = rpc.params?.protocolVersion;
        const protocolVersion = typeof reqVer === 'string' && MCP_PROTOCOL_VERSIONS.includes(reqVer)
            ? reqVer
            : MCP_PROTOCOL_LATEST;
        return jsonOut(jsonRpcOk(id, {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'financeai', version: '1.0.0' },
        }));
    }
    if (rpc.method === 'ping') {
        return jsonOut(jsonRpcOk(id, {}));
    }
    if (rpc.method === 'tools/list') {
        return jsonOut(jsonRpcOk(id, { tools: FINANCEAI_MCP_TOOLS }));
    }
    if (rpc.method === 'tools/call') {
        const toolName = String(rpc.params?.name ?? '');
        const toolArgs = rpc.params?.arguments && typeof rpc.params.arguments === 'object' ? rpc.params.arguments : {};
        try {
            const data = await executerOutilFinance(toolName, toolArgs, ctx);
            if (!data) {
                return jsonOut(jsonRpcOk(id, {
                    content: [{ type: 'text', text: `Outil inconnu : ${toolName}` }],
                    isError: true,
                }));
            }
            return jsonOut(jsonRpcOk(id, {
                content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
                isError: false,
            }));
        } catch {
            return jsonOut(jsonRpcOk(id, {
                content: [{ type: 'text', text: 'Impossible de lire les données FinanceAI pour le moment.' }],
                isError: true,
            }));
        }
    }

    return jsonOut(jsonRpcErr(id, -32601, `Method not found: ${rpc.method}`));
}
