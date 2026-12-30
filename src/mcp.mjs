// Zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 `stdio` server for `swarm-repo` v1.7.4.
// Supports both newline-delimited JSON-RPC 2.0 (MCP 2024-11-05 / 2025-03-26 standard stdio) and Content-Length framing.
import crypto from 'node:crypto';
import path from 'node:path';
import { RepoEngine, normalizeProjectList, parseDurationMs } from './engine.mjs';

const PROTOCOL_VERSION = '2024-11-05';

function sanitizeClientSlug(raw) {
  return (
    String(raw || 'mcp')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'mcp'
  );
}

export function createMcpSessionContext({ clientName = null, pid = process.pid, suffix = null } = {}) {
  const safePid = Number.isInteger(pid) && pid > 0 ? pid : process.pid;
  const idSuffix = suffix ? String(suffix) : crypto.randomBytes(2).toString('hex');
  const initialSlug = sanitizeClientSlug(clientName || 'mcp');
  return {
    pid: safePid,
    suffix: idSuffix,
    explicitClientName: Boolean(clientName),
    clientName: initialSlug,
    sessionOwnerId: `${initialSlug}-${safePid}-${idSuffix}`,
    defaultTxId: `${initialSlug}-${idSuffix}`,
    setClientInfo(info) {
      if (!this.explicitClientName && info && typeof info.name === 'string' && info.name.trim()) {
        const slug = sanitizeClientSlug(info.name);
        this.clientName = slug;
        this.sessionOwnerId = `${slug}-${this.pid}-${this.suffix}`;
        this.defaultTxId = `${slug}-${this.suffix}`;
      }
    },
  };
}

const FALLBACK_SESSION_CTX = createMcpSessionContext();

function resolveTxId(rawTxId, sessionCtx, { defaultToAuto = false } = {}) {
  if (rawTxId === 'auto' || (typeof rawTxId === 'string' && rawTxId.trim() === 'auto')) {
    return sessionCtx.defaultTxId;
  }
  if (typeof rawTxId === 'string' && rawTxId.trim().length > 0) {
    return rawTxId.trim();
  }
  if (defaultToAuto) {
    return sessionCtx.defaultTxId;
  }
  return null;
}

