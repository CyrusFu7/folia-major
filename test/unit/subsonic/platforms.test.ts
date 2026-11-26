import { describe, expect, it } from 'vitest';
import {
    getNeLikedSongs, getNePlaylistTracks, getQqLikedSongs, getQqPlaylistTracks,
} from '../../../api-ts/subsonic/platforms.js';
import type { BridgeSession, SubsonicEnv } from '../../../api-ts/subsonic/sessions.js';

// test/unit/subsonic/platforms.test.ts
// 喜欢的歌 / 歌单曲目的分页：上游一次只给 100 首时，要翻页取全，而不是静默截断在 100 首。

const env: SubsonicEnv = {
    QQ_API_BASE: 'https://qq.test/api/qq',
    NETEASE_API_BASE: 'https://ne.test',
};
const session: BridgeSession = { qqToken: 'qq-session', neteaseCookie: 'MUSIC_U=abc', neteaseUserId: 99 };

const qqSong = (n: number) => ({
    songmid: `mid${String(n).padStart(4, '0')}`,
    title: `歌${n}`,
    singer: [{ mid: 'singer1', name: '歌手' }],
    album: { mid: 'album1', name: '专辑' },
    interval: 200,
});

const neSong = (n: number) => ({
    id: 1000 + n,
    name: `歌${n}`,
    ar: [{ id: 7, name: '歌手' }],
    al: { id: 8, name: '专辑', picUrl: 'https://p3.music.126.net/x.jpg' },
    dt: 200000,
});

const jsonOk = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body });

/** QQ 喜欢的歌替身：按 offset/limit 切页；ignoreOffset 时每页都回同一批（模拟上游不认 offset）。 */
const qqLikedFetch = (total: number, ignoreOffset = false) => {
    const calls: string[] = [];
    const fetchImpl = (async (rawUrl: string) => {
        calls.push(rawUrl);
        const url = new URL(rawUrl);
        if (url.pathname === '/api/qq/user/liked-songs') {
            const offset = ignoreOffset ? 0 : Number(url.searchParams.get('offset') ?? 0);
            const limit = Number(url.searchParams.get('limit') ?? 100);
            const count = Math.max(0, Math.min(limit, total - offset));
            return jsonOk({ songs: Array.from({ length: count }, (_, i) => qqSong(offset + i)), total });
        }
        return jsonOk({}, 404);
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
};

describe('liked songs pagination', () => {
    it('QQ liked songs: 250 songs come back in 3 pages', async () => {
        const { fetchImpl, calls } = qqLikedFetch(250);
        const songs = await getQqLikedSongs(env, session, fetchImpl);
        expect(songs).toHaveLength(250);
        expect(new Set(songs.map((song) => song.id)).size).toBe(250);
        expect(calls).toHaveLength(3);
        expect(calls.map((url) => new URL(url).searchParams.get('offset'))).toEqual(['0', '100', '200']);
    });

    it('QQ liked songs: stops at 1000 songs (10 pages) instead of paging forever', async () => {
        const { fetchImpl, calls } = qqLikedFetch(1500);
        const songs = await getQqLikedSongs(env, session, fetchImpl);
        expect(songs).toHaveLength(1000);
        expect(calls).toHaveLength(10);
    });

    it('QQ liked songs: stops when the upstream ignores offset and repeats a page', async () => {
        const { fetchImpl, calls } = qqLikedFetch(250, true);
        const songs = await getQqLikedSongs(env, session, fetchImpl);
        expect(songs).toHaveLength(100);
        expect(calls).toHaveLength(2);
    });

    it('NetEase liked songs: 250 ids are fetched in 3 detail batches', async () => {
        const detailCalls: string[] = [];
        const fetchImpl = (async (rawUrl: string) => {
            const url = new URL(rawUrl);
            if (url.pathname === '/likelist') {
                return jsonOk({ ids: Array.from({ length: 250 }, (_, i) => 1000 + i) });
            }
            if (url.pathname === '/song/detail') {
                detailCalls.push(rawUrl);
                const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean).map(Number);
                return jsonOk({ songs: ids.map((id) => neSong(id - 1000)) });
            }
            return jsonOk({}, 404);
        }) as unknown as typeof fetch;
        const songs = await getNeLikedSongs(env, session, fetchImpl);
        expect(songs).toHaveLength(250);
        expect(detailCalls).toHaveLength(3);
        expect(detailCalls.map((url) => (new URL(url).searchParams.get('ids') ?? '').split(',').length)).toEqual([100, 100, 50]);
    });

    it('NetEase liked songs: stops at 1000 ids', async () => {
        const fetchImpl = (async (rawUrl: string) => {
            const url = new URL(rawUrl);
            if (url.pathname === '/likelist') {
                return jsonOk({ ids: Array.from({ length: 1500 }, (_, i) => 1000 + i) });
            }
            if (url.pathname === '/song/detail') {
                const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean).map(Number);
                return jsonOk({ songs: ids.map((id) => neSong(id - 1000)) });
            }
            return jsonOk({}, 404);
        }) as unknown as typeof fetch;
        const songs = await getNeLikedSongs(env, session, fetchImpl);
        expect(songs).toHaveLength(1000);
    });
});

describe('playlist tracks pagination', () => {
    it('QQ owned playlist: 250 tracks come back in 3 pages', async () => {
        const calls: string[] = [];
        const fetchImpl = (async (rawUrl: string) => {
            calls.push(rawUrl);
            const url = new URL(rawUrl);
            if (url.pathname === '/api/qq/user/playlist') {
                return jsonOk({ playlist: [{ tid: '200', dirId: 5, dirName: '我的歌单', songNum: 250 }], total: 1 });
            }
            if (url.pathname === '/api/qq/user/playlist-detail') {
                const offset = Number(url.searchParams.get('offset') ?? 0);
                const limit = Number(url.searchParams.get('limit') ?? 100);
                const count = Math.max(0, Math.min(limit, 250 - offset));
                return jsonOk({ songs: Array.from({ length: count }, (_, i) => qqSong(offset + i)), total: 250 });
            }
            return jsonOk({}, 404);
        }) as unknown as typeof fetch;
        const { songs, name } = await getQqPlaylistTracks(env, session, '200', fetchImpl);
        expect(name).toBe('我的歌单');
        expect(songs).toHaveLength(250);
        const detailCalls = calls.filter((url) => url.includes('/user/playlist-detail'));
        expect(detailCalls.map((url) => new URL(url).searchParams.get('offset'))).toEqual(['0', '100', '200']);
    });

    it('NetEase playlist: 150 tracks come back in 2 pages', async () => {
        const calls: string[] = [];
        const fetchImpl = (async (rawUrl: string) => {
            calls.push(rawUrl);
            const url = new URL(rawUrl);
            if (url.pathname === '/playlist/track/all') {
                const offset = Number(url.searchParams.get('offset') ?? 0);
                const limit = Number(url.searchParams.get('limit') ?? 100);
                const count = Math.max(0, Math.min(limit, 150 - offset));
                return jsonOk({ songs: Array.from({ length: count }, (_, i) => neSong(offset + i)), total: 150 });
            }
            return jsonOk({}, 404);
        }) as unknown as typeof fetch;
        const songs = await getNePlaylistTracks(env, session, 123, fetchImpl);
        expect(songs).toHaveLength(150);
        expect(calls.map((url) => new URL(url).searchParams.get('offset'))).toEqual(['0', '100']);
    });
});
