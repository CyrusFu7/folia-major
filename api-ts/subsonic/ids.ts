// api-ts/subsonic/ids.ts
// Subsonic 侧的不透明 id：`<平台>:<种类>:<平台原始 id>`，例如 `qq:track:003...`、`ne:album:123`。
// 种类之外另有两段固定的虚拟文件夹 id（`folder:qq` / `folder:ne`），对应 getMusicFolders 的两栏。

export type SubsonicPlatform = 'qq' | 'ne';
export type SubsonicIdKind = 'track' | 'album' | 'artist' | 'playlist' | 'folder';

export interface ParsedSubsonicId {
    platform: SubsonicPlatform;
    kind: SubsonicIdKind;
    raw: string;
}

const ID_PATTERN = /^(qq|ne):(track|album|artist|playlist|folder):(.+)$/;
const FOLDER_PATTERN = /^folder:(qq|ne)$/;

/** 编一个 Subsonic id；原始 id 里的分隔符先转义，免得解码时错位。 */
export function encodeSubsonicId(platform: SubsonicPlatform, kind: Exclude<SubsonicIdKind, 'folder'>, raw: string): string {
    return `${platform}:${kind}:${encodeURIComponent(raw)}`;
}

/** 虚拟文件夹 id：`folder:qq`（QQ音乐）或 `folder:ne`（网易云音乐）。 */
export function encodeFolderId(platform: SubsonicPlatform): string {
    return `folder:${platform}`;
}

/** “我喜欢”虚拟歌单 id：平台内唯一，getPlaylist(s) 与 getMusicDirectory 都认。 */
export function encodeLikedPlaylistId(platform: SubsonicPlatform): string {
    return `${platform}:playlist:liked`;
}

export function isLikedPlaylistId(parsed: ParsedSubsonicId): boolean {
    return parsed.kind === 'playlist' && parsed.raw === 'liked';
}

/**
 * 解一个 Subsonic id：形状不对、平台或种类不在白名单、原始 id 为空都回 null（调用方按 70 处理），
 * 绝不抛错、绝不把原串原样当成平台 id 去请求。
 */
export function parseSubsonicId(value: unknown): ParsedSubsonicId | null {
    if (typeof value !== 'string' || !value) return null;
    const folder = FOLDER_PATTERN.exec(value);
    if (folder) return { platform: folder[1] as SubsonicPlatform, kind: 'folder', raw: folder[1] };
    const match = ID_PATTERN.exec(value);
    if (!match) return null;
    // 编码后的原始 id 里不可能出现字面 `:` 或 `/`（encodeSubsonicId 会转义它们），
    // 出现就是手工拼的串，不认。
    if (match[3].includes(':') || match[3].includes('/')) return null;
    let raw: string;
    try {
        raw = decodeURIComponent(match[3]);
    } catch {
        return null;
    }
    if (!raw) return null;
    return { platform: match[1] as SubsonicPlatform, kind: match[2] as SubsonicIdKind, raw };
}
