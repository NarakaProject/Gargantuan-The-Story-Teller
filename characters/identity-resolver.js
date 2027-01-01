import { normalizeIdentityKey } from './schema.js';

/**
 * Deterministic Identity Resolution (never silently merges characters).
 *
 * Rules:
 * - Similar names are NOT proof of identity.
 * - Matching aliases / titles create possible matches, not automatic merges.
 * - Shared names may represent distinct characters (homonyms).
 * - Conflicting descriptions across sources remain visible.
 * - Merge, split, and keep_separate require explicit user confirmation.
 */

const HONORIFIC_PREFIX_RE = /^(?:captain|capt\.|commander|dr\.|doctor|prof\.|professor|master|inspector|officer|keeper|director|elder|lady|lord|sir|mr\.|mrs\.|ms\.)\s+/i;

function stripTitle(name) {
  return normalizeIdentityKey(name).replace(HONORIFIC_PREFIX_RE, '').trim();
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function pairKey(a, b) {
  return a < b ? `${a}::${b}` : `${b}::${a}`;
}

function collectNames(character) {
  const names = new Set([character.identity.normalizedKey]);
  for (const alias of character.identity.aliases || []) {
    const k = normalizeIdentityKey(alias);
    if (k) names.add(k);
  }
  return names;
}

/**
 * Analyze discovered candidates and emit explicit, non-destructive match groups
 * and conflicts. Applies any user-confirmed resolutions cleanly without destroying
 * original candidate records.
 *
 * @param {Array<Record<string, any>>} candidates
 * @param {Array<Record<string, any>>} [resolutions]
 */
export function resolveIdentityGroups(candidates, resolutions = []) {
  const currentCandidateIds = new Set(candidates.map((c) => c.candidateId));
  const resolvedPairs = new Map();
  const staleResolutions = [];
  for (const res of resolutions) {
    if (!res || !Array.isArray(res.candidateIds)) continue;
    const missingIds = res.candidateIds.filter((cid) => !currentCandidateIds.has(cid));
    if (missingIds.length > 0) {
      staleResolutions.push({
        action: res.action,
        candidateIds: [...res.candidateIds],
        missingCandidateIds: missingIds,
        resolvedAt: res.resolvedAt || null,
        status: 'needs_review'
      });
      continue;
    }
    if (res.action === 'keep_separate' || res.action === 'split') {
      for (let i = 0; i < res.candidateIds.length; i += 1) {
        for (let j = i + 1; j < res.candidateIds.length; j += 1) {
          resolvedPairs.set(pairKey(res.candidateIds[i], res.candidateIds[j]), res.action);
        }
      }
    } else if (res.action === 'merge') {
      for (let i = 0; i < res.candidateIds.length; i += 1) {
        for (let j = i + 1; j < res.candidateIds.length; j += 1) {
          resolvedPairs.set(pairKey(res.candidateIds[i], res.candidateIds[j]), 'merge');
        }
      }
    }
  }

  const matches = [];
  const conflicts = [];

  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const a = candidates[i];
      const b = candidates[j];
      const ca = a.character;
      const cb = b.character;
      const key = pairKey(a.candidateId, b.candidateId);
      const userDecision = resolvedPairs.get(key) || null;

      const namesA = collectNames(ca);
      const namesB = collectNames(cb);
      const exactName = ca.identity.normalizedKey === cb.identity.normalizedKey;
      const aliasOverlap = !exactName && [...namesA].some((n) => namesB.has(n));
      const strippedA = stripTitle(ca.identity.displayName);
      const strippedB = stripTitle(cb.identity.displayName);
      const titleStrippedMatch = !exactName && !aliasOverlap && strippedA.length >= 3 && strippedA === strippedB;

      let matchType = null;
      if (exactName) {
        matchType = 'exact_normalized_name';
      } else if (aliasOverlap) {
        matchType = 'alias_match';
      } else if (titleStrippedMatch) {
        matchType = 'title_stripped_match';
      } else if (strippedA.length >= 4 && strippedB.length >= 4) {
        const dist = levenshtein(strippedA, strippedB);
        const maxLen = Math.max(strippedA.length, strippedB.length);
        const similarity = 1 - dist / maxLen;
        if (similarity >= 0.78) {
          matchType = 'similar_name';
        }
      }

      if (!matchType) continue;

      matches.push({
        pairId: key,
        candidateIds: [a.candidateId, b.candidateId],
        displayNames: [ca.identity.displayName, cb.identity.displayName],
        matchType,
        status: userDecision ? `resolved_${userDecision}` : 'ambiguous_pending_review',
        autoMerged: false
      });

      // Surface conflicting descriptions on exact/alias/title matches
      if (matchType !== 'similar_name' && userDecision !== 'keep_separate' && userDecision !== 'split') {
        const roleA = (ca.profile?.role || '').trim().toLowerCase();
        const roleB = (cb.profile?.role || '').trim().toLowerCase();
        if (roleA && roleB && roleA !== roleB) {
          conflicts.push({
            id: `conf_role_${key}`,
            candidateIds: [a.candidateId, b.candidateId],
            field: 'profile.role',
            values: [
              { candidateId: a.candidateId, value: ca.profile.role, provenance: ca.provenance },
              { candidateId: b.candidateId, value: cb.profile.role, provenance: cb.provenance }
            ],
            status: 'unresolved'
          });
        }
        const bgA = (ca.profile?.background || '').trim();
        const bgB = (cb.profile?.background || '').trim();
        if (bgA && bgB && bgA.toLowerCase() !== bgB.toLowerCase()) {
          conflicts.push({
            id: `conf_bg_${key}`,
            candidateIds: [a.candidateId, b.candidateId],
            field: 'profile.background',
            values: [
              { candidateId: a.candidateId, value: bgA, provenance: ca.provenance },
              { candidateId: b.candidateId, value: bgB, provenance: cb.provenance }
            ],
            status: 'unresolved'
          });
        }
      }
    }
  }

  return {
    matches,
    conflicts,
    staleResolutions,
    hasUnresolved:
      matches.some((m) => m.status === 'ambiguous_pending_review') ||
      conflicts.some((c) => c.status === 'unresolved') ||
      staleResolutions.length > 0
  };
}

/**
 * Validate an explicit user identity resolution command.
 * @param {Record<string, any>} input
 * @param {Set<string>} validCandidateIds
 */
export function validateResolutionInput(input, validCandidateIds) {
  const allowedActions = new Set(['merge', 'split', 'keep_separate']);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { valid: false, error: 'Resolution payload must be a JSON object.' };
  }
  if (input.confirmed !== true) {
    return { valid: false, error: 'Explicit user confirmation (confirmed: true) is required for identity resolution.' };
  }
  if (!allowedActions.has(input.action)) {
    return { valid: false, error: 'Resolution action must be "merge", "split", or "keep_separate".' };
  }
  if (!Array.isArray(input.candidateIds) || input.candidateIds.length < 2) {
    return { valid: false, error: 'At least two candidateIds are required.' };
  }
  const uniqueIds = [...new Set(input.candidateIds.map(String))];
  if (uniqueIds.length < 2) {
    return { valid: false, error: 'Resolution requires at least two distinct candidateIds.' };
  }
  for (const cid of uniqueIds) {
    if (!validCandidateIds.has(cid)) {
      return { valid: false, error: `Unknown candidateId "${cid}".` };
    }
  }
  return {
    valid: true,
    record: {
      action: input.action,
      candidateIds: uniqueIds,
      note: typeof input.note === 'string' ? input.note.trim() : '',
      confirmedByUser: true,
      resolvedAt: new Date().toISOString()
    }
  };
}
