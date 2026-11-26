// api-ts/subsonic/setup.ts
// 桥接设置页：独立路由 `/api/subsonic-setup`，返回 standalone HTML + JS。
// 先用 Subsonic 密码换一个 30 分钟的密封 setup token（POST body 传密码，不放 URL；
// token 放 sessionStorage，后续请求用 Bearer 头），再在页内登录：
// QQ 手机号短信登录直接调同源的 `/api/qq/login/phone/*`（与 Folia 网页版同一条路）；
// 网易云二维码登录经本路由中转到网易云 API（跨源直调要看 CORS，中转最稳）。
// 登录成功后把会话存到服务端（KV 优先，没配 KV 用 Blob；两者都没配才回一串密封桥接
// token，Cyrus 把它粘贴为 Coda 的密码 —— “token 当密码”模式）。
// 本文件不产生也不保存任何密码明文；手机号、验证码、cookie 的值永不进日志。

import { timingSafeEqual } from './auth.js';
import { checkNeLogin, checkQqLogin, neApiBase, qqApiBase } from './platforms.js';
import {
    BRIDGE_TOKEN_TTL_MS, blobConfigured, kvConfigured, loadSession, saveSession, sealBridgeSession,
    serverStorageConfigured, unsealBridgeSession, type BridgeSession, type SubsonicEnv,
} from './sessions.js';
import { sealJson, SETUP_KEY_LABEL, unsealJson } from './crypto.js';

export const SETUP_TOKEN_TTL_MS = 30 * 60_000;

const jsonResponse = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
});

const readJsonBody = async (request: Request): Promise<Record<string, unknown> | null> => {
    try {
        const body: unknown = await request.json();
        return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
    } catch {
        return null;
    }
};

/** 校验 Bearer setup token：没 secret、没 token、解不开、过期都回 false。 */
async function checkSetupToken(request: Request, env: SubsonicEnv): Promise<boolean> {
    if (!env.QQ_SESSION_SECRET) return false;
    const header = request.headers.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return false;
    const payload = await unsealJson(env.QQ_SESSION_SECRET, SETUP_KEY_LABEL, token);
    return payload?.kind === 'setup';
}

async function handleToken(request: Request, env: SubsonicEnv): Promise<Response> {
    if (!env.SUBSONIC_PASSWORD) return jsonResponse({ error: '服务器未配置 Subsonic 密码' }, 501);
    if (!env.QQ_SESSION_SECRET) return jsonResponse({ error: '服务器未配置 QQ_SESSION_SECRET' }, 501);
    const body = await readJsonBody(request);
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!password || !await timingSafeEqual(password, env.SUBSONIC_PASSWORD)) {
        return jsonResponse({ error: '密码不正确' }, 401);
    }
    const token = await sealJson(env.QQ_SESSION_SECRET, SETUP_KEY_LABEL, { kind: 'setup' }, SETUP_TOKEN_TTL_MS);
    return jsonResponse({ token });
}

async function handleStatus(request: Request, env: SubsonicEnv, fetchImpl: typeof fetch): Promise<Response> {
    if (!await checkSetupToken(request, env)) return jsonResponse({ error: '请先用密码登录设置页' }, 401);
    const body = await readJsonBody(request);
    let session: BridgeSession = {};
    if (serverStorageConfigured(env)) {
        session = await loadSession(env, fetchImpl);
    } else if (typeof body?.bridgeToken === 'string' && body.bridgeToken) {
        session = (await unsealBridgeSession(env, body.bridgeToken)) ?? {};
    }
    const [qq, ne] = await Promise.all([
        checkQqLogin(env, session, fetchImpl),
        checkNeLogin(env, session, fetchImpl),
    ]);
    return jsonResponse({
        mode: kvConfigured(env) ? 'kv' : blobConfigured(env) ? 'blob' : 'token',
        qq,
        netease: ne,
    });
}

