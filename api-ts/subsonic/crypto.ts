// api-ts/subsonic/crypto.ts
// 桥接自己的 AES-256-GCM 密封：密钥由 QQ_SESSION_SECRET 按用途分开派生，
// 与 QQ 会话密钥、音频代理凭证密钥都不共用 —— 一个泄露不能反推另一个。
// 密封对象一律带 `{ v, exp }`：版本号与过期时间，解不开、过期、形状不对都回 null，
// 调用方按“凭证无效”处理，绝不把密文或失败原因带出去。

export const BRIDGE_KEY_LABEL = 'folia-subsonic-bridge-v1';
export const SETUP_KEY_LABEL = 'folia-subsonic-setup-v1';
/** 服务端 Blob 会话存储的密封标签：与发给 Coda 的桥接 token 分开派生，互不通用。 */
export const BLOB_SESSION_KEY_LABEL = 'folia-subsonic-blob-session-v1';

/** 文本的 SHA-256 十六进制摘要（Blob 会话路径名派生用，不可逆）。 */
export async function sha256Hex(text: string): Promise<string> {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const base64UrlEncode = (bytes: Uint8Array): string => {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
};

const base64UrlDecode = (text: string): Uint8Array | null => {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
    let binary: string;
    try {
        binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
    } catch {
        return null;
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
};

const deriveKey = async (secret: string, label: string): Promise<CryptoKey> => {
    const material = await globalThis.crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(`${label}:${secret}`),
    );
    return globalThis.crypto.subtle.importKey('raw', material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
};

/** 把一个 JSON 对象封成 base64url 密文；`ttlMs` 过后解开回 null。 */
export async function sealJson(secret: string, label: string, payload: Record<string, unknown>, ttlMs: number): Promise<string> {
    const key = await deriveKey(secret, label);
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const body = JSON.stringify({ ...payload, v: 1, exp: Date.now() + ttlMs });
    const ciphertext = await globalThis.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        key,
        new TextEncoder().encode(body),
    );
    const sealed = new Uint8Array(iv.byteLength + ciphertext.byteLength);
    sealed.set(iv, 0);
    sealed.set(new Uint8Array(ciphertext), iv.byteLength);
    return base64UrlEncode(sealed);
}

/** 解开 sealJson 的密文：形状不对、解不开、过期、版本不对都回 null。 */
export async function unsealJson(secret: string, label: string, token: string): Promise<Record<string, unknown> | null> {
    const sealed = base64UrlDecode(token);
    if (!sealed || sealed.byteLength <= 12) return null;
    let payload: Record<string, unknown>;
    try {
        const key = await deriveKey(secret, label);
        const plaintext = await globalThis.crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: sealed.slice(0, 12) },
            key,
            sealed.slice(12),
        );
        const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintext));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        payload = parsed as Record<string, unknown>;
    } catch {
        return null;
    }
    if (payload.v !== 1) return null;
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= Date.now()) return null;
    return payload;
}
