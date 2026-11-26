// api-ts/subsonic/md5.ts
// 纯 TypeScript 的 MD5（RFC 1321）：Subsonic 的 token 鉴权要算 MD5(password + salt)，
// Edge Runtime 下没有 node:crypto，所以这里自带一份，不拉依赖。

const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const K: number[] = [];
for (let i = 0; i < 64; i += 1) {
    K.push(Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);
}

const leftRotate = (value: number, shift: number): number => (
    ((value << shift) | (value >>> (32 - shift))) >>> 0
);

/** MD5 摘要的小写十六进制串；输入按 UTF-8 编码。 */
export function md5Hex(text: string): string {
    const bytes = new TextEncoder().encode(text);
    const bitLength = bytes.length * 8;
    const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6;
    const padded = new Uint8Array(paddedLength);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLength - 8, bitLength >>> 0, true);
    view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x100000000), true);

    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;

    for (let offset = 0; offset < paddedLength; offset += 64) {
        const words: number[] = [];
        for (let i = 0; i < 16; i += 1) words.push(view.getUint32(offset + i * 4, true));
        let a = a0;
        let b = b0;
        let c = c0;
        let d = d0;
        for (let i = 0; i < 64; i += 1) {
            let f: number;
            let g: number;
            if (i < 16) {
                f = (b & c) | (~b & d);
                g = i;
            } else if (i < 32) {
                f = (d & b) | (~d & c);
                g = (5 * i + 1) % 16;
            } else if (i < 48) {
                f = b ^ c ^ d;
                g = (3 * i + 5) % 16;
            } else {
                f = c ^ (b | ~d);
                g = (7 * i) % 16;
            }
            const temp = d;
            d = c;
            c = b;
            const sum = (a + f + K[i] + words[g]) >>> 0;
            b = (b + leftRotate(sum, S[i])) >>> 0;
            a = temp;
        }
        a0 = (a0 + a) >>> 0;
        b0 = (b0 + b) >>> 0;
        c0 = (c0 + c) >>> 0;
        d0 = (d0 + d) >>> 0;
    }

    const words = [a0, b0, c0, d0];
    let hex = '';
    for (const word of words) {
        for (let i = 0; i < 4; i += 1) {
            hex += ((word >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
        }
    }
    return hex;
}
