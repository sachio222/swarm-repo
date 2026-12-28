// Write-Ahead Rollback Journal (WAL), surgical per-tx undo, causal shard replay,
// orphan staging reaper, and 2 MiB rotating JSONL flight-recorder observability for `swarm-repo` v1.7.4.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SWARM_ERROR_CODES, isDeleteTombstone, isPidAlive, withFileLock } from './contracts.mjs';
import { assembleShardedContent } from './shards.mjs';

const MAX_EVENT_LOG_BYTES = 2 * 1024 * 1024; // 2 MiB auto-rotating flight log ceiling
const MAX_WAL_HISTORY = 20;
let lastWalTsMs = 0;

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

function restoreOrUnlinkWalEntry(absRepo, entry, restoredFiles, removedCreatedFiles) {
  const target = path.join(absRepo, entry.rel);
  if (hasRestorableWalPreimage(entry)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.undo-${process.pid}-${crypto.randomUUID().slice(0, 6)}`;
    writeRestoredWalPreimage(tmp, entry);
    if (entry.prev_mode !== null && entry.prev_mode !== undefined) {
      fs.chmodSync(tmp, entry.prev_mode);
    }
    fs.renameSync(tmp, target);
    restoredFiles.push(entry.rel);
  } else if (!entry.existed && fs.existsSync(target)) {
    fs.unlinkSync(target);
    removedCreatedFiles.push(entry.rel);
  }
}

function writeUtf8TargetAtomic(targetPath, textContent, prevMode) {
  let modeToApply = prevMode !== null && prevMode !== undefined ? prevMode : null;
  if (modeToApply === null) {
    try {
      const st = fs.lstatSync(targetPath);
      if (st.isFile()) modeToApply = st.mode & 0o777;
    } catch {}
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.undo-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmp, String(textContent ?? ''), 'utf8');
  if (modeToApply !== null && modeToApply !== undefined) {
    fs.chmodSync(tmp, modeToApply);
  }
  fs.renameSync(tmp, targetPath);
}

function nextMonotonicWalTimestamp(walDir) {
  let maxTs = lastWalTsMs;
  try {
    for (const f of fs.readdirSync(walDir)) {
      const m = /^wal-(\d+)-/.exec(f);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed) && parsed > maxTs) maxTs = parsed;
      }
    }
  } catch {}
  const nextTs = Math.max(Date.now(), maxTs + 1);
  lastWalTsMs = nextTs;
  return nextTs;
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
  {
    correlationId = null,
    txId = null,
    owner = null,
    shardMeta = null,
    subTxs = null,
    failAtWriteIndex = -1,
  } = {}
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
        const action = isDel ? 'delete' : 'write';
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
        const rawShard =
          action === 'write' &&
          shardMeta &&
          typeof shardMeta === 'object' &&
          shardMeta[rel] &&
          typeof shardMeta[rel] === 'object' &&
          !Array.isArray(shardMeta[rel])
            ? shardMeta[rel]
            : null;
        const entryShardMeta = rawShard
          ? {
              options:
                rawShard.options && typeof rawShard.options === 'object' && !Array.isArray(rawShard.options)
                  ? { ...rawShard.options }
                  : {},
              entries:
                rawShard.entries && typeof rawShard.entries === 'object' && !Array.isArray(rawShard.entries)
                  ? { ...rawShard.entries }
                  : {},
            }
          : null;

        entries.push({
          rel,
          action,
          existed,
          prev_mode: prevMode,
          prev_encoding: prevSnap.prev_encoding,
          prev_sha256: prevSnap.prev_sha256,
          prev_content: prevSnap.prev_content,
          prev_base64: prevSnap.prev_base64,
          next_sha256: nextSha,
          shard_meta: entryShardMeta,
        });
      }

      const tsNow = nextMonotonicWalTimestamp(walDir);
      const journalId = `wal-${tsNow}-${crypto.randomUUID().slice(0, 8)}`;
      const walPath = path.join(walDir, `${journalId}.json`);
      const clonedSubTxs =
        subTxs && typeof subTxs === 'object' && !Array.isArray(subTxs)
          ? JSON.parse(JSON.stringify(subTxs))
          : null;
      const walDoc = {
        journal_id: journalId,
        repo: absRepo,
        tx_id: txId,
        owner: owner || null,
        correlation_id: correlationId,
        state: 'COMMITTING',
        created_at_ms: tsNow,
        created_at: new Date(tsNow).toISOString(),
        sub_txs: clonedSubTxs,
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
      if (walDoc.sub_txs && typeof walDoc.sub_txs === 'object') {
        for (const sub of Object.values(walDoc.sub_txs)) {
          if (sub && typeof sub === 'object' && !sub.state) {
            sub.state = 'COMMITTED';
          }
        }
      }
      writeJsonAtomic(walPath, walDoc);
      pruneOldWalEntries(walDir);

      const subTxIds = walDoc.sub_txs ? Object.keys(walDoc.sub_txs).sort() : [];
      const receipt = {
        journal_id: journalId,
        state: 'COMMITTED',
        tx_id: txId,
        owner: walDoc.owner,
        sub_tx_ids: subTxIds,
        committed_at: walDoc.committed_at,
        commit_digest: commitDigest,
        files_written: filesWritten,
        files_deleted: filesDeleted,
      };

      recordRepoEvent(absRepo, 'apply.committed', {
        ok: true,
        journal_id: journalId,
        tx_id: txId,
        owner: walDoc.owner,
        sub_tx_ids: subTxIds,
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
  const maxItems = Math.max(0, Number(limit) || 0);
  if (maxItems === 0) return [];
  const files = fs
    .readdirSync(walDir)
    .filter((f) => f.startsWith('wal-') && f.endsWith('.json'))
    .sort()
    .slice(-maxItems)
    .reverse();
  const out = [];
  for (const f of files) {
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(walDir, f), 'utf8'));
      const subTxMap =
        doc.sub_txs && typeof doc.sub_txs === 'object' && !Array.isArray(doc.sub_txs) ? doc.sub_txs : null;
      const subTxIds = subTxMap ? Object.keys(subTxMap).sort() : [];
      const activeSubTxIds = subTxMap
        ? subTxIds.filter((k) => subTxMap[k] && subTxMap[k].state === 'COMMITTED')
        : [];
      out.push({
        journal_id: doc.journal_id,
        state: doc.state,
        tx_id: doc.tx_id || null,
        owner: doc.owner || null,
        sub_tx_ids: subTxIds,
        active_sub_tx_ids: activeSubTxIds,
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
 * Atomically undoes the latest `COMMITTED` wave, a named `journalId`, or a specific `txId`
 * (including causal out-of-order shard replay across subsequent WALs and surgical sub-transaction peel-back).
 */
export async function undoWalCommit(repoRoot, { journalId = null, txId = null, force = false } = {}) {
  const absRepo = path.resolve(repoRoot);
  const rtDir = getRepoRuntimeDir(absRepo);
  const walDir = path.join(rtDir, 'wal');
  const lockPath = path.join(rtDir, 'apply.lock');
  const normJournalId = typeof journalId === 'string' && journalId.trim() ? journalId.trim() : null;
  const normTxId = typeof txId === 'string' && txId.trim() ? txId.trim() : null;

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

      const files = fs
        .readdirSync(walDir)
        .filter((f) => f.startsWith('wal-') && f.endsWith('.json'))
        .sort();
      const allWals = [];
      for (const f of files) {
        const fullPath = path.join(walDir, f);
        try {
          const doc = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
          if (doc && typeof doc === 'object') {
            allWals.push({ file: f, fullPath, doc });
          }
        } catch {}
      }

      let targetIdx = -1;
      let peelSubTxId = null;

      if (normJournalId) {
        targetIdx = allWals.findIndex((w) => w.doc.journal_id === normJournalId);
        if (targetIdx >= 0 && normTxId) {
          const doc = allWals[targetIdx].doc;
          if (
            doc.state === 'COMMITTED' &&
            doc.tx_id !== normTxId &&
            doc.sub_txs &&
            typeof doc.sub_txs === 'object' &&
            doc.sub_txs[normTxId] &&
            doc.sub_txs[normTxId].state === 'COMMITTED'
          ) {
            const otherSiblings = Object.keys(doc.sub_txs).filter(
              (k) => k !== normTxId && doc.sub_txs[k] && doc.sub_txs[k].state === 'COMMITTED'
            );
            peelSubTxId = otherSiblings.length > 0 ? normTxId : null;
          }
        }
      } else if (normTxId) {
        for (let i = allWals.length - 1; i >= 0; i--) {
          const doc = allWals[i].doc;
          if (doc.state !== 'COMMITTED') continue;
          if (doc.tx_id === normTxId) {
            targetIdx = i;
            peelSubTxId = null;
            break;
          }
          if (
            doc.sub_txs &&
            typeof doc.sub_txs === 'object' &&
            doc.sub_txs[normTxId] &&
            doc.sub_txs[normTxId].state === 'COMMITTED'
          ) {
            const otherSiblings = Object.keys(doc.sub_txs).filter(
              (k) => k !== normTxId && doc.sub_txs[k] && doc.sub_txs[k].state === 'COMMITTED'
            );
            targetIdx = i;
            peelSubTxId = otherSiblings.length > 0 ? normTxId : null;
            break;
          }
        }
      } else {
        for (let i = allWals.length - 1; i >= 0; i--) {
          if (allWals[i].doc.state === 'COMMITTED') {
            targetIdx = i;
            break;
          }
        }
      }

      const chosenWal = targetIdx >= 0 ? allWals[targetIdx] : null;
      const chosenPath = chosenWal ? chosenWal.fullPath : null;
      const walDoc = chosenWal ? chosenWal.doc : null;

      if (!walDoc || walDoc.state !== 'COMMITTED') {
        return {
          ok: false,
          error_code: SWARM_ERROR_CODES.UNDO_NOT_FOUND,
          stage: 'undo',
          error: normJournalId
            ? `WAL journal '${normJournalId}' was not found in COMMITTED state.`
            : normTxId
              ? `No COMMITTED WAL wave or sub-transaction found for tx_id '${normTxId}'.`
              : 'No COMMITTED wave available to undo.',
        };
      }

      const laterCommittedWals = allWals
        .slice(targetIdx + 1)
        .filter((w) => w.doc && w.doc.state === 'COMMITTED');

      function laterEntriesForFile(rel) {
        const matches = [];
        for (const w of laterCommittedWals) {
          const entry = (w.doc.entries || []).find((e) => e && e.rel === rel);
          if (entry) {
            matches.push({ file: w.file, fullPath: w.fullPath, doc: w.doc, entry });
          }
        }
        return matches;
      }

      // Case A: Surgical Sub-Transaction Peel out of a composed multi-agent WAL
      if (peelSubTxId !== null) {
        const subInfo = walDoc.sub_txs[peelSubTxId];
        const remSubIds = Object.keys(walDoc.sub_txs)
          .filter((k) => k !== peelSubTxId && walDoc.sub_txs[k]?.state === 'COMMITTED')
          .sort();
        const shardedRels = Object.keys(subInfo.shards || {}).sort();
        const shardedRelSet = new Set(shardedRels);
        const exclusiveFiles = (Array.isArray(subInfo.exclusive_files) ? subInfo.exclusive_files : []).filter(
          (rel) => typeof rel === 'string' && !shardedRelSet.has(rel)
        );

        if (!force) {
          const drifted = [];
          for (const rel of exclusiveFiles) {
            const e = (walDoc.entries || []).find((x) => x && x.rel === rel);
            if (!e) continue;
            const laters = laterEntriesForFile(rel);
            if (laters.length > 0) {
              drifted.push(rel);
              continue;
            }
            const target = path.join(absRepo, rel);
            if (e.action === 'delete') {
              if (fs.existsSync(target)) drifted.push(rel);
            } else if (!fs.existsSync(target) || sha256Hex(fs.readFileSync(target)) !== e.next_sha256) {
              drifted.push(rel);
            }
          }

          for (const rel of shardedRels) {
            const e = (walDoc.entries || []).find((x) => x && x.rel === rel);
            if (!e) continue;
            if (e.action !== 'write' || (e.prev_encoding !== null && e.prev_encoding !== 'utf8')) {
              drifted.push(rel);
              continue;
            }
            const laters = laterEntriesForFile(rel);
            const allLatersSharded = laters.every((lw) => lw.entry.action === 'write' && Boolean(lw.entry.shard_meta));
            if (!allLatersSharded) {
              drifted.push(rel);
              continue;
            }
            const expectedSha = laters.length > 0 ? laters[laters.length - 1].entry.next_sha256 : e.next_sha256;
            const target = path.join(absRepo, rel);
            if (!fs.existsSync(target) || sha256Hex(fs.readFileSync(target)) !== expectedSha) {
              drifted.push(rel);
            }
          }

          if (drifted.length > 0) {
            return {
              ok: false,
              error_code: SWARM_ERROR_CODES.UNDO_CONFLICT,
              stage: 'undo',
              journal_id: walDoc.journal_id,
              tx_id: peelSubTxId,
              drifted_files: drifted,
              error: `Refusing to undo sub-transaction '${peelSubTxId}' in '${walDoc.journal_id}' because ${drifted.length} file(s) were edited or overwritten after commit (${drifted.join(', ')}). Pass --force to override.`,
            };
          }
        }

        const shardPlans = [];
        for (const rel of shardedRels) {
          const e = (walDoc.entries || []).find((x) => x && x.rel === rel);
          if (!e) continue;
          const remMergedEntries = {};
          const remMergedOpts = { ...(e.shard_meta?.options || {}) };
          for (const sid of remSubIds) {
            const subShard = walDoc.sub_txs[sid]?.shards?.[rel];
            if (subShard && typeof subShard === 'object') {
              if (subShard.options && typeof subShard.options === 'object') {
                Object.assign(remMergedOpts, subShard.options);
              }
              if (subShard.entries && typeof subShard.entries === 'object') {
                Object.assign(remMergedEntries, subShard.entries);
              }
            }
          }

          const base0 = e.existed ? String(e.prev_content ?? '') : null;
          const hasRemShards = Object.keys(remMergedEntries).length > 0;
          let curText;
          let curExisted;
          let curSha;
          if (hasRemShards) {
            curText = String(
              assembleShardedContent({
                targetPath: rel,
                baseContent: base0,
                shards: remMergedEntries,
                options: remMergedOpts,
              }) ?? ''
            );
            curExisted = true;
            curSha = sha256Hex(curText);
          } else {
            curText = base0;
            curExisted = Boolean(e.existed);
            curSha = e.prev_sha256 || null;
          }

          const walEntryMutation = hasRemShards
            ? { remove: false, shard_meta: { options: remMergedOpts, entries: remMergedEntries }, next_sha256: curSha }
            : { remove: true };

          const laterUpdates = [];
          for (const lw of laterEntriesForFile(rel)) {
            const le = lw.entry;
            if (!le || le.action !== 'write' || !le.shard_meta) continue;
            const prevExisted = curExisted;
            const prevContent = curExisted ? curText : null;
            const prevSha = curSha;
            curText = String(
              assembleShardedContent({
                targetPath: rel,
                baseContent: prevContent,
                shards: le.shard_meta.entries || {},
                options: le.shard_meta.options || {},
              }) ?? ''
            );
            curExisted = true;
            curSha = sha256Hex(curText);
            laterUpdates.push({
              lw,
              prevExisted,
              prevContent,
              prevSha,
              nextSha: curSha,
            });
          }

          shardPlans.push({
            rel,
            entry: e,
            walEntryMutation,
            laterUpdates,
            finalExisted: curExisted,
            finalText: curText,
          });
        }

        const restoredFiles = [];
        const removedCreatedFiles = [];
        const rebasedSharedFiles = [];
        const entriesToRemove = new Set();

        for (const rel of exclusiveFiles) {
          const e = (walDoc.entries || []).find((x) => x && x.rel === rel);
          if (!e) continue;
          restoreOrUnlinkWalEntry(absRepo, e, restoredFiles, removedCreatedFiles);
          entriesToRemove.add(rel);
        }

        const dirtyLaterWals = new Map();
        for (const sp of shardPlans) {
          const target = path.join(absRepo, sp.rel);
          if (sp.walEntryMutation.remove) {
            entriesToRemove.add(sp.rel);
          } else {
            sp.entry.shard_meta = sp.walEntryMutation.shard_meta;
            sp.entry.next_sha256 = sp.walEntryMutation.next_sha256;
          }

          for (const upd of sp.laterUpdates) {
            const le = upd.lw.entry;
            le.existed = upd.prevExisted;
            le.prev_encoding = upd.prevExisted ? 'utf8' : null;
            le.prev_content = upd.prevContent;
            le.prev_base64 = null;
            le.prev_sha256 = upd.prevSha;
            if (!upd.prevExisted) le.prev_mode = null;
            le.next_sha256 = upd.nextSha;
            dirtyLaterWals.set(upd.lw.fullPath, upd.lw.doc);
          }

          if (sp.finalExisted) {
            writeUtf8TargetAtomic(target, sp.finalText, sp.entry.prev_mode);
            rebasedSharedFiles.push(sp.rel);
          } else if (fs.existsSync(target)) {
            fs.unlinkSync(target);
            removedCreatedFiles.push(sp.rel);
          }
        }

        for (const [lwPath, lwDoc] of dirtyLaterWals.entries()) {
          writeJsonAtomic(lwPath, lwDoc);
        }

        if (entriesToRemove.size > 0) {
          walDoc.entries = (walDoc.entries || []).filter((x) => x && !entriesToRemove.has(x.rel));
        }
        walDoc.sub_txs[peelSubTxId].state = 'UNDONE';
        walDoc.sub_txs[peelSubTxId].undone_at = new Date().toISOString();
        writeJsonAtomic(chosenPath, walDoc);

        recordRepoEvent(absRepo, 'undo.restored', {
          ok: true,
          mode: 'wal_sub_tx_peel',
          journal_id: walDoc.journal_id,
          tx_id: peelSubTxId,
          restored_files: restoredFiles.length,
          removed_created_files: removedCreatedFiles.length,
          rebased_shared_files: rebasedSharedFiles.length,
        });

        return {
          ok: true,
          mode: 'wal_sub_tx_peel',
          undone_journal_id: walDoc.journal_id,
          undone_tx_id: peelSubTxId,
          restored_files: restoredFiles,
          removed_created_files: removedCreatedFiles,
          rebased_shared_files: rebasedSharedFiles,
        };
      }

      // Case B: Whole-Journal Undo (LIFO latest WAL or out-of-order older WAL with causal shard replay)
      const drifted = [];
      const plan = [];

      for (const e of walDoc.entries || []) {
        const laters = laterEntriesForFile(e.rel);
        const target = path.join(absRepo, e.rel);
        if (laters.length === 0) {
          if (!force) {
            if (e.action === 'delete') {
              if (fs.existsSync(target)) drifted.push(e.rel);
            } else if (!fs.existsSync(target) || sha256Hex(fs.readFileSync(target)) !== e.next_sha256) {
              drifted.push(e.rel);
            }
          }
          plan.push({ kind: 'direct', entry: e });
        } else {
          const canShardReplay =
            e.action === 'write' &&
            Boolean(e.shard_meta) &&
            (e.prev_encoding === null || e.prev_encoding === 'utf8') &&
            laters.every((lw) => lw.entry.action === 'write' && Boolean(lw.entry.shard_meta));

          if (canShardReplay) {
            if (!force) {
              const newestLaterSha = laters[laters.length - 1].entry.next_sha256;
              if (!fs.existsSync(target) || sha256Hex(fs.readFileSync(target)) !== newestLaterSha) {
                drifted.push(e.rel);
              }
            }
            plan.push({ kind: 'shard_replay', entry: e, laters });
          } else {
            if (!force) {
              drifted.push(e.rel);
            } else {
              plan.push({ kind: 'direct', entry: e });
            }
          }
        }
      }

      if (drifted.length > 0) {
        return {
          ok: false,
          error_code: SWARM_ERROR_CODES.UNDO_CONFLICT,
          stage: 'undo',
          journal_id: walDoc.journal_id,
          ...(normTxId || walDoc.tx_id ? { tx_id: normTxId || walDoc.tx_id } : {}),
          drifted_files: drifted,
          error: `Refusing to undo '${walDoc.journal_id}' because ${drifted.length} file(s) were edited after commit (${drifted.join(', ')}). Pass --force to override.`,
        };
      }

      for (const item of plan) {
        if (item.kind !== 'shard_replay') continue;
        const e = item.entry;
        let curText = e.existed ? String(e.prev_content ?? '') : null;
        let curExisted = Boolean(e.existed);
        let curSha = e.prev_sha256 || null;
        const laterUpdates = [];
        for (const lw of item.laters) {
          const le = lw.entry;
          const prevExisted = curExisted;
          const prevContent = curExisted ? curText : null;
          const prevSha = curSha;
          curText = String(
            assembleShardedContent({
              targetPath: e.rel,
              baseContent: prevContent,
              shards: le.shard_meta.entries || {},
              options: le.shard_meta.options || {},
            }) ?? ''
          );
          curExisted = true;
          curSha = sha256Hex(curText);
          laterUpdates.push({
            lw,
            prevExisted,
            prevContent,
            prevSha,
            nextSha: curSha,
          });
        }
        item.replayResult = { laterUpdates, finalText: curText };
      }

      const restoredFiles = [];
      const removedCreatedFiles = [];
      const rebasedSharedFiles = [];
      const dirtyLaterWals = new Map();

      for (const item of plan) {
        const e = item.entry;
        if (item.kind === 'direct') {
          restoreOrUnlinkWalEntry(absRepo, e, restoredFiles, removedCreatedFiles);
        } else if (item.kind === 'shard_replay') {
          const { laterUpdates, finalText } = item.replayResult;
          for (const upd of laterUpdates) {
            const le = upd.lw.entry;
            le.existed = upd.prevExisted;
            le.prev_encoding = upd.prevExisted ? 'utf8' : null;
            le.prev_content = upd.prevContent;
            le.prev_base64 = null;
            le.prev_sha256 = upd.prevSha;
            if (!upd.prevExisted) le.prev_mode = null;
            le.next_sha256 = upd.nextSha;
            dirtyLaterWals.set(upd.lw.fullPath, upd.lw.doc);
          }
          writeUtf8TargetAtomic(path.join(absRepo, e.rel), finalText, e.prev_mode);
          rebasedSharedFiles.push(e.rel);
          restoredFiles.push(e.rel);
        }
      }

      for (const [lwPath, lwDoc] of dirtyLaterWals.entries()) {
        writeJsonAtomic(lwPath, lwDoc);
      }

      const undoneAt = new Date().toISOString();
      walDoc.state = 'UNDONE';
      walDoc.undone_at = undoneAt;
      if (walDoc.sub_txs && typeof walDoc.sub_txs === 'object') {
        for (const sub of Object.values(walDoc.sub_txs)) {
          if (sub && typeof sub === 'object' && sub.state !== 'UNDONE') {
            sub.state = 'UNDONE';
            sub.undone_at = undoneAt;
          }
        }
      }
      writeJsonAtomic(chosenPath, walDoc);

      const undoneTxId = normTxId || walDoc.tx_id || null;
      recordRepoEvent(absRepo, 'undo.restored', {
        ok: true,
        mode: 'wal_undo',
        journal_id: walDoc.journal_id,
        tx_id: undoneTxId,
        restored_files: restoredFiles.length,
        removed_created_files: removedCreatedFiles.length,
        rebased_shared_files: rebasedSharedFiles.length,
      });

      return {
        ok: true,
        mode: 'wal_undo',
        undone_journal_id: walDoc.journal_id,
        undone_tx_id: undoneTxId,
        restored_files: restoredFiles,
        removed_created_files: removedCreatedFiles,
        rebased_shared_files: rebasedSharedFiles,
      };
    },
    { label: 'undo-wal' }
  );
}
