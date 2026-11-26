import { describe, expect, it } from 'vitest';
import { encodeFolderId, encodeLikedPlaylistId, encodeSubsonicId, isLikedPlaylistId, parseSubsonicId } from '../../../api-ts/subsonic/ids.js';

// test/unit/subsonic/ids.test.ts
// Subsonic id 的编解码往返与非法 id 的拒绝。

describe('subsonic ids', () => {
    it('round-trips track, album, artist and playlist ids', () => {
        const cases = [
            { platform: 'qq', kind: 'track', raw: '003abcXYZ123' },
            { platform: 'qq', kind: 'album', raw: '0008pB7t3bY2cJ' },
            { platform: 'qq', kind: 'artist', raw: '0025NhlN2yWrP4' },
            { platform: 'qq', kind: 'playlist', raw: '9777066643' },
            { platform: 'ne', kind: 'track', raw: '5257138' },
            { platform: 'ne', kind: 'album', raw: '512175' },
            { platform: 'ne', kind: 'artist', raw: '6452' },
            { platform: 'ne', kind: 'playlist', raw: '123456' },
        ] as const;
        for (const { platform, kind, raw } of cases) {
            const encoded = encodeSubsonicId(platform, kind, raw);
            expect(parseSubsonicId(encoded)).toEqual({ platform, kind, raw });
        }
    });

    it('round-trips folder and liked-playlist ids', () => {
        expect(parseSubsonicId(encodeFolderId('qq'))).toEqual({ platform: 'qq', kind: 'folder', raw: 'qq' });
        expect(parseSubsonicId(encodeFolderId('ne'))).toEqual({ platform: 'ne', kind: 'folder', raw: 'ne' });
        const liked = parseSubsonicId(encodeLikedPlaylistId('ne'));
        expect(liked).toEqual({ platform: 'ne', kind: 'playlist', raw: 'liked' });
        expect(liked && isLikedPlaylistId(liked)).toBe(true);
    });

    it('escapes separator characters in raw ids', () => {
        const encoded = encodeSubsonicId('qq', 'track', 'a:b/c');
        expect(parseSubsonicId(encoded)).toEqual({ platform: 'qq', kind: 'track', raw: 'a:b/c' });
    });

    it('rejects malformed ids', () => {
        for (const bad of [
            '',
            'qq:track:',
            'qq:track',
            'qq:song:123',
            'xx:track:123',
            'qq:track:123:extra',
            'folder:xx',
            'folder:',
            123,
            null,
            undefined,
            {},
        ]) {
            expect(parseSubsonicId(bad)).toBeNull();
        }
    });
});
