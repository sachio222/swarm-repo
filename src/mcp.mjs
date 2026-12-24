// Zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 `stdio` server for `swarm-repo`.
// Supports both newline-delimited JSON-RPC 2.0 (MCP 2024-11-05 / 2025-03-26 standard stdio) and Content-Length framing.
import path from 'node:path';
import { RepoEngine, normalizeProjectList, parseDurationMs } from './engine.mjs';

const PROTOCOL_VERSION = '2024-11-05';

export const MCP_TOOLS = [
  {
    name: 'swarm_ticket_slice',
    description:
      'Extracts the 1-hop .d.ts import neighborhood for a multi-file task (~90% smaller than reading every source file on 200+ file repositories) so Wave 1 contract stubs lock in one turn without discovery loops.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository path containing tsconfig.json (defaults to server working directory).' },
        ticket: { type: 'string', description: 'Feature or refactor request text; mention known paths or exported symbol names when available.' },
      },
      required: ['ticket'],
    },
  },
  {
    name: 'swarm_target_slice',
    description:
      'Builds a minimal 1-hop .d.ts and locked-stub slice for one nanobot target (~4 KB instead of 80+ KB on large repositories), cutting per-worker prompt tokens by up to 95% while keeping neighbor types exact.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        targets: { type: 'array', items: { type: 'string' }, description: 'Relative src/... file path(s) assigned to this nanobot.' },
        tx_id: { type: 'string', description: 'Optional RAM transaction ID holding Wave 1 locked stubs.' },
        stub_overlay: { type: 'object', description: 'Optional map of relative path -> locked TypeScript stub source.' },
        include_importers: { type: 'boolean', description: 'Include bounded 1-hop reverse callers when modifying an existing file (default true).' },
      },
      required: ['targets'],
    },
  },
  {
    name: 'swarm_overlay_check',
    description:
      'Typechecks created or modified TypeScript files in RAM (~30-60 ms) against the entire repository, catching broken downstream callers and cross-agent collisions before anything touches disk or creates git merge conflicts.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        overlay: { type: 'object', description: 'Map of relative file path -> complete proposed content (or null tombstone to delete a file).' },
        tx_id: { type: 'string', description: 'Optional shared or per-agent RAM transaction ID to accumulate verified files across parallel nanobots.' },
        expected_version: { type: 'integer', description: 'Optional compare-and-swap (CAS) version guard; fails with SWARM_E_TX_CAS_MISMATCH if tx version moved.' },
      },
      required: ['overlay'],
    },
  },
  {
    name: 'swarm_impact',
    description:
      'Traces reverse imports from touched src/ files to select only affected test suites, shortening intermediate repair feedback loops on large test suites.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        overlay: { type: 'object' },
        tx_id: { type: 'string' },
      },
    },
  },
  {
    name: 'swarm_verify_and_apply',
    description:
      'Runs whole-repository RAM typechecking and parallel Node tests inside a copy-on-write hardlink staging directory, writing one clean working-tree diff only when every test passes.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        overlay: { type: 'object', description: 'Map of relative file path -> content (merged onto tx_id overlay if tx_id is also set).' },
        tx_id: { type: 'string', description: 'Optional RAM transaction ID to verify and promote (cleared automatically after a passing apply).' },
        apply: { type: 'boolean', description: 'Set true to atomically write verified files to the working tree; false runs staging verification only.' },
        selective: { type: 'boolean', description: 'Set true to run only AST-impacted test suites instead of the full repository suite.' },
        projects: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional Vitest project names (e.g. ["node", "browser"]); auto-detected from package.json scripts.test when omitted.',
        },
        timeout_ms: {
          type: 'integer',
          description: 'Optional test suite timeout in milliseconds (defaults to 300000 ms for Vitest/Jest and 180000 ms for node:test).',
        },
        allow_dirty: { type: 'boolean', description: 'Set true to allow overwriting target files that already have uncommitted git edits (default false).' },
        allow_stale: { type: 'boolean', description: 'Set true to allow applying a tx whose base disk files drifted after tx open (default false).' },
        expected_version: { type: 'integer', description: 'Optional CAS version check on tx_id before promotion.' },
      },
    },
  },
  {
    name: 'swarm_tx_clear',
    description:
      'Clears one or all in-memory tx_id overlay sessions when starting a fresh task so stale candidate files cannot leak into the next wave.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        tx_id: { type: 'string', description: 'Specific tx_id to clear; omit to clear all active RAM transactions for the repo.' },
      },
    },
  },
  {
    name: 'swarm_blast_radius',
    description:
      'Runs a 30 ms RAM typecheck on a refactored contract to discover every broken downstream .ts and .tsx caller automatically so Wave 2 can recruit one migration nanobot per caller without manual repo search.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        overlay: { type: 'object', description: 'Map of relative file path -> refactored TypeScript contract/stub.' },
      },
      required: ['overlay'],
    },
  },
  {
    name: 'swarm_tx_compose',
    description:
      'Composes multiple concurrent tx_id RAM overlays on one checkout instantaneously, merging disjoint files in memory and isolating only overlapping shared files for 1-turn arbitration without git worktrees.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        tx_ids: { type: 'array', items: { type: 'string' }, description: 'Transaction IDs to compose; omit to compose all active sessions.' },
      },
    },
  },
  {
    name: 'swarm_doctor',
    description:
      'Runs a <200 ms zero-token preflight check on a repository (Node runtime, tsconfig JSONC/extends/paths/jsx, baseline TypeScript errors, auto-detected Vitest/Jest/node:test runner, and same-filesystem hardlink staging) before starting a wave.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository path to diagnose (defaults to server working directory).' },
        smoke: { type: 'boolean', description: 'Run a 1-file copy-on-write test smoke check in staging (default false).' },
        projects: { type: 'array', items: { type: 'string' }, description: 'Optional Vitest project names override.' },
        timeout_ms: { type: 'integer', description: 'Optional smoke test timeout in milliseconds.' },
      },
    },
  },
  {
    name: 'swarm_undo',
    description:
      'Atomically rolls back the most recent WAL-committed wave (or a specific journal_id) after verifying post-commit file hashes so subsequent hand-edits are protected.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        journal_id: { type: 'string', description: 'Optional specific WAL journal_id from commit_receipt; defaults to latest COMMITTED wave.' },
        force: { type: 'boolean', description: 'Override post-commit drift protection and force rollback (default false).' },
      },
    },
  },
  {
    name: 'swarm_status',
    description:
      'Returns live observability state for the repository: active durable tx_id overlays (with CAS versions), recent WAL commit receipts, and recent JSONL flight-recorder events.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        event_limit: { type: 'integer', description: 'Number of recent flight-recorder events to return (default 25).' },
      },
    },
  },
];

