import { describe, expect, it } from 'vitest';
import { BLOB_SESSION_KEY_LABEL, sealJson, unsealJson } from '../../../api-ts/subsonic/crypto.js';
import {
    blobConfigured, isQqSessionExpired, kvConfigured, loadSession, loadSessionFromBlob, loadSessionFromKv,
    saveSession, saveSessionToBlob, saveSessionToKv, sealBridgeSession, serverStorageConfigured,
    unsealBridgeSession, type SubsonicEnv,
} from '../../../api-ts/subsonic/sessions.js';
import { createFakeBlobFetch } from './fakeBlob.js';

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

describe('Blob session store', () => {
    const blobEnv: SubsonicEnv = {
        SUBSONIC_PASSWORD: 'test-password',
        QQ_SESSION_SECRET: 'test-qq-session-secret-for-unit-tests',
        BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_test_store_testtoken',
    };

    it('reports blobConfigured only when both the token and the secret are set', () => {
        expect(blobConfigured(blobEnv)).toBe(true);
        expect(blobConfigured({})).toBe(false);
        expect(blobConfigured({ BLOB_READ_WRITE_TOKEN: 't' })).toBe(false);
        expect(blobConfigured({ QQ_SESSION_SECRET: 's' })).toBe(false);
        expect(serverStorageConfigured(blobEnv)).toBe(true);
        expect(serverStorageConfigured({})).toBe(false);
    });

    it('loads a stored session and merges on save through the Blob API', async () => {
        const fake = createFakeBlobFetch();
        expect(await saveSessionToBlob(blobEnv, { qqToken: 'qq-token', neteaseCookie: 'MUSIC_U=old' }, fake.fetch)).toBe(true);
        await expect(loadSessionFromBlob(blobEnv, fake.fetch)).resolves.toEqual({
            qqToken: 'qq-token',
            neteaseCookie: 'MUSIC_U=old',
        });
        expect(await saveSessionToBlob(blobEnv, { qqToken: 'new-token' }, fake.fetch)).toBe(true);
        await expect(loadSessionFromBlob(blobEnv, fake.fetch)).resolves.toEqual({
            qqToken: 'new-token',
            neteaseCookie: 'MUSIC_U=old',
        });
        // LIST + GET 读、PUT 写都走了 Blob REST API，带 Bearer 认证与 api-version。
        expect(fake.calls.some((url) => url.startsWith('https://vercel.com/api/blob/?prefix='))).toBe(true);
        expect(fake.calls.some((url) => url.startsWith('https://vercel.com/api/blob/?pathname='))).toBe(true);
        const putInit = fake.inits.find((init) => (init as { method?: string } | undefined)?.method === 'PUT') as { headers?: Record<string, string> };
        expect(putInit.headers).toMatchObject({
            Authorization: 'Bearer vercel_blob_rw_test_store_testtoken',
            'x-api-version': '11',
            'x-add-random-suffix': '0',
            'x-allow-overwrite': '1',
            'x-content-type': 'application/json',
        });
    });

    it('refreshes a nearly-expired Blob seal on read, but leaves a fresh one alone', async () => {
        const fake = createFakeBlobFetch();
        await saveSessionToBlob(blobEnv, { qqToken: 'qq-token', neteaseCookie: 'MUSIC_U=old' }, fake.fetch);
        const putCount = () => fake.calls.filter((url) => url.includes('?pathname=')).length;
        // 刚存的密封还剩 30 天：读不触发重写。
        expect(putCount()).toBe(1);
        await expect(loadSessionFromBlob(blobEnv, fake.fetch)).resolves.toEqual({
            qqToken: 'qq-token',
            neteaseCookie: 'MUSIC_U=old',
        });
        expect(putCount()).toBe(1);
        // 只剩 1 天的密封：读一次就重封，之后再读也不重复写。
        const [pathname] = [...fake.objects.keys()];
        const shortSeal = await sealJson(
            blobEnv.QQ_SESSION_SECRET!,
            BLOB_SESSION_KEY_LABEL,
            { qqToken: 'qq-token', neteaseCookie: 'MUSIC_U=old' },
            24 * 60 * 60 * 1000,
        );
        fake.objects.set(pathname, shortSeal);
        await expect(loadSessionFromBlob(blobEnv, fake.fetch)).resolves.toEqual({
            qqToken: 'qq-token',
            neteaseCookie: 'MUSIC_U=old',
        });
        expect(putCount()).toBe(2);
        const refreshed = await unsealJson(blobEnv.QQ_SESSION_SECRET!, BLOB_SESSION_KEY_LABEL, fake.objects.get(pathname)!);
        expect(refreshed).not.toBeNull();
        expect((refreshed as { exp: number }).exp).toBeGreaterThan(Date.now() + 29 * 24 * 60 * 60 * 1000);
        await loadSessionFromBlob(blobEnv, fake.fetch);
        expect(putCount()).toBe(2);
    });

    it('stores the session sealed with its own label, not as plaintext or a bridge token', async () => {
        const fake = createFakeBlobFetch();
        await saveSessionToBlob(blobEnv, { qqToken: 'qq-token' }, fake.fetch);
        expect(fake.objects.size).toBe(1);
        const [stored] = [...fake.objects.values()];
        expect(stored).not.toContain('qq-token');
        // 桥接 token 的标签解不开 Blob 里存的东西：两个密封用途互不通用。
        await expect(unsealBridgeSession(blobEnv, stored)).resolves.toBeNull();
        const payload = await unsealJson(blobEnv.QQ_SESSION_SECRET!, BLOB_SESSION_KEY_LABEL, stored);
        expect(payload).toMatchObject({ qqToken: 'qq-token' });
    });

    it('derives the object pathname from the secret, so another secret cannot find it', async () => {
        const fake = createFakeBlobFetch();
        await saveSessionToBlob(blobEnv, { qqToken: 'qq-token' }, fake.fetch);
        expect(fake.objects.size).toBe(1);
        await expect(loadSessionFromBlob(
            { ...blobEnv, QQ_SESSION_SECRET: 'a-different-secret' },
            fake.fetch,
        )).resolves.toEqual({});
    });

    it('returns an empty session when Blob has nothing, the value is garbage, or it is not configured', async () => {
        const fake = createFakeBlobFetch();
        await expect(loadSessionFromBlob(blobEnv, fake.fetch)).resolves.toEqual({});
        await saveSessionToBlob(blobEnv, { qqToken: 'qq-token' }, fake.fetch);
        const [pathname] = [...fake.objects.keys()];
        fake.objects.set(pathname, 'not-a-sealed-payload');
        await expect(loadSessionFromBlob(blobEnv, fake.fetch)).resolves.toEqual({});
        await expect(loadSessionFromBlob({}, fake.fetch)).resolves.toEqual({});
        expect(await saveSessionToBlob({}, { qqToken: 'x' }, fake.fetch)).toBe(false);
    });

    it('unified load/save prefers KV when both are configured, Blob otherwise', async () => {
        const fake = createFakeBlobFetch();
        let kvStored = JSON.stringify({ qqToken: 'kv-token' });
        const kvFetch = (async (url: string) => {
            if (url.includes('/get/')) return jsonOk({ result: kvStored });
            if (url.includes('/set/')) {
                kvStored = decodeURIComponent(url.split('/set/subsonic:bridge-session:v1/')[1] ?? '');
                return jsonOk({ result: 'OK' });
            }
            return jsonOk({});
        }) as unknown as typeof fetch;
        const combined = (async (url: string, init?: unknown) => (
            url.includes('kv.test') ? kvFetch(url) : fake.fetch(url, init as never)
        )) as unknown as typeof fetch;
        const bothEnv: SubsonicEnv = { ...env, BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_test_store_testtoken' };
        await expect(loadSession(bothEnv, combined)).resolves.toEqual({ qqToken: 'kv-token' });
        expect(await saveSession(bothEnv, { qqToken: 'kv-token-2' }, combined)).toBe(true);
        expect(JSON.parse(kvStored)).toEqual({ qqToken: 'kv-token-2' });
        expect(fake.calls.length).toBe(0);

        await expect(loadSession(blobEnv, fake.fetch)).resolves.toEqual({});
        expect(await saveSession(blobEnv, { qqToken: 'blob-token' }, fake.fetch)).toBe(true);
        await expect(loadSession(blobEnv, fake.fetch)).resolves.toEqual({ qqToken: 'blob-token' });

        await expect(loadSession({}, fake.fetch)).resolves.toEqual({});
        expect(await saveSession({}, { qqToken: 'x' }, fake.fetch)).toBe(false);
    });
});
