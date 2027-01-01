/**
 * Shared in-process per-pack FIFO async lock coordinator.
 * Ensures Narrative Pack mutations/deletions and Character/Integration mutations
 * serialize cleanly under ONE lock per packId.
 *
 * Single-process scope only (multi-process concurrent writes to the same DATA_DIR
 * remain unsupported).
 */
export function createPackLockCoordinator() {
  /** @type {Map<string, Promise<any>>} */
  const locks = new Map();

  /**
   * Execute fn serially for the given packId.
   * @template T
   * @param {string} packId
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async function withPackLock(packId, fn) {
    const key = String(packId || '').toLowerCase();
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => current);
    locks.set(key, chain);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(key) === chain) {
        locks.delete(key);
      }
    }
  }

  return {
    withPackLock,
    activeCount: () => locks.size
  };
}
