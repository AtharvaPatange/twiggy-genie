import type { LlmConfig } from '../../config.js';
import type { LlmClient } from '../types.js';
import { AnthropicClient } from './anthropic.js';
import { FallbackClient } from './fallback.js';
import { OfflineClient } from './offline.js';
import { OpenAiCompatClient } from './openaiCompat.js';

function single(cfg: LlmConfig): LlmClient {
  switch (cfg.provider) {
    case 'offline':
      return new OfflineClient();
    case 'anthropic':
      return new AnthropicClient(cfg);
    default:
      return new OpenAiCompatClient(cfg);
  }
}

/** The configured model, wrapped in its fallback chain when one is configured. */
export function createLlm(cfg: LlmConfig): LlmClient {
  const primary = single(cfg);
  if (cfg.provider === 'offline') return primary;
  const fallbacks = (cfg.fallbacks ?? []).map(single);
  if (fallbacks.length === 0 && !cfg.offlineFallback) return primary;
  return new FallbackClient([primary, ...fallbacks], cfg.offlineFallback ? new OfflineClient() : null);
}

export { AnthropicClient, FallbackClient, OfflineClient, OpenAiCompatClient };
