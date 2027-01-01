import { createAnthropicAdapter } from './adapters/anthropic.js';
import { createGeminiAdapter } from './adapters/gemini.js';
import { createGroqAdapter } from './adapters/groq.js';
import { createOllamaAdapter } from './adapters/ollama.js';
import { createOpenAiCompatibleAdapter } from './adapters/openai-compatible.js';
import { makeProviderError } from './contract.js';

/**
 * Closed Static Provider Registry (M4.2 — 9 providers across Official, Custom, and Local).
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
  // Official providers
  ['groq', createGroqAdapter()],
  ['gemini', createGeminiAdapter()],
  [
    'openai',
    createOpenAiCompatibleAdapter({
      providerId: 'openai',
      displayName: 'OpenAI',
      fixedBaseUrl: 'https://api.openai.com/v1',
      endpointScope: 'official',
      apiKeyOptional: false,
      seedModels: OPENAI_SEED_MODELS
    })
  ],
  [
    'openrouter',
    createOpenAiCompatibleAdapter({
      providerId: 'openrouter',
      displayName: 'OpenRouter',
      fixedBaseUrl: 'https://openrouter.ai/api/v1',
      endpointScope: 'official',
      apiKeyOptional: false,
      seedModels: OPENROUTER_SEED_MODELS,
      supportsAttributionHeaders: true
    })
  ],
  ['anthropic', createAnthropicAdapter()],
  // Custom HTTPS endpoints
  [
    'openai_compatible',
    createOpenAiCompatibleAdapter({
      providerId: 'openai_compatible',
      displayName: 'OpenAI-Compatible (Custom)',
      fixedBaseUrl: null,
      endpointScope: 'public_custom',
      apiKeyOptional: false,
      seedModels: []
    })
  ],
  [
    'anthropic_compatible',
    createAnthropicAdapter({
      providerId: 'anthropic_compatible',
      displayName: 'Custom Anthropic Messages',
      fixedBaseUrl: null,
      endpointScope: 'public_custom',
      seedModels: []
    })
  ],
  // Local providers (loopback HTTP allowed; LAN private networks strictly opt-in)
  ['ollama', createOllamaAdapter()],
  [
    'local_openai_compatible',
    createOpenAiCompatibleAdapter({
      providerId: 'local_openai_compatible',
      displayName: 'Local OpenAI-Compatible',
      fixedBaseUrl: null,
      endpointScope: 'local',
      apiKeyOptional: true,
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
