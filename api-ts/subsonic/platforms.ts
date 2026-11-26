// api-ts/subsonic/platforms.ts
// 桥接调两个已有后端的方式：只走公开 HTTP，不 import 任何一个 serverless handler。
// QQ 用同一项目的 `https://folia-major-cyrus-fu.vercel.app/api/qq`（`QQ_API_BASE` 可覆盖），
// 会话走 `X-QQ-Session` 头；网易云用 `https://netease-api-cyrus-fu.vercel.app`
// （`NETEASE_API_BASE` 可覆盖），会话是 `?cookie=` 参数（与 Folia 的网易云客户端同款）。
// 两个后端回包的字段名都以 Folia 现有正规化代码为准（qqNormalize / netease.ts），
// 拿不到的字段宁可空着也不猜 —— 上游形状以实测与现有代码为准。

import { encodeSubsonicId, type SubsonicPlatform } from './ids.js';
import type { BridgeSession, SubsonicEnv } from './sessions.js';

export type FetchImpl = typeof fetch;

export interface SubsonicSong {
    id: string;
    parent: string;
    isDir: false;
    title: string;
    album?: string;
    albumId?: string;
    artist?: string;
    artistId?: string;
    duration: number;
    track?: number;
    coverArt?: string;
    type: 'music';
    suffix: string;
    contentType: string;
}

export interface SubsonicAlbum {
    id: string;
    parent: string;
    isDir: true;
    name: string;
    artist?: string;
    artistId?: string;
    songCount: number;
    duration: number;
    coverArt?: string;
    year?: number;
}

export interface SubsonicArtist {
    id: string;
    name: string;
    albumCount?: number;
    coverArt?: string;
}

export interface SubsonicPlaylist {
    id: string;
    name: string;
    songCount: number;
    coverArt?: string;
    owner?: string;
}

const QQ_DEFAULT_BASE = 'https://folia-major-cyrus-fu.vercel.app/api/qq';
const NE_DEFAULT_BASE = 'https://netease-api-cyrus-fu.vercel.app';

export const qqApiBase = (env: SubsonicEnv): string => (env.QQ_API_BASE || QQ_DEFAULT_BASE).replace(/\/$/, '');
export const neApiBase = (env: SubsonicEnv): string => (env.NETEASE_API_BASE || NE_DEFAULT_BASE).replace(/\/$/, '');

const DEFAULT_TIMEOUT_MS = 15_000;
const SEARCH_TIMEOUT_MS = 20_000;

const isRecord = (value: unknown): value is Record<string, unknown> => (
    typeof value === 'object' && value !== null && !Array.isArray(value)
);

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const pickText = (raw: Record<string, unknown>, ...keys: string[]): string => {
    for (const key of keys) {
        const value = textOf(raw[key]);
        if (value) return value;
    }
    return '';
};

const pickNumber = (raw: Record<string, unknown>, ...keys: string[]): number | undefined => {
    for (const key of keys) {
        const value = raw[key];
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
    }
    return undefined;
};

/** 带超时的 JSON GET：网络失败或超时抛错，HTTP 状态与 JSON 体都交回调用方判断。 */
export async function fetchJson(
    url: string,
    options: { fetchImpl?: FetchImpl; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: unknown }> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
        const response = await fetchImpl(url, { headers: options.headers, signal: controller.signal });
        let body: unknown = null;
        try {
            body = await response.json();
        } catch {
            body = null;
        }
        return { status: response.status, body };
    } finally {
        clearTimeout(timer);
    }
}

const buildUrl = (base: string, path: string, params: Record<string, string | number | undefined>): string => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) query.set(key, String(value));
    }
    query.set('timestamp', String(Date.now()));
    return `${base}${path}?${query.toString()}`;
};

/** QQ 后端 GET：有会话就带 `X-QQ-Session` 头（与 Folia 网页版同源调用同款）。 */
export async function qqGet(
    env: SubsonicEnv,
    session: BridgeSession,
    path: string,
    params: Record<string, string | number | undefined>,
    fetchImpl?: FetchImpl,
): Promise<{ status: number; body: unknown }> {
    const headers: Record<string, string> = {};
    if (session.qqToken) headers['X-QQ-Session'] = session.qqToken;
    return fetchJson(buildUrl(qqApiBase(env), path, params), { fetchImpl, headers });
}

/** 网易云 API GET：有 cookie 就按 `?cookie=` 传（与 Folia 的网易云客户端同款）。 */
export async function neGet(
    env: SubsonicEnv,
    session: BridgeSession,
    path: string,
    params: Record<string, string | number | undefined>,
    fetchImpl?: FetchImpl,
): Promise<{ status: number; body: unknown }> {
    const allParams = { ...params };
    if (session.neteaseCookie) allParams.cookie = session.neteaseCookie;
    return fetchJson(buildUrl(neApiBase(env), path, allParams), { fetchImpl });
}

