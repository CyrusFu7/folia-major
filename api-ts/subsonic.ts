import { handleSubsonicRequest, type SubsonicEnv } from './subsonic/handler.js';

// api-ts/subsonic.ts

/**
 * Vercel 上的 Subsonic / OpenSubsonic 桥接入入口（供 Coda 用）。
 *
 * 与 `api-ts/qq.ts` 同款扁平入口：`vercel.json` 先把 `/rest/ping` rewrite 成
 * `/api/subsonic?path=/ping`，再由本文件还原成 handler 认识的端点名。
 * 跑 Edge Runtime：桥接只用 Web API（fetch / crypto.subtle），零 npm 包、零 `node:*`。
 */

export const config = { runtime: 'edge' };

const envFromProcess = (): SubsonicEnv => ({
    SUBSONIC_USER: process.env.SUBSONIC_USER,
    SUBSONIC_PASSWORD: process.env.SUBSONIC_PASSWORD,
    QQ_API_BASE: process.env.QQ_API_BASE,
    NETEASE_API_BASE: process.env.NETEASE_API_BASE,
    KV_REST_API_URL: process.env.KV_REST_API_URL,
    KV_REST_API_TOKEN: process.env.KV_REST_API_TOKEN,
    BLOB_READ_WRITE_TOKEN: process.env.BLOB_READ_WRITE_TOKEN,
    QQ_SESSION_SECRET: process.env.QQ_SESSION_SECRET,
    QQ_SESSION_SECRET_PREVIOUS: process.env.QQ_SESSION_SECRET_PREVIOUS,
});

export default async function handler(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // rewrite 注入的 `path` 是 Subsonic 端点名，其余 query 是调用方原本就带的，要原样透传。
    const params = new URLSearchParams(url.search);
    const path = params.get('path') ?? '';
    params.delete('path');

    const endpoint = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.view$/i, '');
    if (!endpoint) {
        return new Response(JSON.stringify({
            'subsonic-response': {
                status: 'failed',
                version: '1.16.1',
                type: 'folia-subsonic',
                serverVersion: '1.0.0-folia-bridge',
                openSubsonic: true,
                error: { code: 0, message: '缺少接口名，例如 /rest/ping' },
            },
        }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } });
    }
    return handleSubsonicRequest(endpoint, params, envFromProcess());
}