export const MCP_TOOLS = [
  {
    name: 'swarm_ticket_slice',
    description:
      'Extracts the 1-hop .d.ts or Python .pyi import neighborhood for a multi-file task (~90% smaller than reading every source file on 200+ file repositories) so Wave 1 contract stubs lock in one turn without discovery loops.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: {
          type: 'string',
          description: 'Repository path (TypeScript, JavaScript/ESM, Vite, Next.js, or Python 3; defaults to server working directory).',
        },
        ticket: {
          type: 'string',
          description: 'Feature or refactor request text; mention known paths or exported symbol names when available.',
        },
        adapter: {
          type: 'string',
          description: "Optional language adapter override ('python' or 'ts-js-vite') for mixed full-stack workspace roots.",
        },
      },
      required: ['ticket'],
    },
  },
  {
    name: 'swarm_claim',
    description:
      'Registers an Air-Traffic Control flight plan in shared memory (<5 ms, 0 disk writes) for the files or sub-file shard keys this agent window plans to edit, blocking overlapping claims from concurrent IDE or CLI agent windows before tokens are spent generating colliding code.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        tx_id: {
          type: 'string',
          description:
            "Transaction ID for this window's wave (defaults to 'auto', binding to this MCP connection's unique session cart).",
        },
        intent: {
          type: 'string',
          description:
            'Short plain-English summary of what this window is building so sibling agents understand the active flight plan.',
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relative file paths this window plans to create, modify, or delete as whole files.',
        },
        shards: {
          type: 'object',
          description:
            "Optional map of shared relative file path -> array of shard keys (e.g. {'src/shared/area-urls.mjs': ['GA', 'SC']}) for concurrent sub-file sharding.",
        },
        owner: {
          type: 'string',
          description: 'Optional explicit owner callsign (defaults to this MCP process unique sessionOwnerId).',
        },
        allow_shared_tx: {
          type: 'boolean',
          description: 'Set true only when multiple subagents intentionally share one parent tx_id (default false).',
        },
      },
    },
  },
  {
    name: 'swarm_target_slice',
    description:
      'Builds a minimal 1-hop .d.ts/.pyi and locked-stub slice for one nanobot target (~4 KB instead of 80+ KB on large repositories), cutting per-worker prompt tokens by up to 95% while keeping neighbor signatures exact.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        targets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Relative source or test file path(s) assigned to this nanobot.',
        },
        tx_id: {
          type: 'string',
          description: "Optional RAM transaction ID holding Wave 1 locked stubs (pass 'auto' for this MCP window's session cart).",
        },
        stub_overlay: { type: 'object', description: 'Optional map of relative path -> locked contract stub source.' },
        include_importers: {
          type: 'boolean',
          description: 'Include bounded 1-hop reverse callers when modifying an existing file (default true).',
        },
        adapter: {
          type: 'string',
          description: "Optional language adapter override ('python' or 'ts-js-vite') for mixed full-stack workspace roots.",
        },
      },
      required: ['targets'],
    },
  },
  {
    name: 'swarm_overlay_check',
    description:
      'Checks created or modified TypeScript, JavaScript/ESM, or Python files in RAM (~20-60 ms) against the entire repository, catching broken downstream callers and cross-agent collisions before anything touches disk or creates git merge conflicts.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        overlay: {
          type: 'object',
          description: 'Map of relative file path -> complete proposed content (or null tombstone to delete a file).',
        },
        tx_id: {
          type: 'string',
          description:
            "Optional shared or per-agent RAM transaction ID to accumulate verified files across parallel nanobots (pass 'auto' to bind to this MCP window's unique session cart).",
        },
        expected_version: {
          type: 'integer',
          description: 'Optional compare-and-swap (CAS) version guard; fails with SWARM_E_TX_CAS_MISMATCH if tx version moved.',
        },
        intent: {
          type: 'string',
          description: 'Optional short summary of what this window is building so concurrent agent windows see active work.',
        },
        owner: {
          type: 'string',
          description: 'Optional explicit owner callsign (defaults to this MCP connection sessionOwnerId).',
        },
        allow_shared_tx: {
          type: 'boolean',
          description: 'Set true only when multiple subagents intentionally share one parent tx_id (default false).',
        },
        adapter: {
          type: 'string',
          description: "Optional language adapter override ('python' or 'ts-js-vite') for mixed full-stack workspace roots.",
        },
      },
      required: ['overlay'],
    },
  },
  {
    name: 'swarm_tx_shard',
    description:
      'Accumulates lock-free keyed sub-file shards from N parallel coding or research workers into a single shared target file (.ts, .mjs, .js, .json, or .py) in RAM without whole-file collisions, deterministically assembling the module and typechecking downstream callers.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        tx_id: {
          type: 'string',
          description:
            "Shared or per-window RAM transaction ID accumulating keyed shards across parallel workers (defaults to 'auto', binding to this MCP window's unique session cart).",
        },
        target: {
          type: 'string',
          description: "Relative target file path (e.g. 'src/shared/area-urls.mjs').",
        },
        shard_key: {
          type: 'string',
          description: "Deterministic key for this worker's shard entry (e.g. 'GA').",
        },
        value: {
          description: 'JSON value, string, expression, or null tombstone to store at shard_key.',
        },
        mode: {
          type: 'string',
          enum: ['object', 'json', 'python-dict', 'barrel'],
          description: "Optional assembly mode ('object' | 'json' | 'python-dict' | 'barrel'); auto-inferred from target path when omitted.",
        },
        export_name: {
          type: 'string',
          description: "Optional exported constant or dictionary identifier (e.g. 'AREA_URLS').",
        },
        raw_expr: {
          type: 'boolean',
          description: 'Treat a string value as a raw code expression rather than a JSON string literal (default false).',
        },
        as_const: {
          type: 'boolean',
          description: 'Append TypeScript `as const` to assembled object exports (default false).',
        },
        check: {
          type: 'boolean',
          description: 'Run immediate RAM overlay check after inserting this shard (default true; pass false during high-fanout bursts).',
        },
        expected_version: {
          type: 'integer',
          description: 'Optional CAS version guard on tx_id.',
        },
        intent: {
          type: 'string',
          description: 'Optional short summary of what this shard wave is building.',
        },
        owner: {
          type: 'string',
          description: 'Optional explicit owner callsign (defaults to this MCP connection sessionOwnerId).',
        },
        allow_shared_tx: {
          type: 'boolean',
          description: 'Set true when parallel subagent windows intentionally share one tx_id across connections (default false).',
        },
        adapter: {
          type: 'string',
          description: "Optional language adapter override ('python' or 'ts-js-vite') for mixed full-stack workspace roots.",
        },
      },
      required: ['target', 'shard_key', 'value'],
    },
  },
  {
    name: 'swarm_impact',
    description:
      'Traces reverse imports from touched source files to select only affected test suites, shortening intermediate repair feedback loops on large test suites.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        overlay: { type: 'object' },
        tx_id: {
          type: 'string',
          description: "Optional RAM transaction ID (pass 'auto' for this MCP window's session cart).",
        },
      },
    },
  },
  {
    name: 'swarm_verify_and_apply',
    description:
      'Runs whole-repository RAM checking, optional HTTP URL liveness verification, and parallel tests (Vitest, Jest, node:test, pytest, or unittest) inside a copy-on-write hardlink staging directory, writing one clean working-tree diff only when every check passes.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        overlay: {
          type: 'object',
          description: 'Map of relative file path -> content (merged onto tx_id overlay if tx_id is also set).',
        },
        tx_id: {
          type: 'string',
          description:
            "Optional RAM transaction ID to verify and promote (pass 'auto' for this MCP window's session cart; if overlay is also provided and tx_id has not been opened yet, swarm_verify_and_apply stages overlay into tx_id automatically instead of requiring swarm_claim first; cleared automatically after a passing apply).",
        },
        compose_tx_ids: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional list of concurrent tx_ids to compose and promote atomically while recording per-tx rollback provenance in the WAL.',
        },
        apply: {
          type: 'boolean',
          description: 'Set true to atomically write verified files to the working tree; false runs staging verification only.',
        },
        selective: {
          type: 'boolean',
          description: 'Set true to run only AST-impacted test suites instead of the full repository suite.',
        },
        verify_urls: {
          type: 'boolean',
          description:
            'Opt-in HTTP HEAD/GET dead-link check across URLs in the overlay before disk promotion (default false; 0 network calls unless true).',
        },
        stage_build: {
          type: 'boolean',
          description:
            'Run package.json scripts.build inside the isolated staging tree before tests (auto-enabled when selected tests inspect dist/, build/, or out/ and non-test files changed; pass false to skip).',
        },
        include_dist: {
          type: 'boolean',
          description:
            'Copy existing dist/, build/, or out/ artifacts into staging with isolated non-hardlinked inodes (auto-detected when tests reference dist/, build/, or out/).',
        },
        projects: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional Vitest project names (e.g. ["node", "browser"]); auto-detected from package.json scripts.test when omitted.',
        },
        timeout_ms: {
          type: 'integer',
          description: 'Optional test suite timeout in milliseconds (defaults to 300000 ms for Vitest/Jest and 180000 ms for node:test/Python).',
        },
        allow_dirty: {
          type: 'boolean',
          description: 'Set true to allow overwriting target files that already have uncommitted git edits (default false).',
        },
        allow_stale: {
          type: 'boolean',
          description: 'Set true to allow applying a tx whose base disk files drifted after tx open (default false).',
        },
        expected_version: {
          type: 'integer',
          description: 'Optional CAS version check on tx_id before promotion.',
        },
        owner: {
          type: 'string',
          description: 'Optional explicit owner callsign verifying ownership of tx_id before promotion (defaults to sessionOwnerId).',
        },
        allow_shared_tx: {
          type: 'boolean',
          description: 'Set true when promoting a shared parent tx_id populated across multiple subagent connections (default false).',
        },
        adapter: {
          type: 'string',
          description: "Optional language adapter override ('python' or 'ts-js-vite') for mixed full-stack workspace roots.",
        },
      },
    },
  },
  {
    name: 'swarm_tx_clear',
    description:
      "Clears one transaction or this agent window's in-memory tx_id sessions and expired leases when starting a fresh task, keeping sibling agent windows' active transactions intact unless all is true.",
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        tx_id: {
          type: 'string',
          description:
            "Specific tx_id to clear (or 'auto' for this window's session cart); omit to clear this window's transactions and expired leases.",
        },
        all: {
          type: 'boolean',
          description:
            "Set true to force-clear transactions across all active agent windows (default false clears only this window's transactions and expired leases).",
        },
        owner: {
          type: 'string',
          description: 'Optional explicit owner callsign whose transactions should be cleared (defaults to sessionOwnerId).',
        },
      },
    },
  },
  {
    name: 'swarm_blast_radius',
    description:
      'Runs a fast RAM check on a refactored contract to discover every broken downstream caller automatically so Wave 2 can recruit one migration nanobot per caller without manual repo search.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        overlay: { type: 'object', description: 'Map of relative file path -> refactored contract/stub.' },
        adapter: {
          type: 'string',
          description: "Optional language adapter override ('python' or 'ts-js-vite') for mixed full-stack workspace roots.",
        },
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
        tx_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Transaction IDs to compose; omit to compose all active sessions.',
        },
      },
    },
  },
  {
    name: 'swarm_doctor',
    description:
      'Runs a <200 ms zero-token preflight check on a repository (Node/Python runtime, tsconfig or zero-config ESM/Vite/Python module graph, baseline errors, auto-detected Vitest/Jest/node:test/pytest/unittest runner, and same-filesystem hardlink staging) before starting a wave.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository path to diagnose (defaults to server working directory).' },
        smoke: { type: 'boolean', description: 'Run a 1-file copy-on-write test smoke check in staging (default false).' },
        stage_build: {
          type: 'boolean',
          description:
            'Optional override to run (true) or skip (false) package.json scripts.build during smoke staging; defaults to auto-detection.',
        },
        include_dist: {
          type: 'boolean',
          description:
            'Optional override to copy existing dist/, build/, or out/ artifacts into smoke staging; defaults to auto-detection.',
        },
        projects: { type: 'array', items: { type: 'string' }, description: 'Optional Vitest project names override.' },
        timeout_ms: { type: 'integer', description: 'Optional smoke test timeout in milliseconds.' },
        adapter: {
          type: 'string',
          description: "Optional language adapter override ('python' or 'ts-js-vite') for mixed full-stack workspace roots.",
        },
      },
    },
  },
  {
    name: 'swarm_tx_rollback',
    description:
      "Roll an active in-memory transaction (tx_id) back by N steps, restore an earlier checkpoint version (up to 16 versions), or surgically evict specific files or shard keys from the RAM cart without wiping other workers' staged edits or creating disk-deletion tombstones.",
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        tx_id: {
          type: 'string',
          default: 'auto',
          description:
            "Active RAM transaction ID to roll back (defaults to 'auto', binding to this MCP window's unique session cart).",
        },
        to_version: {
          type: 'integer',
          description: 'Optional earlier checkpoint version to restore from the 16-version ring buffer.',
        },
        steps: {
          type: 'integer',
          default: 1,
          description: 'Number of mutations to step backward when to_version, drop_files, and drop_shards are omitted (default 1).',
        },
        drop_files: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional relative file paths to evict from this RAM transaction without creating disk-deletion tombstones.',
        },
        drop_shards: {
          type: 'object',
          additionalProperties: {
            type: 'array',
            items: { type: 'string' },
          },
          description:
            "Optional map of relative file path -> array of shard keys to evict from the RAM cart while keeping other workers' shard keys intact.",
        },
        expected_version: {
          type: 'integer',
          description: 'Optional compare-and-swap (CAS) version guard on tx_id before rollback.',
        },
        check: {
          type: 'boolean',
          default: true,
          description: 'Run immediate RAM overlay check after rolling back (default true).',
        },
        owner: {
          type: 'string',
          description: 'Optional explicit owner callsign (defaults to this MCP connection sessionOwnerId).',
        },
        allow_shared_tx: {
          type: 'boolean',
          description: 'Set true when rolling back a shared parent tx_id across coordinated subagents (default false).',
        },
      },
    },
  },
  {
    name: 'swarm_undo',
    description:
      "Roll back a committed promotion on disk (by latest wave, journal_id, or tx_id, surgically preserving other agents' auto-rebased shards and composed sibling transactions) or roll back an unpromoted active RAM transaction when tx_id has not been promoted yet.",
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        journal_id: {
          type: 'string',
          description: 'Optional specific WAL journal_id from commit_receipt; omit to target tx_id or the latest COMMITTED wave.',
        },
        tx_id: {
          type: 'string',
          description:
            "Optional transaction ID to roll back on disk (including one sub-tx of a composed promotion) or in RAM if unpromoted ('auto' resolves to this window's session cart).",
        },
        to_version: {
          type: 'integer',
          description: 'Optional checkpoint version to restore on an unpromoted RAM tx_id.',
        },
        steps: {
          type: 'integer',
          default: 1,
          description: 'Number of steps to roll back on an unpromoted RAM tx_id (default 1).',
        },
        drop_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative file paths to evict from an unpromoted RAM tx_id.',
        },
        drop_shards: {
          type: 'object',
          additionalProperties: {
            type: 'array',
            items: { type: 'string' },
          },
          description: 'Optional map of relative file path -> array of shard keys to evict from an unpromoted RAM tx_id.',
        },
        force: {
          type: 'boolean',
          description: 'Override post-commit drift protection and force disk rollback (default false).',
        },
        owner: {
          type: 'string',
          description: 'Optional explicit owner callsign (defaults to this MCP connection sessionOwnerId).',
        },
        allow_shared_tx: {
          type: 'boolean',
          description: 'Set true when rolling back a shared parent RAM tx_id across coordinated subagents (default false).',
        },
      },
    },
  },
  {
    name: 'swarm_status',
    description:
      'Returns live observability state for the repository: active durable tx_id overlays and flight-plan claims (with CAS versions and owners), recent WAL commit receipts, recent JSONL flight-recorder events, and this MCP window session identity.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        event_limit: { type: 'integer', description: 'Number of recent flight-recorder events to return (default 25).' },
      },
    },
  },
];

