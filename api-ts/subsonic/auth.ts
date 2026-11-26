// api-ts/subsonic/auth.ts
// Subsonic 鉴权：标准 `u`/`p`（明文密码）或 `t`/`s`（token + salt，MD5(password + salt)）。
// 只认一个固定账号（用户名默认 `cyrus`，`SUBSONIC_USER` 可覆盖）。
// `SUBSONIC_PASSWORD` 没配时直接拒绝 —— fail closed，不放行任何请求。
// 密码栏还可以填密封桥接 token（无服务端存储时的“token 当密码”模式）：
// 先比环境密码，比不上再试着解开它 —— 解得开就是合法凭证，同时把里面的会话交出去。

import { sha256Hex } from './crypto.js';
import { md5Hex } from './md5.js';
import { unsealBridgeSession, type BridgeSession, type SubsonicEnv } from './sessions.js';

export type AuthResult =
    | { ok: true; username: string; session: BridgeSession }
    | { ok: false; code: number; message: string };

const WRONG_CREDENTIALS: AuthResult = { ok: false, code: 40, message: 'Wrong username or password' };

/**
 * 常量时间比较：先把两边都 SHA-256 成定长摘要再逐字节比 —— 长度不同也不会
 * 提前返回，调用方传进来的明文长度（比如环境密码的长度）不从耗时里泄露。
 */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
    const [digestA, digestB] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
    let diff = 0;
    for (let i = 0; i < digestA.length; i += 1) diff |= digestA.charCodeAt(i) ^ digestB.charCodeAt(i);
    return diff === 0;
}

export async function authenticateSubsonic(params: URLSearchParams, env: SubsonicEnv): Promise<AuthResult> {
    const expectedUser = env.SUBSONIC_USER || 'cyrus';
    const password = env.SUBSONIC_PASSWORD;
    if (!password) return WRONG_CREDENTIALS;

    const username = params.get('u');
    if (!username || username !== expectedUser) return WRONG_CREDENTIALS;

    const plain = params.get('p');
    if (plain !== null) {
        if (await timingSafeEqual(plain, password)) return { ok: true, username, session: {} };
        const tokenSession = await unsealBridgeSession(env, plain);
        if (tokenSession) return { ok: true, username, session: tokenSession };
        return WRONG_CREDENTIALS;
    }

    const token = params.get('t');
    const salt = params.get('s');
    if (token !== null && salt !== null) {
        if (await timingSafeEqual(token, md5Hex(password + salt))) return { ok: true, username, session: {} };
        return WRONG_CREDENTIALS;
    }

    return WRONG_CREDENTIALS;
}