async function handleSave(request: Request, env: SubsonicEnv, fetchImpl: typeof fetch): Promise<Response> {
    if (!await checkSetupToken(request, env)) return jsonResponse({ error: '请先用密码登录设置页' }, 401);
    const body = await readJsonBody(request);
    if (!body) return jsonResponse({ error: '请求体不是 JSON' }, 400);
    const patch: BridgeSession = {};
    if (typeof body.qqToken === 'string' && body.qqToken) patch.qqToken = body.qqToken;
    if (typeof body.qqExpiresAt === 'number' && Number.isFinite(body.qqExpiresAt)) patch.qqExpiresAt = body.qqExpiresAt;
    if (typeof body.neteaseCookie === 'string' && body.neteaseCookie) patch.neteaseCookie = body.neteaseCookie;
    if (typeof body.neteaseUserId === 'number' && Number.isFinite(body.neteaseUserId)) patch.neteaseUserId = body.neteaseUserId;
    if (Object.keys(patch).length === 0) return jsonResponse({ error: '没有可保存的会话' }, 400);

    if (serverStorageConfigured(env)) {
        // 服务端保存与已存会话合并：QQ、网易云分两次登录也不会互相覆盖。
        const saved = await saveSession(env, patch, fetchImpl);
        if (!saved) return jsonResponse({ error: '保存到服务器失败' }, 502);
        return jsonResponse({ mode: kvConfigured(env) ? 'kv' : 'blob', saved: true });
    }
    // token 模式没有服务端存储：这次保存要带上上一次发出的 bridgeToken 里的会话再合并，
    // 否则 QQ、网易云分两次登录会互相覆盖，只剩后一次的。
    let base: BridgeSession = {};
    if (typeof body.bridgeToken === 'string' && body.bridgeToken) {
        base = (await unsealBridgeSession(env, body.bridgeToken)) ?? {};
    }
    const token = await sealBridgeSession(env, { ...base, ...patch });
    if (!token) return jsonResponse({ error: '服务器未配置 QQ_SESSION_SECRET' }, 501);
    return jsonResponse({ mode: 'token', saved: true, bridgeToken: token, bridgeTokenTtlMs: BRIDGE_TOKEN_TTL_MS });
}

async function handleBridgeToken(request: Request, env: SubsonicEnv, fetchImpl: typeof fetch): Promise<Response> {
    if (!await checkSetupToken(request, env)) return jsonResponse({ error: '请先用密码登录设置页' }, 401);
    if (!serverStorageConfigured(env)) return jsonResponse({ error: '当前是 token 模式，会话只在登录成功时返回，不存在服务端' }, 400);
    const session = await loadSession(env, fetchImpl);
    if (Object.keys(session).length === 0) return jsonResponse({ error: '服务端还没有保存的会话，请先登录' }, 400);
    const token = await sealBridgeSession(env, session);
    if (!token) return jsonResponse({ error: '服务器未配置 QQ_SESSION_SECRET' }, 501);
    return jsonResponse({ mode: 'token', bridgeToken: token, bridgeTokenTtlMs: BRIDGE_TOKEN_TTL_MS });
}

// 网易云二维码登录中转：页内 JS 调本路由，本路由再调网易云 API（cookie 只在服务端经手）。
async function handleNeteaseQr(request: Request, env: SubsonicEnv, action: string, fetchImpl: typeof fetch): Promise<Response> {
    if (!await checkSetupToken(request, env)) return jsonResponse({ error: '请先用密码登录设置页' }, 401);
    const base = neApiBase(env);
    const readBody = async (): Promise<unknown> => {
        try {
            return await request.clone().json();
        } catch {
            return null;
        }
    };
    if (action === 'netease-qr-key') {
        const response = await fetchImpl(`${base}/login/qr/key?timestamp=${Date.now()}`);
        return jsonResponse(await response.json().catch(() => ({})), response.status);
    }
    if (action === 'netease-qr-create') {
        const body = await readBody() as { key?: unknown } | null;
        const key = typeof body?.key === 'string' ? body.key : '';
        if (!key) return jsonResponse({ error: '缺少 key' }, 400);
        const response = await fetchImpl(`${base}/login/qr/create?key=${encodeURIComponent(key)}&qrimg=true&timestamp=${Date.now()}`);
        return jsonResponse(await response.json().catch(() => ({})), response.status);
    }
    if (action === 'netease-qr-check') {
        const body = await readBody() as { key?: unknown } | null;
        const key = typeof body?.key === 'string' ? body.key : '';
        if (!key) return jsonResponse({ error: '缺少 key' }, 400);
        const response = await fetchImpl(`${base}/login/qr/check?key=${encodeURIComponent(key)}&timestamp=${Date.now()}`);
        return jsonResponse(await response.json().catch(() => ({})), response.status);
    }
    return jsonResponse({ error: `不支持的操作：${action}` }, 400);
}

