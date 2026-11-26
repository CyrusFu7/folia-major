// api-ts/subsonic/sessions.ts
// 桥接会话：QQ 的密封会话 token 与网易云的 cookie。
// 存两处：优先 Vercel KV（Upstash REST），没配 KV 时用 Vercel Blob（REST API，
// `BLOB_READ_WRITE_TOKEN` 由 Vercel 连 Blob store 时自动发到项目环境变量）；
// 两者都没配才退回“密封 token 当密码”模式 —— 会话封进 Coda 密码栏里那串长 token，
// 桥接每次请求现解。
// Blob store 是公开的，所以存进去的会话先用 QQ_SESSION_SECRET 另行密封（与桥接 token
// 标签不同，互不通用），路径名也由 secret 派生、猜不出来；没 secret 存不了 Blob。
// 这里只管存取与密封，不管鉴权（见 auth.ts）；secret 与 token 的值永不进日志。

import { BLOB_SESSION_KEY_LABEL, BRIDGE_KEY_LABEL, sealJson, sha256Hex, unsealJson } from './crypto.js';

export interface BridgeSession {
    /** QQ 后端发的密封会话 token（`X-QQ-Session` 头的值）。 */
    qqToken?: string;
    /** QQ 会话过期时间（毫秒 epoch，后端 verify 回包里的 expiresAt）。 */
    qqExpiresAt?: number;
    /** 网易云登录 cookie（`?cookie=` 的值）。 */
    neteaseCookie?: string;
    /** 网易云账号 id（取喜欢的歌、歌单用）。 */
    neteaseUserId?: number;
}

export interface SubsonicEnv {
    SUBSONIC_USER?: string;
    SUBSONIC_PASSWORD?: string;
    QQ_API_BASE?: string;
    NETEASE_API_BASE?: string;
    KV_REST_API_URL?: string;
    KV_REST_API_TOKEN?: string;
    BLOB_READ_WRITE_TOKEN?: string;
    QQ_SESSION_SECRET?: string;
    QQ_SESSION_SECRET_PREVIOUS?: string;
}

/** 桥接 token（密封会话）的有效期：QQ 会话本身约 3 天，这里给 30 天，过期靠会话自己先到。 */
export const BRIDGE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 服务端密封剩不到这么久时，读一次就顺手重封：长期不碰设置页也不会静默丢会话。 */
const BLOB_SESSION_REFRESH_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

const KV_KEY = 'subsonic:bridge-session:v1';

// Vercel Blob REST API（@vercel/blob 1.x 的实际调用约定，见其 SDK 源码）：
// base `https://vercel.com/api/blob`，`x-api-version: 11`，Bearer 认证用
// `BLOB_READ_WRITE_TOKEN`。PUT 上传用 `/?pathname=` + `x-add-random-suffix: 0` +
// `x-allow-overwrite: 1`；读先 LIST `/?prefix=` 拿公开 URL，再 GET 那个 URL。
const BLOB_API_BASE = 'https://vercel.com/api/blob';
const BLOB_API_VERSION = '11';
const BLOB_PATH_PREFIX = 'subsonic/sessions/';

/** Blob 会话存储可用：token 与 secret 都要有（没 secret 封不了、也派生不出路径名）。 */
export function blobConfigured(env: SubsonicEnv): boolean {
    return Boolean(env.BLOB_READ_WRITE_TOKEN && env.QQ_SESSION_SECRET);
}

/** 有任一服务端会话存储可用（KV 优先于 Blob）。 */
export function serverStorageConfigured(env: SubsonicEnv): boolean {
    return kvConfigured(env) || blobConfigured(env);
}

/** Blob 会话对象路径名：由 secret 派生，知道 secret 才算得出来，猜不到。 */
async function blobSessionPathname(env: SubsonicEnv): Promise<string> {
    const digest = await sha256Hex(`folia-subsonic-blob-session-path:${env.QQ_SESSION_SECRET}`);
    return `${BLOB_PATH_PREFIX}${digest.slice(0, 32)}.json`;
}

const blobHeaders = (env: SubsonicEnv): Record<string, string> => ({
    Authorization: `Bearer ${env.BLOB_READ_WRITE_TOKEN}`,
    'x-api-version': BLOB_API_VERSION,
});

