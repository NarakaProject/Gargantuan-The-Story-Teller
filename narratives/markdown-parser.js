import { cleanText, slugify } from './schema.js';

/**
 * Deterministic Markdown -> raw Narrative Pack draft parser.
 * Zero external dependencies; never executes or renders HTML.
 *
 * Documented format:
 *   Optional frontmatter delimited by `---` (flat key: value pairs).
 *   `# Title`
 *   `## Metadata`, `## World Overview` / `## World`, `## Setting`,
 *   `## History`, `## Timeline`, `## Canonical Rules` / `## Rules`,
 *   `## Established Facts` / `## Facts`, `## Locations`, `## Entities`,
 *   `## Characters`, `## Style` / `## Narrative Style`, `## Opening` / `## Opening Scenario`,
 *   `## Starting Context`, and any other `## <Title>` preserved in `customSections`.
 */

function stripBullet(line) {
  return line.replace(/^\s*[-*+]\s+/, '').trim();
}

function parseListValue(value) {
  const cleaned = cleanText(value);
  if (!cleaned) return [];
  const inner = cleaned.startsWith('[') && cleaned.endsWith(']')
    ? cleaned.slice(1, -1)
    : cleaned;
  return inner.split(',').map((s) => s.trim()).filter(Boolean);
}

function parseFrontmatter(text) {
  if (!text.startsWith('---\n')) {
    return { meta: {}, body: text, warnings: [] };
  }
  const endIdx = text.indexOf('\n---\n', 4);
  const eofEnd = endIdx === -1 && text.endsWith('\n---') ? text.length - 4 : -1;
  const closeIdx = endIdx !== -1 ? endIdx : eofEnd;
  if (closeIdx === -1) {
    return { meta: {}, body: text, warnings: ['Unclosed frontmatter block; treated as plain Markdown.'] };
  }

  const block = text.slice(4, closeIdx);
  const body = endIdx !== -1 ? text.slice(endIdx + 5) : '';
  const meta = {};
  const warnings = [];

  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      warnings.push(`Ignored malformed frontmatter line: "${line.slice(0, 60)}".`);
      continue;
    }
    const key = line.slice(0, colonIdx).trim();
    let val = line.slice(colonIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    meta[key] = val;
  }

  return { meta, body, warnings };
}

function splitBulletsOrParagraphs(lines) {
  const items = [];
  let para = [];
  const flushPara = () => {
    const text = cleanText(para.join(' '));
    if (text) items.push(text);
    para = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushPara();
      continue;
    }
    if (/^[-*+]\s+/.test(trimmed)) {
      flushPara();
      const bullet = stripBullet(trimmed);
      if (bullet) items.push(bullet);
    } else {
      para.push(trimmed);
    }
  }
  flushPara();
  return items;
}