// QQ 封面与头像的直拼规则（qqNormalize.ts：T002 专辑 / T001 歌手）。
export const qqAlbumCoverUrl = (albumMid: string): string => (
    `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg?max_age=2592000`
);
export const qqArtistAvatarUrl = (singerMid: string): string => (
    `https://y.gtimg.cn/music/photo_new/T001R300x300M000${singerMid}.jpg?max_age=2592000`
);

const toHttps = (url: string): string => (url ? url.replace(/^http:/, 'https:') : url);

// QQ 歌曲条目：/search、/user/liked-songs、专辑曲目 list 共用同一套字段
// （normalizeQqSong：title/name/songname、singer[]、album.mid / albummid、interval 秒）。
export function normalizeQqSong(raw: unknown): SubsonicSong | null {
    if (!isRecord(raw)) return null;
    const mid = pickText(raw, 'songmid', 'mid', 'songMid');
    if (!mid) return null;
    const singers = asArray(raw.singer ?? raw.singers ?? raw.artists);
    const artistNames = singers
        .map((singer) => (isRecord(singer) ? pickText(singer, 'name', 'title') : ''))
        .filter(Boolean);
    const firstSingerMid = isRecord(singers[0]) ? pickText(singers[0], 'mid', 'singermid', 'singerMid') : '';
    const album = isRecord(raw.album) ? raw.album : {};
    const albumMid = pickText(album, 'mid', 'albummid', 'albumMid') || pickText(raw, 'albummid', 'albumMid');
    const albumName = pickText(album, 'name', 'title', 'albumname') || pickText(raw, 'albumname', 'albumName');
    const intervalSeconds = pickNumber(raw, 'interval', 'duration');
    const durationMs = pickNumber(raw, 'durationMs');
    const albumId = albumMid ? encodeSubsonicId('qq', 'album', albumMid) : undefined;
    return {
        id: encodeSubsonicId('qq', 'track', mid),
        parent: albumId ?? 'folder:qq',
        isDir: false,
        title: pickText(raw, 'title', 'name', 'songname') || 'Unknown Song',
        ...(albumName ? { album: albumName } : {}),
        ...(albumId ? { albumId } : {}),
        ...(artistNames.length ? { artist: artistNames.join(', ') } : {}),
        ...(firstSingerMid ? { artistId: encodeSubsonicId('qq', 'artist', firstSingerMid) } : {}),
        duration: durationMs !== undefined && durationMs > 0
            ? Math.round(durationMs / 1000)
            : intervalSeconds !== undefined ? Math.round(intervalSeconds) : 0,
        ...(albumId ? { coverArt: albumId } : { coverArt: encodeSubsonicId('qq', 'track', mid) }),
        type: 'music',
        suffix: 'mp3',
        contentType: 'audio/mpeg',
    };
}

// 网易云歌曲条目：/cloudsearch、/album、/playlist/track/all 共用（netease.ts 的 normalizeSongResult）。
export function normalizeNeSong(raw: unknown): SubsonicSong | null {
    if (!isRecord(raw)) return null;
    const id = pickNumber(raw, 'id');
    if (!id) return null;
    const artists = asArray(raw.ar ?? raw.artists);
    const artistNames = artists
        .map((artist) => (isRecord(artist) ? pickText(artist, 'name') : ''))
        .filter(Boolean);
    const firstArtistId = isRecord(artists[0]) ? pickNumber(artists[0], 'id') : undefined;
    const album = isRecord(raw.al) ? raw.al : (isRecord(raw.album) ? raw.album : {});
    const albumIdRaw = pickNumber(album, 'id');
    const albumName = pickText(album, 'name');
    const durationMs = pickNumber(raw, 'dt', 'duration', 'durationMs');
    const albumId = albumIdRaw ? encodeSubsonicId('ne', 'album', String(albumIdRaw)) : undefined;
    return {
        id: encodeSubsonicId('ne', 'track', String(id)),
        parent: albumId ?? 'folder:ne',
        isDir: false,
        title: pickText(raw, 'name') || 'Unknown Song',
        ...(albumName ? { album: albumName } : {}),
        ...(albumId ? { albumId } : {}),
        ...(artistNames.length ? { artist: artistNames.join(', ') } : {}),
        ...(firstArtistId ? { artistId: encodeSubsonicId('ne', 'artist', String(firstArtistId)) } : {}),
        duration: durationMs !== undefined ? Math.round(durationMs / 1000) : 0,
        ...(albumId ? { coverArt: albumId } : { coverArt: encodeSubsonicId('ne', 'track', String(id)) }),
        type: 'music',
        suffix: 'mp3',
        contentType: 'audio/mpeg',
    };
}