export async function handleMcpRequest(defaultRepoRoot, msg) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'swarm-repo', version: '1.6.8' },
        },
      };
    }
    if (method === 'notifications/initialized' || isNotification) {
      return null;
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    }
    if (method === 'tools/call') {
      const tname = params?.name;
      const args = params?.arguments || {};
      const repoRoot = path.resolve(args.repo || defaultRepoRoot);
      const eng = new RepoEngine(repoRoot);

      let out;
      if (tname === 'swarm_ticket_slice') {
        out = await eng.sliceForTicket(String(args.ticket || ''));
      } else if (tname === 'swarm_target_slice') {
        let stubs = args.stub_overlay || {};
        if (args.tx_id) {
          const tx = await eng.txGet(String(args.tx_id));
          stubs = { ...(tx.overlay || {}), ...stubs };
        }
        out = await eng.sliceForTargets(args.targets || [], stubs, null, {
          includeImporters: args.include_importers !== false,
        });
      } else if (tname === 'swarm_overlay_check') {
        if (args.tx_id) {
          out = await eng.txPut(String(args.tx_id), args.overlay || {}, true, {
            expectedVersion: args.expected_version ?? null,
          });
        } else {
          out = await eng.checkOverlay(args.overlay || {});
        }
      } else if (tname === 'swarm_impact') {
        let ov = args.overlay || {};
        if (args.tx_id) {
          const tx = await eng.txGet(String(args.tx_id));
          ov = { ...(tx.overlay || {}), ...ov };
        }
        out = await eng.affectedTests(ov);
      } else if (tname === 'swarm_verify_and_apply') {
        const txId = args.tx_id ? String(args.tx_id) : null;
        const timeoutMs = parseDurationMs(args.timeout_ms ?? null);
        const projects = normalizeProjectList(args.projects ?? null);
        if (args.apply) {
          out = await eng.applyVerified(args.overlay || {}, {
            txId,
            expectedVersion: args.expected_version ?? null,
            selective: Boolean(args.selective),
            timeoutMs,
            projects,
            allowDirty: Boolean(args.allow_dirty),
            allowStale: Boolean(args.allow_stale),
          });
        } else {
          let ov = args.overlay || {};
          if (txId) {
            const tx = await eng.txGet(txId);
            if (!tx.exists) {
              out = {
                ok: false,
                error_code: 'SWARM_E_TX_NOT_FOUND',
                stage: 'tx_lookup',
                tx_id: txId,
                error: `Transaction '${txId}' does not exist or was cleared.`,
              };
            } else {
              ov = { ...(tx.overlay || {}), ...ov };
              out = await eng.verifyInStaging(ov, {
                selective: Boolean(args.selective),
                timeoutMs,
                projects,
              });
            }
          } else {
            out = await eng.verifyInStaging(ov, {
              selective: Boolean(args.selective),
              timeoutMs,
              projects,
            });
          }
        }
      } else if (tname === 'swarm_tx_clear') {
        out = await eng.txClear(args.tx_id ? String(args.tx_id) : null);
      } else if (tname === 'swarm_blast_radius') {
        out = await eng.discoverBlastRadius(args.overlay || {});
      } else if (tname === 'swarm_tx_compose') {
        out = await eng.txCompose(Array.isArray(args.tx_ids) ? args.tx_ids : null);
      } else if (tname === 'swarm_doctor') {
        out = await eng.doctor({
          smoke: Boolean(args.smoke),
          timeoutMs: parseDurationMs(args.timeout_ms ?? null),
          projects: normalizeProjectList(args.projects ?? null),
        });
      } else if (tname === 'swarm_undo') {
        out = await eng.undo({
          journalId: args.journal_id ? String(args.journal_id) : null,
          force: Boolean(args.force),
        });
      } else if (tname === 'swarm_status') {
        out = await eng.status({ eventLimit: args.event_limit ? Number(args.event_limit) : 25 });
      } else {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${tname}` },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: out && out.ok === false,
          content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: String(err && err.message ? err.message : err) },
    };
  }
}

export function startMcpStdioServer(defaultRepoRoot = process.cwd()) {
  let rawBuf = Buffer.alloc(0);
  let useContentLength = false;

  function sendResponse(resp) {
    if (!resp) return;
    const json = JSON.stringify(resp);
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  let processing = Promise.resolve();
  function enqueueMessage(msg) {
    processing = processing.then(async () => {
      const resp = await handleMcpRequest(defaultRepoRoot, msg);
      sendResponse(resp);
    });
  }

  process.stdin.on('data', (chunk) => {
    rawBuf = Buffer.concat([rawBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    while (rawBuf.length > 0) {
      const headPreview = rawBuf.subarray(0, Math.min(32, rawBuf.length)).toString('utf8');
      if (headPreview.startsWith('Content-Length:')) {
        useContentLength = true;
        const sepIdx = rawBuf.indexOf('\r\n\r\n');
        if (sepIdx < 0) return;
        const headerStr = rawBuf.subarray(0, sepIdx).toString('utf8');
        const m = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          rawBuf = rawBuf.subarray(sepIdx + 4);
          continue;
        }
        const bodyLen = Number(m[1]);
        const totalNeeded = sepIdx + 4 + bodyLen;
        if (rawBuf.length < totalNeeded) return;
        const bodyStr = rawBuf.subarray(sepIdx + 4, totalNeeded).toString('utf8');
        rawBuf = rawBuf.subarray(totalNeeded);
        try {
          enqueueMessage(JSON.parse(bodyStr));
        } catch {}
      } else {
        const nlIdx = rawBuf.indexOf(0x0a);
        if (nlIdx < 0) return;
        const line = rawBuf.subarray(0, nlIdx).toString('utf8').trim();
        rawBuf = rawBuf.subarray(nlIdx + 1);
        if (!line) continue;
        try {
          enqueueMessage(JSON.parse(line));
        } catch {}
      }
    }
  });
}
