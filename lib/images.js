/**
 * Cloudflare Workers AI image generation client (Node.js 22 native fetch, zero deps).
 */

export const DEFAULT_IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';

export const RECOMMENDED_IMAGE_MODELS = [
  { id: DEFAULT_IMAGE_MODEL, description: 'Fast, crisp image generation (4 steps recommended).' },
  { id: '@cf/stabilityai/stable-diffusion-xl-base-1.0', description: 'Detailed SDXL base model with custom 16:9 size.' }
];

function assertSafeAccountId(accountId) {
  const id = String(accountId || '').trim();
  if (!id) throw new Error('Cloudflare Account ID is required.');
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(id)) {
    throw new Error('Cloudflare Account ID format looks invalid.');
  }
  return id;
}

function assertSafeModel(model) {
  const m = String(model || '').trim() || DEFAULT_IMAGE_MODEL;
  if (m.includes('..') || !/^@[a-zA-Z0-9_-]+\/[a-zA-Z0-9._/-]+$/.test(m)) {
    throw new Error('Invalid Cloudflare Workers AI model ID.');
  }
  return m;
}

function extractCfError(rawText, status) {
  const fallback = `Cloudflare HTTP ${status}`;
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return fallback;
  try {
    const json = JSON.parse(trimmed);
    const msg = json?.errors?.[0]?.message || json?.messages?.[0]?.message || json?.error;
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 240);
  } catch { /* plain text */ }
  return trimmed.replace(/\s+/g, ' ').slice(0, 240);
}

function detectImageFormat(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

export async function listCloudflareImageModels({ accountId, apiToken }) {
  const acct = assertSafeAccountId(accountId);
  const token = String(apiToken || '').trim();
  if (!token) throw new Error('Cloudflare API Token is required.');

  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(acct)}/ai/models/search?task=Text-to-Image`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15_000);
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: ac.signal,
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(extractCfError(txt, res.status));
    }
    const json = await res.json();
    const seen = new Set();
    const models = [];
    for (const rec of RECOMMENDED_IMAGE_MODELS) {
      seen.add(rec.id);
      models.push({ ...rec });
    }
    for (const item of Array.isArray(json?.result) ? json.result : []) {
      const name = String(item?.name || '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      models.push({ id: name, description: String(item?.description || '').trim() });
    }
    return models;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('Cloudflare request timed out.');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function testCloudflareConnection({ accountId, apiToken, model }) {
  const models = await listCloudflareImageModels({ accountId, apiToken });
  const chosen = assertSafeModel(model);
  return { ok: true, model: chosen, modelCount: models.length };
}

export async function generateCloudflareBanner({ accountId, apiToken, model, prompt }) {
  const acct = assertSafeAccountId(accountId);
  const token = String(apiToken || '').trim();
  if (!token) throw new Error('Cloudflare API Token is not configured. Open AI Settings > Image Generation.');
  const chosen = assertSafeModel(model);
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) throw new Error('Enter an image prompt first.');

  const isFlux = /flux/i.test(chosen);
  const enhancedPrompt = /aspect|16:9|panoramic|widescreen|landscape|banner/i.test(cleanPrompt)
    ? cleanPrompt
    : `${cleanPrompt}, wide 16:9 landscape banner composition, atmospheric editorial illustration, no text, no watermark`;

  const body = isFlux
    ? { prompt: enhancedPrompt.slice(0, 2000), steps: 4 }
    : {
        prompt: enhancedPrompt.slice(0, 2000),
        negative_prompt: 'text, watermark, logo, signature, blurry, low quality, distorted, UI, frame, border',
        width: 1024,
        height: 576,
        num_steps: 20
      };

  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(acct)}/ai/run/${chosen}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 90_000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ac.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(extractCfError(errText, res.status));
    }

    const ctype = (res.headers.get('content-type') || '').toLowerCase();
    let imgBuf;
    if (ctype.includes('application/json')) {
      const json = await res.json();
      const b64 = typeof json?.result?.image === 'string'
        ? json.result.image
        : (typeof json?.result === 'string' ? json.result : '');
      if (!b64) {
        const msg = json?.errors?.[0]?.message || 'Cloudflare returned an empty image payload.';
        throw new Error(msg);
      }
      imgBuf = Buffer.from(b64.replace(/^data:image\/[a-z+]+;base64,/i, ''), 'base64');
    } else {
      imgBuf = Buffer.from(await res.arrayBuffer());
    }

    if (!imgBuf || imgBuf.length < 128) {
      throw new Error('Generated image data was empty or invalid.');
    }
    if (imgBuf.length > 10 * 1024 * 1024) {
      throw new Error('Generated image exceeded 10 MB safety limit.');
    }

    const fmt = detectImageFormat(imgBuf);
    if (!fmt) {
      throw new Error('Provider response was not a valid PNG, JPEG, or WebP image.');
    }
    return { buffer: imgBuf, ext: fmt.ext, mime: fmt.mime, model: chosen };
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('Image generation timed out. Please try again.');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