export function normalizeQqAlbum(raw: unknown): SubsonicAlbum | null {
    if (!isRecord(raw)) return null;
    const mid = pickText(raw, 'albummid', 'mid', 'albumMid', 'albumMID');
    if (!mid) return null;
    const singers = asArray(raw.singer ?? raw.singers);
    const singerName = singers.length
        ? singers.map((singer) => (isRecord(singer) ? pickText(singer, 'name') : '')).filter(Boolean).join(', ')
        : pickText(raw, 'singer', 'singerName', 'singername');
    const firstSingerMid = isRecord(singers[0]) ? pickText(singers[0], 'mid', 'singermid', 'singerMid') : pickText(raw, 'singerMID', 'singermid', 'singerMid');
    const songCount = pickNumber(raw, 'total_song_num', 'total', 'songnum', 'songNum') ?? (Array.isArray(raw.list) ? raw.list.length : 0);
    return {
        id: encodeSubsonicId('qq', 'album', mid),
        parent: 'folder:qq',
        isDir: true,
        name: pickText(raw, 'name', 'title', 'albumname') || 'Unknown Album',
        ...(singerName ? { artist: singerName } : {}),
        ...(firstSingerMid ? { artistId: encodeSubsonicId('qq', 'artist', firstSingerMid) } : {}),
        songCount,
        duration: 0,
        coverArt: encodeSubsonicId('qq', 'album', mid),
    };
}

export function normalizeNeAlbum(raw: unknown): SubsonicAlbum | null {
    if (!isRecord(raw)) return null;
    const id = pickNumber(raw, 'id');
    if (!id) return null;
    const artist = isRecord(raw.artist) ? raw.artist : null;
    const artists = asArray(raw.artists);
    const artistName = artist
        ? pickText(artist, 'name')
        : artists.map((item) => (isRecord(item) ? pickText(item, 'name') : '')).filter(Boolean).join(', ');
    const artistIdRaw = artist ? pickNumber(artist, 'id') : (isRecord(artists[0]) ? pickNumber(artists[0], 'id') : undefined);
    const publishTime = pickNumber(raw, 'publishTime');
    return {
        id: encodeSubsonicId('ne', 'album', String(id)),
        parent: 'folder:ne',
        isDir: true,
        name: pickText(raw, 'name') || 'Unknown Album',
        ...(artistName ? { artist: artistName } : {}),
        ...(artistIdRaw ? { artistId: encodeSubsonicId('ne', 'artist', String(artistIdRaw)) } : {}),
        songCount: pickNumber(raw, 'size') ?? (Array.isArray(raw.songs) ? raw.songs.length : 0),
        duration: 0,
        coverArt: encodeSubsonicId('ne', 'album', String(id)),
        ...(publishTime ? { year: new Date(publishTime).getFullYear() } : {}),
    };
}

export function normalizeQqArtist(raw: unknown): SubsonicArtist | null {
    if (!isRecord(raw)) return null;
    const mid = pickText(raw, 'singermid', 'mid', 'singerMid', 'singerMID');
    if (!mid) return null;
    return {
        id: encodeSubsonicId('qq', 'artist', mid),
        name: pickText(raw, 'singername', 'name', 'title', 'singerName') || 'Unknown Artist',
        ...(pickNumber(raw, 'total_album') !== undefined ? { albumCount: pickNumber(raw, 'total_album') } : {}),
        coverArt: encodeSubsonicId('qq', 'artist', mid),
    };
}

export function normalizeNeArtist(raw: unknown): SubsonicArtist | null {
    if (!isRecord(raw)) return null;
    const id = pickNumber(raw, 'id');
    if (!id) return null;
    return {
        id: encodeSubsonicId('ne', 'artist', String(id)),
        name: pickText(raw, 'name') || 'Unknown Artist',
        ...(pickNumber(raw, 'albumSize') !== undefined ? { albumCount: pickNumber(raw, 'albumSize') } : {}),
        coverArt: encodeSubsonicId('ne', 'artist', String(id)),
    };
}

// ---- 搜索（两平台并行由 handler 做 Promise.allSettled，这里只做单平台一次）----

export async function searchQq(
    env: SubsonicEnv,
    session: BridgeSession,
    keyword: string,
    type: 'song' | 'album' | 'playlist',
    limit: number,
    fetchImpl?: FetchImpl,
): Promise<unknown[]> {
    const { status, body } = await fetchJson(
        buildUrl(qqApiBase(env), '/search', { keyword, type, page: 1, limit }),
        { fetchImpl, timeoutMs: SEARCH_TIMEOUT_MS, headers: session.qqToken ? { 'X-QQ-Session': session.qqToken } : {} },
    );
    if (status !== 200 || !isRecord(body) || !Array.isArray(body.items)) return [];
    return asArray(body.items);
}

export async function searchNe(
    env: SubsonicEnv,
    session: BridgeSession,
    keyword: string,
    type: 1 | 10 | 100,
    limit: number,
    fetchImpl?: FetchImpl,
): Promise<unknown[]> {
    const params: Record<string, string | number | undefined> = { keywords: keyword, limit, offset: 0 };
    if (type !== 1) params.type = type;
    if (session.neteaseCookie) params.cookie = session.neteaseCookie;
    const { status, body } = await fetchJson(
        buildUrl(neApiBase(env), '/cloudsearch', params),
        { fetchImpl, timeoutMs: SEARCH_TIMEOUT_MS },
    );
    if (status !== 200 || !isRecord(body) || !isRecord(body.result)) return [];
    const result = body.result;
    if (type === 1) return asArray(result.songs);
    if (type === 10) return asArray(result.albums);
    return asArray(result.artists);
}

// ---- 专辑 / 歌手详情 ----

