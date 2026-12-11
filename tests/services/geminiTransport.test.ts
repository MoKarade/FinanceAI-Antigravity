// [SEC-GEMINI-TRANSPORT] Transport serveur via `/api/ai/generate` (`services/gemini.ts`).
// ZÉRO appel direct navigateur vers `generativelanguage.googleapis.com` et zéro clé API client
// envoyée dans l'URL ou en en-tête `x-goog-api-key`. L'authentification passe par le jeton
// Firebase Auth (`Authorization: Bearer ...`) vers `aiSpendGuard`.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { chat } from '../../services/gemini';
import { testerCleApiGemini } from '../../services/geminiClientAdapter';
import { auth } from '../../services/firebase/firebaseClient';

const geminiMessage = () => new Response(JSON.stringify({
    ok: true,
    model: 'gemini-4-neon',
    response: {
        candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
    },
}), { status: 200, headers: { 'content-type': 'application/json' } });

let fetchSpy: ReturnType<typeof vi.fn>;
const targetOf = (call: unknown[]): string => {
    const first = call[0] as string | URL | Request;
    return typeof first === 'string' ? first : first instanceof URL ? first.href : first.url;
};
const headersOf = (call: unknown[]): Headers => {
    const [first, init] = call as [string | Request, RequestInit | undefined];
    if (first instanceof Request) return first.headers;
    return new Headers(init?.headers as HeadersInit | undefined);
};

beforeEach(() => {
    fetchSpy = vi.fn(async () => geminiMessage());
    vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe('gemini.ts — transport via /api/ai/generate', () => {
    it('chat() cible /api/ai/generate avec Bearer Firebase JWT, sans generativelanguage.googleapis.com ni x-goog-api-key', async () => {
        const fakeUser = { getIdToken: vi.fn(async () => 'firebase-jwt-test-123') };
        vi.spyOn(auth, 'currentUser', 'get').mockReturnValue(fakeUser as never);

        const out = await chat([{ role: 'user', content: 'salut' }], '');
        expect(out).toBe('ok');
        expect(fetchSpy).toHaveBeenCalled();
        const call = fetchSpy.mock.calls[0] as unknown[];
        const url = targetOf(call);
        expect(url).toBe('/api/ai/generate');
        expect(url).not.toContain('generativelanguage.googleapis.com');
        expect(url).not.toContain('key=');
        const h = headersOf(call);
        expect(h.get('authorization')).toBe('Bearer firebase-jwt-test-123');
        expect(h.get('x-goog-api-key')).toBeNull();
        const body = JSON.parse(String((call[1] as RequestInit | undefined)?.body ?? '{}'));
        expect(body.appId).toBe('financeai');
        expect(body.model).toBe('gemini-4-neon');
        expect(body).not.toHaveProperty('max_tokens');
        expect(body).not.toHaveProperty('thinking');
        expect(body).not.toHaveProperty('output_config');
    });

    it('chat() bascule sur le modèle de repli si le modèle principal répond 404', async () => {
        fetchSpy = vi.fn()
            .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'models/gemini-4-neon is not found' } }), { status: 404 }))
            .mockResolvedValueOnce(geminiMessage());
        vi.stubGlobal('fetch', fetchSpy);

        const out = await chat([{ role: 'user', content: 'salut' }], 'proxy-session');
        expect(out).toBe('ok');
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        const secondBody = JSON.parse(String((fetchSpy.mock.calls[1] as unknown[])[1] ? ((fetchSpy.mock.calls[1] as unknown[])[1] as RequestInit).body : '{}'));
        expect(secondBody.model).toBe('gemini-4-hydrogen');
    });

    it('chat() et testerCleApiGemini() basculent automatiquement sur gemini-4-hydrogen si gemini-4-neon répond 429 palier gratuit (limit: 0)', async () => {
        fetchSpy = vi.fn()
            .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Quota exceeded for metric free_tier, limit: 0 on model gemini-4-neon' } }), { status: 429 }))
            .mockResolvedValueOnce(geminiMessage())
            .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'Quota exceeded for metric free_tier, limit: 0 on model gemini-4-neon' } }), { status: 429 }))
            .mockResolvedValueOnce(geminiMessage());
        vi.stubGlobal('fetch', fetchSpy);

        const out = await chat([{ role: 'user', content: 'salut' }], 'proxy-session');
        expect(out).toBe('ok');
        const secondBody = JSON.parse(String(((fetchSpy.mock.calls[1] as unknown[])[1] as RequestInit).body ?? '{}'));
        expect(secondBody.model).toBe('gemini-4-hydrogen');

        const verif = await testerCleApiGemini('proxy-session');
        expect(verif).toEqual({ ok: true, model: 'gemini-4-hydrogen' });
    });

    it('chat() échoue immédiatement sur 403 / API_KEY_INVALID sans boucle de repli inutile', async () => {
        fetchSpy = vi.fn().mockResolvedValueOnce(
            new Response(JSON.stringify({ error: { message: 'API key not valid.' } }), { status: 400 }),
        );
        vi.stubGlobal('fetch', fetchSpy);

        await expect(chat([{ role: 'user', content: 'salut' }], 'proxy-session')).rejects.toThrow(/API key not valid/i);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('chat() échoue immédiatement sur 429 budget_cap_reached (aiSpendGuard)', async () => {
        fetchSpy = vi.fn().mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    error: { type: 'budget_cap_reached', message: 'Monthly AI spend cap reached.' },
                    budget: { month: '2026-12', appSpendCad: 5, appCapCad: 5 },
                }),
                { status: 429 },
            ),
        );
        vi.stubGlobal('fetch', fetchSpy);

        await expect(chat([{ role: 'user', content: 'salut' }], 'proxy-session')).rejects.toThrow(/Plafond mensuel IA atteint/i);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('testerCleApiGemini() passe par /api/ai/generate sans fuiter de clé dans l\'URL ni x-goog-api-key', async () => {
        const res = await testerCleApiGemini('proxy-session');
        expect(res).toEqual({ ok: true, model: 'gemini-4-neon' });
        const call = fetchSpy.mock.calls[0] as unknown[];
        expect(targetOf(call)).toBe('/api/ai/generate');
        expect(headersOf(call).get('x-goog-api-key')).toBeNull();
    });

    it('chat() ignore les blocs thought: true de Gemini 4 pour ne retourner que la réponse finale', async () => {
        fetchSpy = vi.fn().mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    ok: true,
                    response: {
                        candidates: [{
                            content: {
                                parts: [
                                    { thought: true, text: 'Réflexion interne à ne pas mêler au JSON' },
                                    { text: '{"summary":"OK","proposals":[]}' },
                                ],
                            },
                            finishReason: 'STOP',
                        }],
                    },
                }),
                { status: 200 },
            ),
        );
        vi.stubGlobal('fetch', fetchSpy);

        const text = await chat([{ role: 'user', content: 'Optimise' }], 'proxy-session');
        expect(text).toBe('{"summary":"OK","proposals":[]}');
    });
});
