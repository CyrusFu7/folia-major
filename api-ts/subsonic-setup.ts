import { handleSetupRequest } from './subsonic/setup.js';
import type { SubsonicEnv } from './subsonic/sessions.js';

// api-ts/subsonic-setup.ts

/**
 * 桥接设置页入口：GET `/api/subsonic-setup` 返回设置页 HTML，
 * POST `?action=...` 走设置页的 JSON API（见 `api-ts/subsonic/setup.ts`）。
 * 跑 Edge Runtime：只用 Web API，零 npm 包、零 `node:*`。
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
    return handleSetupRequest(request, envFromProcess());
}
