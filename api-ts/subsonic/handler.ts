// api-ts/subsonic/handler.ts
// Subsonic / OpenSubsonic 服务端：Coda 只懂这套协议，桥接把每次请求现算成平台数据。
// 回包一律 JSON 信封 `{ "subsonic-response": { status, version: "1.16.1", ... } }`；
// 未知接口回 Subsonic 错误体，不崩、不回 HTML 404。
// `stream` 与 `getCoverArt` 只做 302，不中转音频/图片字节（Hobby 套餐不扛长连接）。
// 搜索两平台并行（实测网易云一次搜索约 7 秒，串行会等出两倍时间）。

import { authenticateSubsonic } from './auth.js';
import {
    encodeFolderId, encodeLikedPlaylistId, isLikedPlaylistId, parseSubsonicId,
} from './ids.js';
import {
    getNeAlbum, getNeArtist, getNeArtistAlbums, getNeArtistCoverUrl, getNeLikedSongs,
    getNePlayUrl, getNePlaylistCoverUrl, getNePlaylistTracks, getNePlaylists, getNeSongCoverUrl,
    getQqAlbum, getQqArtist, getQqArtistAlbums, getQqLikedSongs, getQqPlayUrl,
    getQqPlaylistCoverUrl, getQqPlaylistTracks, getQqPlaylists, getQqSongCoverUrl, normalizeNeAlbum,
    normalizeNeArtist, normalizeNeSong, normalizeQqAlbum, normalizeQqSong,
    qqAlbumCoverUrl, qqArtistAvatarUrl, searchNe, searchQq,
    type FetchImpl, type SubsonicAlbum, type SubsonicArtist, type SubsonicPlaylist, type SubsonicSong,
} from './platforms.js';
import { isQqSessionExpired, loadSession, serverStorageConfigured, type BridgeSession, type SubsonicEnv } from './sessions.js';

export const SUBSONIC_VERSION = '1.16.1';
export const SUBSONIC_SERVER_VERSION = '1.0.0-folia-bridge';

const jsonResponse = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
});

const okEnvelope = (payload: Record<string, unknown>): Response => jsonResponse({
    'subsonic-response': {
        status: 'ok',
        version: SUBSONIC_VERSION,
        type: 'folia-subsonic',
        serverVersion: SUBSONIC_SERVER_VERSION,
        openSubsonic: true,
        ...payload,
    },
});

const errorEnvelope = (code: number, message: string): Response => jsonResponse({
    'subsonic-response': {
        status: 'failed',
        version: SUBSONIC_VERSION,
        type: 'folia-subsonic',
        serverVersion: SUBSONIC_SERVER_VERSION,
        openSubsonic: true,
        error: { code, message },
    },
});

/** QQ 会话过期时的专用错误：码 50 + 中文说明，让 Coda 用户知道去设置页重登。 */
const QQ_SESSION_EXPIRED_MESSAGE = 'QQ 登录已过期，请在设置页重新登录';

const folderChildren = (platform: 'qq' | 'ne', name: string) => ({
    id: encodeFolderId(platform),
    name,
});

interface HandlerPorts {
    fetchImpl?: FetchImpl;
    now?: () => number;
}

const clampInt = (value: string | null, fallback: number, min: number, max: number): number => {
    const parsed = value === null ? NaN : Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(parsed)));
};

/** 喜欢的歌里的歌手去重（平台 + 歌手 id），按名字排好，供 getIndexes 与文件夹目录共用。 */
function artistsFromSongs(songs: SubsonicSong[]): SubsonicArtist[] {
    const seen = new Set<string>();
    const artists: SubsonicArtist[] = [];
    for (const song of songs) {
        if (!song.artistId || !song.artist) continue;
        if (seen.has(song.artistId)) continue;
        seen.add(song.artistId);
        artists.push({ id: song.artistId, name: song.artist });
    }
    artists.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    return artists;
}

