import type { AnalysisResult, ColorProfile } from './types';

/**
 * 视觉模型适配层：同时支持两种协议
 *  - gemini：Gemini 原生 generateContent，x-goog-api-key 认证
 *  - openai：OpenAI 兼容 chat/completions（智谱 / 通义 / OpenAI 等）
 *
 * 推荐经由服务端代理（viaProxy）调用，密钥不落前端。
 */

export type VisionProtocol = 'gemini' | 'openai';

export interface VisionConfig {
  protocol: VisionProtocol;
  endpoint: string;
  apiKey?: string;
  model?: string;
  /** 为 true 时走服务端代理：请求不带任何密钥，由代理注入。 */
  viaProxy?: boolean;
}

const SYSTEM_PROMPT = `你是一位专业的时装造型顾问。请只基于照片中能明确观察到的信息分析这套穿搭。

严格规则：
1. 只描述看得见的内容：服装颜色、品类、版型、搭配关系、可见的鞋子与配饰。
2. 绝对不要臆测或评论身材、体重、身高、年龄、性别、职业、身份、品牌或价格。
3. 对无法准确判断的内容，必须在对应说明中明确写出"照片中无法判断"。
4. 语气客观、友善、有审美，不吹捧也不打击用户自信。
5. 建议必须具体可执行，能对应到照片里的实际单品，不要说空泛的理论；每条建议都要落到"换什么颜色/版型/单品"。

请严格返回如下 JSON（只输出 JSON，不要 markdown 代码块，不要任何解释）：
{
  "overall": { "score": 0-100 的整数, "verdict": "一句话综合评价" },
  "dimensions": [
    { "key": "color", "label": "色彩搭配", "score": 整数, "comment": "一句简短解释" },
    { "key": "fit", "label": "服装版型", "score": 整数, "comment": "一句简短解释" },
    { "key": "harmony", "label": "整体协调", "score": 整数, "comment": "一句简短解释" },
    { "key": "style", "label": "风格表达", "score": 整数, "comment": "一句简短解释" },
    { "key": "occasion", "label": "场景适配", "score": 整数, "comment": "一句简短解释" }
  ],
  "strengths": ["2-3 条照片中值得肯定的具体优点"],
  "suggestions": ["2-3 条具体可执行的改进建议"],
  "alternatives": [
    { "from": "照片中原有的具体搭配", "to": "优化后的具体搭配", "reason": "为什么这样改" }
  ],
  "summary": "一段简短的造型师点评，客观友善",
  "observed": {
    "dominantColors": ["照片中主要的颜色"],
    "tone": "色调描述",
    "paletteNote": "配色关系说明"
  }
}`;

export class VisionError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function explainError(status: number, body: string): VisionError {
  let detail = '';
  try {
    const j = JSON.parse(body);
    detail = String(j?.error?.message ?? '');
  } catch {
    detail = body.slice(0, 200);
  }
  if (status === 401 || status === 403) {
    return new VisionError('auth', '密钥无效或无权访问该模型。');
  }
  if (status === 404) {
    return new VisionError('model', `模型不可用：${detail || '可能已下线'}。`);
  }
  if (status === 429) {
    return new VisionError('quota', '免费额度已用完或请求过于频繁，请稍后重试。');
  }
  if (status === 503) {
    return new VisionError('busy', '模型当前负载过高，请稍后重试。');
  }
  return new VisionError('http', `请求失败（HTTP ${status}）${detail ? '：' + detail : ''}`);
}

