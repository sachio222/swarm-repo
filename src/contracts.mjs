// Distributed contract boundaries, path/symlink sandboxing, payload ceilings, typed error taxonomy,
// deletion tombstones, and atomic `O_CREAT | O_EXCL` PID lockfiles for `swarm-repo` v1.7.1.
import fs from 'node:fs';
import path from 'node:path';

export const MAX_RPC_FRAME_BYTES = 32 * 1024 * 1024; // 32 MiB Unix-socket frame ceiling
export const MAX_OVERLAY_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB per-file source ceiling

export const SWARM_ERROR_CODES = Object.freeze({
  PATH_SANDBOX: 'SWARM_E_PATH_SANDBOX',
  PAYLOAD_TOO_LARGE: 'SWARM_E_PAYLOAD_TOO_LARGE',
  DIRTY_WORKTREE: 'SWARM_E_DIRTY_WORKTREE',
  STALE_BASE: 'SWARM_E_STALE_BASE',
  TX_NOT_FOUND: 'SWARM_E_TX_NOT_FOUND',
  TX_CAS_MISMATCH: 'SWARM_E_TX_CAS_MISMATCH',
  TX_OWNER_MISMATCH: 'SWARM_E_TX_OWNER_MISMATCH',
  CLAIM_CONFLICT: 'SWARM_E_CLAIM_CONFLICT',
  LOCK_TIMEOUT: 'SWARM_E_LOCK_TIMEOUT',
  TYPECHECK_FAILED: 'SWARM_E_TYPECHECK_FAILED',
  TESTS_FAILED: 'SWARM_E_TESTS_FAILED',
  APPLY_ROLLED_BACK: 'SWARM_E_APPLY_ROLLED_BACK',
  PROVIDER_TIMEOUT: 'SWARM_E_PROVIDER_TIMEOUT',
  PROVIDER_RATE_LIMIT: 'SWARM_E_PROVIDER_RATE_LIMIT',
  PROVIDER_HTTP: 'SWARM_E_PROVIDER_HTTP',
  OUTPUT_TRUNCATED: 'SWARM_E_OUTPUT_TRUNCATED',
  OUTPUT_PARSE: 'SWARM_E_OUTPUT_PARSE',
  UNDO_CONFLICT: 'SWARM_E_UNDO_CONFLICT',
  UNDO_NOT_FOUND: 'SWARM_E_UNDO_NOT_FOUND',
  TARGET_NOT_INDEXED: 'SWARM_E_TARGET_NOT_INDEXED',
});

export class SwarmContractError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SwarmContractError';
    this.error_code = code;
    this.details = details;
  }
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

export function isDeleteTombstone(val) {
  return val === null || Boolean(val && typeof val === 'object' && val.__deleted === true);
}

function isProtectedEnvFile(relPosix) {
  const base = path.posix.basename(relPosix);
  if (!base.startsWith('.env')) return false;
  if (['.env.example', '.env.sample', '.env.template', '.env.test'].includes(base)) return false;
  return true;
}

function deepestExistingAncestor(targetAbs) {
  let cur = targetAbs;
  while (true) {
    try {
      fs.lstatSync(cur);
      return cur;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return cur;
      cur = parent;
    }
  }
}

/**
 * Validates and canonicalizes an overlay map `{ [relPath]: string | null | { __deleted: true } }`.
 * Prevents null-byte injection, `../` directory traversal, symlink-parent escapes outside `repoRoot`,
 * writes into `.git/` / `node_modules/` / `.env` secrets, and oversized memory-exhaustion blobs.
 */