/** QQ 专辑：`/getAlbumInfo` 一次回专辑详情与全部曲目（qqProvider.loadRawAlbum）。 */
export async function getQqAlbum(
    env: SubsonicEnv,
    session: BridgeSession,
    albumMid: string,
    fetchImpl?: FetchImpl,
): Promise<{ album: SubsonicAlbum | null; songs: SubsonicSong[] }> {
    const { status, body } = await qqGet(env, session, '/getAlbumInfo', { albummid: albumMid }, fetchImpl);
    if (status !== 200 || !isRecord(body)) return { album: null, songs: [] };
    const data = isRecord(body.response) && isRecord(body.response.data) ? body.response.data : null;
    if (!data) return { album: null, songs: [] };
    const album = normalizeQqAlbum({ ...data, albummid: pickText(data, 'mid') || albumMid });
    const albumName = album?.name ?? '';
    const songs = asArray(data.list)
        .map((raw) => normalizeQqSong(raw))
        .filter((song): song is SubsonicSong => song !== null)
        .map((song) => (song.album || !albumName ? song : { ...song, album: albumName }));
    return { album, songs };
}

/** 网易云专辑：`/album?id=` 回 `{ album, songs }`。 */
export async function getNeAlbum(
    env: SubsonicEnv,
    session: BridgeSession,
    albumId: number,
    fetchImpl?: FetchImpl,
): Promise<{ album: SubsonicAlbum | null; songs: SubsonicSong[]; coverUrl?: string }> {
    const { status, body } = await neGet(env, session, '/album', { id: albumId }, fetchImpl);
    if (status !== 200 || !isRecord(body)) return { album: null, songs: [] };
    const albumRaw = isRecord(body.album) ? body.album : null;
    const songsRaw = asArray(body.songs);
    const album = albumRaw ? normalizeNeAlbum(albumRaw) : null;
    const coverUrl = albumRaw ? toHttps(pickText(albumRaw, 'picUrl')) : (isRecord(songsRaw[0]) && isRecord(songsRaw[0].al) ? toHttps(pickText(songsRaw[0].al, 'picUrl')) : '');
    const songs = songsRaw
        .map((raw) => normalizeNeSong(raw))
        .filter((song): song is SubsonicSong => song !== null);
    return { album, songs, ...(coverUrl ? { coverUrl } : {}) };
}

/** QQ 歌手专辑：`/getSingerAlbum`，`page` 在这条路由上是 begin 偏移量（qqProvider.getArtistAlbums）。 */
export async function getQqArtistAlbums(
    env: SubsonicEnv,
    session: BridgeSession,
    singerMid: string,
    limit: number,
    fetchImpl?: FetchImpl,
): Promise<SubsonicAlbum[]> {
    const { status, body } = await qqGet(env, session, '/getSingerAlbum', { singermid: singerMid, limit, page: 0 }, fetchImpl);
    if (status !== 200 || !isRecord(body)) return [];
    const data = isRecord(body.response) && isRecord(body.response.singer) && isRecord(body.response.singer.data)
        ? body.response.singer.data : null;
    return asArray(data?.albumList)
        .map((raw) => normalizeQqAlbum(raw))
        .filter((album): album is SubsonicAlbum => album !== null);
}

/** 网易云歌手专辑：`/artist/album?id=`。 */
export async function getNeArtistAlbums(
    env: SubsonicEnv,
    session: BridgeSession,
    artistId: number,
    limit: number,
    fetchImpl?: FetchImpl,
): Promise<SubsonicAlbum[]> {
    const { status, body } = await neGet(env, session, '/artist/album', { id: artistId, limit }, fetchImpl);
    if (status !== 200 || !isRecord(body)) return [];
    return asArray(body.hotAlbums)
        .map((raw) => normalizeNeAlbum(raw))
        .filter((album): album is SubsonicAlbum => album !== null);
}

/** 网易云歌手头像：`/artist/detail?id=` 的 data.artist.cover / avatar。 */
export async function getNeArtistCoverUrl(
    env: SubsonicEnv,
    session: BridgeSession,
    artistId: number,
    fetchImpl?: FetchImpl,
): Promise<string> {
    const { status, body } = await neGet(env, session, '/artist/detail', { id: artistId }, fetchImpl);
    if (status !== 200 || !isRecord(body) || !isRecord(body.data) || !isRecord(body.data.artist)) return '';
    return toHttps(pickText(body.data.artist, 'cover', 'avatar', 'picUrl'));
}

/** QQ 歌手详情：复用 `/getSingerHotsong` limit 1 的回包（qqProvider.getArtistDetail）。 */
export async function getQqArtist(
    env: SubsonicEnv,
    session: BridgeSession,
    singerMid: string,
    fetchImpl?: FetchImpl,
): Promise<SubsonicArtist | null> {
    const { status, body } = await qqGet(env, session, '/getSingerHotsong', { singermid: singerMid, limit: 1, page: 1 }, fetchImpl);
    if (status !== 200 || !isRecord(body)) return null;
    const data = isRecord(body.response) && isRecord(body.response.singer) && isRecord(body.response.singer.data)
        ? body.response.singer.data : null;
    if (!data) return null;
    const info = isRecord(data.singer_info) ? data.singer_info : {};
    return normalizeQqArtist({ singermid: singerMid, ...info, total_album: data.total_album });
}