/** 只留已知的会话字段：密封载荷里多出来的键不进会话（与桥接 token 的校验同一份）。 */
function pickSessionFields(payload: Record<string, unknown>): BridgeSession {
    const session: BridgeSession = {};
    if (typeof payload.qqToken === 'string' && payload.qqToken) session.qqToken = payload.qqToken;
    if (typeof payload.qqExpiresAt === 'number' && Number.isFinite(payload.qqExpiresAt)) session.qqExpiresAt = payload.qqExpiresAt;
    if (typeof payload.neteaseCookie === 'string' && payload.neteaseCookie) session.neteaseCookie = payload.neteaseCookie;
    if (typeof payload.neteaseUserId === 'number' && Number.isFinite(payload.neteaseUserId)) session.neteaseUserId = payload.neteaseUserId;
    return session;
}

export function kvConfigured(env: SubsonicEnv): boolean {
    return Boolean(env.KV_REST_API_URL && env.KV_REST_API_TOKEN);
}

export function kvBase(env: SubsonicEnv): string {
    return String(env.KV_REST_API_URL).replace(/\/$/, '');
}

/** 把会话封成可粘贴进 Coda 密码栏的长 token；没 secret 封不了时回 null。 */
export async function sealBridgeSession(env: SubsonicEnv, session: BridgeSession): Promise<string | null> {
    if (!env.QQ_SESSION_SECRET) return null;
    return sealJson(env.QQ_SESSION_SECRET, BRIDGE_KEY_LABEL, { ...session }, BRIDGE_TOKEN_TTL_MS);
}

/** 解开 Coda 密码栏里的桥接 token；解不开、过期都回 null。 */
export async function unsealBridgeSession(env: SubsonicEnv, token: string): Promise<BridgeSession | null> {
    if (!env.QQ_SESSION_SECRET) return null;
    const payload = await unsealJson(env.QQ_SESSION_SECRET, BRIDGE_KEY_LABEL, token);
    if (!payload) return null;
    return pickSessionFields(payload);
}

const kvFetch = async (env: SubsonicEnv, path: string, fetchImpl: typeof fetch): Promise<unknown> => {
    const response = await fetchImpl(`${kvBase(env)}${path}`, {
        headers: { Authorization: `Bearer ${env.KV_REST_API_TOKEN}` },
    });
    if (!response.ok) return null;
    try {
        return await response.json();
    } catch {
        return null;
    }
};

/** 从 KV 读会话；没配 KV、读不到、存的不是 JSON 都回空会话（不抛错）。 */
export async function loadSessionFromKv(env: SubsonicEnv, fetchImpl: typeof fetch = fetch): Promise<BridgeSession> {
    if (!kvConfigured(env)) return {};
    const body = await kvFetch(env, `/get/${KV_KEY}`, fetchImpl) as { result?: unknown } | null;
    const raw = body?.result;
    if (typeof raw !== 'string' || !raw) return {};
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const record = parsed as Record<string, unknown>;
        const session: BridgeSession = {};
        if (typeof record.qqToken === 'string' && record.qqToken) session.qqToken = record.qqToken;
        if (typeof record.qqExpiresAt === 'number' && Number.isFinite(record.qqExpiresAt)) session.qqExpiresAt = record.qqExpiresAt;
        if (typeof record.neteaseCookie === 'string' && record.neteaseCookie) session.neteaseCookie = record.neteaseCookie;
        if (typeof record.neteaseUserId === 'number' && Number.isFinite(record.neteaseUserId)) session.neteaseUserId = record.neteaseUserId;
        return session;
    } catch {
        return {};
    }
}

/** 会话写进 KV（与已存的合并，只覆盖给出的字段）；没配 KV 或写失败回 false。 */
export async function saveSessionToKv(env: SubsonicEnv, patch: BridgeSession, fetchImpl: typeof fetch = fetch): Promise<boolean> {
    if (!kvConfigured(env)) return false;
    const current = await loadSessionFromKv(env, fetchImpl);
    const merged: BridgeSession = { ...current, ...patch };
    const body = await kvFetch(env, `/set/${KV_KEY}/${encodeURIComponent(JSON.stringify(merged))}`, fetchImpl) as { result?: unknown } | null;
    return body?.result === 'OK';
}

