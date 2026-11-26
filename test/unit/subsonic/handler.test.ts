import { describe, expect, it } from 'vitest';
import { handleSubsonicRequest } from '../../../api-ts/subsonic/handler.js';
import { md5Hex } from '../../../api-ts/subsonic/md5.js';
import { saveSession, sealBridgeSession, type SubsonicEnv } from '../../../api-ts/subsonic/sessions.js';
import { createFakeBlobFetch } from './fakeBlob.js';

// test/unit/subsonic/handler.test.ts
// Subsonic 端点 handler：平台 HTTP 全部 mock 掉，只测桥接自己的逻辑。

const env: SubsonicEnv = {
    SUBSONIC_USER: 'cyrus',
    SUBSONIC_PASSWORD: 'test-password',
    QQ_SESSION_SECRET: 'test-qq-session-secret-for-unit-tests',
    QQ_API_BASE: 'https://qq.test/api/qq',
    NETEASE_API_BASE: 'https://ne.test',
};

const authed = { u: 'cyrus', p: 'test-password' };
const params = (entries: Record<string, string>): URLSearchParams => new URLSearchParams(entries);

const subsonicBody = async (response: Response) => {
    const body = await response.json() as { 'subsonic-response': Record<string, unknown> };
    return body['subsonic-response'];
};

const qqSong = {
    songmid: '002abc123',
    title: '晴天',
    singer: [{ mid: '0025NhlN2yWrP4', name: '周杰伦' }],
    album: { mid: '0008pB7t3bY2cJ', name: '叶惠美' },
    interval: 269,
};

const neSong = {
    id: 5257138,
    name: '七里香',
    ar: [{ id: 6452, name: '周杰伦' }],
    al: { id: 512175, name: '七里香', picUrl: 'https://p3.music.126.net/xxx.jpg' },
    dt: 319039,
};

/** 按 URL 分发的平台替身：QQ 搜歌、网易云搜歌、QQ 播放、喜欢的歌。 */
const mockFetch = (async (rawUrl: string) => {
    const url = new URL(rawUrl);
    const jsonOk = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body });
    if (url.origin === 'https://qq.test') {
        if (url.pathname === '/api/qq/search') {
            return jsonOk({ items: [qqSong], more: false, total: 1 });
        }
        if (url.pathname === '/api/qq/user/liked-songs') {
            return jsonOk({ songs: [qqSong], total: 1, more: false });
        }
        if (url.pathname.startsWith('/api/qq/getMusicPlay/')) {
            return jsonOk({ data: { playUrl: { '002abc123': { url: 'https://qq.test/api/qq/audio?t=sealed' } } } });
        }
        if (url.pathname === '/api/qq/user/playlist') {
            return jsonOk({
                playlist: [
                    { tid: '100', dirId: 201, dirName: '我喜欢', songNum: 1 },
                    { tid: '200', dirId: 5, dirName: '我的歌单', songNum: 2 },
                    { dissid: '9777066643', name: '收藏歌单', songnum: 3 },
                ],
                total: 3,
            });
        }
        if (url.pathname === '/api/qq/user/playlist-detail') {
            return jsonOk({ songs: [qqSong], total: 1, more: false });
        }
        if (url.pathname === '/api/qq/getSongListDetail') {
            return jsonOk({ response: { cdlist: [{ dissname: '收藏歌单', songlist: [qqSong], total_song_num: 1 }] } });
        }
        if (url.pathname === '/api/qq/login/status') {
            return jsonOk({ data: { profile: { nickname: 'QQ用户', str_musicid: '123' } } });
        }
        return jsonOk({}, 404);
    }
    if (url.origin === 'https://ne.test') {
        if (url.pathname === '/cloudsearch') {
            return jsonOk({ result: { songs: [neSong] } });
        }
        if (url.pathname === '/likelist') {
            return jsonOk({ ids: [5257138] });
        }
        if (url.pathname === '/song/detail') {
            return jsonOk({ songs: [neSong] });
        }
        if (url.pathname === '/user/account') {
            return jsonOk({ profile: { userId: 99, nickname: 'NE用户' } });
        }
        if (url.pathname === '/album') {
            return jsonOk({ album: { id: 512175, name: '七里香', picUrl: 'https://p3.music.126.net/xxx.jpg' }, songs: [neSong] });
        }
        if (url.pathname === '/song/url/v1') {
            return jsonOk({ data: [{ id: 5257138, url: 'https://m801.music.126.net/xxx.mp3' }] });
        }
        if (url.pathname === '/login/status') {
            return jsonOk({ data: { profile: { nickname: 'NE用户', userId: 99 } } });
        }
        return jsonOk({}, 404);
    }
    return { ok: false, status: 404, json: async () => ({}) };
}) as unknown as typeof fetch;