function setupPageHtml(env: SubsonicEnv): string {
    const qqBase = qqApiBase(env);
    const subsonicUser = env.SUBSONIC_USER || 'cyrus';
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Folia 桥接设置</title>
<style>
body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 16px; background: #f6f6f6; color: #222; }
.card { background: #fff; border-radius: 12px; padding: 16px; margin: 0 auto 12px; max-width: 560px; box-shadow: 0 1px 4px rgba(0,0,0,.08); }
h1 { font-size: 20px; margin: 0 0 4px; }
h2 { font-size: 16px; margin: 0 0 8px; }
p, li { font-size: 14px; line-height: 1.6; }
.muted { color: #666; }
input, textarea { width: 100%; box-sizing: border-box; font-size: 16px; padding: 10px; border: 1px solid #ccc; border-radius: 8px; margin: 6px 0; }
button { font-size: 15px; padding: 10px 16px; border: 0; border-radius: 8px; background: #16a34a; color: #fff; margin: 4px 4px 4px 0; }
button.secondary { background: #e5e5e5; color: #222; }
button:disabled { opacity: .5; }
.status { font-size: 14px; line-height: 1.8; }
.ok { color: #16a34a; } .bad { color: #dc2626; }
#qrimg { max-width: 220px; display: block; margin: 8px 0; }
code { background: #f0f0f0; padding: 1px 5px; border-radius: 4px; word-break: break-all; }
</style>
</head>
<body>
<div class="card">
  <h1>🎵 Folia 桥接设置</h1>
  <p class="muted">让 Coda 播 QQ 音乐和网易云音乐。先登录，再把会话存好；Coda 里填服务器地址就能用。</p>
  <div id="loginBox">
    <input id="password" type="password" placeholder="Subsonic 密码" autocomplete="current-password">
    <button id="loginBtn">登录设置页</button>
    <p id="loginMsg" class="muted"></p>
  </div>
  <div id="mainBox" style="display:none">
    <p class="status" id="statusBox">正在读取登录状态…</p>
    <p class="muted">Coda 服务器地址：<code>https://folia-major-cyrus-fu.vercel.app/rest</code><br>用户名：<code>${subsonicUser}</code><br>密码：部署时设定的 Subsonic 密码（服务端保存模式下 Coda 里就用这个密码；没配服务端存储时用下面这串桥接 token 当密码）。<br>曲库取自喜欢的歌和歌单，每处最多取 1000 首。</p>
    <button id="refreshBtn" class="secondary">刷新状态</button>
    <button id="exportBtn" class="secondary">导出桥接 token</button>
  </div>
</div>
<div class="card" id="qqCard" style="display:none">
  <h2>QQ 音乐登录（手机号短信）</h2>
  <p class="muted">每天最多收 5 条验证码，收到后尽快填写。</p>
  <input id="phone" type="tel" placeholder="手机号（11 位）" inputmode="numeric">
  <button id="sendBtn">发送验证码</button>
  <input id="code" type="text" placeholder="短信验证码" inputmode="numeric">
  <button id="verifyBtn">验证并保存</button>
  <p id="qqMsg" class="muted"></p>
</div>
<div class="card" id="neCard" style="display:none">
  <h2>网易云音乐登录（扫码）</h2>
  <button id="qrBtn">获取二维码</button>
  <img id="qrimg" style="display:none" alt="网易云登录二维码">
  <p id="neMsg" class="muted"></p>
</div>
<div class="card" id="tokenCard" style="display:none">
  <h2>桥接 token（无服务端存储时用）</h2>
  <p class="muted">把下面这串粘贴为 Coda 的密码。不要发给别人，它就等于你的音乐账号登录态。</p>
  <textarea id="bridgeToken" rows="4" readonly></textarea>
  <button id="copyBtn" class="secondary">复制</button>
  <input id="pasteToken" type="text" placeholder="粘贴已有的桥接 token，恢复上次的登录">
  <button id="loadTokenBtn" class="secondary">使用该 token</button>
</div>
<script>
const QQ_BASE = ${JSON.stringify(qqBase)};
// 上次登录发出的桥接 token 存在 sessionStorage：刷新页面也不丢，QQ、网易云分两次登录才不会互相覆盖。
let savedBridgeToken = sessionStorage.getItem('subsonic-bridge-token') || '';
const setSavedBridgeToken = (token) => {
  savedBridgeToken = token || '';
  if (savedBridgeToken) sessionStorage.setItem('subsonic-bridge-token', savedBridgeToken);
  else sessionStorage.removeItem('subsonic-bridge-token');
};
const escapeHtml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const api = (action, body) => fetch('/api/subsonic-setup?action=' + action, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (sessionStorage.getItem('subsonic-setup-token') || '') },
  body: body === undefined ? undefined : JSON.stringify(body),
}).then(r => r.json().then(j => ({ status: r.status, body: j })));
const $ = id => document.getElementById(id);
const show = (id, on) => { $(id).style.display = on ? '' : 'none'; };

$('loginBtn').onclick = async () => {
  $('loginMsg').textContent = '登录中…';
  const res = await fetch('/api/subsonic-setup?action=token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: $('password').value }),
  }).then(r => r.json().then(j => ({ status: r.status, body: j })));
  if (res.status !== 200 || !res.body.token) { $('loginMsg').textContent = res.body.error || '登录失败'; return; }
  sessionStorage.setItem('subsonic-setup-token', res.body.token);
  show('loginBox', false); show('mainBox', true); show('qqCard', true); show('neCard', true);
  refreshStatus();
};
async function refreshStatus() {
  const res = await api('status', savedBridgeToken ? { bridgeToken: savedBridgeToken } : {});
  if (res.status === 401) { $('statusBox').textContent = '设置页登录已过期，请刷新页面重新输入密码。'; return; }
  const qq = res.body.qq || {}; const ne = res.body.netease || {};
  const qqExp = qq.expiresAt ? new Date(qq.expiresAt).toLocaleString() : '';
  // 导出的桥接 token 只认明文密码鉴权，Coda 只发 t/s，粘贴进去会得 code 40；
  // 服务端保存模式下 Coda 用固定密码，所以这个按钮只在 token 模式留着。
  show('exportBtn', res.body.mode === 'token');
  $('statusBox').innerHTML =
    '模式：' + (res.body.mode === 'kv' ? '服务端保存（KV）' : res.body.mode === 'blob' ? '服务端保存（Blob）' : '桥接 token 当密码') + '<br>' +
    'QQ 音乐：' + (qq.loggedIn ? '<span class="ok">已登录' + (qq.nickname ? '（' + escapeHtml(qq.nickname) + '）' : '') + (qqExp ? '，有效期至 ' + qqExp : '') + '</span>' : '<span class="bad">未登录</span>') + '<br>' +
    '网易云音乐：' + (ne.loggedIn ? '<span class="ok">已登录' + (ne.nickname ? '（' + escapeHtml(ne.nickname) + '）' : '') + '</span>' : '<span class="bad">未登录</span>');
}
$('refreshBtn').onclick = () => refreshStatus();
$('exportBtn').onclick = async () => {
  const res = await api('bridge-token', {});
  if (res.body.bridgeToken) { setSavedBridgeToken(res.body.bridgeToken); show('tokenCard', true); $('bridgeToken').value = res.body.bridgeToken; }
  else alert(res.body.error || '导出失败');
};
$('copyBtn').onclick = () => { $('bridgeToken').select(); document.execCommand('copy'); };
$('loadTokenBtn').onclick = () => {
  const token = $('pasteToken').value.trim();
  if (!token) { alert('请先粘贴桥接 token'); return; }
  setSavedBridgeToken(token);
  show('tokenCard', true); $('bridgeToken').value = token;
  refreshStatus();
};

$('sendBtn').onclick = async () => {
  $('qqMsg').textContent = '发送中…';
  const res = await fetch(QQ_BASE + '/login/phone/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: $('phone').value.trim(), countryCode: 86 }),
  }).then(r => r.json().then(j => ({ status: r.status, body: j })).catch(() => ({ status: r.status, body: {} })));
  $('qqMsg').textContent = res.body.data && res.body.data.event === 'sent' ? '验证码已发送，请填写。'
    : res.body.data && res.body.data.event === 'captcha_required' ? '需要图形验证，请在 QQ 音乐 App 内完成验证后再试。'
    : (res.body.message || '发送失败（HTTP ' + res.status + '）');
};
$('verifyBtn').onclick = async () => {
  $('qqMsg').textContent = '验证中…';
  const res = await fetch(QQ_BASE + '/login/phone/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: $('phone').value.trim(), code: $('code').value.trim() }),
  }).then(r => r.json().then(j => ({ status: r.status, body: j })).catch(() => ({ status: r.status, body: {} })));
  const data = res.body.data;
  if (res.status !== 200 || !data || !data.token) { $('qqMsg').textContent = res.body.message || '验证失败（HTTP ' + res.status + '）'; return; }
  const saved = await api('save', { qqToken: data.token, qqExpiresAt: data.expiresAt, ...(savedBridgeToken ? { bridgeToken: savedBridgeToken } : {}) });
  if (saved.body.mode === 'token' && saved.body.bridgeToken) { setSavedBridgeToken(saved.body.bridgeToken); show('tokenCard', true); $('bridgeToken').value = saved.body.bridgeToken; }
  $('qqMsg').textContent = saved.status === 200 ? 'QQ 登录成功，已保存。' : ('保存失败：' + (saved.body.error || saved.status));
  refreshStatus();
};

let qrKey = ''; let qrTimer = null; let qrPolls = 0;
$('qrBtn').onclick = async () => {
  $('neMsg').textContent = '正在获取二维码…';
  const keyRes = await api('netease-qr-key', {});
  const key = keyRes.body.data && keyRes.body.data.unikey;
  if (!key) { $('neMsg').textContent = '获取二维码失败：' + (keyRes.body.message || keyRes.status); return; }
  qrKey = key;
  qrPolls = 0;
  const createRes = await api('netease-qr-create', { key });
  const qrimg = createRes.body.data && createRes.body.data.qrimg;
  if (!qrimg) { $('neMsg').textContent = '获取二维码失败：' + (createRes.body.message || createRes.status); return; }
  $('qrimg').src = qrimg; $('qrimg').style.display = '';
  $('neMsg').textContent = '请用网易云音乐 App 扫码，每 3 秒自动检查一次（3 分钟后停止）。';
  clearInterval(qrTimer);
  qrTimer = setInterval(async () => {
    qrPolls += 1;
    if (qrPolls > 60) { clearInterval(qrTimer); $('neMsg').textContent = '二维码检查已超时（3 分钟），请重新获取。'; return; }
    const check = await api('netease-qr-check', { key: qrKey });
    const code = check.body.code;
    if (code === 803) {
      clearInterval(qrTimer);
      const cookie = check.body.cookie || '';
      const saved = await api('save', { neteaseCookie: cookie, ...(savedBridgeToken ? { bridgeToken: savedBridgeToken } : {}) });
      if (saved.body.mode === 'token' && saved.body.bridgeToken) { setSavedBridgeToken(saved.body.bridgeToken); show('tokenCard', true); $('bridgeToken').value = saved.body.bridgeToken; }
      $('neMsg').textContent = saved.status === 200 ? '网易云登录成功，已保存。' : ('保存失败：' + (saved.body.error || saved.status));
      refreshStatus();
    } else if (code === 800) {
      clearInterval(qrTimer); $('neMsg').textContent = '二维码已过期，请重新获取。';
    } else if (code === 802) {
      $('neMsg').textContent = '已扫码，等待在手机上确认…';
    }
  }, 3000);
};
if (sessionStorage.getItem('subsonic-setup-token')) {
  show('loginBox', false); show('mainBox', true); show('qqCard', true); show('neCard', true);
  if (savedBridgeToken) { show('tokenCard', true); $('bridgeToken').value = savedBridgeToken; }
  refreshStatus();
}
</script>
</body>
</html>`;
}

/**
 * 设置页总入口：无 action 的 GET 返回 HTML；其余 action 走 JSON API。
 * `fetchImpl` 注入只为测试，生产用全局 fetch。
 */
export async function handleSetupRequest(request: Request, env: SubsonicEnv, fetchImpl: typeof fetch = fetch): Promise<Response> {
    const url = new URL(request.url);
    const action = url.searchParams.get('action') ?? '';
    if (request.method === 'GET' && !action) {
        return new Response(setupPageHtml(env), { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (request.method !== 'POST') {
        return jsonResponse({ error: 'POST required' }, 405);
    }
    switch (action) {
        case 'token':
            return handleToken(request, env);
        case 'status':
            return handleStatus(request, env, fetchImpl);
        case 'save':
            return handleSave(request, env, fetchImpl);
        case 'bridge-token':
            return handleBridgeToken(request, env, fetchImpl);
        case 'netease-qr-key':
        case 'netease-qr-create':
        case 'netease-qr-check':
            return handleNeteaseQr(request, env, action, fetchImpl);
        default:
            return jsonResponse({ error: `不支持的操作：${action || '(空)'}` }, 400);
    }
}