/** 网易云歌手详情：`/artist/detail?id=`。 */
export async function getNeArtist(
    env: SubsonicEnv,
    session: BridgeSession,
    artistId: number,
    fetchImpl?: FetchImpl,
): Promise<SubsonicArtist | null> {
    const { status, body } = await neGet(env, session, '/artist/detail', { id: artistId }, fetchImpl);
    if (status !== 200 || !isRecord(body) || !isRecord(body.data) || !isRecord(body.data.artist)) return null;
    return normalizeNeArtist(body.data.artist);
}

// ---- 喜欢的歌 / 歌单（虚拟曲库的数据来源）----

/** 喜欢的歌 / 歌单曲目分页：每页 100 首，最多翻 10 页（每处最多 1000 首），免得一次浏览拖垮 Edge 函数。 */
const LIBRARY_PAGE_SIZE = 100;
const LIBRARY_MAX_PAGES = 10;
const MAX_LIKED_SONGS = LIBRARY_PAGE_SIZE * LIBRARY_MAX_PAGES;

interface PagedSongs {
    songs: SubsonicSong[];
    total?: number;
}

/**
 * 分页取歌：按 offset 一页页取，直到短页、总数到了、或一页都没添新歌。
 * 去重是兜底：万一上游不认 offset、每页都回同一批，去重后一首新歌都没有就停，不原地打转。
 */
async function collectPagedSongs(fetchPage: (offset: number) => Promise<PagedSongs>): Promise<SubsonicSong[]> {
    const songs: SubsonicSong[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < LIBRARY_MAX_PAGES; page += 1) {
        const { songs: pageSongs, total } = await fetchPage(page * LIBRARY_PAGE_SIZE);
        let added = 0;
        for (const song of pageSongs) {
            if (seen.has(song.id)) continue;
            seen.add(song.id);
            songs.push(song);
            added += 1;
        }
        if (pageSongs.length < LIBRARY_PAGE_SIZE || added === 0) break;
        if (total !== undefined && songs.length >= total) break;
    }
    return songs;
}

export async function getQqLikedSongs(
    env: SubsonicEnv,
    session: BridgeSession,
    fetchImpl?: FetchImpl,
): Promise<SubsonicSong[]> {
    if (!session.qqToken) return [];
    return collectPagedSongs(async (offset) => {
        const { status, body } = await qqGet(env, session, '/user/liked-songs', { offset, limit: LIBRARY_PAGE_SIZE }, fetchImpl);
        if (status !== 200 || !isRecord(body)) return { songs: [] };
        return {
            songs: asArray(body.songs)
                .map((raw) => normalizeQqSong(raw))
                .filter((song): song is SubsonicSong => song !== null),
            total: pickNumber(body, 'total'),
        };
    });
}

/** QQ 歌单条目（内部用）：`tid`/`dirId`/`owned` 决定曲目走哪条路由。 */
export interface QqPlaylistEntry {
    /** 歌单身份：自建是 tid，收藏是 dissid（normalizeQqCollection 的 id 优先序）。 */
    id: string;
    name: string;
    tid?: string;
    dirId?: number;
    owned: boolean;
    songCount: number;
}

/** QQ 歌单列表原始条目：`/user/playlist` 一次回整份（qqProvider.getUserPlaylists）。 */
export async function getQqPlaylistEntries(
    env: SubsonicEnv,
    session: BridgeSession,
    fetchImpl?: FetchImpl,
): Promise<QqPlaylistEntry[]> {
    if (!session.qqToken) return [];
    const { status, body } = await qqGet(env, session, '/user/playlist', {}, fetchImpl);
    if (status !== 200 || !isRecord(body)) return [];
    return asArray(body.playlist).map((raw) => {
        if (!isRecord(raw)) return null;
        const tid = pickText(raw, 'tid');
        const dissid = pickText(raw, 'dissid');
        const dirId = pickNumber(raw, 'dirId', 'dirid');
        const key = tid || dissid || pickText(raw, 'id');
        if (!key) return null;
        return {
            id: key,
            name: pickText(raw, 'dirName', 'dirname', 'dissname', 'name', 'title') || 'Unnamed Playlist',
            ...(tid ? { tid } : {}),
            ...(dirId !== undefined ? { dirId } : {}),
            owned: pickText(raw, 'dirName', 'dirname') !== '',
            songCount: pickNumber(raw, 'songNum', 'songnum', 'total_song_num') ?? 0,
        } satisfies QqPlaylistEntry;
    }).filter((item): item is QqPlaylistEntry => item !== null);
}

/** QQ 歌单列表：`/user/playlist` 一次回整份（qqProvider.getUserPlaylists）。 */
export async function getQqPlaylists(
    env: SubsonicEnv,
    session: BridgeSession,
    fetchImpl?: FetchImpl,
): Promise<SubsonicPlaylist[]> {
    const entries = await getQqPlaylistEntries(env, session, fetchImpl);
    return entries.map((entry) => ({
        id: encodeSubsonicId('qq', 'playlist', entry.id),
        name: entry.name,
        songCount: entry.songCount,
    }));
}