const call = (endpoint: string, extra: Record<string, string> = {}, ports: { fetchImpl?: typeof fetch } = {}) => (
    handleSubsonicRequest(endpoint, params({ ...authed, ...extra }), env, { fetchImpl: mockFetch, ...ports })
);

describe('handleSubsonicRequest auth and envelope', () => {
    it('answers ping with an ok envelope', async () => {
        const body = await subsonicBody(await call('ping'));
        expect(body.status).toBe('ok');
        expect(body.version).toBe('1.16.1');
        expect(body.type).toBe('folia-subsonic');
    });

    it('accepts the .view suffix clients send (ping.view)', async () => {
        const body = await subsonicBody(await call('ping.view'));
        expect(body.status).toBe('ok');
    });

    it('strips a .view suffix case-insensitively (ping.VIEW)', async () => {
        const body = await subsonicBody(await call('ping.VIEW'));
        expect(body.status).toBe('ok');
    });

    it('rejects a wrong password with Subsonic error 40', async () => {
        const body = await subsonicBody(await handleSubsonicRequest(
            'ping', params({ u: 'cyrus', p: 'wrong' }), env, { fetchImpl: mockFetch },
        ));
        expect(body.status).toBe('failed');
        expect(body.error).toEqual({ code: 40, message: 'Wrong username or password' });
    });

    it('fails closed when SUBSONIC_PASSWORD is not configured', async () => {
        const body = await subsonicBody(await handleSubsonicRequest(
            'ping', params(authed), { QQ_SESSION_SECRET: 's' }, { fetchImpl: mockFetch },
        ));
        expect(body.status).toBe('failed');
        expect((body.error as { code: number }).code).toBe(40);
    });

    it('answers an unknown endpoint with a Subsonic error body, not a crash', async () => {
        const body = await subsonicBody(await call('getSomethingElse'));
        expect(body.status).toBe('failed');
        expect((body.error as { code: number }).code).toBe(0);
    });

    it('answers getLicense with valid:true and getMusicFolders with both platforms', async () => {
        const license = await subsonicBody(await call('getLicense'));
        expect((license.license as { valid: boolean }).valid).toBe(true);
        const folders = await subsonicBody(await call('getMusicFolders'));
        const list = (folders.musicFolders as { musicFolder: { id: string; name: string }[] }).musicFolder;
        expect(list).toEqual([
            { id: 'folder:qq', name: 'QQ音乐' },
            { id: 'folder:ne', name: '网易云音乐' },
        ]);
    });
});

describe('handleSubsonicRequest search and library', () => {
    it('search3 merges QQ and NetEase songs in parallel', async () => {
        const body = await subsonicBody(await call('search3', { query: '周杰伦' }));
        expect(body.status).toBe('ok');
        const result = body.searchResult3 as { song: { id: string; title: string }[] };
        expect(result.song.map((song) => song.id)).toEqual(['qq:track:002abc123', 'ne:track:5257138']);
        expect(result.song[0].title).toBe('晴天');
        expect(result.song[1].title).toBe('七里香');
    });

    it('search3 still returns NetEase results when QQ search fails', async () => {
        const failingQqFetch = (async (rawUrl: string) => {
            if (rawUrl.includes('qq.test')) throw new Error('network down');
            return mockFetch(rawUrl);
        }) as unknown as typeof fetch;
        const body = await subsonicBody(await handleSubsonicRequest(
            'search3', params({ ...authed, query: '周杰伦' }), env, { fetchImpl: failingQqFetch },
        ));
        const result = body.searchResult3 as { song: { id: string }[] };
        expect(result.song.map((song) => song.id)).toEqual(['ne:track:5257138']);
    });

    it('getAlbumList2 returns an empty list without any login', async () => {
        const body = await subsonicBody(await call('getAlbumList2', { type: 'newest' }));
        expect(body.status).toBe('ok');
        expect((body.albumList2 as { album: unknown[] }).album).toEqual([]);
    });

    it('getIndexes lists artists from liked songs of both platforms', async () => {
        const token = await sealBridgeSession(env, { qqToken: 'qq-session', neteaseCookie: 'MUSIC_U=abc' });
        const body = await subsonicBody(await handleSubsonicRequest(
            'getIndexes', params({ u: 'cyrus', p: token! }), env, { fetchImpl: mockFetch },
        ));
        expect(body.status).toBe('ok');
        const indexes = body.indexes as { index: { name: string; artist: { id: string; name: string }[] }[] };
        const artists = indexes.index.flatMap((group) => group.artist);
        expect(artists).toEqual([{ id: 'qq:artist:0025NhlN2yWrP4', name: '周杰伦' }, { id: 'ne:artist:6452', name: '周杰伦' }]);
    });
    it('getPlaylist reads an owned QQ playlist through the credentialed route', async () => {
        const token = await sealBridgeSession(env, { qqToken: 'qq-session' });
        const body = await subsonicBody(await handleSubsonicRequest(
            'getPlaylist', params({ u: 'cyrus', p: token!, id: 'qq:playlist:200' }), env, { fetchImpl: mockFetch },
        ));
        expect(body.status).toBe('ok');
        const playlist = body.playlist as { name: string; song: { id: string }[] };
        expect(playlist.name).toBe('我的歌单');
        expect(playlist.song.map((song) => song.id)).toEqual(['qq:track:002abc123']);
    });

    it('getPlaylist reads a collected QQ playlist through the anonymous route', async () => {
        const token = await sealBridgeSession(env, { qqToken: 'qq-session' });
        const body = await subsonicBody(await handleSubsonicRequest(
            'getPlaylist', params({ u: 'cyrus', p: token!, id: 'qq:playlist:9777066643' }), env, { fetchImpl: mockFetch },
        ));
        expect(body.status).toBe('ok');
        const playlist = body.playlist as { name: string; song: { id: string }[] };
        expect(playlist.name).toBe('收藏歌单');
        expect(playlist.song.map((song) => song.id)).toEqual(['qq:track:002abc123']);
    });

    it('getPlaylist reads the liked QQ playlist through liked-songs', async () => {
        const token = await sealBridgeSession(env, { qqToken: 'qq-session' });
        const body = await subsonicBody(await handleSubsonicRequest(
            'getPlaylist', params({ u: 'cyrus', p: token!, id: 'qq:playlist:100' }), env, { fetchImpl: mockFetch },
        ));
        expect(body.status).toBe('ok');
        const playlist = body.playlist as { name: string; song: { id: string }[] };
        expect(playlist.name).toBe('我喜欢');
        expect(playlist.song.map((song) => song.id)).toEqual(['qq:track:002abc123']);
    });
});