function groupArtistsByInitial(artists: SubsonicArtist[]): { name: string; artist: { id: string; name: string }[] }[] {
    const groups = new Map<string, { id: string; name: string }[]>();
    for (const artist of artists) {
        const initial = /^[A-Za-z]/.test(artist.name) ? artist.name[0].toUpperCase() : '#';
        const list = groups.get(initial) ?? [];
        list.push({ id: artist.id, name: artist.name });
        groups.set(initial, list);
    }
    return [...groups.entries()]
        .sort(([a], [b]) => (a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b)))
        .map(([name, artist]) => ({ name, artist }));
}

function albumsFromSongs(songs: SubsonicSong[]): SubsonicAlbum[] {
    const seen = new Map<string, SubsonicAlbum>();
    for (const song of songs) {
        if (!song.albumId) continue;
        const existing = seen.get(song.albumId);
        if (existing) {
            existing.songCount += 1;
            existing.duration += song.duration;
            continue;
        }
        seen.set(song.albumId, {
            id: song.albumId,
            parent: song.albumId.startsWith('ne:') ? 'folder:ne' : 'folder:qq',
            isDir: true,
            name: song.album ?? 'Unknown Album',
            ...(song.artist ? { artist: song.artist } : {}),
            ...(song.artistId ? { artistId: song.artistId } : {}),
            songCount: 1,
            duration: song.duration,
            coverArt: song.albumId,
        });
    }
    return [...seen.values()];
}

async function likedSongs(env: SubsonicEnv, session: BridgeSession, fetchImpl?: FetchImpl): Promise<SubsonicSong[]> {
    const [qq, ne] = await Promise.allSettled([
        getQqLikedSongs(env, session, fetchImpl),
        getNeLikedSongs(env, session, fetchImpl),
    ]);
    return [
        ...(qq.status === 'fulfilled' ? qq.value : []),
        ...(ne.status === 'fulfilled' ? ne.value : []),
    ];
}

function handlePing(): Response {
    return okEnvelope({});
}

function handleGetMusicFolders(): Response {
    return okEnvelope({
        musicFolders: {
            musicFolder: [folderChildren('qq', 'QQ音乐'), folderChildren('ne', '网易云音乐')],
        },
    });
}

async function handleGetIndexes(env: SubsonicEnv, session: BridgeSession, ports: HandlerPorts): Promise<Response> {
    const songs = await likedSongs(env, session, ports.fetchImpl);
    const artists = artistsFromSongs(songs);
    return okEnvelope({
        indexes: {
            index: groupArtistsByInitial(artists),
            lastModified: (ports.now ?? Date.now)(),
        },
    });
}

