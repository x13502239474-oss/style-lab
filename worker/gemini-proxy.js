/**
 * STYLE 穿搭研究所 — Gemini 密钥代理（Cloudflare Worker）
 *
 * 作用：把 Gemini API 密钥藏在服务端，浏览器永远拿不到真实 key。
 * 前端只请求本 Worker，Worker 再带上密钥转发到 Google 官方接口。
 *
 * 环境变量（在 Cloudflare 控制台或 wrangler secret 配置）：
 *   GEMINI_API_KEY  你的 Google AI Studio 密钥（AQ. 或 AIza 开头）
 *   ALLOWED_ORIGINS 允许的来源，逗号分隔，如 https://xxx.github.io,http://localhost:3000
 *
 * 部署：wrangler deploy
 */

const GOOGLE_BASE = 'https://generativelanguage.googleapis.com';

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowList = (env.ALLOWED_ORIGINS || '*')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    // * 表示允许全部；否则做前缀匹配（覆盖 github.io 子路径）
    const allowed =
      allowList.includes('*') ||
      allowList.some((a) => a === origin || origin.startsWith(a));

    const corsHeaders = {
      'Access-Control-Allow-Origin': allowed ? origin || '*' : 'null',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== 'POST') {
      return json({ error: 'Method Not Allowed' }, 405, corsHeaders);
    }

    if (!allowed) {
      return json({ error: 'Origin not allowed' }, 403, corsHeaders);
    }

    const apiKey = env.GEMINI_API_KEY;
    if (!apiKey) {
      return json({ error: 'Proxy not configured: missing GEMINI_API_KEY' }, 500, corsHeaders);
    }

    // 只允许 generateContent / countTokens 这类只读推理路径，避免被当成万能转发器
    const url = new URL(request.url);
    const path = url.pathname;
    if (!/^\/v1beta\/models\/[A-Za-z0-9.\-]+:(generateContent|countTokens)$/.test(path)) {
      return json({ error: 'Forbidden path' }, 403, corsHeaders);
    }

    const upstreamUrl = `${GOOGLE_BASE}${path}`;

    let upstream;
    try {
      upstream = await fetch(upstreamUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: request.body,
      });
    } catch (err) {
      return json({ error: 'Upstream unreachable', detail: String(err) }, 502, corsHeaders);
    }

    const respHeaders = new Headers(corsHeaders);
    respHeaders.set('Content-Type', upstream.headers.get('Content-Type') || 'application/json');
    return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
  },
};

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
}