/** 从 Blob 读密封会话并解开：返回会话与密封的过期时间；没配、读不到、解不开都回 null（不抛错）。 */
async function readBlobSession(
    env: SubsonicEnv,
    fetchImpl: typeof fetch = fetch,
): Promise<{ session: BridgeSession; expiresAt: number } | null> {
    if (!blobConfigured(env)) return null;
    // blobConfigured 已保证 secret 存在；这里再取一次是让类型收窄，不用 `!` 断言。
    const secret = env.QQ_SESSION_SECRET;
    if (!secret) return null;
    try {
        const pathname = await blobSessionPathname(env);
        const listResponse = await fetchImpl(`${BLOB_API_BASE}/?prefix=${encodeURIComponent(pathname)}`, {
            headers: blobHeaders(env),
        });
        if (!listResponse.ok) return null;
        const listBody: unknown = await listResponse.json().catch(() => null);
        const blobs = (listBody as { blobs?: unknown } | null)?.blobs;
        const first: unknown = Array.isArray(blobs) ? blobs[0] : undefined;
        const url = (first as { url?: unknown } | undefined)?.url;
        if (typeof url !== 'string' || !url) return null;
        const getResponse = await fetchImpl(url);
        if (!getResponse.ok) return null;
        const sealed = await getResponse.text().catch(() => '');
        if (!sealed) return null;
        const payload = await unsealJson(secret, BLOB_SESSION_KEY_LABEL, sealed);
        if (!payload) return null;
        const expiresAt = payload.exp;
        if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
        return { session: pickSessionFields(payload), expiresAt };
    } catch {
        return null;
    }
}

/** 会话密封后写进 Blob（只写，不读、不合并）；没配或写失败回 false。 */
async function putBlobSession(
    env: SubsonicEnv,
    session: BridgeSession,
    fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
    if (!blobConfigured(env)) return false;
    const secret = env.QQ_SESSION_SECRET;
    if (!secret) return false;
    try {
        const sealed = await sealJson(secret, BLOB_SESSION_KEY_LABEL, { ...session }, BRIDGE_TOKEN_TTL_MS);
        const pathname = await blobSessionPathname(env);
        const response = await fetchImpl(`${BLOB_API_BASE}/?pathname=${encodeURIComponent(pathname)}`, {
            method: 'PUT',
            headers: {
                ...blobHeaders(env),
                'x-add-random-suffix': '0',
                'x-allow-overwrite': '1',
                'x-content-type': 'application/json',
            },
            body: sealed,
        });
        return response.ok;
    } catch {
        return false;
    }
}

/** 从 Blob 读会话：没配、读不到、解不开都回空会话（不抛错）。密封剩不到 7 天时顺手重封一次，写失败也不影响这次读到的会话。 */
export async function loadSessionFromBlob(env: SubsonicEnv, fetchImpl: typeof fetch = fetch): Promise<BridgeSession> {
    const read = await readBlobSession(env, fetchImpl);
    if (!read) return {};
    if (Object.keys(read.session).length > 0 && read.expiresAt - Date.now() < BLOB_SESSION_REFRESH_THRESHOLD_MS) {
        await putBlobSession(env, read.session, fetchImpl);
    }
    return read.session;
}

/** 会话写进 Blob（与已存的合并，只覆盖给出的字段；内容先密封再上传）；没配或写失败回 false。 */
export async function saveSessionToBlob(env: SubsonicEnv, patch: BridgeSession, fetchImpl: typeof fetch = fetch): Promise<boolean> {
    if (!blobConfigured(env)) return false;
    const read = await readBlobSession(env, fetchImpl);
    const merged: BridgeSession = { ...(read?.session ?? {}), ...patch };
    return putBlobSession(env, merged, fetchImpl);
}

/** 从服务端读会话：KV 优先，没配 KV 用 Blob，两者都没配回空会话。 */
export async function loadSession(env: SubsonicEnv, fetchImpl: typeof fetch = fetch): Promise<BridgeSession> {
    if (kvConfigured(env)) return loadSessionFromKv(env, fetchImpl);
    if (blobConfigured(env)) return loadSessionFromBlob(env, fetchImpl);
    return {};
}

/** 会话写进服务端（与已存的合并，只覆盖给出的字段）；没配服务端存储回 false。 */
export async function saveSession(env: SubsonicEnv, patch: BridgeSession, fetchImpl: typeof fetch = fetch): Promise<boolean> {
    if (kvConfigured(env)) return saveSessionToKv(env, patch, fetchImpl);
    if (blobConfigured(env)) return saveSessionToBlob(env, patch, fetchImpl);
    return false;
}

/** QQ 会话是不是已经过了后端给的过期时间（没给过期时间时当作未过期，交给后端判断）。 */
export function isQqSessionExpired(session: BridgeSession, nowMs: number = Date.now()): boolean {
    return typeof session.qqExpiresAt === 'number' && session.qqExpiresAt <= nowMs;
}