async function handleGetMusicDirectory(
    env: SubsonicEnv,
    session: BridgeSession,
    params: URLSearchParams,
    ports: HandlerPorts,
): Promise<Response> {
    const id = params.get('id') ?? '';
    const parsed = parseSubsonicId(id);
    if (!parsed) return errorEnvelope(70, '找不到这条内容');
    const fetchImpl = ports.fetchImpl;

    if (parsed.kind === 'folder') {
        const songs = await likedSongs(env, session, fetchImpl);
        const artists = artistsFromSongs(songs.filter((song) => song.id.startsWith(`${parsed.platform}:`)));
        const likedSongsOfPlatform = songs.filter((song) => song.id.startsWith(`${parsed.platform}:`));
        const likedAlbum: SubsonicAlbum = {
            id: encodeLikedPlaylistId(parsed.platform),
            parent: encodeFolderId(parsed.platform),
            isDir: true,
            name: '我喜欢的音乐',
            songCount: likedSongsOfPlatform.length,
            duration: 0,
        };
        const liked: SubsonicAlbum[] = likedSongsOfPlatform.length === 0 ? [] : [likedAlbum];
        const children = [
            ...artists.map((artist) => ({ ...artist, isDir: true, parent: encodeFolderId(parsed.platform) })),
            ...liked,
        ];
        return okEnvelope({
            directory: {
                id: encodeFolderId(parsed.platform),
                name: parsed.platform === 'qq' ? 'QQ音乐' : '网易云音乐',
                child: children,
            },
        });
    }

    if (parsed.kind === 'artist') {
        const albumsPromise = parsed.platform === 'qq'
            ? getQqArtistAlbums(env, session, parsed.raw, 50, fetchImpl)
            : getNeArtistAlbums(env, session, Number(parsed.raw), 50, fetchImpl);
        const artistPromise = parsed.platform === 'qq'
            ? getQqArtist(env, session, parsed.raw, fetchImpl)
            : getNeArtist(env, session, Number(parsed.raw), fetchImpl);
        const [albums, artist] = await Promise.all([albumsPromise, artistPromise]);
        return okEnvelope({
            directory: {
                id,
                parent: encodeFolderId(parsed.platform),
                name: artist?.name ?? '',
                child: albums,
            },
        });
    }

    if (parsed.kind === 'album') {
        const result = parsed.platform === 'qq'
            ? await getQqAlbum(env, session, parsed.raw, fetchImpl)
            : await getNeAlbum(env, session, Number(parsed.raw), fetchImpl);
        return okEnvelope({
            directory: {
                id,
                parent: result.album?.parent ?? encodeFolderId(parsed.platform),
                name: result.album?.name ?? '',
                child: result.songs,
            },
        });
    }

    if (parsed.kind === 'playlist') {
        if (isLikedPlaylistId(parsed)) {
            const songs = await likedSongs(env, session, fetchImpl);
            const mine = songs.filter((song) => song.id.startsWith(`${parsed.platform}:`));
            return okEnvelope({
                directory: {
                    id,
                    parent: encodeFolderId(parsed.platform),
                    name: '我喜欢的音乐',
                    child: mine,
                },
            });
        }
        if (parsed.platform === 'qq') {
            const { songs, name } = await getQqPlaylistTracks(env, session, parsed.raw, fetchImpl);
            return okEnvelope({
                directory: {
                    id,
                    parent: encodeFolderId(parsed.platform),
                    name: name ?? '',
                    child: songs,
                },
            });
        }
        const [songs, playlists] = await Promise.all([
            getNePlaylistTracks(env, session, Number(parsed.raw), fetchImpl),
            getNePlaylists(env, session, fetchImpl),
        ]);
        const name = playlists.find((item) => item.id === id)?.name ?? '';
        return okEnvelope({
            directory: {
                id,
                parent: encodeFolderId(parsed.platform),
                name,
                child: songs,
            },
        });
    }

    return errorEnvelope(70, '找不到这条内容');
}

