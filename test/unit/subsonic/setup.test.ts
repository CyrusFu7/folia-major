import { describe, expect, it } from 'vitest';
import { handleSetupRequest } from '../../../api-ts/subsonic/setup.js';
import { sealJson, SETUP_KEY_LABEL } from '../../../api-ts/subsonic/crypto.js';
import type { SubsonicEnv } from '../../../api-ts/subsonic/sessions.js';
import { createFakeBlobFetch } from './fakeBlob.js';

// test/unit/subsonic/setup.test.ts
// 设置页：密码换 setup token、状态读取、保存（KV 与 token 两种模式）。

const env: SubsonicEnv = {
    SUBSONIC_USER: 'cyrus',
    SUBSONIC_PASSWORD: 'test-password',
    QQ_SESSION_SECRET: 'test-qq-session-secret-for-unit-tests',
    QQ_API_BASE: 'https://qq.test/api/qq',
    NETEASE_API_BASE: 'https://ne.test',
    KV_REST_API_URL: 'https://kv.test',
    KV_REST_API_TOKEN: 'kv-token',
};

const post = (action: string, body?: unknown, token?: string) => new Request(
    `https://host/api/subsonic-setup?action=${action}`,
    {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
    },
);

const mockFetch = (async (rawUrl: string) => {
    const url = new URL(rawUrl);
    const jsonOk = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body });
    if (url.origin === 'https://kv.test') {
        if (url.pathname.startsWith('/get/')) {
            return jsonOk({ result: JSON.stringify({ qqToken: 'qq-session', qqExpiresAt: Date.now() + 3600000, neteaseCookie: 'MUSIC_U=abc' }) });
        }
        if (url.pathname.startsWith('/set/')) return jsonOk({ result: 'OK' });
        return jsonOk({}, 404);
    }
    if (url.origin === 'https://qq.test' && url.pathname === '/api/qq/login/status') {
        return jsonOk({ data: { profile: { nickname: 'QQ用户', str_musicid: '123' } } });
    }
    if (url.origin === 'https://ne.test' && url.pathname === '/login/status') {
        return jsonOk({ data: { profile: { nickname: 'NE用户', userId: 99 } } });
    }
    return jsonOk({}, 404);
}) as unknown as typeof fetch;

const setupToken = async (): Promise<string> => sealJson(
    env.QQ_SESSION_SECRET!,
    SETUP_KEY_LABEL,
    { kind: 'setup' },
    30 * 60_000,
);