function splitSubsections(lines) {
  const groups = [];
  let current = null;
  const loose = [];

  for (const line of lines) {
    const match = /^###\s+(.+)$/.exec(line);
    if (match) {
      if (current) groups.push(current);
      current = { title: cleanText(match[1]), lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else if (line.trim()) {
      loose.push(line);
    }
  }
  if (current) groups.push(current);
  return { groups, loose };
}

function parseKeyValueLine(line) {
  const cleaned = stripBullet(line);
  const match = /^(?:\*\*([^*]+)\*\*|([A-Za-z][A-Za-z0-9 _-]{0,40})):\s*(.*)$/.exec(cleaned);
  if (!match) return null;
  return {
    key: cleanText(match[1] || match[2]).toLowerCase(),
    value: cleanText(match[3])
  };
}

function parseLocations(lines, warnings) {
  const { groups, loose } = splitSubsections(lines);
  if (loose.length > 0) {
    warnings.push('Ignored preamble lines in Locations section outside ### headings.');
  }
  return groups.map((g) => {
    const descParts = [];
    let tags = [];
    let id;
    for (const line of g.lines) {
      const kv = parseKeyValueLine(line);
      if (kv && kv.key === 'id') {
        id = kv.value;
      } else if (kv && kv.key === 'tags') {
        tags = parseListValue(kv.value);
      } else if (kv && kv.key === 'description') {
        if (kv.value) descParts.push(kv.value);
      } else if (line.trim()) {
        descParts.push(line.trim());
      }
    }
    return { id, name: g.title, description: descParts.join('\n'), tags };
  });
}

function parseEntities(lines, warnings) {
  const { groups, loose } = splitSubsections(lines);
  if (loose.length > 0) {
    warnings.push('Ignored preamble lines in Entities section outside ### headings.');
  }
  return groups.map((g) => {
    const descParts = [];
    let tags = [];
    let type = '';
    let id;
    for (const line of g.lines) {
      const kv = parseKeyValueLine(line);
      if (kv && kv.key === 'id') {
        id = kv.value;
      } else if (kv && kv.key === 'type') {
        type = kv.value;
      } else if (kv && kv.key === 'tags') {
        tags = parseListValue(kv.value);
      } else if (kv && kv.key === 'description') {
        if (kv.value) descParts.push(kv.value);
      } else if (line.trim()) {
        descParts.push(line.trim());
      }
    }
    return { id, name: g.title, type, description: descParts.join('\n'), tags };
  });
}

function parseCharacters(lines, warnings) {
  const { groups, loose } = splitSubsections(lines);
  if (loose.length > 0) {
    warnings.push('Ignored preamble lines in Characters section outside ### headings.');
  }
  return groups.map((g) => {
    const character = {
      id: undefined,
      name: g.title,
      role: '',
      personality: '',
      background: '',
      relationships: [],
      knowledge: { knows: [], doesNotKnow: [] }
    };
    const extraBg = [];
    for (const line of g.lines) {
      const kv = parseKeyValueLine(line);
      if (kv) {
        if (kv.key === 'id') character.id = kv.value;
        else if (kv.key === 'role') character.role = kv.value;
        else if (kv.key === 'personality') character.personality = kv.value;
        else if (kv.key === 'background') character.background = kv.value;
        else if (kv.key === 'relationships') {
          for (const part of kv.value.split(';').map((s) => s.trim()).filter(Boolean)) {
            const sep = part.indexOf(':');
            if (sep > 0) {
              character.relationships.push({
                target: part.slice(0, sep).trim(),
                summary: part.slice(sep + 1).trim()
              });
            } else {
              character.relationships.push({ target: '', summary: part });
            }
          }
        } else if (kv.key === 'knows') {
          character.knowledge.knows.push(...kv.value.split(';').map((s) => s.trim()).filter(Boolean));
        } else if (kv.key === 'does not know' || kv.key === 'doesnotknow' || kv.key === 'unknown') {
          character.knowledge.doesNotKnow.push(...kv.value.split(';').map((s) => s.trim()).filter(Boolean));
        } else if (line.trim()) {
          extraBg.push(stripBullet(line));
        }
      } else if (line.trim()) {
        extraBg.push(stripBullet(line));
      }
    }
    if (!character.background && extraBg.length > 0) {
      character.background = extraBg.join(' ');
    } else if (extraBg.length > 0) {
      character.background = `${character.background}\n${extraBg.join(' ')}`;
    }
    return character;
  });
}

function parseTimeline(lines) {
  return splitBulletsOrParagraphs(lines).map((item) => {
    const colonIdx = item.indexOf(':');
    if (colonIdx > 0 && colonIdx <= 60) {
      return {
        period: item.slice(0, colonIdx).trim(),
        event: item.slice(colonIdx + 1).trim()
      };
    }
    return { period: '', event: item };
  });
}

/**
 * Parse a Markdown narrative document into a raw pack object ready for
 * `normalizeAndValidatePack()`.
 * @param {string} markdownText
 * @returns {{ draft: Record<string, any>, parserWarnings: string[], ignoredContent: string[] }}
 */
export function parseMarkdownNarrative(markdownText) {
  const normalized = markdownText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const { meta, body, warnings } = parseFrontmatter(normalized);
  const ignoredContent = [];

  const lines = body.split('\n');
  let h1Title = '';
  const preamble = [];
  const sections = [];
  let currentSection = null;

  for (const line of lines) {
    const h1 = /^#\s+(.+)$/.exec(line);
    if (h1 && !currentSection && !h1Title) {
      h1Title = cleanText(h1[1]);
      continue;
    }
    const h2 = /^##\s+(.+)$/.exec(line);
    if (h2) {
      if (currentSection) sections.push(currentSection);
      currentSection = { title: cleanText(h2[1]), key: cleanText(h2[1]).toLowerCase(), lines: [] };
      continue;
    }
    if (currentSection) {
      currentSection.lines.push(line);
    } else if (line.trim()) {
      preamble.push(line.trim());
    }
  }
  if (currentSection) sections.push(currentSection);

  const knownMeta = new Set(['id', 'schemaVersion', 'title', 'description', 'version', 'author', 'language', 'tags']);
  const preambleRaw = cleanText(preamble.join('\n'));
  const derivedTitle = (() => {
    const candidate = preamble[0] || (sections[0] ? sections[0].title : '');
    const stripped = cleanText(String(candidate).replace(/^[#>*\-+\d.)\s]+/, '')).slice(0, 64);
    return stripped || 'Untitled World';
  })();
  const hasStructuredSections = sections.length > 0;
  const fallbackDescription = preambleRaw
    ? preambleRaw.split('\n').find((l) => l.trim())?.trim().slice(0, 180) || ''
    : '';
  const metadata = {
    title: meta.title || h1Title || derivedTitle,
    description: meta.description || (hasStructuredSections ? preamble.join(' ') : fallbackDescription),
    version: meta.version || '1.0.0',
    author: meta.author || '',
    language: meta.language || 'en',
    tags: meta.tags ? parseListValue(meta.tags) : []
  };

  for (const [k, v] of Object.entries(meta)) {
    if (!knownMeta.has(k)) {
      metadata[k] = v;
    }
  }

  const world = {
    overview: !hasStructuredSections && preambleRaw ? preambleRaw : '',
    setting: '',
    history: [],
    timeline: [],
    rules: [],
    facts: []
  };
  const locations = [];
  const entities = [];
  const characters = [];
  const style = { tone: '', genre: [], themes: [], guidance: [] };
  const opening = { scenario: '', startingContext: '' };
  const customSections = [];

  for (const sec of sections) {
    const k = sec.key;
    if (k === 'metadata') {
      for (const line of sec.lines) {
        const kv = parseKeyValueLine(line);
        if (!kv) continue;
        if (kv.key === 'id') meta.id = meta.id || kv.value;
        else if (kv.key === 'title') metadata.title = metadata.title || kv.value;
        else if (kv.key === 'description') metadata.description = metadata.description || kv.value;
        else if (kv.key === 'version') metadata.version = kv.value || metadata.version;
        else if (kv.key === 'author') metadata.author = kv.value;
        else if (kv.key === 'language') metadata.language = kv.value;
        else if (kv.key === 'tags') metadata.tags = parseListValue(kv.value);
        else metadata[kv.key] = kv.value;
      }
    } else if (k === 'world' || k === 'world overview' || k === 'overview') {
      const sub = splitSubsections(sec.lines);
      if (sub.loose.length > 0) {
        world.overview = [world.overview, cleanText(sub.loose.join('\n'))].filter(Boolean).join('\n');
      }
      for (const g of sub.groups) {
        const gk = g.title.toLowerCase();
        if (gk === 'setting') world.setting = cleanText(g.lines.join('\n'));
        else if (gk === 'history') world.history.push(...splitBulletsOrParagraphs(g.lines));
        else if (gk === 'timeline') world.timeline.push(...parseTimeline(g.lines));
        else if (gk === 'rules' || gk === 'canonical rules') world.rules.push(...splitBulletsOrParagraphs(g.lines));
        else if (gk === 'facts' || gk === 'established facts') world.facts.push(...splitBulletsOrParagraphs(g.lines));
        else customSections.push({ id: slugify(g.title), title: g.title, content: cleanText(g.lines.join('\n')) });
      }
    } else if (k === 'setting') {
      world.setting = cleanText(sec.lines.join('\n'));
    } else if (k === 'history' || k === 'historical background') {
      world.history.push(...splitBulletsOrParagraphs(sec.lines));
    } else if (k === 'timeline') {
      world.timeline.push(...parseTimeline(sec.lines));
    } else if (k === 'rules' || k === 'canonical rules') {
      world.rules.push(...splitBulletsOrParagraphs(sec.lines));
    } else if (k === 'facts' || k === 'established facts') {
      world.facts.push(...splitBulletsOrParagraphs(sec.lines));
    } else if (k === 'locations') {
      locations.push(...parseLocations(sec.lines, warnings));
    } else if (k === 'entities' || k === 'world entities') {
      entities.push(...parseEntities(sec.lines, warnings));
    } else if (k === 'characters') {
      characters.push(...parseCharacters(sec.lines, warnings));
    } else if (k === 'style' || k === 'narrative style') {
      for (const line of sec.lines) {
        const kv = parseKeyValueLine(line);
        if (kv && kv.key === 'tone') style.tone = kv.value;
        else if (kv && kv.key === 'genre') style.genre.push(...parseListValue(kv.value));
        else if (kv && kv.key === 'themes') style.themes.push(...parseListValue(kv.value));
        else if (kv && kv.key === 'guidance') style.guidance.push(kv.value);
        else if (line.trim()) style.guidance.push(stripBullet(line));
      }
    } else if (k === 'opening' || k === 'opening scenario') {
      const sub = splitSubsections(sec.lines);
      if (sub.loose.length > 0) {
        opening.scenario = cleanText(sub.loose.join('\n'));
      }
      for (const g of sub.groups) {
        const gk = g.title.toLowerCase();
        if (gk === 'starting context') opening.startingContext = cleanText(g.lines.join('\n'));
        else opening.scenario = [opening.scenario, cleanText(g.lines.join('\n'))].filter(Boolean).join('\n');
      }
    } else if (k === 'starting context') {
      opening.startingContext = cleanText(sec.lines.join('\n'));
    } else {
      const content = cleanText(sec.lines.join('\n'));
      if (content) {
        customSections.push({ id: slugify(sec.title), title: sec.title, content });
        warnings.push(`Preserved custom section "${sec.title}" under customSections.`);
      } else {
        ignoredContent.push(`Skipped empty section "## ${sec.title}".`);
      }
    }
  }

  return {
    draft: {
      schemaVersion: meta.schemaVersion || '1.0.0',
      id: meta.id || undefined,
      metadata,
      world,
      locations,
      entities,
      characters,
      style,
      opening,
      customSections
    },
    parserWarnings: warnings,
    ignoredContent
  };
}