async function handleSearch3(
    env: SubsonicEnv,
    session: BridgeSession,
    params: URLSearchParams,
    ports: HandlerPorts,
): Promise<Response> {
    const query = (params.get('query') ?? '').trim();
    if (!query) return errorEnvelope(10, '缺少搜索关键词');
    const songCount = clampInt(params.get('songCount'), 20, 1, 50);
    const albumCount = clampInt(params.get('albumCount'), 10, 0, 50);
    const artistCount = clampInt(params.get('artistCount'), 10, 0, 50);
    const fetchImpl = ports.fetchImpl;

    // 两平台并行：网易云一次搜索约 7 秒，串行要等出两倍时间；一边失败不拖垮另一边。
    // QQ 的 /search 只有 song / album / playlist 三种，歌手搜索只有网易云有（type 100）。
    const [qqSongs, neSongs, qqAlbums, neAlbums, neArtists] = await Promise.allSettled([
        searchQq(env, session, query, 'song', songCount, fetchImpl),
        searchNe(env, session, query, 1, songCount, fetchImpl),
        albumCount > 0 ? searchQq(env, session, query, 'album', albumCount, fetchImpl) : Promise.resolve([]),
        albumCount > 0 ? searchNe(env, session, query, 10, albumCount, fetchImpl) : Promise.resolve([]),
        artistCount > 0 ? searchNe(env, session, query, 100, artistCount, fetchImpl) : Promise.resolve([]),
    ]);
    const songs = [
        ...(qqSongs.status === 'fulfilled' ? qqSongs.value.map((raw) => normalizeQqSong(raw)) : []),
        ...(neSongs.status === 'fulfilled' ? neSongs.value.map((raw) => normalizeNeSong(raw)) : []),
    ].filter((song): song is SubsonicSong => song !== null).slice(0, songCount * 2);
    const albums = [
        ...(qqAlbums.status === 'fulfilled' ? qqAlbums.value.map((raw) => normalizeQqAlbum(raw)) : []),
        ...(neAlbums.status === 'fulfilled' ? neAlbums.value.map((raw) => normalizeNeAlbum(raw)) : []),
    ].filter((album): album is SubsonicAlbum => album !== null).slice(0, albumCount * 2);
    const artists = [
        ...(neArtists.status === 'fulfilled' ? neArtists.value.map((raw) => normalizeNeArtist(raw)) : []),
    ].filter((artist): artist is SubsonicArtist => artist !== null).slice(0, artistCount * 2);
    return okEnvelope({
        searchResult3: {
            ...(songs.length ? { song: songs } : {}),
            ...(albums.length ? { album: albums } : {}),
            ...(artists.length ? { artist: artists } : {}),
        },
    });
}

async function handleGetAlbumList2(
    env: SubsonicEnv,
    session: BridgeSession,
    params: URLSearchParams,
    ports: HandlerPorts,
): Promise<Response> {
    const type = params.get('type') ?? 'newest';
    const size = clampInt(params.get('size'), 20, 1, 50);
    const offset = clampInt(params.get('offset'), 0, 0, 10000);
    // 无登录时没有喜欢的数据：回空列表，不报错（Coda 的浏览页照常打开）。
    if (!session.qqToken && !session.neteaseCookie) return okEnvelope({ albumList2: { album: [] } });
    const songs = await likedSongs(env, session, ports.fetchImpl);
    let albums = albumsFromSongs(songs);
    if (type === 'alphabeticalByName') {
        albums = [...albums].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    } else if (type === 'alphabeticalByArtist') {
        albums = [...albums].sort((a, b) => (a.artist ?? '').localeCompare(b.artist ?? '', 'zh-CN'));
    } else if (type === 'random') {
        albums = [...albums].sort(() => Math.random() - 0.5);
    }
    // `newest`：喜欢列表本身是最近喜欢在前，专辑按首次出现的顺序就是“最近”的近似。
    return okEnvelope({ albumList2: { album: albums.slice(offset, offset + size) } });
}

async function handleGetArtist(
    env: SubsonicEnv,
    session: BridgeSession,
    params: URLSearchParams,
    ports: HandlerPorts,
): Promise<Response> {
    const parsed = parseSubsonicId(params.get('id'));
    if (!parsed || parsed.kind !== 'artist') return errorEnvelope(70, '找不到这位歌手');
    const fetchImpl = ports.fetchImpl;
    if (parsed.platform === 'qq') {
        const [artist, albums] = await Promise.all([
            getQqArtist(env, session, parsed.raw, fetchImpl),
            getQqArtistAlbums(env, session, parsed.raw, 50, fetchImpl),
        ]);
        if (!artist) return errorEnvelope(70, '找不到这位歌手');
        return okEnvelope({ artist: { ...artist, albumCount: albums.length, album: albums } });
    }
    const [artist, albums] = await Promise.all([
        getNeArtist(env, session, Number(parsed.raw), fetchImpl),
        getNeArtistAlbums(env, session, Number(parsed.raw), 50, fetchImpl),
    ]);
    if (!artist) return errorEnvelope(70, '找不到这位歌手');
    return okEnvelope({ artist: { ...artist, albumCount: albums.length, album: albums } });
}

