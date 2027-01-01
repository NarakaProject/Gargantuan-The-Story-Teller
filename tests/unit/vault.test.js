import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { registerSecret, redactString, unregisterSecret } from '../../security/redactor.js';
import { ensureDataLayout } from '../../storage/paths.js';
import {
  DEFAULT_KDF_PARAMS,
  estimateScryptMemoryBytes,
  normalizeMasterSecret,
  validateKdfParams
} from '../../vault/envelope.js';
import { VaultService } from '../../vault/service.js';

let tempDir;
let layout;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gargantuan-m4-vault-'));
  layout = await ensureDataLayout(tempDir);
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('M4 — Credential Vault envelope, KDF bounds & F1/F2/F4/F6', () => {
  it('validates scrypt math, parameter bounds, normalization & master secret limits', () => {
    assert.equal(estimateScryptMemoryBytes(131072, 8, 1), 128 * 131072 * 8 + 128 * 8 + 256 * 8);
    assert.ok(estimateScryptMemoryBytes(262144, 8, 4) < 300 * 1024 * 1024);

    const validKdf = { ...DEFAULT_KDF_PARAMS, salt: Buffer.alloc(32, 1).toString('base64') };
    assert.ok(validateKdfParams(validKdf).salt.byteLength === 32);
    assert.throws(() => validateKdfParams({ ...validKdf, N: 10000 }));
    assert.throws(() => validateKdfParams({ ...validKdf, N: 524288 }));
    assert.throws(() => validateKdfParams({ ...validKdf, r: 16 }));
    assert.throws(() => validateKdfParams({ ...validKdf, p: 5 }));
    assert.throws(() => validateKdfParams({ ...validKdf, salt: 'short' }));
    assert.throws(() => validateKdfParams({ ...validKdf, keyLength: 16 }));
    assert.throws(() => validateKdfParams({ ...validKdf, algorithm: 'pbkdf2' }));

    assert.throws(() => normalizeMasterSecret('short'));
    assert.throws(() => normalizeMasterSecret('a'.repeat(1025)));
    assert.throws(() => normalizeMasterSecret('valid-long-\0-pass'));
    assert.deepEqual(normalizeMasterSecret('ﬁve-secret-words'), normalizeMasterSecret('five-secret-words'));
  });

  it('handles create, unlock, wrong secret backoff, F1 label edit vs tamper, CRUD, change secret, rotate DEK & backup restore', async () => {
    const deletedEvents = [];
    let clock = 1_000_000;
    const vault = new VaultService(layout, {
      kdfOverride: { N: 16384 },
      now: () => clock,
      onCredentialDeleted: (id) => deletedEvents.push(id)
    });
    await vault.init();
    assert.equal(vault.state, 'uninitialized');

    const secret = 'correct-horse-battery-staple';
    const created = await vault.create(secret);
    assert.equal(created.state, 'unlocked');

    // File permissions & no plaintext on disk
    const stat = await fs.stat(vault.vaultFile);
    assert.equal(stat.mode & 0o777, 0o600);

    const fakeGroqKey = 'gsk_unitTestSuperSecretValue123456';
    const cred = await vault.addCredential({ providerId: 'groq', label: 'Primary', apiKey: fakeGroqKey });
    assert.equal(cred.keyMask, '****...3456');
    assert.equal(cred.ciphertext, undefined);

    const rawOnDisk = await fs.readFile(vault.vaultFile, 'utf8');
    assert.equal(rawOnDisk.includes(fakeGroqKey), false);
    assert.equal(rawOnDisk.includes(secret), false);
    // F2: no activeCredentialId stored in vault
    assert.equal(rawOnDisk.includes('activeCredentialId'), false);

    // F1: Label update works without re-encrypting ciphertext
    const beforeUpdateEnv = JSON.parse(await fs.readFile(vault.vaultFile, 'utf8'));
    const updatedMeta = await vault.updateCredential(cred.id, { label: 'Primary Renamed' });
    assert.equal(updatedMeta.label, 'Primary Renamed');
    const afterUpdateEnv = JSON.parse(await fs.readFile(vault.vaultFile, 'utf8'));
    assert.equal(afterUpdateEnv.records[0].ciphertext, beforeUpdateEnv.records[0].ciphertext);
    assert.equal(afterUpdateEnv.records[0].nonce, beforeUpdateEnv.records[0].nonce);
    assert.notEqual(afterUpdateEnv.manifestMac, beforeUpdateEnv.manifestMac);

    // Decryption still works after label edit
    await vault.withCredential(cred.id, async (snap) => {
      assert.equal(snap.apiKey, fakeGroqKey);
    });

    // Lock + unlock with wrong secret triggers generic error & backoff after 5 fails
    await vault.lock();
    assert.equal(vault.state, 'locked');
    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(() => vault.unlock('wrong-passphrase-123'), (err) => err.code === 'VAULT_UNLOCK_FAILED');
    }
    await assert.rejects(() => vault.unlock(secret), (err) => err.code === 'UNLOCK_THROTTLED');
    clock += 5000;
    await vault.unlock(secret);
    assert.equal(vault.state, 'unlocked');

    // Change master secret & rotate DEK
    const newSecret = 'second-strong-passphrase-999';
    await vault.changeMasterSecret(secret, newSecret);
    await vault.lock();
    await assert.rejects(() => vault.unlock(secret), (err) => err.code === 'VAULT_UNLOCK_FAILED');
    await vault.unlock(newSecret);

    const rot = await vault.rotateDek(newSecret);
    assert.equal(rot.rotated, true);
    assert.equal(rot.keyVersion, 2);
    await vault.withCredential(cred.id, async (snap) => {
      assert.equal(snap.apiKey, fakeGroqKey);
    });

    // F1 Tamper check: altering label on disk breaks manifestMac -> corrupted state
    const validDisk = await fs.readFile(vault.vaultFile, 'utf8');
    const tampered = JSON.parse(validDisk);
    tampered.records[0].label = 'Tampered Label';
    await fs.writeFile(vault.vaultFile, JSON.stringify(tampered), 'utf8');

    const vault2 = new VaultService(layout, {
      kdfOverride: { N: 16384 },
      onCredentialDeleted: (id) => deletedEvents.push(id)
    });
    await vault2.init();
    await assert.rejects(() => vault2.unlock(newSecret), (err) => err.code === 'VAULT_CORRUPTED');
    assert.equal(vault2.state, 'corrupted');

    // Restore from encrypted backup succeeds (vault.enc.bak holds pre-rotateDek v1 under newSecret)
    const restored = await vault2.restoreFromBackup(newSecret);
    assert.equal(restored.state, 'unlocked');
    await vault2.withCredential(cred.id, async (snap) => {
      assert.equal(snap.apiKey, fakeGroqKey);
    });

    // F2 Delete invokes onCredentialDeleted hook
    await vault2.deleteCredential(cred.id);
    assert.deepEqual(deletedEvents, [cred.id]);
    await vault2.lock();
  });

  it('handles F6 lock during active credential lease, coalesced lock & F4 post-rename uncertainty', async () => {
    const vault = new VaultService(layout, { kdfOverride: { N: 16384 } });
    await vault.init();
    await vault.create('lock-race-passphrase-123');
    const cred = await vault.addCredential({ providerId: 'gemini', label: 'Key', apiKey: 'AIzaTestKeyValue12345678' });

    // Start in-flight credential operation
    let insideOp;
    let releaseOp;
    const entered = new Promise((r) => { insideOp = r; });
    const hold = new Promise((r) => { releaseOp = r; });
    let signalWasAborted = false;

    const opPromise = vault.withCredential(cred.id, async (_snap, sig) => {
      insideOp();
      await hold;
      signalWasAborted = sig.aborted;
    });
    await entered;

    // Concurrent lock calls coalesce and block new retrieval immediately
    const lock1 = vault.lock();
    const lock2 = vault.lock();
    assert.equal(lock1, lock2);
    await assert.rejects(() => vault.withCredential(cred.id, async () => {}), (err) => err.code === 'VAULT_LOCKED');

    releaseOp();
    await Promise.all([opPromise, lock1]);
    assert.equal(signalWasAborted, true);
    assert.equal(vault.state, 'locked');

    // Re-unlock works cleanly
    await vault.unlock('lock-race-passphrase-123');
    assert.equal(vault.state, 'unlocked');

    // F4: Post-rename error detects committed state on disk
    await assert.rejects(
      () =>
        vault.addCredential(
          { providerId: 'groq', label: 'PostRename', apiKey: 'gsk_postRenameKey12345678' },
          {
            afterRenameHook: async () => {
              throw new Error('simulated dir fsync failure');
            }
          }
        ),
      (err) => err.code === 'COMMITTED_DURABILITY_UNCERTAIN'
    );
    assert.equal(vault.listCredentials().some((c) => c.label === 'PostRename'), true);
    await vault.lock();

    // Ref-counted secret registration safety
    const tok = 'gsk_refCountedSecret987654';
    registerSecret(tok);
    registerSecret(tok);
    unregisterSecret(tok);
    assert.equal(redactString(`leak ${tok}`).includes(tok), false);
    unregisterSecret(tok);
    // Pattern still catches gsk_ tokens even after unregister
    assert.equal(redactString(`leak ${tok}`).includes(tok), false);
  });

  it('verifies default N=131072 async scrypt works cleanly on this machine', async () => {
    const prodVault = new VaultService(layout);
    await prodVault.init();
    const start = Date.now();
    await prodVault.create('production-default-scrypt-test');
    const elapsed = Date.now() - start;
    assert.equal(prodVault.state, 'unlocked');
    assert.ok(elapsed < 10_000, `Default scrypt took unexpectedly long: ${elapsed}ms`);
    await prodVault.lock();
  });
});