/**
 * QQ 歌单曲目：先在 `/user/playlist` 里找这条歌单，按它的出身选路由 ——
 * 自建（带 dirName）走带凭据的 `/user/playlist-detail`（tid + dirid），
 * “我喜欢”（自建目录 201）走 `/user/liked-songs`，收藏的走匿名 `/getSongListDetail`。
 * 没登录、或列表里找不到时直接走匿名路由（公开歌单照常能读）。
 */
export async function getQqPlaylistTracks(
    env: SubsonicEnv,
    session: BridgeSession,
    dissid: string,
    fetchImpl?: FetchImpl,
): Promise<{ songs: SubsonicSong[]; name?: string }> {
    const toSongs = (raw: unknown[]): SubsonicSong[] => raw
        .map((item) => normalizeQqSong(item))
        .filter((song): song is SubsonicSong => song !== null);
    if (session.qqToken) {
        const entries = await getQqPlaylistEntries(env, session, fetchImpl);
        const entry = entries.find((item) => item.id === dissid || item.tid === dissid);
        if (entry) {
            if (entry.owned && entry.dirId === 201) {
                return { songs: await getQqLikedSongs(env, session, fetchImpl), name: entry.name };
            }
            if (entry.owned && entry.tid !== undefined && entry.dirId !== undefined) {
                const tid = entry.tid;
                const dirId = entry.dirId;
                const total = entry.songCount > 0 ? entry.songCount : undefined;
                // 先取第一页：凭据路由失败时往下走匿名路由（与原来一致）；成功了再翻页取全。
                const firstPage = await qqGet(env, session, '/user/playlist-detail', {
                    tid, dirid: dirId, offset: 0, limit: LIBRARY_PAGE_SIZE,
                }, fetchImpl);
                if (firstPage.status === 200 && isRecord(firstPage.body) && Array.isArray(firstPage.body.songs)) {
                    const firstSongs = toSongs(firstPage.body.songs);
                    const songs = await collectPagedSongs(async (offset) => {
                        if (offset === 0) return { songs: firstSongs, total };
                        const page = await qqGet(env, session, '/user/playlist-detail', {
                            tid, dirid: dirId, offset, limit: LIBRARY_PAGE_SIZE,
                        }, fetchImpl);
                        if (page.status !== 200 || !isRecord(page.body) || !Array.isArray(page.body.songs)) return { songs: [] };
                        return { songs: toSongs(page.body.songs), total };
                    });
                    return { songs, name: entry.name };
                }
            }
            if (!entry.owned) {
                const anonymous = await readQqPublicPlaylist(env, session, dissid, fetchImpl);
                if (anonymous) return { songs: anonymous, name: entry.name };
                return { songs: [], name: entry.name };
            }
        }
    }
    const anonymous = await readQqPublicPlaylist(env, session, dissid, fetchImpl);
    return { songs: anonymous ?? [] };
}

/** 匿名读公开歌单：`/getSongListDetail`，读不到（不公开 / 不存在）回 null。 */
async function readQqPublicPlaylist(
    env: SubsonicEnv,
    session: BridgeSession,
    dissid: string,
    fetchImpl?: FetchImpl,
): Promise<SubsonicSong[] | null> {
    const { status, body } = await qqGet(env, session, '/getSongListDetail', { disstid: dissid }, fetchImpl);
    if (status !== 200 || !isRecord(body)) return null;
    const cdlist = isRecord(body.response) && Array.isArray(body.response.cdlist) ? body.response.cdlist : [];
    const detail = isRecord(cdlist[0]) ? cdlist[0] : null;
    if (!detail || !pickText(detail, 'dissname')) return null;
    return asArray(detail.songlist)
        .map((raw) => normalizeQqSong(raw))
        .filter((song): song is SubsonicSong => song !== null);
}

/** 网易云账号 id：会话里没有就问一次 `/user/account`（cookie 有效时才回 profile）。 */
export async function getNeUserId(
    env: SubsonicEnv,
    session: BridgeSession,
    fetchImpl?: FetchImpl,
): Promise<number | undefined> {
    if (session.neteaseUserId) return session.neteaseUserId;
    if (!session.neteaseCookie) return undefined;
    const { status, body } = await neGet(env, session, '/user/account', {}, fetchImpl);
    if (status !== 200 || !isRecord(body) || !isRecord(body.profile)) return undefined;
    return pickNumber(body.profile, 'userId');
}

