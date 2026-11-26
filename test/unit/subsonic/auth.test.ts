import { describe, expect, it } from 'vitest';
import { authenticateSubsonic, timingSafeEqual } from '../../../api-ts/subsonic/auth.js';
import { md5Hex } from '../../../api-ts/subsonic/md5.js';
import { sealBridgeSession, type SubsonicEnv } from '../../../api-ts/subsonic/sessions.js';

// test/unit/subsonic/auth.test.ts
// Subsonic 鉴权：u/p、t/s（MD5）、密封 token 当密码、以及 fail closed。

const env: SubsonicEnv = {
    SUBSONIC_USER: 'cyrus',
    SUBSONIC_PASSWORD: 'test-password',
    QQ_SESSION_SECRET: 'test-qq-session-secret-for-unit-tests',
};

const params = (entries: Record<string, string>): URLSearchParams => new URLSearchParams(entries);

describe('authenticateSubsonic', () => {
    it('accepts the configured username and password', async () => {
        const result = await authenticateSubsonic(params({ u: 'cyrus', p: 'test-password' }), env);
        expect(result).toEqual({ ok: true, username: 'cyrus', session: {} });
    });

    it('accepts the default username when SUBSONIC_USER is unset', async () => {
        const result = await authenticateSubsonic(
            params({ u: 'cyrus', p: 'test-password' }),
            { SUBSONIC_PASSWORD: 'test-password', QQ_SESSION_SECRET: 's' },
        );
        expect(result.ok).toBe(true);
    });

    it('rejects a wrong username or password', async () => {
        expect((await authenticateSubsonic(params({ u: 'cyrus', p: 'nope' }), env)).ok).toBe(false);
        expect((await authenticateSubsonic(params({ u: 'someone', p: 'test-password' }), env)).ok).toBe(false);
        expect((await authenticateSubsonic(params({ u: 'cyrus' }), env)).ok).toBe(false);
    });

    it('fails closed when SUBSONIC_PASSWORD is not configured', async () => {
        const result = await authenticateSubsonic(
            params({ u: 'cyrus', p: 'anything' }),
            { SUBSONIC_USER: 'cyrus', QQ_SESSION_SECRET: 's' },
        );
        expect(result).toEqual({ ok: false, code: 40, message: 'Wrong username or password' });
    });

    it('accepts token + salt auth (MD5 of password + salt)', async () => {
        const salt = 'randomsalt123';
        const result = await authenticateSubsonic(
            params({ u: 'cyrus', t: md5Hex(`test-password${salt}`), s: salt }),
            env,
        );
        expect(result.ok).toBe(true);
    });

    it('accepts token + salt auth the way Coda builds it: fresh random salt per call', async () => {
        // Coda 只发 t/s（见 NavidromeService.createToken）：每通请求现造一个 salt，
        // t = md5(固定密码 + salt)。固定密码不变，salt 每次不同也要认。
        const salt = `coda-${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const result = await authenticateSubsonic(
            params({ u: 'cyrus', t: md5Hex(`test-password${salt}`), s: salt }),
            env,
        );
        expect(result.ok).toBe(true);
    });

    it('rejects token + salt auth when the password is a bridge token', async () => {
        // 密码学边界：t/s 只把 md5(token + salt) 交给服务端，服务端没见过 token 原文，
        // 就没法验这个 MD5 —— token 当密码只能走明文 p，不能走 t/s。所以 Coda 的密码
        // 必须是固定环境密码，会话走服务端存储（KV/Blob）；这条用例把这条边界钉住。
        const token = await sealBridgeSession(env, { qqToken: 'sealed-qq-token' });
        expect(token).not.toBeNull();
        const salt = 'coda-salt';
        const result = await authenticateSubsonic(
            params({ u: 'cyrus', t: md5Hex(`${token!}${salt}`), s: salt }),
            env,
        );
        expect(result).toEqual({ ok: false, code: 40, message: 'Wrong username or password' });
    });

    it('timingSafeEqual compares digests, so different lengths do not short-circuit', async () => {
        await expect(timingSafeEqual('short', 'a-much-longer-string')).resolves.toBe(false);
        await expect(timingSafeEqual('same', 'same')).resolves.toBe(true);
        await expect(timingSafeEqual('same', 'diff')).resolves.toBe(false);
    });

    it('rejects a token computed from a wrong password', async () => {
        const result = await authenticateSubsonic(
            params({ u: 'cyrus', t: md5Hex(`wrong${'salt'}`), s: 'salt' }),
            env,
        );
        expect(result.ok).toBe(false);
    });

    it('accepts a sealed bridge token as the password and returns its session', async () => {
        const token = await sealBridgeSession(env, { qqToken: 'sealed-qq-token', neteaseCookie: 'MUSIC_U=abc' });
        expect(token).not.toBeNull();
        const result = await authenticateSubsonic(params({ u: 'cyrus', p: token! }), env);
        expect(result).toEqual({
            ok: true,
            username: 'cyrus',
            session: { qqToken: 'sealed-qq-token', neteaseCookie: 'MUSIC_U=abc' },
        });
    });

    it('rejects a tampered bridge token', async () => {
        const token = await sealBridgeSession(env, { qqToken: 'sealed-qq-token' });
        const tampered = `${token!.slice(0, -2)}AA`;
        const result = await authenticateSubsonic(params({ u: 'cyrus', p: tampered }), env);
        expect(result.ok).toBe(false);
    });
});
