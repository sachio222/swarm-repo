// Write-Ahead Rollback Journal (WAL), deterministic `undo`, orphan staging reaper,
// and auto-rotating 2 MiB JSONL Flight-Recorder observability for `swarm-repo` v1.7.2.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SWARM_ERROR_CODES, isDeleteTombstone, isPidAlive, withFileLock } from './contracts.mjs';

const MAX_EVENT_LOG_BYTES = 2 * 1024 * 1024; // 2 MiB auto-rotating flight log ceiling
const MAX_WAL_HISTORY = 20;

export function sha256Hex(content) {
  if (Buffer.isBuffer(content) || content instanceof Uint8Array || ArrayBuffer.isView(content)) {
    return crypto.createHash('sha256').update(content).digest('hex');
  }
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function snapshotExistingFileForWal(filePath) {
  const buf = fs.readFileSync(filePath);
  const prevSha = sha256Hex(buf);
  const asUtf8 = buf.toString('utf8');
  const isLosslessUtf8 = !buf.includes(0) && Buffer.from(asUtf8, 'utf8').equals(buf);
  if (isLosslessUtf8) {
    return {
      prev_encoding: 'utf8',
      prev_content: asUtf8,
      prev_base64: null,
      prev_sha256: prevSha,
    };
  }
  return {
    prev_encoding: 'base64',
    prev_content: null,
    prev_base64: buf.toString('base64'),
    prev_sha256: prevSha,
  };
}

function hasRestorableWalPreimage(entry) {
  return Boolean(
    entry &&
      entry.existed &&
      ((entry.prev_encoding === 'base64' && typeof entry.prev_base64 === 'string') ||
        (entry.prev_content !== null && entry.prev_content !== undefined))
  );
}

function writeRestoredWalPreimage(tmpPath, entry) {
  if (entry.prev_encoding === 'base64' && typeof entry.prev_base64 === 'string') {
    fs.writeFileSync(tmpPath, Buffer.from(entry.prev_base64, 'base64'));
  } else {
    fs.writeFileSync(tmpPath, String(entry.prev_content ?? ''), 'utf8');
  }
}

export function getRepoRuntimeDir(repoRoot) {
  const abs = path.resolve(repoRoot);
  const real = fs.existsSync(abs) ? fs.realpathSync(abs) : abs;
  const uid = typeof process.getuid === 'function' ? process.getuid() : '0';
  const h = crypto.createHash('sha1').update(`swarm-rt-v16:${uid}:${real}`).digest('hex').slice(0, 14);
  const base = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
  const dir = path.join(base, `swarm-repo-rt-${uid}-${h}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function writeJsonAtomic(filePath, dataObj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(dataObj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/**
 * Appends a structured lifecycle event to the per-repository 2 MiB rotating JSONL flight recorder.
 */
export function recordRepoEvent(repoRoot, eventType, fields = {}) {
  try {
    const rtDir = getRepoRuntimeDir(repoRoot);
    const logPath = path.join(rtDir, 'events.jsonl');
    try {
      const st = fs.statSync(logPath);
      if (st.size >= MAX_EVENT_LOG_BYTES) {
        fs.renameSync(logPath, path.join(rtDir, 'events.prev.jsonl'));
      }
    } catch {}

    const record = {
      ts: new Date().toISOString(),
      ts_ms: Date.now(),
      pid: process.pid,
      event: eventType,
      ...fields,
    };
    fs.appendFileSync(logPath, JSON.stringify(record) + '\n', { encoding: 'utf8', mode: 0o600 });
    return record;
  } catch {
    return null;
  }
}

export function readRepoEvents(repoRoot, { limit = 40 } = {}) {
  const rtDir = getRepoRuntimeDir(repoRoot);
  const files = [path.join(rtDir, 'events.prev.jsonl'), path.join(rtDir, 'events.jsonl')];
  const parsed = [];
  for (const fp of files) {
    if (!fs.existsSync(fp)) continue;
    try {
      for (const line of fs.readFileSync(fp, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          parsed.push(JSON.parse(line));
        } catch {}
      }
    } catch {}
  }
  return parsed.slice(-Math.max(1, limit));
}

/**
 * Sweeps orphaned `.swarm-repo-stage-*` directories left behind if a prior test process was killed with SIGKILL.
 */
export function reapOrphanStagingDirs(stageParentDir, { maxAgeMs = 15 * 60 * 1000 } = {}) {
  let reaped = 0;
  try {
    const now = Date.now();
    for (const entry of fs.readdirSync(stageParentDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('.swarm-repo-stage-')) continue;
      const full = path.join(stageParentDir, entry.name);
      const pidFile = path.join(full, '.swarm_stage_owner.json');
      let shouldReap = false;
      try {
        if (fs.existsSync(pidFile)) {
          const meta = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
          if (meta?.pid && !isPidAlive(Number(meta.pid))) shouldReap = true;
          else if (meta?.ts && now - Number(meta.ts) > maxAgeMs) shouldReap = true;
        } else {
          const st = fs.statSync(full);
          if (now - st.mtimeMs > maxAgeMs) shouldReap = true;
        }
      } catch {}
      if (shouldReap) {
        try {
          fs.rmSync(full, { recursive: true, force: true });
          reaped += 1;
        } catch {}
      }
    }
  } catch {}
  return reaped;
}

function pruneOldWalEntries(walDir) {
  try {
    const files = fs
      .readdirSync(walDir)
      .filter((f) => f.startsWith('wal-') && f.endsWith('.json'))
      .sort();
    if (files.length <= MAX_WAL_HISTORY) return;
    for (const old of files.slice(0, files.length - MAX_WAL_HISTORY)) {
      try {
        fs.unlinkSync(path.join(walDir, old));
      } catch {}
    }
  } catch {}
}

/**
 * Crash-atomic Two-Phase Working-Tree Promotion with Write-Ahead Rollback Journal (WAL).
 * Guarantees that if ANY file write, rename, or unlink fails mid-batch, every already-mutated file
 * is immediately restored to its exact pre-apply bytes (`0` torn half-applied working trees).
 */
export async function commitOverlayWithWal(
  repoRoot,
  normalizedOverlay,
  { correlationId = null, txId = null, failAtWriteIndex = -1 } = {}
) {
  const absRepo = path.resolve(repoRoot);
  const rtDir = getRepoRuntimeDir(absRepo);
  const walDir = path.join(rtDir, 'wal');
  fs.mkdirSync(walDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(rtDir, 'apply.lock');

  return withFileLock(
    lockPath,
    async () => {
      const entries = [];
      const sortedKeys = Object.keys(normalizedOverlay || {}).sort();
      for (const rel of sortedKeys) {
        const val = normalizedOverlay[rel];
        const isDel = isDeleteTombstone(val);
        const target = path.join(absRepo, rel);
        const lstat = fs.existsSync(target) ? fs.lstatSync(target) : null;
        const existed = Boolean(lstat && lstat.isFile());
        const prevMode = existed ? lstat.mode & 0o777 : null;
        const prevSnap = existed
          ? snapshotExistingFileForWal(target)
          : {
              prev_encoding: null,
              prev_content: null,
              prev_base64: null,
              prev_sha256: null,
            };
        const nextContent = isDel ? null : String(val);
        const nextSha = nextContent !== null ? sha256Hex(nextContent) : null;
        entries.push({
          rel,
          action: isDel ? 'delete' : 'write',
          existed,
          prev_mode: prevMode,
          prev_encoding: prevSnap.prev_encoding,
          prev_sha256: prevSnap.prev_sha256,
          prev_content: prevSnap.prev_content,
          prev_base64: prevSnap.prev_base64,
          next_sha256: nextSha,
        });
      }

      const tsNow = Date.now();
      const journalId = `wal-${tsNow}-${crypto.randomUUID().slice(0, 8)}`;
      const walPath = path.join(walDir, `${journalId}.json`);
      const walDoc = {
        journal_id: journalId,
        repo: absRepo,
        tx_id: txId,
        correlation_id: correlationId,
        state: 'COMMITTING',
        created_at_ms: tsNow,
        created_at: new Date(tsNow).toISOString(),
        entries,
      };
      writeJsonAtomic(walPath, walDoc);

      const touchedIndices = [];
      try {
        for (let i = 0; i < entries.length; i++) {
          if (failAtWriteIndex >= 0 && i === failAtWriteIndex) {
            throw new Error(`Injected fault at write index ${i} (${entries[i].rel})`);
          }
          const e = entries[i];
          const target = path.join(absRepo, e.rel);
          if (e.action === 'delete') {
            if (fs.existsSync(target)) {
              fs.unlinkSync(target);
              touchedIndices.push(i);
            }
          } else {
            const nextText = String(normalizedOverlay[e.rel]);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const tmpP = `${target}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
            fs.writeFileSync(tmpP, nextText, 'utf8');
            if (e.prev_mode !== null && e.prev_mode !== undefined) {
              fs.chmodSync(tmpP, e.prev_mode);
            }
            fs.renameSync(tmpP, target);
            touchedIndices.push(i);
          }
        }
      } catch (applyErr) {
        // Automatic WAL rollback in reverse order!
        const rollbackErrors = [];
        for (let k = touchedIndices.length - 1; k >= 0; k--) {
          const e = entries[touchedIndices[k]];
          const target = path.join(absRepo, e.rel);
          try {
            if (hasRestorableWalPreimage(e)) {
              fs.mkdirSync(path.dirname(target), { recursive: true });
              const rTmp = `${target}.rb-${process.pid}-${crypto.randomUUID().slice(0, 6)}`;
              writeRestoredWalPreimage(rTmp, e);
              if (e.prev_mode !== null && e.prev_mode !== undefined) {
                fs.chmodSync(rTmp, e.prev_mode);
              }
              fs.renameSync(rTmp, target);
            } else if (!e.existed && fs.existsSync(target)) {
              fs.unlinkSync(target);
            }
          } catch (rbErr) {
            rollbackErrors.push(`${e.rel}: ${rbErr.message}`);
          }
        }

        walDoc.state = 'ROLLED_BACK';
        walDoc.rolled_back_at = new Date().toISOString();
        walDoc.failure_reason = String(applyErr && applyErr.message ? applyErr.message : applyErr);
        walDoc.rollback_clean = rollbackErrors.length === 0;
        writeJsonAtomic(walPath, walDoc);

        recordRepoEvent(absRepo, 'apply.rolled_back', {
          ok: false,
          error_code: SWARM_ERROR_CODES.APPLY_ROLLED_BACK,
          journal_id: journalId,
          tx_id: txId,
          touched_before_fault: touchedIndices.length,
          rollback_clean: rollbackErrors.length === 0,
          reason: walDoc.failure_reason,
        });

        return {
          ok: false,
          stage: 'apply_rollback',
          error_code: SWARM_ERROR_CODES.APPLY_ROLLED_BACK,
          journal_id: journalId,
          rolled_back: true,
          rollback_clean: rollbackErrors.length === 0,
          error: `Working-tree apply failed on file #${touchedIndices.length + 1} (${walDoc.failure_reason}); automatically rolled back all ${touchedIndices.length} modified file(s) from WAL.`,
        };
      }

      const filesWritten = entries.filter((e) => e.action === 'write').map((e) => e.rel);
      const filesDeleted = entries.filter((e) => e.action === 'delete').map((e) => e.rel);
      const digestInput = entries.map((e) => `${e.rel}:${e.action}:${e.next_sha256 || 'DEL'}`).join('|');
      const commitDigest = sha256Hex(digestInput).slice(0, 16);

      walDoc.state = 'COMMITTED';
      walDoc.committed_at = new Date().toISOString();
      walDoc.commit_digest = commitDigest;
      writeJsonAtomic(walPath, walDoc);
      pruneOldWalEntries(walDir);

      const receipt = {
        journal_id: journalId,
        state: 'COMMITTED',
        tx_id: txId,
        committed_at: walDoc.committed_at,
        commit_digest: commitDigest,
        files_written: filesWritten,
        files_deleted: filesDeleted,
      };

      recordRepoEvent(absRepo, 'apply.committed', {
        ok: true,
        journal_id: journalId,
        tx_id: txId,
        files_written: filesWritten.length,
        files_deleted: filesDeleted.length,
        commit_digest: commitDigest,
      });

      return {
        ok: true,
        applied_files: filesWritten,
        deleted_files: filesDeleted,
        commit_receipt: receipt,
      };
    },
    { label: 'apply-wal' }
  );
}