/** 网易云喜欢的歌：`/likelist` 给全部 id，再 `/song/detail` 按 100 首分批取详情。 */
export async function getNeLikedSongs(
    env: SubsonicEnv,
    session: BridgeSession,
    fetchImpl?: FetchImpl,
): Promise<SubsonicSong[]> {
    const userId = await getNeUserId(env, session, fetchImpl);
    if (!userId) return [];
    const { status, body } = await neGet(env, session, '/likelist', { uid: userId }, fetchImpl);
    if (status !== 200 || !isRecord(body)) return [];
    const ids = asArray(body.ids).filter((id): id is number => typeof id === 'number').slice(0, MAX_LIKED_SONGS);
    if (ids.length === 0) return [];
    // `/song/detail` 一次最多 100 首：按 100 分批，批之间并行，拼回原顺序并去重。
    const batches: number[][] = [];
    for (let i = 0; i < ids.length; i += LIBRARY_PAGE_SIZE) batches.push(ids.slice(i, i + LIBRARY_PAGE_SIZE));
    const results = await Promise.allSettled(batches.map(async (batch) => {
        const detail = await neGet(env, session, '/song/detail', { ids: batch.join(',') }, fetchImpl);
        if (detail.status !== 200 || !isRecord(detail.body)) return [];
        return asArray(detail.body.songs)
            .map((raw) => normalizeNeSong(raw))
            .filter((song): song is SubsonicSong => song !== null);
    }));
    const songs: SubsonicSong[] = [];
    const seen = new Set<string>();
    for (const result of results) {
        if (result.status !== 'fulfilled') continue;
        for (const song of result.value) {
            if (seen.has(song.id)) continue;
            seen.add(song.id);
            songs.push(song);
        }
    }
    return songs;
}

/** 网易云歌单列表：`/user/playlist?uid=`。 */
export async function getNePlaylists(
    env: SubsonicEnv,
    session: BridgeSession,
    fetchImpl?: FetchImpl,
): Promise<SubsonicPlaylist[]> {
    const userId = await getNeUserId(env, session, fetchImpl);
    if (!userId) return [];
    const { status, body } = await neGet(env, session, '/user/playlist', { uid: userId, limit: 50, offset: 0 }, fetchImpl);
    if (status !== 200 || !isRecord(body)) return [];
    return asArray(body.playlist).map((raw) => {
        if (!isRecord(raw)) return null;
        const id = pickNumber(raw, 'id');
        if (!id) return null;
        const cover = toHttps(pickText(raw, 'coverImgUrl'));
        return {
            id: encodeSubsonicId('ne', 'playlist', String(id)),
            name: pickText(raw, 'name') || 'Unnamed Playlist',
            songCount: pickNumber(raw, 'trackCount') ?? 0,
            ...(cover ? { coverArt: encodeSubsonicId('ne', 'playlist', String(id)) } : {}),
        } satisfies SubsonicPlaylist;
    }).filter((item): item is SubsonicPlaylist => item !== null);
}

/** 网易云歌单曲目：`/playlist/track/all?id=`，按 offset 翻页取全。 */
export async function getNePlaylistTracks(
    env: SubsonicEnv,
    session: BridgeSession,
    playlistId: number,
    fetchImpl?: FetchImpl,
): Promise<SubsonicSong[]> {
    return collectPagedSongs(async (offset) => {
        const { status, body } = await neGet(env, session, '/playlist/track/all', { id: playlistId, limit: LIBRARY_PAGE_SIZE, offset }, fetchImpl);
        if (status !== 200 || !isRecord(body)) return { songs: [] };
        return {
            songs: asArray(body.songs)
                .map((raw) => normalizeNeSong(raw))
                .filter((song): song is SubsonicSong => song !== null),
            total: pickNumber(body, 'total'),
        };
    });
}

// ---- 播放链接 ----

/** QQ 播放链接：`/getMusicPlay/<mid>` 回包里的直链已被 qq.ts 改写成音频代理地址。 */
export async function getQqPlayUrl(
    env: SubsonicEnv,
    session: BridgeSession,
    songMid: string,
    fetchImpl?: FetchImpl,
): Promise<{ url: string | null; httpStatus: number }> {
    const { status, body } = await qqGet(env, session, `/getMusicPlay/${encodeURIComponent(songMid)}`, { quality: '128' }, fetchImpl);
    if (status !== 200 || !isRecord(body) || !isRecord(body.data) || !isRecord(body.data.playUrl)) {
        return { url: null, httpStatus: status };
    }
    const entry = body.data.playUrl[songMid] ?? Object.values(body.data.playUrl)[0];
    const rawUrl = isRecord(entry) ? entry.url : undefined;
    const url = typeof rawUrl === 'string' ? rawUrl : '';
    return { url: url || null, httpStatus: status };
}

/** 网易云播放链接：`/song/url/v1?id=&level=exhigh&randomCNIP=true`（randomCNIP 绕过美国 IP 的“暂无版权”拒绝）。 */
export async function getNePlayUrl(
    env: SubsonicEnv,
    session: BridgeSession,
    songId: number,
    fetchImpl?: FetchImpl,
): Promise<{ url: string | null }> {
    const { status, body } = await neGet(env, session, '/song/url/v1', { id: songId, level: 'exhigh', randomCNIP: 'true', https: 'true' }, fetchImpl);
    if (status !== 200 || !isRecord(body)) return { url: null };
    const first = isRecord(body.data) ? undefined : asArray(body.data)[0];
    const rawUrl = isRecord(first) ? first.url : undefined;
    const url = typeof rawUrl === 'string' ? rawUrl : '';
    return { url: url || null };
}

