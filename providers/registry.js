import { createGeminiAdapter } from './adapters/gemini.js';
import { createGroqAdapter } from './adapters/groq.js';
import { makeProviderError } from './contract.js';

/**
 * Closed Static Provider Registry.
 * Never loads dynamic modules or arbitrary URLs from user input.
 */

const ADAPTERS = new Map([
  ['groq', createGroqAdapter()],
  ['gemini', createGeminiAdapter()]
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
