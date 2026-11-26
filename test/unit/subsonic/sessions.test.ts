import { describe, expect, it } from 'vitest';
import { sealJson, unsealJson } from '../../../api-ts/subsonic/crypto.js';
import {
    isQqSessionExpired, kvConfigured, loadSessionFromKv, saveSessionToKv, sealBridgeSession,
    unsealBridgeSession, type SubsonicEnv,
} from '../../../api-ts/subsonic/sessions.js';

// test/unit/subsonic/sessions.test.ts
// 桥接会话：密封 token 的往返与过期、KV 两模式的存取。

const env: SubsonicEnv = {
    SUBSONIC_PASSWORD: 'test-password',
    QQ_SESSION_SECRET: 'test-qq-session-secret-for-unit-tests',
    KV_REST_API_URL: 'https://kv.test',
    KV_REST_API_TOKEN: 'kv-token',
};

const jsonOk = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

describe('bridge session sealing', () => {
    it('round-trips a session through seal/unseal', async () => {
        const token = await sealBridgeSession(env, {
            qqToken: 'qq-token',
            qqExpiresAt: Date.now() + 1000,
            neteaseCookie: 'MUSIC_U=abc',
            neteaseUserId: 42,
        });
        expect(token).not.toBeNull();
        await expect(unsealBridgeSession(env, token!)).resolves.toEqual({
            qqToken: 'qq-token',
            qqExpiresAt: expect.any(Number),
            neteaseCookie: 'MUSIC_U=abc',
            neteaseUserId: 42,
        });
    });

    it('rejects a token sealed with a different secret', async () => {
        const token = await sealBridgeSession(env, { qqToken: 'qq-token' });
        await expect(unsealBridgeSession({ ...env, QQ_SESSION_SECRET: 'other-secret' }, token!)).resolves.toBeNull();
    });

    it('rejects an expired sealed payload', async () => {
        const token = await sealJson(env.QQ_SESSION_SECRET!, 'folia-subsonic-bridge-v1', { qqToken: 'x' }, -1000);
        await expect(unsealJson(env.QQ_SESSION_SECRET!, 'folia-subsonic-bridge-v1', token)).resolves.toBeNull();
    });

    it('cannot seal without QQ_SESSION_SECRET', async () => {
        await expect(sealBridgeSession({ SUBSONIC_PASSWORD: 'p' }, { qqToken: 'x' })).resolves.toBeNull();
    });

    it('detects an expired QQ session from its stored expiry', () => {
        expect(isQqSessionExpired({ qqExpiresAt: Date.now() - 1000 })).toBe(true);
        expect(isQqSessionExpired({ qqExpiresAt: Date.now() + 1000 })).toBe(false);
        expect(isQqSessionExpired({})).toBe(false);
    });
});

describe('KV session store', () => {
    it('reports kvConfigured only when both KV variables are set', () => {
        expect(kvConfigured(env)).toBe(true);
        expect(kvConfigured({})).toBe(false);
        expect(kvConfigured({ KV_REST_API_URL: 'https://kv.test' })).toBe(false);
    });

    it('loads a stored session and merges on save', async () => {
        const calls: string[] = [];
        let stored = JSON.stringify({ qqToken: 'old-token', neteaseCookie: 'MUSIC_U=old' });
        const fetchMock = (async (url: string) => {
            calls.push(url);
            if (url.includes('/get/')) return jsonOk({ result: stored });
            if (url.includes('/set/')) {
                stored = decodeURIComponent(url.split('/set/subsonic:bridge-session:v1/')[1] ?? '');
                return jsonOk({ result: 'OK' });
            }
            return jsonOk({});
        }) as unknown as typeof fetch;

        await expect(loadSessionFromKv(env, fetchMock)).resolves.toEqual({
            qqToken: 'old-token',
            neteaseCookie: 'MUSIC_U=old',
        });
        expect(await saveSessionToKv(env, { qqToken: 'new-token' }, fetchMock)).toBe(true);
        expect(JSON.parse(stored)).toEqual({ qqToken: 'new-token', neteaseCookie: 'MUSIC_U=old' });
        expect(calls[0]).toContain('https://kv.test/get/');
        expect(calls.some((url) => url.includes('/set/'))).toBe(true);
    });

    it('returns an empty session when KV has nothing or the value is not JSON', async () => {
        const emptyFetch = (async () => jsonOk({ result: null })) as unknown as typeof fetch;
        await expect(loadSessionFromKv(env, emptyFetch)).resolves.toEqual({});
        const badFetch = (async () => jsonOk({ result: 'not-json{' })) as unknown as typeof fetch;
        await expect(loadSessionFromKv(env, badFetch)).resolves.toEqual({});
    });

    it('returns an empty session and false save when KV is not configured', async () => {
        const fetchMock = (async () => jsonOk({})) as unknown as typeof fetch;
        await expect(loadSessionFromKv({}, fetchMock)).resolves.toEqual({});
        expect(await saveSessionToKv({}, { qqToken: 'x' }, fetchMock)).toBe(false);
    });
});
