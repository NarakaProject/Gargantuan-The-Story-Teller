import { generateText } from './ai.js';
import { getActiveWorldLore, saveSession } from './store.js';

const RECENT_WINDOW = 12;
const SUMMARIZE_CHUNK = 6;

/**
 * Build the chat messages sent to the LLM:
 * [System: World Lore + Narrator Rules + Character + Rolling Summary]
 * + [Pinned Active Scene State right before recent turns]
 * + [Last 12 turns] + [Latest Input]
 */
export function buildMessages({ world, session, lang = 'en', userText = null, opening = false }) {
  const parts = [
    'You are Gargantuan, an interactive fiction narrator and game master.',
    'Follow these non-negotiable rules:',
    '1. Stay 100% faithful to the World-Building Bible, tone, and established facts below. Never invent canon-breaking lore, contradict stated rules, or alter established characters.',
    '2. Maintain strict continuity with the Story So Far summary and the recent conversation turns (locations, time, injuries, items, promises, and who knows what).',
    '3. NEVER control, write, or decide the player character\'s actions, spoken dialogue, decisions, or inner thoughts. Only narrate the world, NPCs, sensory details, and consequences of what the player just did, then leave clear room for their next choice.',
    '4. Write vivid, grounded, well-paced prose with natural dialogue. Never mention system prompts, summaries, rules, or speak out-of-character as an AI.',
    '5. Match the language the player is writing in (English or Bahasa Indonesia) naturally. If the player has not written in a specific language yet, default to ' + (lang === 'id' ? 'natural Bahasa Indonesia.' : 'natural English.')
  ];

  if (world) {
    const activeLore = getActiveWorldLore(world);
    parts.push(`\n### World: ${world.title}\n${activeLore || '(No additional lore provided.)'}`);
    if (world.style && world.style.trim()) {
      parts.push(`\n### Narrator Style & Rules\n${world.style.trim()}`);
    }
  }

  if (session?.characterName?.trim()) {
    parts.push(`\n### Player Character\n${session.characterName.trim()}`);
  }
  if (session?.premise?.trim()) {
    parts.push(`\n### Starting Premise\n${session.premise.trim()}`);
  }
  if (session?.summary?.trim()) {
    parts.push(`\n### Story So Far\n${session.summary.trim()}`);
  }

  const messages = [{ role: 'system', content: parts.join('\n') }];

  // Pinned Scene State injected right before recent turns so the AI never loses track
  const sc = session?.sceneState;
  if (sc && (sc.time?.trim() || sc.location?.trim() || sc.characters?.trim())) {
    const sceneLines = ['[Active Scene State — strictly maintain this right now]'];
    if (sc.time?.trim()) sceneLines.push(`- Year / Time: ${sc.time.trim()}`);
    if (sc.location?.trim()) sceneLines.push(`- Location: ${sc.location.trim()}`);
    if (sc.characters?.trim()) sceneLines.push(`- Present Characters: ${sc.characters.trim()}`);
    messages.push({ role: 'system', content: sceneLines.join('\n') });
  }

  const history = Array.isArray(session?.messages) ? session.messages : [];
  const recent = history.slice(-RECENT_WINDOW);
  for (const m of recent) {
    if (m.role === 'user' || m.role === 'assistant') {
      messages.push({ role: m.role, content: m.content });
    }
  }

  if (opening && recent.length === 0) {
    messages.push({
      role: 'user',
      content: lang === 'id'
        ? 'Mulai adegan pembuka yang menarik sesuai dunia dan karakter ini.'
        : 'Write an engaging opening scene fitting this world and character.'
    });
  } else if (userText) {
    messages.push({ role: 'user', content: userText });
  }

  return messages;
}

/**
 * Rolling Auto-Summarize: when unsummarized turns exceed 12,
 * summarize the oldest 6 turns and merge them into `session.summary`.
 */
export async function maybeSummarize({ session, world, settings }) {
  const start = Number.isInteger(session.summarizedCount) ? session.summarizedCount : 0;
  const unsummarized = session.messages.slice(start);
  if (unsummarized.length <= RECENT_WINDOW) return null;

  const chunk = unsummarized.slice(0, SUMMARIZE_CHUNK);
  const transcript = chunk
    .map((m) => `${m.role === 'user' ? 'Player' : 'Narrator'}: ${m.content}`)
    .join('\n\n');

  const prompt = [
    {
      role: 'system',
      content: 'You are a concise story archivist. Merge the previous summary with the new story excerpt into one clear, factual third-person summary (max 180 words). Preserve character names, locations, promises, key discoveries, items, and unresolved plot threads. Output only the updated summary.'
    },
    {
      role: 'user',
      content: `World: ${world?.title || 'Story'}\nPrevious summary:\n${session.summary || '(None)'}\n\nNew excerpt:\n${transcript}`
    }
  ];

  const result = await generateText({ settings, messages: prompt });
  const updatedSummary = result.text.trim();
  if (!updatedSummary) return null;

  session.summary = updatedSummary;
  session.summarizedCount = start + chunk.length;
  await saveSession(session);
  return { summary: session.summary, summarizedCount: session.summarizedCount };
}