export function normalizeAndValidateOverlay(
  repoRoot,
  overlayObj,
  { allowEnvFiles = false, maxFileBytes = MAX_OVERLAY_FILE_BYTES } = {}
) {
  if (overlayObj === null || overlayObj === undefined) {
    return { ok: true, normalized: {}, writes: {}, deletions: [] };
  }
  if (typeof overlayObj !== 'object' || Array.isArray(overlayObj)) {
    return {
      ok: false,
      error_code: SWARM_ERROR_CODES.PATH_SANDBOX,
      stage: 'contract_validation',
      error: 'Overlay payload must be a JSON object mapping relative paths to file contents or null tombstones.',
      violations: [],
    };
  }

  const absRepo = path.resolve(repoRoot);
  const realRepo = fs.existsSync(absRepo) ? fs.realpathSync(absRepo) : absRepo;
  const normalized = {};
  const writes = {};
  const deletions = [];
  const violations = [];

  for (const [rawKey, rawVal] of Object.entries(overlayObj)) {
    if (typeof rawKey !== 'string' || rawKey.trim().length === 0 || rawKey.includes('\0')) {
      violations.push({ path: String(rawKey), reason: 'Empty path or null-byte injection' });
      continue;
    }

    const candidateAbs = path.resolve(realRepo, rawKey.trim());
    if (candidateAbs === realRepo || !candidateAbs.startsWith(realRepo + path.sep)) {
      violations.push({ path: rawKey, reason: 'Path escapes repository root boundary' });
      continue;
    }

    // Verify existing ancestor chain does not symlink outside `realRepo` (blocks symlink parent escape!)
    const existingAnc = deepestExistingAncestor(candidateAbs);
    try {
      const realAnc = fs.realpathSync(existingAnc);
      if (realAnc !== realRepo && !realAnc.startsWith(realRepo + path.sep)) {
        violations.push({ path: rawKey, reason: `Symlink ancestor escapes repository root (${realAnc})` });
        continue;
      }
      // Refuse replacing any symbolic link leaf directly (external OR internal) so WAL commit/undo never clobbers a symlink with a regular file
      if (existingAnc === candidateAbs && fs.lstatSync(candidateAbs).isSymbolicLink()) {
        violations.push({
          path: rawKey,
          reason: 'Target is a symbolic link; edit its canonical target path so WAL rollback never replaces symlinks with regular files',
        });
        continue;
      }
    } catch {}

    const rel = toPosix(path.relative(realRepo, candidateAbs));
    if (rel === '.git' || rel.startsWith('.git/') || rel.includes('/.git/')) {
      violations.push({ path: rawKey, reason: 'Protected .git metadata directory cannot be modified by an overlay' });
      continue;
    }
    if (rel === 'node_modules' || rel.startsWith('node_modules/') || rel.includes('/node_modules/')) {
      violations.push({ path: rawKey, reason: 'Protected node_modules directory cannot be modified by an overlay' });
      continue;
    }
    if (!allowEnvFiles && isProtectedEnvFile(rel)) {
      violations.push({
        path: rawKey,
        reason: 'Protected .env secret file blocked by default (pass allowEnvFiles to override)',
      });
      continue;
    }

    if (isDeleteTombstone(rawVal)) {
      normalized[rel] = null;
      deletions.push(rel);
    } else {
      const content = String(rawVal);
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > maxFileBytes) {
        return {
          ok: false,
          error_code: SWARM_ERROR_CODES.PAYLOAD_TOO_LARGE,
          stage: 'contract_validation',
          error: `Overlay file '${rel}' (${bytes} bytes) exceeds per-file limit (${maxFileBytes} bytes).`,
          offending_file: rel,
          bytes,
          limit_bytes: maxFileBytes,
        };
      }
      normalized[rel] = content;
      writes[rel] = content;
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      error_code: SWARM_ERROR_CODES.PATH_SANDBOX,
      stage: 'contract_validation',
      error: `Rejected ${violations.length} unsafe overlay path(s): ${violations.map((v) => `${v.path} (${v.reason})`).join('; ')}`,
      violations,
    };
  }

  return {
    ok: true,
    normalized,
    writes,
    deletions: deletions.sort(),
  };
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function sleepMsAsync(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Cross-process atomic mutex using `O_CREAT | O_EXCL` (`wx`) PID lockfile with dead-PID & stale-lease recovery.
 */
export async function withFileLock(
  lockPath,
  fn,
  { timeoutMs = 15_000, staleMs = 120_000, label = 'repo-lock' } = {}
) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
  let acquired = false;

  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), token, label }) + '\n', 'utf8');
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      try {
        const raw = fs.readFileSync(lockPath, 'utf8');
        const meta = JSON.parse(raw);
        const dead = meta?.pid && !isPidAlive(Number(meta.pid));
        const expired = meta?.ts && Date.now() - Number(meta.ts) > staleMs;
        if (dead || expired) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > staleMs) fs.unlinkSync(lockPath);
        } catch {}
      }
      await sleepMsAsync(15 + Math.floor(Math.random() * 25));
    }
  }

  if (!acquired) {
    throw new SwarmContractError(
      SWARM_ERROR_CODES.LOCK_TIMEOUT,
      `Timed out waiting ${timeoutMs} ms for exclusive lock '${label}' (${lockPath}).`,
      { lock_path: lockPath, label }
    );
  }

  try {
    return await fn();
  } finally {
    try {
      const raw = fs.readFileSync(lockPath, 'utf8');
      const meta = JSON.parse(raw);
      if (meta?.token === token) fs.unlinkSync(lockPath);
    } catch {}
  }
}