describe('setup page', () => {
    it('serves the HTML page on GET without an action', async () => {
        const response = await handleSetupRequest(new Request('https://host/api/subsonic-setup'), env, mockFetch);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/html');
        const html = await response.text();
        expect(html).toContain('Folia 桥接设置');
        expect(html).toContain('QQ 音乐登录');
        expect(html).toContain('网易云音乐登录');
        expect(html).not.toContain('test-password');
    });

    it('exchanges the Subsonic password for a setup token, and rejects a wrong one', async () => {
        const ok = await handleSetupRequest(post('token', { password: 'test-password' }), env, mockFetch);
        expect(ok.status).toBe(200);
        const okBody = await ok.json() as { token?: string };
        expect(typeof okBody.token).toBe('string');
        const bad = await handleSetupRequest(post('token', { password: 'wrong' }), env, mockFetch);
        expect(bad.status).toBe(401);
    });

    it('reports login status from the KV-stored session', async () => {
        const token = await setupToken();
        const response = await handleSetupRequest(post('status', {}, token), env, mockFetch);
        expect(response.status).toBe(200);
        const body = await response.json() as {
            mode: string;
            qq: { loggedIn: boolean; nickname?: string };
            netease: { loggedIn: boolean; nickname?: string };
        };
        expect(body.mode).toBe('kv');
        expect(body.qq).toEqual({ loggedIn: true, nickname: 'QQ用户', userId: '123', expiresAt: expect.any(Number) });
        expect(body.netease).toEqual({ loggedIn: true, nickname: 'NE用户', userId: 99 });
    });

    it('rejects status without a setup token', async () => {
        const response = await handleSetupRequest(post('status', {}), env, mockFetch);
        expect(response.status).toBe(401);
    });

    it('saves to KV in kv mode and returns a bridge token in token mode', async () => {
        const token = await setupToken();
        const kvResponse = await handleSetupRequest(
            post('save', { qqToken: 'new-qq-token' }, token), env, mockFetch,
        );
        expect(kvResponse.status).toBe(200);
        expect(await kvResponse.json()).toEqual({ mode: 'kv', saved: true });

        const tokenModeEnv: SubsonicEnv = { ...env, KV_REST_API_URL: undefined, KV_REST_API_TOKEN: undefined };
        const tokenResponse = await handleSetupRequest(
            post('save', { qqToken: 'new-qq-token', neteaseCookie: 'MUSIC_U=x' }, token), tokenModeEnv, mockFetch,
        );
        expect(tokenResponse.status).toBe(200);
        const body = await tokenResponse.json() as { mode: string; bridgeToken?: string };
        expect(body.mode).toBe('token');
        expect(typeof body.bridgeToken).toBe('string');
    });

    it('merges sessions across two saves in token mode instead of overwriting', async () => {
        const { unsealBridgeSession } = await import('../../../api-ts/subsonic/sessions.js');
        const token = await setupToken();
        const tokenModeEnv: SubsonicEnv = { ...env, KV_REST_API_URL: undefined, KV_REST_API_TOKEN: undefined };
        const first = await handleSetupRequest(
            post('save', { qqToken: 'qq-token' }, token), tokenModeEnv, mockFetch,
        );
        const firstBody = await first.json() as { bridgeToken: string };
        const second = await handleSetupRequest(
            post('save', { neteaseCookie: 'MUSIC_U=x', bridgeToken: firstBody.bridgeToken }, token), tokenModeEnv, mockFetch,
        );
        const secondBody = await second.json() as { bridgeToken: string };
        await expect(unsealBridgeSession(tokenModeEnv, secondBody.bridgeToken)).resolves.toEqual({
            qqToken: 'qq-token',
            neteaseCookie: 'MUSIC_U=x',
        });
    });

    it('proxies the NetEase QR key request', async () => {
        const qrFetch = (async (rawUrl: string) => {
            if (rawUrl.includes('/login/qr/key')) {
                return { ok: true, status: 200, json: async () => ({ code: 200, data: { unikey: 'qr-key-1' } }) };
            }
            return mockFetch(rawUrl);
        }) as unknown as typeof fetch;
        const token = await setupToken();
        const response = await handleSetupRequest(post('netease-qr-key', {}, token), env, qrFetch);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ code: 200, data: { unikey: 'qr-key-1' } });
    });

    it('saves to Blob in blob mode and merges across two saves without a bridge token', async () => {
        const fake = createFakeBlobFetch();
        const blobFetch = (async (rawUrl: string, init?: unknown) => (
            rawUrl.includes('vercel.com/api/blob') || rawUrl.includes('fake.public.blob.vercel-storage.com')
                ? fake.fetch(rawUrl, init as never)
                : mockFetch(rawUrl)
        )) as unknown as typeof fetch;
        const blobEnv: SubsonicEnv = {
            ...env,
            KV_REST_API_URL: undefined,
            KV_REST_API_TOKEN: undefined,
            BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_test_store_testtoken',
        };
        const token = await setupToken();
        const first = await handleSetupRequest(post('save', { qqToken: 'new-qq-token' }, token), blobEnv, blobFetch);
        expect(first.status).toBe(200);
        expect(await first.json()).toEqual({ mode: 'blob', saved: true });
        // 第二次登录网易云时不带 bridgeToken：服务端合并，QQ 会话不能丢（M2 的根因修复）。
        const second = await handleSetupRequest(post('save', { neteaseCookie: 'MUSIC_U=x' }, token), blobEnv, blobFetch);
        expect(second.status).toBe(200);
        expect(await second.json()).toEqual({ mode: 'blob', saved: true });
        const status = await handleSetupRequest(post('status', {}, token), blobEnv, blobFetch);
        expect(status.status).toBe(200);
        const body = await status.json() as {
            mode: string;
            qq: { loggedIn: boolean };
            netease: { loggedIn: boolean };
        };
        expect(body.mode).toBe('blob');
        expect(body.qq.loggedIn).toBe(true);
        expect(body.netease.loggedIn).toBe(true);
    });

    it('serves the page with the token-restore input, nickname escaping, QR timeout and blob mode text', async () => {
        const response = await handleSetupRequest(new Request('https://host/api/subsonic-setup'), env, mockFetch);
        const html = await response.text();
        expect(html).toContain('id="pasteToken"');
        expect(html).toContain('id="loadTokenBtn"');
        expect(html).toContain('subsonic-bridge-token');
        expect(html).toContain('escapeHtml');
        expect(html).toContain('qrPolls');
        expect(html).toContain('服务端保存（Blob）');
        expect(html).toContain('最多取 1000 首');
        expect(html).toContain('粘贴已有的桥接 token');
    });
});
