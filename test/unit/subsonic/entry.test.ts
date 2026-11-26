import { afterEach, describe, expect, it, vi } from 'vitest';
import handler from '../../../api-ts/subsonic.js';

// test/unit/subsonic/entry.test.ts
// Edge 入口：vercel.json rewrite 注入的 path 带客户端的 `.view` 后缀（/rest/ping.view），要去掉再分发。

const subsonicBody = async (response: Response) => {
    const body = await response.json() as { 'subsonic-response': Record<string, unknown> };
    return body['subsonic-response'];
};

const callEntry = (path: string) => handler(new Request(
    `https://host/api/subsonic?path=${path}&u=cyrus&p=test-password&v=1.16.1&c=x&f=json`,
));

describe('subsonic edge entry', () => {
    afterEach(() => { vi.unstubAllEnvs(); });

    it('answers /rest/ping.view with status ok', async () => {
        vi.stubEnv('SUBSONIC_USER', 'cyrus');
        vi.stubEnv('SUBSONIC_PASSWORD', 'test-password');
        vi.stubEnv('QQ_SESSION_SECRET', 'test-qq-session-secret-for-unit-tests');
        const body = await subsonicBody(await callEntry('/ping.view'));
        expect(body.status).toBe('ok');
    });

    it('answers /rest/getMusicFolders.view with both platforms', async () => {
        vi.stubEnv('SUBSONIC_USER', 'cyrus');
        vi.stubEnv('SUBSONIC_PASSWORD', 'test-password');
        vi.stubEnv('QQ_SESSION_SECRET', 'test-qq-session-secret-for-unit-tests');
        const body = await subsonicBody(await callEntry('/getMusicFolders.view'));
        expect(body.status).toBe('ok');
        const list = (body.musicFolders as { musicFolder: { id: string; name: string }[] }).musicFolder;
        expect(list).toEqual([
            { id: 'folder:qq', name: 'QQ音乐' },
            { id: 'folder:ne', name: '网易云音乐' },
        ]);
    });
});