describe('handleSubsonicRequest stream and cover art', () => {
    it('stream redirects a QQ track to the rewritten audio-proxy URL', async () => {
        const response = await call('stream', { id: 'qq:track:002abc123' });
        expect(response.status).toBe(302);
        expect(response.headers.get('Location')).toBe('https://qq.test/api/qq/audio?t=sealed');
    });

    it('stream redirects a NetEase track to its direct URL', async () => {
        const response = await call('stream', { id: 'ne:track:5257138' });
        expect(response.status).toBe(302);
        expect(response.headers.get('Location')).toBe('https://m801.music.126.net/xxx.mp3');
    });

    it('stream asks NetEase /song/url/v1 with randomCNIP=true and redirects on success', async () => {
        const requestedUrls: string[] = [];
        const capturingFetch = (async (rawUrl: string) => {
            requestedUrls.push(rawUrl);
            return mockFetch(rawUrl);
        }) as unknown as typeof fetch;
        const response = await handleSubsonicRequest(
            'stream', params({ ...authed, id: 'ne:track:5257138' }), env, { fetchImpl: capturingFetch },
        );
        const songUrlRequest = requestedUrls.find((rawUrl) => new URL(rawUrl).pathname === '/song/url/v1');
        expect(songUrlRequest).toBeDefined();
        expect(new URL(songUrlRequest!).searchParams.get('randomCNIP')).toBe('true');
        expect(response.status).toBe(302);
        expect(response.headers.get('Location')).toBe('https://m801.music.126.net/xxx.mp3');
    });

    it('stream returns Subsonic error 50 with a Chinese message when the QQ session expired', async () => {
        const token = await sealBridgeSession(env, { qqToken: 'qq-session', qqExpiresAt: Date.now() - 1000 });
        const body = await subsonicBody(await handleSubsonicRequest(
            'stream', params({ u: 'cyrus', p: token!, id: 'qq:track:002abc123' }), env, { fetchImpl: mockFetch },
        ));
        expect(body.status).toBe('failed');
        expect(body.error).toEqual({ code: 50, message: 'QQ 登录已过期，请在设置页重新登录' });
    });

    it('stream tolerates format and maxBitRate parameters', async () => {
        const response = await call('stream', { id: 'ne:track:5257138', format: 'mp3', maxBitRate: '128' });
        expect(response.status).toBe(302);
    });

    it('getCoverArt redirects a QQ album id straight to the T002 cover URL without a fetch', async () => {
        let fetched = 0;
        const countingFetch = (async (...args: unknown[]) => {
            fetched += 1;
            return mockFetch(...(args as [string]));
        }) as unknown as typeof fetch;
        const response = await handleSubsonicRequest(
            'getCoverArt', params({ ...authed, id: 'qq:album:0008pB7t3bY2cJ' }), env, { fetchImpl: countingFetch },
        );
        expect(response.status).toBe(302);
        expect(response.headers.get('Location')).toBe('https://y.gtimg.cn/music/photo_new/T002R300x300M0000008pB7t3bY2cJ.jpg?max_age=2592000');
        expect(fetched).toBe(0);
    });

    it('getCoverArt rejects an unparseable id with error 70', async () => {
        const body = await subsonicBody(await call('getCoverArt', { id: 'not-an-id' }));
        expect(body.status).toBe('failed');
        expect((body.error as { code: number }).code).toBe(70);
    });

    it('getCoverArt only appends a numeric size to NetEase image URLs', async () => {
        const cover = async (size: string) => {
            const response = await call('getCoverArt', { id: 'ne:album:512175', size });
            expect(response.status).toBe(302);
            return response.headers.get('Location') ?? '';
        };
        expect(await cover('200')).toBe('https://p3.music.126.net/xxx.jpg?param=200y200');
        expect(await cover('abc')).toBe('https://p3.music.126.net/xxx.jpg');
        expect(await cover('20000')).toBe('https://p3.music.126.net/xxx.jpg');
        expect(await cover('100;evil')).toBe('https://p3.music.126.net/xxx.jpg');
    });
});

