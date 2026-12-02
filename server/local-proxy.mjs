/**
 * 本地密钥代理（与 Cloudflare Worker 行为等价），用于验证全链路与本地开发。
 *
 * 启动：
 *   GEMINI_API_KEY=你的key PORT=8787 node server/local-proxy.mjs
 *
 * 前端配置：
 *   NEXT_PUBLIC_AI_PROXY_URL=http://localhost:8787
 */

import http from 'node:http';

const KEY = process.env.GEMINI_API_KEY || '';
const PORT = Number(process.env.PORT || 8787);
const GOOGLE_BASE = 'https://generativelanguage.googleapis.com';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

if (!KEY) {
  console.error('[proxy] 缺少 GEMINI_API_KEY 环境变量');
  process.exit(1);
}

http
  .createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      return res.end();
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { ...cors, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Method Not Allowed' }));
    }

    const path = new URL(req.url, 'http://localhost').pathname;
    if (!/^\/v1beta\/models\/[A-Za-z0-9.\-]+:(generateContent|countTokens)$/.test(path)) {
      res.writeHead(403, { ...cors, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Forbidden path' }));
    }

    // 读取请求体
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);

    try {
      const upstream = await fetch(`${GOOGLE_BASE}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
        body,
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, {
        ...cors,
        'Content-Type': upstream.headers.get('content-type') || 'application/json',
      });
      res.end(text);
    } catch (err) {
      res.writeHead(502, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Upstream unreachable', detail: String(err) }));
    }
  })
  .listen(PORT, () => {
    console.log(`[proxy] listening on http://localhost:${PORT}  (key: ${KEY.slice(0, 6)}...)`);
  });
