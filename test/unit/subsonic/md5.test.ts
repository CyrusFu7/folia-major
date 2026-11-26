import { describe, expect, it } from 'vitest';
import { md5Hex } from '../../../api-ts/subsonic/md5.js';

// test/unit/subsonic/md5.test.ts
// 纯 TS 的 MD5：以 RFC 1321 的标准向量核对（Subsonic token 鉴权靠它算 MD5(password + salt)）。

describe('md5Hex', () => {
    it('matches RFC 1321 test vectors', () => {
        expect(md5Hex('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
        expect(md5Hex('a')).toBe('0cc175b9c0f1b6a831c399e269772661');
        expect(md5Hex('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
        expect(md5Hex('message digest')).toBe('f96b697d7cb7938d525a2f31aaf161d0');
        expect(md5Hex('abcdefghijklmnopqrstuvwxyz')).toBe('c3fcd3d76192e4007dfb496cca67e13b');
        expect(md5Hex('The quick brown fox jumps over the lazy dog')).toBe('9e107d9d372bb6826bd81d3542a419d6');
    });

    it('encodes non-ASCII input as UTF-8', () => {
        // 与 Node 的 crypto 算出的值一致（汉字按 UTF-8 编码）。
        expect(md5Hex('周杰伦')).toBe('7a8941058aaf4df5147042ce104568da');
        expect(md5Hex('周杰伦')).not.toBe(md5Hex('周杰'));
    });
});