describe('handleSubsonicRequest Coda token+salt auth with a server-side session (M1)', () => {
    const blobEnv: SubsonicEnv = {
        ...env,
        BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_test_store_testtoken',
    };

    it('serves the library to Coda after the setup page saved the session to Blob', async () => {
        // 端到端复现 Coda 的真实调用：设置页把登录会话存进 Blob，Coda 用固定密码 + 现造 salt
        // 调 t/s 鉴权，桥接从 Blob 补会话，再读曲库 —— 不再需要把桥接 token 粘进密码栏。
        const fake = createFakeBlobFetch();
        const combinedFetch = (async (url: string, init?: unknown) => (
            url.includes('vercel.com/api/blob') || url.includes('fake.public.blob.vercel-storage.com')
                ? fake.fetch(url, init as never)
                : mockFetch(url)
        )) as unknown as typeof fetch;
        expect(await saveSession(blobEnv, { qqToken: 'qq-session', neteaseCookie: 'MUSIC_U=abc' }, combinedFetch)).toBe(true);

        const salt = `coda-${Math.random().toString(16).slice(2)}`;
        const body = await subsonicBody(await handleSubsonicRequest(
            'getIndexes',
            params({ u: 'cyrus', t: md5Hex(`test-password${salt}`), s: salt }),
            blobEnv,
            { fetchImpl: combinedFetch },
        ));
        expect(body.status).toBe('ok');
        const indexes = body.indexes as { index: { name: string; artist: { id: string; name: string }[] }[] };
        const artists = indexes.index.flatMap((group) => group.artist);
        expect(artists).toEqual([{ id: 'qq:artist:0025NhlN2yWrP4', name: '周杰伦' }, { id: 'ne:artist:6452', name: '周杰伦' }]);
    });

    it('streams through the same token+salt auth without a plaintext password', async () => {
        const fake = createFakeBlobFetch();
        const combinedFetch = (async (url: string, init?: unknown) => (
            url.includes('vercel.com/api/blob') || url.includes('fake.public.blob.vercel-storage.com')
                ? fake.fetch(url, init as never)
                : mockFetch(url)
        )) as unknown as typeof fetch;
        const salt = 'stream-salt';
        const response = await handleSubsonicRequest(
            'stream',
            params({ u: 'cyrus', t: md5Hex(`test-password${salt}`), s: salt, id: 'ne:track:5257138' }),
            blobEnv,
            { fetchImpl: combinedFetch },
        );
        expect(response.status).toBe(302);
        expect(response.headers.get('Location')).toBe('https://m801.music.126.net/xxx.mp3');
    });
});

describe('handleSubsonicRequest download and user roles', () => {
    it('download resolves the same play URL as stream (Coda offline caching)', async () => {
        const ne = await call('download', { id: 'ne:track:5257138' });
        expect(ne.status).toBe(302);
        expect(ne.headers.get('Location')).toBe('https://m801.music.126.net/xxx.mp3');
        const qq = await call('download', { id: 'qq:track:002abc123' });
        expect(qq.status).toBe(302);
        expect(qq.headers.get('Location')).toBe('https://qq.test/api/qq/audio?t=sealed');
    });

    it('getUser reports the roles the bridge actually implements', async () => {
        const body = await subsonicBody(await call('getUser'));
        const user = body.user as Record<string, unknown>;
        expect(user.playlistRole).toBe(true);
        expect(user.coverArtRole).toBe(true);
        expect(user.downloadRole).toBe(true);
        expect(user.streamRole).toBe(true);
        expect(user.uploadRole).toBe(false);
        expect(user.adminRole).toBe(false);
    });
});