async function handleGetAlbum(
    env: SubsonicEnv,
    session: BridgeSession,
    params: URLSearchParams,
    ports: HandlerPorts,
): Promise<Response> {
    const parsed = parseSubsonicId(params.get('id'));
    if (!parsed || parsed.kind !== 'album') return errorEnvelope(70, '找不到这张专辑');
    const fetchImpl = ports.fetchImpl;
    if (parsed.platform === 'qq') {
        const { album, songs } = await getQqAlbum(env, session, parsed.raw, fetchImpl);
        if (!album) return errorEnvelope(70, '找不到这张专辑');
        return okEnvelope({
            album: {
                ...album,
                songCount: songs.length,
                duration: songs.reduce((sum, song) => sum + song.duration, 0),
                song: songs,
            },
        });
    }
    const { album, songs } = await getNeAlbum(env, session, Number(parsed.raw), fetchImpl);
    if (!album) return errorEnvelope(70, '找不到这张专辑');
    return okEnvelope({
        album: {
            ...album,
            songCount: songs.length,
            duration: songs.reduce((sum, song) => sum + song.duration, 0),
            song: songs,
        },
    });
}

async function handleGetPlaylists(
    env: SubsonicEnv,
    session: BridgeSession,
    ports: HandlerPorts,
): Promise<Response> {
    const fetchImpl = ports.fetchImpl;
    const [qq, ne] = await Promise.allSettled([
        getQqPlaylists(env, session, fetchImpl),
        getNePlaylists(env, session, fetchImpl),
    ]);
    const playlists: SubsonicPlaylist[] = [];
    if (qq.status === 'fulfilled' && qq.value.length > 0) {
        playlists.push({
            id: encodeLikedPlaylistId('qq'),
            name: '我喜欢的音乐（QQ音乐）',
            songCount: 0,
        });
        playlists.push(...qq.value);
    }
    if (ne.status === 'fulfilled' && ne.value.length > 0) {
        playlists.push({
            id: encodeLikedPlaylistId('ne'),
            name: '我喜欢的音乐（网易云音乐）',
            songCount: 0,
        });
        playlists.push(...ne.value);
    }
    return okEnvelope({ playlists: { playlist: playlists } });
}

async function handleGetPlaylist(
    env: SubsonicEnv,
    session: BridgeSession,
    params: URLSearchParams,
    ports: HandlerPorts,
): Promise<Response> {
    const parsed = parseSubsonicId(params.get('id'));
    if (!parsed || parsed.kind !== 'playlist') return errorEnvelope(70, '找不到这个歌单');
    const fetchImpl = ports.fetchImpl;
    if (isLikedPlaylistId(parsed)) {
        const songs = await likedSongs(env, session, fetchImpl);
        const mine = songs.filter((song) => song.id.startsWith(`${parsed.platform}:`));
        return okEnvelope({
            playlist: {
                id: params.get('id'),
                name: '我喜欢的音乐',
                songCount: mine.length,
                duration: mine.reduce((sum, song) => sum + song.duration, 0),
                song: mine,
            },
        });
    }
    if (parsed.platform === 'qq') {
        const { songs, name } = await getQqPlaylistTracks(env, session, parsed.raw, fetchImpl);
        return okEnvelope({
            playlist: {
                id: params.get('id'),
                name: name ?? '',
                songCount: songs.length,
                duration: songs.reduce((sum, song) => sum + song.duration, 0),
                song: songs,
            },
        });
    }
    const [songs, playlists] = await Promise.all([
        getNePlaylistTracks(env, session, Number(parsed.raw), fetchImpl),
        getNePlaylists(env, session, fetchImpl),
    ]);
    return okEnvelope({
        playlist: {
            id: params.get('id'),
            name: playlists.find((item) => item.id === params.get('id'))?.name ?? '',
            songCount: songs.length,
            duration: songs.reduce((sum, song) => sum + song.duration, 0),
            song: songs,
        },
    });
}