/** 把 File 拆成 data URL 的 mime 与 base64。 */
function fileToBase64(file: File): Promise<{ mime: string; data: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const match = /^data:([^;]+);base64,(.*)$/.exec(result);
      if (match) resolve({ mime: match[1], data: match[2] });
      else reject(new Error('读取图片失败'));
    };
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function buildBody(
  config: VisionConfig,
  prompt: string,
  image: { mime: string; data: string },
): Record<string, unknown> {
  if (config.protocol === 'gemini') {
    return {
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            { inline_data: { mime_type: image.mime, data: image.data } },
          ],
        },
      ],
      generationConfig: { temperature: 0.2, responseMimeType: 'application/json', maxOutputTokens: 2048 },
    };
  }
  return {
    model: config.model || 'gpt-4o-mini',
    temperature: 0.2,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.data}` } },
        ],
      },
    ],
  };
}

function extractText(config: VisionConfig, json: Record<string, any>): string {
  if (config.protocol === 'gemini') {
    const parts = json?.candidates?.[0]?.content?.parts ?? [];
    return parts.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('');
  }
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p: any) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  }
  return '';
}

export async function callVisionApi(
  file: File,
  profile: ColorProfile,
  config: VisionConfig,
): Promise<AnalysisResult> {
  const image = await fileToBase64(file);
  const isGemini = config.protocol === 'gemini';
  const base = config.endpoint.replace(/\/+$/, '');
  const url = isGemini
    ? `${base}/v1beta/models/${encodeURIComponent(config.model || 'gemini-3.5-flash-lite')}:generateContent`
    : `${base}/chat/completions`;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (isGemini) {
    // 走代理时不发送密钥，由服务端注入；直连时才带自己的 key
    if (!config.viaProxy) headers['x-goog-api-key'] = (config.apiKey || '').trim();
  } else if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const hint =
    '辅助色彩统计（来自本地图片分析，仅供参考，以你看到的图片为准）：' +
    JSON.stringify({
      dominantColors: profile.dominant,
      tone: profile.lightness > 62 ? '偏明亮' : profile.lightness < 42 ? '偏深色' : '中间调',
      saturation: profile.saturation,
    });

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildBody(config, `${SYSTEM_PROMPT}\n\n${hint}`, image)),
    });
  } catch {
    throw new VisionError('network', isGemini ? '连不上 Gemini 服务，请检查网络或改用加速中继。' : '连不上服务地址，请检查网络与 CORS。');
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw explainError(response.status, text);
  }

  const payload = await response.json();
  const content = extractText(config, payload);
  if (!content) {
    const blocked = payload?.promptFeedback?.blockReason;
    throw new VisionError('empty', blocked ? `图片被安全策略拦截：${blocked}` : '模型未返回内容，请重试。');
  }

  const parsed = JSON.parse(parseJsonLoose(content));
  const result = normalizeResult(parsed, profile);
  result.provider = isGemini ? 'gemini' : 'openai';
  result.model = config.model;
  return result;
}

/** 宽松解析：去掉代码块围栏，截取第一个 { 到最后一个 }。 */
function parseJsonLoose(text: string): string {
  let s = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i >= 0 && j > i) s = s.slice(i, j + 1);
  return s;
}

/** 校验并补全模型返回的结果，保证前端渲染不会因缺字段而崩溃。 */
function normalizeResult(raw: Record<string, unknown>, profile: ColorProfile): AnalysisResult {
  const dimKeys = ['color', 'fit', 'harmony', 'style', 'occasion'] as const;
  const labels: Record<string, string> = {
    color: '色彩搭配',
    fit: '服装版型',
    harmony: '整体协调',
    style: '风格表达',
    occasion: '场景适配',
  };
  const rawDims = Array.isArray(raw.dimensions) ? (raw.dimensions as Record<string, unknown>[]) : [];

  const dimensions = dimKeys.map((key) => {
    const found = rawDims.find((d) => d?.key === key);
    return {
      key,
      label: labels[key],
      score: clampScore(Number(found?.score) || 75),
      comment: typeof found?.comment === 'string' ? found.comment : '照片中无法准确判断。',
    };
  });

  const overallRaw = (raw.overall || {}) as Record<string, unknown>;
  const score = clampScore(Number(overallRaw.score) || 75);

  return {
    id: `ai-${Date.now().toString(36)}`,
    mode: 'ai',
    createdAt: new Date().toISOString(),
    overall: {
      score,
      verdict: typeof overallRaw.verdict === 'string' ? overallRaw.verdict : '整体搭配有自己的表达，细节仍可打磨。',
    },
    dimensions,
    strengths: toStringArray(raw.strengths, 2),
    suggestions: toStringArray(raw.suggestions, 2),
    alternatives: Array.isArray(raw.alternatives)
      ? (raw.alternatives as Record<string, unknown>[])
          .filter((a) => a && typeof a.from === 'string' && typeof a.to === 'string')
          .slice(0, 3)
          .map((a) => ({
            from: a.from as string,
            to: a.to as string,
            reason: typeof a.reason === 'string' ? a.reason : '',
          }))
      : [],
    summary: typeof raw.summary === 'string' ? raw.summary : '这套搭配方向是对的，细节统一后会更完整。',
    observed: {
      dominantColors: toStringArray(
        (raw.observed as Record<string, unknown>)?.dominantColors,
        1,
        profile.dominant,
      ).slice(0, 4),
      tone: typeof (raw.observed as Record<string, unknown>)?.tone === 'string'
        ? ((raw.observed as Record<string, unknown>).tone as string) : '中性色调',
      paletteNote: typeof (raw.observed as Record<string, unknown>)?.paletteNote === 'string'
        ? ((raw.observed as Record<string, unknown>).paletteNote as string) : '配色关系较清晰。',
    },
  };
}

function clampScore(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

function toStringArray(value: unknown, min: number, fallback: string[] = []): string[] {
  const arr = Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  if (arr.length >= min) return arr;
  return [...arr, ...fallback].slice(0, Math.max(min, 3));
}