export async function handleMcpRequest(
  defaultRepoRoot,
  msg,
  sessionCtx = FALLBACK_SESSION_CTX,
  { defaultAdapter = null } = {}
) {
  if (!msg || typeof msg !== 'object') return null;
  const ctx = sessionCtx || FALLBACK_SESSION_CTX;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      ctx.setClientInfo(params?.clientInfo);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'swarm-repo', version: '1.7.5' },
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
      const getEngine = (toolArgs) => {
        const effAdapter = toolArgs?.adapter || defaultAdapter || null;
        return new RepoEngine(repoRoot, effAdapter ? { adapter: effAdapter } : {});
      };
      const eng = getEngine(args);

      let out;
      if (tname === 'swarm_ticket_slice') {
        out = await eng.sliceForTicket(String(args.ticket || ''), null, {
          viewerOwner: ctx.sessionOwnerId,
        });
      } else if (tname === 'swarm_claim') {
        const txId = resolveTxId(args.tx_id, ctx, { defaultToAuto: true });
        const owner = args.owner ? String(args.owner) : ctx.sessionOwnerId;
        out = await eng.txClaim(txId, {
          files: Array.isArray(args.files) ? args.files : [],
          shards: args.shards && typeof args.shards === 'object' && !Array.isArray(args.shards) ? args.shards : {},
          owner,
          ownerPid: ctx.pid,
          intent: args.intent ? String(args.intent) : null,
          allowSharedTx: Boolean(args.allow_shared_tx),
        });
      } else if (tname === 'swarm_target_slice') {
        const txId = resolveTxId(args.tx_id, ctx, { defaultToAuto: false });
        let stubs = args.stub_overlay || {};
        if (txId) {
          const tx = await eng.txGet(txId);
          stubs = { ...(tx.overlay || {}), ...stubs };
        }
        out = await eng.sliceForTargets(args.targets || [], stubs, null, {
          includeImporters: args.include_importers !== false,
          viewerOwner: ctx.sessionOwnerId,
          excludeTxId: txId,
        });
      } else if (tname === 'swarm_overlay_check') {
        const txId = resolveTxId(args.tx_id, ctx, { defaultToAuto: false });
        if (txId) {
          out = await eng.txPut(txId, args.overlay || {}, true, {
            expectedVersion: args.expected_version ?? null,
            owner: args.owner ? String(args.owner) : ctx.sessionOwnerId,
            ownerPid: ctx.pid,
            intent: args.intent ? String(args.intent) : null,
            allowSharedTx: Boolean(args.allow_shared_tx),
          });
        } else {
          out = await eng.checkOverlay(args.overlay || {});
        }
      } else if (tname === 'swarm_tx_shard') {
        const txId = resolveTxId(args.tx_id, ctx, { defaultToAuto: true });
        out = await eng.txShard(txId, {
          target: String(args.target),
          shardKey: String(args.shard_key),
          value: args.value,
          options: {
            mode: args.mode || undefined,
            exportName: args.export_name || undefined,
            rawExpr: Boolean(args.raw_expr),
            asConst: Boolean(args.as_const),
          },
          check: args.check !== false,
          expectedVersion: args.expected_version ?? null,
          owner: args.owner ? String(args.owner) : ctx.sessionOwnerId,
          ownerPid: ctx.pid,
          intent: args.intent ? String(args.intent) : null,
          allowSharedTx: Boolean(args.allow_shared_tx),
        });
      } else if (tname === 'swarm_impact') {
        const txId = resolveTxId(args.tx_id, ctx, { defaultToAuto: false });
        let ov = args.overlay || {};
        if (txId) {
          const tx = await eng.txGet(txId);
          ov = { ...(tx.overlay || {}), ...ov };
        }
        out = await eng.affectedTests(ov);
      } else if (tname === 'swarm_verify_and_apply') {
        const txId = resolveTxId(args.tx_id, ctx, { defaultToAuto: false });
        const composeTxIds =
          Array.isArray(args.compose_tx_ids) && args.compose_tx_ids.length > 0
            ? args.compose_tx_ids
                .map((t) =>
                  t === 'auto' || (typeof t === 'string' && t.trim() === 'auto')
                    ? ctx.defaultTxId
                    : String(t || '').trim()
                )
                .filter(Boolean)
            : null;
        const timeoutMs = parseDurationMs(args.timeout_ms ?? null);
        const projects = normalizeProjectList(args.projects ?? null);
        const verifyUrls = Boolean(args.verify_urls);
        const stageBuild =
          args.stage_build !== undefined && args.stage_build !== null ? Boolean(args.stage_build) : null;
        const includeDist =
          args.include_dist !== undefined && args.include_dist !== null ? Boolean(args.include_dist) : null;
        if (args.apply) {
          out = await eng.applyVerified(args.overlay || {}, {
            txId,
            composeTxIds,
            expectedVersion: args.expected_version ?? null,
            selective: Boolean(args.selective),
            verifyUrls,
            timeoutMs,
            projects,
            stageBuild,
            includeDist,
            allowDirty: Boolean(args.allow_dirty),
            allowStale: Boolean(args.allow_stale),
            owner: args.owner ? String(args.owner) : ctx.sessionOwnerId,
            ownerPid: ctx.pid,
            allowSharedTx: Boolean(args.allow_shared_tx),
          });
        } else {
          const directOv =
            args.overlay && typeof args.overlay === 'object' && !Array.isArray(args.overlay) ? args.overlay : {};
          const hasDirectOverlay = Object.keys(directOv).length > 0;
          if (composeTxIds && composeTxIds.length > 0) {
            const comp = await eng.txCompose(composeTxIds);
            if (!comp || comp.ok === false) {
              out = comp || {
                ok: false,
                error_code: 'SWARM_E_TX_NOT_FOUND',
                stage: 'tx_compose',
                compose_tx_ids: composeTxIds,
                error: 'Failed to compose transactions.',
              };
            } else {
              const unresolved = (comp.overlapping_files || []).filter(
                (u) => u && !Object.prototype.hasOwnProperty.call(directOv, u.path) && !Object.prototype.hasOwnProperty.call(directOv, './' + u.path)
              );
              if (unresolved.length > 0) {
                out = {
                  ok: false,
                  error_code: 'SWARM_E_CLAIM_CONFLICT',
                  stage: 'tx_compose',
                  compose_tx_ids: composeTxIds,
                  overlapping_files: comp.overlapping_files,
                  error:
                    'Cannot verify composed transactions (' +
                    composeTxIds.join(', ') +
                    ') because ' +
                    unresolved.length +
                    ' overlapping whole-file edit(s) need arbitration (' +
                    unresolved.map((u) => u.path).join(', ') +
                    '). Pass resolved file contents in overlay or use swarm_tx_shard.',
                };
              } else {
                const txPart = txId ? (await eng.txGet(txId)).overlay || {} : {};
                const ov = { ...txPart, ...(comp.disjoint_overlay || {}), ...directOv };
                const verRes = await eng.verifyInStaging(ov, {
                  selective: Boolean(args.selective),
                  verifyUrls,
                  timeoutMs,
                  projects,
                  stageBuild,
                  includeDist,
                });
                out = {
                  ...verRes,
                  compose_tx_ids: composeTxIds,
                  ...(txId ? { tx_id: txId } : {}),
                };
              }
            }
          } else if (txId) {
            let tx = await eng.txGet(txId);
            if (!tx.exists) {
              if (!hasDirectOverlay) {
                out = {
                  ok: false,
                  error_code: 'SWARM_E_TX_NOT_FOUND',
                  stage: 'tx_lookup',
                  tx_id: txId,
                  error: `Transaction '${txId}' does not exist or was cleared.`,
                };
              } else {
                const putRes = await eng.txPut(txId, directOv, false, {
                  owner: args.owner ? String(args.owner) : ctx.sessionOwnerId,
                  ownerPid: ctx.pid,
                  allowSharedTx: Boolean(args.allow_shared_tx),
                });
                if (
                  !putRes.ok &&
                  (putRes.error_code === 'SWARM_E_TX_OWNER_MISMATCH' ||
                    putRes.error_code === 'SWARM_E_PATH_SANDBOX' ||
                    putRes.error_code === 'SWARM_E_PAYLOAD_TOO_LARGE')
                ) {
                  out = putRes;
                } else {
                  const verRes = await eng.verifyInStaging(directOv, {
                    selective: Boolean(args.selective),
                    verifyUrls,
                    timeoutMs,
                    projects,
                    stageBuild,
                    includeDist,
                  });
                  out = { ...verRes, tx_id: txId };
                }
              }
            } else {
              const ov = { ...(tx.overlay || {}), ...directOv };
              const verRes = await eng.verifyInStaging(ov, {
                selective: Boolean(args.selective),
                verifyUrls,
                timeoutMs,
                projects,
                stageBuild,
                includeDist,
              });
              out = { ...verRes, tx_id: txId };
            }
          } else {
            out = await eng.verifyInStaging(args.overlay || {}, {
              selective: Boolean(args.selective),
              verifyUrls,
              timeoutMs,
              projects,
              stageBuild,
              includeDist,
            });
          }
        }
      } else if (tname === 'swarm_tx_clear') {
        const txId = resolveTxId(args.tx_id, ctx, { defaultToAuto: false });
        out = await eng.txClear(txId, {
          owner: args.owner ? String(args.owner) : ctx.sessionOwnerId,
          forceAll: Boolean(args.all),
        });
      } else if (tname === 'swarm_blast_radius') {
        out = await eng.discoverBlastRadius(args.overlay || {});
      } else if (tname === 'swarm_tx_compose') {
        const txIds = Array.isArray(args.tx_ids)
          ? args.tx_ids.map((t) => (t === 'auto' ? ctx.defaultTxId : String(t)))
          : null;
        out = await eng.txCompose(txIds);
      } else if (tname === 'swarm_doctor') {
        const stageBuild =
          args.stage_build !== undefined && args.stage_build !== null ? Boolean(args.stage_build) : null;
        const includeDist =
          args.include_dist !== undefined && args.include_dist !== null ? Boolean(args.include_dist) : null;
        out = await eng.doctor({
          smoke: Boolean(args.smoke),
          timeoutMs: parseDurationMs(args.timeout_ms ?? null),
          projects: normalizeProjectList(args.projects ?? null),
          viewerOwner: ctx.sessionOwnerId,
          ...(stageBuild !== null ? { stageBuild } : {}),
          ...(includeDist !== null ? { includeDist } : {}),
        });
      } else if (tname === 'swarm_tx_rollback') {
        const txId = resolveTxId(args.tx_id, ctx, { defaultToAuto: true });
        out = await eng.txRollback(txId, {
          toVersion: args.to_version ?? null,
          steps: args.steps ?? 1,
          dropFiles: Array.isArray(args.drop_files) ? args.drop_files : [],
          dropShards:
            args.drop_shards && typeof args.drop_shards === 'object' && !Array.isArray(args.drop_shards)
              ? args.drop_shards
              : {},
          check: args.check !== false,
          expectedVersion: args.expected_version ?? null,
          owner: args.owner ? String(args.owner) : ctx.sessionOwnerId,
          ownerPid: ctx.pid,
          allowSharedTx: Boolean(args.allow_shared_tx),
        });
      } else if (tname === 'swarm_undo') {
        const txId = args.tx_id ? resolveTxId(args.tx_id, ctx, { defaultToAuto: false }) : null;
        out = await eng.undo({
          journalId: args.journal_id ? String(args.journal_id) : null,
          txId,
          toVersion: args.to_version ?? null,
          steps: args.steps ?? 1,
          dropFiles: Array.isArray(args.drop_files) ? args.drop_files : [],
          dropShards:
            args.drop_shards && typeof args.drop_shards === 'object' && !Array.isArray(args.drop_shards)
              ? args.drop_shards
              : {},
          force: Boolean(args.force),
          owner: args.owner ? String(args.owner) : ctx.sessionOwnerId,
          ownerPid: ctx.pid,
          allowSharedTx: Boolean(args.allow_shared_tx),
        });
      } else if (tname === 'swarm_status') {
        const statusOut = await eng.status({
          eventLimit: args.event_limit ? Number(args.event_limit) : 25,
          viewerOwner: ctx.sessionOwnerId,
        });
        out = {
          ...statusOut,
          mcp_session: {
            session_owner_id: ctx.sessionOwnerId,
            default_tx_id: ctx.defaultTxId,
            client_name: ctx.clientName,
          },
        };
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
          isError: Boolean(out && out.ok === false),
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

export function startMcpStdioServer(defaultRepoRoot = process.cwd(), { adapter = null } = {}) {
  const sessionCtx = createMcpSessionContext();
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
      const resp = await handleMcpRequest(defaultRepoRoot, msg, sessionCtx, { defaultAdapter: adapter });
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
