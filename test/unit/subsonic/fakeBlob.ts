// test/unit/subsonic/fakeBlob.ts
// 内存里的 Vercel Blob 替身：实现 sessions.ts 用的那几步（LIST 找对象 → GET 公开 URL 取文本、
// PUT 上传覆盖），供 Blob 会话存储的单测用；不碰真实网络，也不碰真实 token。
// 公开 URL 的 host 是假的（fake.public.blob.vercel-storage.com），只用来区分“走 Blob API”
// 还是“走公开 URL 读对象”。

export interface FakeBlobStore {
    /** 已存对象：路径名 → 存入的文本（密封后的会话）。 */
    objects: Map<string, string>;
    /** 所有收到的请求 URL（按顺序），用来断言调用了哪些 Blob API。 */
    calls: string[];
    /** 所有收到的请求 init（按顺序），用来断言认证头与上传头。 */
    inits: unknown[];
    fetch: typeof fetch;
}

export function createFakeBlobFetch(): FakeBlobStore {
    const objects = new Map<string, string>();
    const calls: string[] = [];
    const inits: unknown[] = [];
    const jsonOk = (body: unknown, status = 200) => ({
        ok: status < 300,
        status,
        json: async () => body,
        text: async () => JSON.stringify(body),
    });
    const fetchImpl = (async (rawUrl: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
        calls.push(rawUrl);
        inits.push(init);
        const url = new URL(rawUrl);
        if (url.origin === 'https://vercel.com' && (url.pathname === '/api/blob' || url.pathname === '/api/blob/')) {
            const pathname = url.searchParams.get('pathname');
            const prefix = url.searchParams.get('prefix');
            if (init?.method === 'PUT' && pathname) {
                objects.set(pathname, typeof init.body === 'string' ? init.body : '');
                return jsonOk({ url: `https://fake.public.blob.vercel-storage.com/${pathname}`, pathname });
            }
            if (prefix) {
                const found = [...objects.keys()].filter((key) => key.startsWith(prefix));
                return jsonOk({
                    blobs: found.map((key) => ({ url: `https://fake.public.blob.vercel-storage.com/${key}`, pathname: key })),
                });
            }
            return jsonOk({ blobs: [] });
        }
        if (url.origin === 'https://fake.public.blob.vercel-storage.com') {
            const pathname = decodeURIComponent(url.pathname.slice(1));
            const body = objects.get(pathname);
            if (body === undefined) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
            return { ok: true, status: 200, json: async () => ({}), text: async () => body };
        }
        return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    }) as unknown as typeof fetch;
    return { objects, calls, inits, fetch: fetchImpl };
}
