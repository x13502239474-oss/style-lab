import { extractColorProfile } from './image';
import { analyzeInDemoMode } from './demo-engine';
import { callVisionApi, type VisionProtocol } from './vision-api';
import type { AnalysisResult } from './types';

/**
 * 分析入口：业务代码只依赖这一个函数。
 * 默认优先走服务端代理（密钥不落前端）；无代理时直连；失败时降级演示并如实告知。
 * 通过环境变量切换协议/服务商，调用方无需改动。
 */
export async function analyzeOutfit(file: File): Promise<AnalysisResult> {
  const profile = await extractColorProfile(file);
  const seed = `${file.name}-${file.size}`;

  if (isRealAiEnabled()) {
    try {
      const protocol = (process.env.NEXT_PUBLIC_AI_PROTOCOL || 'gemini') as VisionProtocol;
      // 优先走服务端代理（密钥不暴露在前端）；无代理则直连端点并携带访问令牌（如自建中转）
      const proxyUrl = (process.env.NEXT_PUBLIC_AI_PROXY_URL || '').trim();
      const viaProxy = Boolean(proxyUrl);
      const endpoint = viaProxy
        ? proxyUrl
        : process.env.NEXT_PUBLIC_AI_ENDPOINT || '';
      const result = await callVisionApi(file, profile, {
        protocol,
        endpoint,
        apiKey: viaProxy ? undefined : process.env.NEXT_PUBLIC_AI_API_KEY,
        viaProxy,
        model: process.env.NEXT_PUBLIC_AI_MODEL || (protocol === 'gemini' ? 'gemini-3.5-flash-lite' : 'gpt-4o-mini'),
      });
      return result;
    } catch (error) {
      // 接口不可用时自动降级，并如实告知用户，绝不伪装成真实 AI 结果
      const fallback = analyzeInDemoMode(profile, seed);
      fallback.provider = 'demo';
      const reason = error instanceof Error ? error.message : '未知错误';
      fallback.disclaimer =
        `真实 AI 接口调用失败（${reason}），已自动切换为演示分析。` +
        (fallback.disclaimer || '');
      return fallback;
    }
  }

  const demo = analyzeInDemoMode(profile, seed);
  demo.provider = 'demo';
  return demo;
}

export function isRealAiEnabled(): boolean {
  const mode = process.env.NEXT_PUBLIC_AI_MODE;
  // 默认开启真实 AI；显式设为 demo 时才关闭
  if (mode === 'demo') return false;
  if (mode === 'ai') return true;
  // 未配置时：有代理地址或 key 就启用
  return Boolean(
    (process.env.NEXT_PUBLIC_AI_PROXY_URL || '').trim() ||
      process.env.NEXT_PUBLIC_AI_API_KEY,
  );
}

/** 供结果页展示当前选择的模型名。 */
export function configuredModelName(): string {
  return process.env.NEXT_PUBLIC_AI_MODEL || (process.env.NEXT_PUBLIC_AI_PROTOCOL === 'openai' ? 'gpt-4o-mini' : 'gemini-3.5-flash-lite');
}