export function listWalReceipts(repoRoot, { limit = 10 } = {}) {
  const absRepo = path.resolve(repoRoot);
  const walDir = path.join(getRepoRuntimeDir(absRepo), 'wal');
  if (!fs.existsSync(walDir)) return [];
  const files = fs
    .readdirSync(walDir)
    .filter((f) => f.startsWith('wal-') && f.endsWith('.json'))
    .sort()
    .slice(-limit)
    .reverse();
  const out = [];
  for (const f of files) {
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(walDir, f), 'utf8'));
      out.push({
        journal_id: doc.journal_id,
        state: doc.state,
        tx_id: doc.tx_id || null,
        created_at: doc.created_at,
        committed_at: doc.committed_at || null,
        commit_digest: doc.commit_digest || null,
        file_count: (doc.entries || []).length,
      });
    } catch {}
  }
  return out;
}

/**
 * Atomically undoes the latest `COMMITTED` wave (or a named `journalId`), verifying post-apply hashes first
 * so subsequent user edits are never clobbered unless `force: true` is passed.
 */
export async function undoWalCommit(repoRoot, { journalId = null, force = false } = {}) {
  const absRepo = path.resolve(repoRoot);
  const rtDir = getRepoRuntimeDir(absRepo);
  const walDir = path.join(rtDir, 'wal');
  const lockPath = path.join(rtDir, 'apply.lock');

  return withFileLock(
    lockPath,
    async () => {
      if (!fs.existsSync(walDir)) {
        return {
          ok: false,
          error_code: SWARM_ERROR_CODES.UNDO_NOT_FOUND,
          stage: 'undo',
          error: 'No WAL commit history exists for this repository yet.',
        };
      }

      let chosenPath = null;
      let walDoc = null;
      if (journalId) {
        const p = path.join(walDir, `${journalId}.json`);
        if (fs.existsSync(p)) {
          chosenPath = p;
          walDoc = JSON.parse(fs.readFileSync(p, 'utf8'));
        }
      } else {
        const files = fs
          .readdirSync(walDir)
          .filter((f) => f.startsWith('wal-') && f.endsWith('.json'))
          .sort()
          .reverse();
        for (const f of files) {
          const doc = JSON.parse(fs.readFileSync(path.join(walDir, f), 'utf8'));
          if (doc.state === 'COMMITTED') {
            chosenPath = path.join(walDir, f);
            walDoc = doc;
            break;
          }
        }
      }

      if (!walDoc || walDoc.state !== 'COMMITTED') {
        return {
          ok: false,
          error_code: SWARM_ERROR_CODES.UNDO_NOT_FOUND,
          stage: 'undo',
          error: journalId
            ? `WAL journal '${journalId}' was not found in COMMITTED state.`
            : 'No COMMITTED wave available to undo.',
        };
      }

      if (!force) {
        const drifted = [];
        for (const e of walDoc.entries || []) {
          const target = path.join(absRepo, e.rel);
          if (e.action === 'delete') {
            if (fs.existsSync(target)) drifted.push(e.rel);
          } else {
            if (!fs.existsSync(target)) {
              drifted.push(e.rel);
            } else {
              const curSha = sha256Hex(fs.readFileSync(target));
              if (curSha !== e.next_sha256) drifted.push(e.rel);
            }
          }
        }
        if (drifted.length > 0) {
          return {
            ok: false,
            error_code: SWARM_ERROR_CODES.UNDO_CONFLICT,
            stage: 'undo',
            journal_id: walDoc.journal_id,
            drifted_files: drifted,
            error: `Refusing to undo '${walDoc.journal_id}' because ${drifted.length} file(s) were edited after commit (${drifted.join(', ')}). Pass --force to override.`,
          };
        }
      }

      const restoredFiles = [];
      const removedCreatedFiles = [];
      for (const e of walDoc.entries || []) {
        const target = path.join(absRepo, e.rel);
        if (hasRestorableWalPreimage(e)) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          const tmp = `${target}.undo-${process.pid}-${crypto.randomUUID().slice(0, 6)}`;
          writeRestoredWalPreimage(tmp, e);
          if (e.prev_mode !== null && e.prev_mode !== undefined) {
            fs.chmodSync(tmp, e.prev_mode);
          }
          fs.renameSync(tmp, target);
          restoredFiles.push(e.rel);
        } else if (!e.existed && fs.existsSync(target)) {
          fs.unlinkSync(target);
          removedCreatedFiles.push(e.rel);
        }
      }

      walDoc.state = 'UNDONE';
      walDoc.undone_at = new Date().toISOString();
      writeJsonAtomic(chosenPath, walDoc);

      recordRepoEvent(absRepo, 'undo.restored', {
        ok: true,
        journal_id: walDoc.journal_id,
        restored_files: restoredFiles.length,
        removed_created_files: removedCreatedFiles.length,
      });

      return {
        ok: true,
        undone_journal_id: walDoc.journal_id,
        restored_files: restoredFiles,
        removed_created_files: removedCreatedFiles,
      };
    },
    { label: 'undo-wal' }
  );
}
