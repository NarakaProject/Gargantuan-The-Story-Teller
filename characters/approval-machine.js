/**
 * Explicit Approval & Revision State Machine for Character Integrations.
 *
 * States:
 *   candidate -> pending_review | rejected
 *   pending_review -> approved | needs_revision | rejected
 *   needs_revision -> pending_review (via new revision) | rejected | superseded
 *   approved -> superseded (only when explicitly replaced by a new approved revision; content immutable!)
 *   rejected -> (terminal, preserved for audit)
 *   superseded -> (terminal historical record)
 */

export const INTEGRATION_STATES = Object.freeze([
  'candidate',
  'pending_review',
  'approved',
  'rejected',
  'needs_revision',
  'superseded'
]);

const ALLOWED_TRANSITIONS = Object.freeze({
  candidate: new Set(['pending_review', 'rejected']),
  pending_review: new Set(['approved', 'needs_revision', 'rejected']),
  needs_revision: new Set(['pending_review', 'rejected', 'superseded']),
  approved: new Set(['superseded']),
  rejected: new Set([]),
  superseded: new Set([])
});

export function makeTransitionError(fromState, toState) {
  const err = new Error(`Illegal integration state transition from "${fromState}" to "${toState}".`);
  err.statusCode = 409;
  err.code = 'INVALID_STATE_TRANSITION';
  err.fromState = fromState;
  err.toState = toState;
  return err;
}

export function canTransition(fromState, toState) {
  const allowed = ALLOWED_TRANSITIONS[fromState];
  return Boolean(allowed && allowed.has(toState));
}

export function assertTransition(fromState, toState) {
  if (!canTransition(fromState, toState)) {
    throw makeTransitionError(fromState, toState);
  }
}

/**
 * Append an immutable lifecycle event without mutating prior content or history entries.
 */
export function applyLifecycleTransition(record, nextState, { actor = 'user', reason = '', acknowledgedWarnings = [] } = {}) {
  assertTransition(record.state, nextState);
  const nowIso = new Date().toISOString();
  const event = {
    from: record.state,
    to: nextState,
    actor,
    reason: typeof reason === 'string' ? reason.trim() : '',
    acknowledgedWarnings: Array.isArray(acknowledgedWarnings) ? [...acknowledgedWarnings] : [],
    ts: nowIso
  };
  return {
    ...record,
    state: nextState,
    updatedAt: nowIso,
    lifecycleHistory: [...(record.lifecycleHistory || []), event]
  };
}
