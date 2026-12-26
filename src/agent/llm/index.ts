import type { LlmConfig } from '../../config.js';
import type { LlmClient } from '../types.js';
import { AnthropicClient } from './anthropic.js';
import { OfflineClient } from './offline.js';
import { OpenAiCompatClient } from './openaiCompat.js';

export function createLlm(cfg: LlmConfig): LlmClient {
  switch (cfg.provider) {
    case 'offline':
      return new OfflineClient();
    case 'anthropic':
      return new AnthropicClient(cfg);
    default:
      return new OpenAiCompatClient(cfg);
  }
}

export { AnthropicClient, OfflineClient, OpenAiCompatClient };
