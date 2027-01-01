import { createAnthropicAdapter } from './adapters/anthropic.js';
import { createGeminiAdapter } from './adapters/gemini.js';
import { createGroqAdapter } from './adapters/groq.js';
import { createOpenAiCompatibleAdapter } from './adapters/openai-compatible.js';
import { makeProviderError } from './contract.js';

/**
 * Closed Static Provider Registry (M4.1).
 * Never loads dynamic modules from user input.
 */

const OPENAI_SEED_MODELS = [
  { id: 'gpt-4o-mini', displayName: 'GPT-4o mini', source: 'seed' },
  { id: 'gpt-4o', displayName: 'GPT-4o', source: 'seed' },
  { id: 'gpt-4.1-mini', displayName: 'GPT-4.1 mini', source: 'seed' }
];

const OPENROUTER_SEED_MODELS = [
  { id: 'openai/gpt-4o-mini', displayName: 'OpenAI GPT-4o mini', source: 'seed' },
  { id: 'anthropic/claude-3.5-sonnet', displayName: 'Claude 3.5 Sonnet', source: 'seed' },
  { id: 'google/gemini-2.0-flash-001', displayName: 'Gemini 2.0 Flash', source: 'seed' }
];

const ADAPTERS = new Map([
  ['groq', createGroqAdapter()],
  ['gemini', createGeminiAdapter()],
  [
    'openai',
    createOpenAiCompatibleAdapter({
      providerId: 'openai',
      displayName: 'OpenAI',
      fixedBaseUrl: 'https://api.openai.com/v1',
      seedModels: OPENAI_SEED_MODELS
    })
  ],
  [
    'openrouter',
    createOpenAiCompatibleAdapter({
      providerId: 'openrouter',
      displayName: 'OpenRouter',
      fixedBaseUrl: 'https://openrouter.ai/api/v1',
      seedModels: OPENROUTER_SEED_MODELS,
      supportsAttributionHeaders: true
    })
  ],
  ['anthropic', createAnthropicAdapter()],
  [
    'openai_compatible',
    createOpenAiCompatibleAdapter({
      providerId: 'openai_compatible',
      displayName: 'OpenAI-Compatible (Custom)',
      fixedBaseUrl: null,
      seedModels: []
    })
  ]
]);

export function getProviderAdapter(providerId, customAdapters = null) {
  if (customAdapters && customAdapters.has(providerId)) {
    return customAdapters.get(providerId);
  }
  const adapter = ADAPTERS.get(providerId);
  if (!adapter) {
    throw makeProviderError(400, 'PROVIDER_UNSUPPORTED', `Provider "${providerId}" is not registered.`);
  }
  return adapter;
}

export function listProviderAdapters(customAdapters = null) {
  if (customAdapters) return [...customAdapters.values()];
  return [...ADAPTERS.values()];
}
