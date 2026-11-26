// api-ts/subsonic/sessions.ts
// 桥接会话：QQ 的密封会话 token 与网易云的 cookie。
// 存两处：优先 Vercel KV（Upstash REST），没配 KV 时退回“密封 token 当密码”模式 ——
// 会话封进 Coda 密码栏里那串长 token，桥接每次请求现解。
// 这里只管存取与密封，不管鉴权（见 auth.ts）；secret 与 token 的值永不进日志。
import { BRIDGE_KEY_LABEL, sealJson, unsealJson } from './crypto.js';
/** 桥接 token（密封会话）的有效期：QQ 会话本身约 3 天，这里给 30 天，过期靠会话自己先到。 */
export const BRIDGE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const KV_KEY = 'subsonic:bridge-session:v1';
export function kvConfigured(env) {
    return Boolean(env.KV_REST_API_URL && env.KV_REST_API_TOKEN);
}
export function kvBase(env) {
    return String(env.KV_REST_API_URL).replace(/\/$/, '');
}
/** 把会话封成可粘贴进 Coda 密码栏的长 token；没 secret 封不了时回 null。 */
export async function sealBridgeSession(env, session) {
    if (!env.QQ_SESSION_SECRET)
        return null;
    return sealJson(env.QQ_SESSION_SECRET, BRIDGE_KEY_LABEL, { ...session }, BRIDGE_TOKEN_TTL_MS);
}
/** 解开 Coda 密码栏里的桥接 token；解不开、过期都回 null。 */
export async function unsealBridgeSession(env, token) {
    if (!env.QQ_SESSION_SECRET)
        return null;
    const payload = await unsealJson(env.QQ_SESSION_SECRET, BRIDGE_KEY_LABEL, token);
    if (!payload)
        return null;
    const session = {};
    if (typeof payload.qqToken === 'string' && payload.qqToken)
        session.qqToken = payload.qqToken;
    if (typeof payload.qqExpiresAt === 'number' && Number.isFinite(payload.qqExpiresAt))
        session.qqExpiresAt = payload.qqExpiresAt;
    if (typeof payload.neteaseCookie === 'string' && payload.neteaseCookie)
        session.neteaseCookie = payload.neteaseCookie;
    if (typeof payload.neteaseUserId === 'number' && Number.isFinite(payload.neteaseUserId))
        session.neteaseUserId = payload.neteaseUserId;
    return session;
}
const kvFetch = async (env, path, fetchImpl) => {
    const response = await fetchImpl(`${kvBase(env)}${path}`, {
        headers: { Authorization: `Bearer ${env.KV_REST_API_TOKEN}` },
    });
    if (!response.ok)
        return null;
    try {
        return await response.json();
    }
    catch {
        return null;
    }
};
/** 从 KV 读会话；没配 KV、读不到、存的不是 JSON 都回空会话（不抛错）。 */
export async function loadSessionFromKv(env, fetchImpl = fetch) {
    if (!kvConfigured(env))
        return {};
    const body = await kvFetch(env, `/get/${KV_KEY}`, fetchImpl);
    const raw = body?.result;
    if (typeof raw !== 'string' || !raw)
        return {};
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
            return {};
        const record = parsed;
        const session = {};
        if (typeof record.qqToken === 'string' && record.qqToken)
            session.qqToken = record.qqToken;
        if (typeof record.qqExpiresAt === 'number' && Number.isFinite(record.qqExpiresAt))
            session.qqExpiresAt = record.qqExpiresAt;
        if (typeof record.neteaseCookie === 'string' && record.neteaseCookie)
            session.neteaseCookie = record.neteaseCookie;
        if (typeof record.neteaseUserId === 'number' && Number.isFinite(record.neteaseUserId))
            session.neteaseUserId = record.neteaseUserId;
        return session;
    }
    catch {
        return {};
    }
}
/** 会话写进 KV（与已存的合并，只覆盖给出的字段）；没配 KV 或写失败回 false。 */
export async function saveSessionToKv(env, patch, fetchImpl = fetch) {
    if (!kvConfigured(env))
        return false;
    const current = await loadSessionFromKv(env, fetchImpl);
    const merged = { ...current, ...patch };
    const body = await kvFetch(env, `/set/${KV_KEY}/${encodeURIComponent(JSON.stringify(merged))}`, fetchImpl);
    return body?.result === 'OK';
}
/** QQ 会话是不是已经过了后端给的过期时间（没给过期时间时当作未过期，交给后端判断）。 */
export function isQqSessionExpired(session, nowMs = Date.now()) {
    return typeof session.qqExpiresAt === 'number' && session.qqExpiresAt <= nowMs;
}