function handleGetUser(params: URLSearchParams, env: SubsonicEnv): Response {
    const username = params.get('u') ?? env.SUBSONIC_USER ?? 'cyrus';
    return okEnvelope({
        user: {
            username,
            scrobblingEnabled: false,
            adminRole: false,
            settingsRole: false,
            downloadRole: true,
            uploadRole: false,
            playlistRole: true,
            coverArtRole: true,
            commentRole: false,
            podcastRole: false,
            streamRole: true,
            jukeboxRole: false,
            shareRole: false,
            videoConversionRole: false,
            folder: [encodeFolderId('qq'), encodeFolderId('ne')],
        },
    });
}

async function handleGetCoverArt(
    env: SubsonicEnv,
    session: BridgeSession,
    params: URLSearchParams,
    ports: HandlerPorts,
): Promise<Response> {
    const parsed = parseSubsonicId(params.get('id'));
    if (!parsed) return errorEnvelope(70, '找不到这张封面');
    const fetchImpl = ports.fetchImpl;
    const size = params.get('size');
    let url = '';
    if (parsed.kind === 'album') {
        if (parsed.platform === 'qq') {
            url = qqAlbumCoverUrl(parsed.raw);
        } else {
            const { coverUrl } = await getNeAlbum(env, session, Number(parsed.raw), fetchImpl);
            url = coverUrl ?? '';
        }
    } else if (parsed.kind === 'track') {
        url = parsed.platform === 'qq'
            ? await getQqSongCoverUrl(env, session, parsed.raw, fetchImpl)
            : await getNeSongCoverUrl(env, session, Number(parsed.raw), fetchImpl);
    } else if (parsed.kind === 'artist') {
        url = parsed.platform === 'qq'
            ? qqArtistAvatarUrl(parsed.raw)
            : await getNeArtistCoverUrl(env, session, Number(parsed.raw), fetchImpl);
    } else if (parsed.kind === 'playlist') {
        if (isLikedPlaylistId(parsed)) return errorEnvelope(70, '找不到这张封面');
        url = parsed.platform === 'qq'
            ? await getQqPlaylistCoverUrl(env, session, parsed.raw, fetchImpl)
            : await getNePlaylistCoverUrl(env, session, Number(parsed.raw), fetchImpl);
    }
    if (!url) return errorEnvelope(70, '找不到这张封面');
    // 网易云图片支持 `?param=宽y高` 缩放；QQ 的 T002 规则已固定 300 尺寸，不用拼。
    // `size` 只认纯数字（1–2000），别的直接忽略，不拼进跳转 URL。
    const sizeNumber = /^\d+$/.test(size ?? '') ? Number(size) : NaN;
    if (Number.isFinite(sizeNumber) && sizeNumber >= 1 && sizeNumber <= 2000 && /music\.126\.net/.test(url)) {
        url += `?param=${sizeNumber}y${sizeNumber}`;
    }
    return new Response(null, { status: 302, headers: { Location: url, 'cache-control': 'public, max-age=86400' } });
}