// ---- 封面解析（getCoverArt 只做 302，不中转图片字节）----

/** 网易云单曲封面：`/song/detail?ids=`。 */
export async function getNeSongCoverUrl(
    env: SubsonicEnv,
    session: BridgeSession,
    songId: number,
    fetchImpl?: FetchImpl,
): Promise<string> {
    const { status, body } = await neGet(env, session, '/song/detail', { ids: String(songId) }, fetchImpl);
    if (status !== 200 || !isRecord(body)) return '';
    const first = asArray(body.songs)[0];
    if (!isRecord(first) || !isRecord(first.al)) return '';
    return toHttps(pickText(first.al, 'picUrl'));
}

/** QQ 单曲封面：`/getSongInfo/<mid>` 里找专辑 mid，再按 T002 规则直拼；找不到回空串。 */
export async function getQqSongCoverUrl(
    env: SubsonicEnv,
    session: BridgeSession,
    songMid: string,
    fetchImpl?: FetchImpl,
): Promise<string> {
    const { status, body } = await qqGet(env, session, `/getSongInfo/${encodeURIComponent(songMid)}`, {}, fetchImpl);
    if (status !== 200 || !isRecord(body)) return '';
    const candidates: unknown[] = [body, body.response, body.data];
    for (const candidate of candidates) {
        if (!isRecord(candidate)) continue;
        const album = isRecord(candidate.album) ? candidate.album : candidate;
        const mid = pickText(album, 'albummid', 'mid', 'albumMid')
            || pickText(candidate, 'albummid', 'albumMid');
        if (mid) return qqAlbumCoverUrl(mid);
    }
    return '';
}

/** QQ 歌单封面：`/getSongListDetail` 的 cdlist[0].logo。 */
export async function getQqPlaylistCoverUrl(
    env: SubsonicEnv,
    session: BridgeSession,
    dissid: string,
    fetchImpl?: FetchImpl,
): Promise<string> {
    const { status, body } = await qqGet(env, session, '/getSongListDetail', { disstid: dissid }, fetchImpl);
    if (status !== 200 || !isRecord(body)) return '';
    const cdlist = isRecord(body.response) && Array.isArray(body.response.cdlist) ? body.response.cdlist : [];
    const detail = isRecord(cdlist[0]) ? cdlist[0] : null;
    return detail ? toHttps(pickText(detail, 'logo')) : '';
}

/** 网易云歌单封面：`/playlist/detail?id=`。 */
export async function getNePlaylistCoverUrl(
    env: SubsonicEnv,
    session: BridgeSession,
    playlistId: number,
    fetchImpl?: FetchImpl,
): Promise<string> {
    const { status, body } = await neGet(env, session, '/playlist/detail', { id: playlistId }, fetchImpl);
    if (status !== 200 || !isRecord(body) || !isRecord(body.playlist)) return '';
    return toHttps(pickText(body.playlist, 'coverImgUrl'));
}

// ---- 登录状态（设置页与桥接共用）----

export interface LoginStatus {
    loggedIn: boolean;
    nickname?: string;
    userId?: string | number;
    expiresAt?: number;
}

export async function checkQqLogin(
    env: SubsonicEnv,
    session: BridgeSession,
    fetchImpl?: FetchImpl,
): Promise<LoginStatus> {
    if (!session.qqToken) return { loggedIn: false };
    const { status, body } = await qqGet(env, session, '/login/status', {}, fetchImpl);
    if (status !== 200 || !isRecord(body) || !isRecord(body.data) || !isRecord(body.data.profile)) {
        return { loggedIn: false, ...(session.qqExpiresAt ? { expiresAt: session.qqExpiresAt } : {}) };
    }
    const profile = body.data.profile;
    return {
        loggedIn: true,
        ...(pickText(profile, 'nickname', 'nick') ? { nickname: pickText(profile, 'nickname', 'nick') } : {}),
        ...(pickText(profile, 'str_musicid', 'musicid') ? { userId: pickText(profile, 'str_musicid', 'musicid') } : {}),
        ...(session.qqExpiresAt ? { expiresAt: session.qqExpiresAt } : {}),
    };
}

export async function checkNeLogin(
    env: SubsonicEnv,
    session: BridgeSession,
    fetchImpl?: FetchImpl,
): Promise<LoginStatus> {
    if (!session.neteaseCookie) return { loggedIn: false };
    const { status, body } = await neGet(env, session, '/login/status', {}, fetchImpl);
    if (status !== 200 || !isRecord(body) || !isRecord(body.data) || !isRecord(body.data.profile)) {
        return { loggedIn: false };
    }
    const profile = body.data.profile;
    return {
        loggedIn: true,
        ...(pickText(profile, 'nickname') ? { nickname: pickText(profile, 'nickname') } : {}),
        ...(pickNumber(profile, 'userId') !== undefined ? { userId: pickNumber(profile, 'userId') } : {}),
    };
}

export type { SubsonicPlatform };