async function handleStream(
    env: SubsonicEnv,
    session: BridgeSession,
    params: URLSearchParams,
    ports: HandlerPorts,
): Promise<Response> {
    // `format` / `maxBitRate` 宽容处理：直接忽略，不报错（桥接只给一个音质）。
    const parsed = parseSubsonicId(params.get('id'));
    if (!parsed || parsed.kind !== 'track') return errorEnvelope(70, '找不到这首歌');
    const fetchImpl = ports.fetchImpl;
    if (parsed.platform === 'qq') {
        if (session.qqToken && isQqSessionExpired(session, (ports.now ?? Date.now)())) {
            return errorEnvelope(50, QQ_SESSION_EXPIRED_MESSAGE);
        }
        const result = await getQqPlayUrl(env, session, parsed.raw, fetchImpl);
        if (!result.url) {
            if (result.httpStatus === 401) {
                return errorEnvelope(50, QQ_SESSION_EXPIRED_MESSAGE);
            }
            return errorEnvelope(50, session.qqToken
                ? 'QQ 音乐没有这首歌的播放链接，请稍后重试'
                : '这首歌需要 QQ 音乐登录，请在设置页登录后重试');
        }
        // getMusicPlay 回包里的链接已被 qq.ts 改写成音频代理地址：302 过去，字节走代理。
        return new Response(null, { status: 302, headers: { Location: result.url } });
    }
    const result = await getNePlayUrl(env, session, Number(parsed.raw), fetchImpl);
    if (!result.url) {
        return errorEnvelope(50, '网易云音乐没有这首歌的播放链接（可能需要登录或 VIP），请在设置页登录后重试');
    }
    return new Response(null, { status: 302, headers: { Location: result.url } });
}

/**
 * Subsonic 请求总入口：`endpoint` 是 rewrite 注入的 `path` 还原后的路径（`ping`、`search3`…），
 * `params` 是调用方原本带的 query。先鉴权，再按有没有服务端会话补会话，最后分发。
 * 未知接口回 Subsonic 错误体；内部异常也包成错误体，不把堆栈与平台细节带出去。
 */
export async function handleSubsonicRequest(
    endpoint: string,
    params: URLSearchParams,
    env: SubsonicEnv,
    ports: HandlerPorts = {},
): Promise<Response> {
    try {
        const auth = await authenticateSubsonic(params, env);
        if (!auth.ok) return errorEnvelope(auth.code, auth.message);
        const session: BridgeSession = { ...auth.session };
        if (Object.keys(session).length === 0 && serverStorageConfigured(env)) {
            Object.assign(session, await loadSession(env, ports.fetchImpl ?? fetch));
        }
        const normalized = endpoint.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.view$/i, '');

        switch (normalized) {
            case 'ping':
                return handlePing();
            case 'getLicense':
                return okEnvelope({ license: { valid: true, email: '', licenseExpires: '2999-01-01T00:00:00' } });
            case 'getMusicFolders':
                return handleGetMusicFolders();
            case 'getIndexes':
                return await handleGetIndexes(env, session, ports);
            case 'getMusicDirectory':
                return await handleGetMusicDirectory(env, session, params, ports);
            case 'search3':
                return await handleSearch3(env, session, params, ports);
            case 'getAlbumList2':
                return await handleGetAlbumList2(env, session, params, ports);
            case 'getArtist':
                return await handleGetArtist(env, session, params, ports);
            case 'getAlbum':
                return await handleGetAlbum(env, session, params, ports);
            case 'getPlaylists':
                return await handleGetPlaylists(env, session, ports);
            case 'getPlaylist':
                return await handleGetPlaylist(env, session, params, ports);
            case 'getUser':
                return handleGetUser(params, env);
            case 'getOpenSubsonicExtensions':
                return okEnvelope({ openSubsonicExtensions: [] });
            case 'getCoverArt':
                return await handleGetCoverArt(env, session, params, ports);
            case 'stream':
                return await handleStream(env, session, params, ports);
            case 'download':
                // 与 stream 同一条解析：Coda 的离线缓存可能调 download 而不是 stream。
                return await handleStream(env, session, params, ports);
            default:
                return errorEnvelope(0, `不支持的接口：${normalized}`);
        }
    } catch (error) {
        console.warn('[subsonic] request failed', error instanceof Error ? error.name : 'Error');
        return errorEnvelope(0, '服务器内部错误，请稍后重试');
    }
}

export type { SubsonicEnv };
export type { BridgeSession };
