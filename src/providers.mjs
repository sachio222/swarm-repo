// Zero-dependency structured-output LLM transport for `swarm-repo run` & `nanite-swarm map` (v1.7.0).
// Includes:
//   - Header-only API authentication (`x-goog-api-key` & `Authorization`; zero secrets in URL query strings)
//   - Per-call `AbortController` wall-clock timeout (`SWARM_E_PROVIDER_TIMEOUT`)
//   - Exponential backoff with full jitter + `Retry-After` header support on HTTP 408/429/500/502/503/504/529 & socket resets
//   - Explicit `MAX_TOKENS` / `length` truncation detection (`SWARM_E_OUTPUT_TRUNCATED`) & BOM/Markdown-fence/grounded-prose stripping
//   - Opt-in live web search grounding (`search: true`) across Gemini (`googleSearch`), OpenAI (`/responses` `web_search_preview` with fallback), and Custom endpoints
import fs from 'node:fs';
import path from 'node:path';
import { SWARM_ERROR_CODES, SwarmContractError } from './contracts.mjs';
import { recordRepoEvent } from './observability.mjs';

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);

export function loadDotEnvFiles(dirs = []) {
  const loaded = {};
  for (const dir of dirs) {
    if (!dir) continue;
    for (const fname of ['.env.local', '.env']) {
      const fpath = path.join(dir, fname);
      if (!fs.existsSync(fpath)) continue;
      for (const rawLine of fs.readFileSync(fpath, 'utf8').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq <= 0) continue;
        const k = line.slice(0, eq).trim();
        let v = line.slice(eq + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        if (!(k in process.env) && !(k in loaded)) loaded[k] = v;
      }
    }
  }
  return loaded;
}

export function resolveProviderConfig({ provider = null, model = null, repoRoot = process.cwd() } = {}) {
  const fileEnv = loadDotEnvFiles([repoRoot, process.cwd()]);
  const getVar = (k) => process.env[k] || fileEnv[k] || '';

  const customUrl = getVar('SWARM_REPO_API_URL');
  const geminiKey = getVar('GEMINI_API_KEY') || getVar('GOOGLE_API_KEY');
  const geminiBase = (getVar('GEMINI_BASE_URL') || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const openaiKey = getVar('OPENAI_API_KEY');
  const openaiBase = (getVar('OPENAI_BASE_URL') || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const timeoutMs = Number(getVar('SWARM_REPO_HTTP_TIMEOUT_MS') || 90_000);
  const maxRetries = getVar('SWARM_REPO_HTTP_MAX_RETRIES') !== '' ? Number(getVar('SWARM_REPO_HTTP_MAX_RETRIES')) : 3;
  const backoffBaseMs = Number(getVar('SWARM_REPO_HTTP_BACKOFF_MS') || 250);

  let chosen = provider;
  if (!chosen) {
    if (customUrl) chosen = 'custom';
    else if (geminiKey) chosen = 'gemini';
    else if (openaiKey) chosen = 'openai';
  }

  if (!chosen) {
    return {
      ok: false,
      error:
        'No direct model API key found (checked GEMINI_API_KEY, GOOGLE_API_KEY, OPENAI_API_KEY, and SWARM_REPO_API_URL).\n' +
        '  - For 4-5x lower-token direct API waves: export GEMINI_API_KEY=... or OPENAI_API_KEY=... and re-run.\n' +
        '  - For zero-key execution inside your logged-in coding agent (Codex, Antigravity, Cursor): run `npx swarm-repo init` so your agent drives `swarm-repo` over MCP/CLI with zero git worktrees.',
    };
  }

  if (chosen === 'gemini' && !geminiKey && !customUrl) {
    return { ok: false, error: 'Provider `gemini` selected, but GEMINI_API_KEY / GOOGLE_API_KEY is unset.' };
  }
  if (chosen === 'openai' && !openaiKey && !customUrl) {
    return { ok: false, error: 'Provider `openai` selected, but OPENAI_API_KEY is unset.' };
  }

  const chosenModel =
    model ||
    (chosen === 'gemini'
      ? 'gemini-2.5-flash'
      : chosen === 'openai'
        ? 'gpt-4.1-mini'
        : 'mock-nanobot-v1');

  return {
    ok: true,
    repoRoot,
    provider: chosen,
    model: chosenModel,
    geminiKey,
    geminiBase,
    openaiKey,
    openaiBase,
    customUrl,
    timeoutMs,
    maxRetries,
    backoffBaseMs,
  };
}

function toOpenAiStrictSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(toOpenAiStrictSchema);
  const copy = { ...schema };
  if (copy.type === 'object' && copy.properties) {
    const props = {};
    for (const [k, v] of Object.entries(copy.properties)) {
      props[k] = toOpenAiStrictSchema(v);
    }
    copy.properties = props;
    copy.required = Object.keys(props);
    copy.additionalProperties = false;
  } else if (copy.type === 'array' && copy.items) {
    copy.items = toOpenAiStrictSchema(copy.items);
  }
  return copy;
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const trimmed = String(headerVal).trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.min(15_000, Math.max(20, Math.round(Number(trimmed) * 1000)));
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.min(15_000, Math.max(20, parsedDate - Date.now()));
  }
  return null;
}

function isTransientNetworkError(err) {
  const msg = String(err && err.message ? err.message : err);
  const code = err?.cause?.code || err?.code || '';
  return (
    ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'UND_ERR_SOCKET', 'EAI_AGAIN'].includes(code) ||
    /fetch failed|network|socket hang up|ECONNRESET/i.test(msg)
  );
}

function findBalancedJsonObjectEnd(text, startIdx) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function tryExtractEmbeddedJson(text) {
  if (!text) return { ok: false, value: null };

  // 1. Extract fenced ```json ... ``` or ``` ... ``` blocks embedded inside grounded prose.
  //    Try explicit `json`-tagged fences first, then untagged fences; handle both multiple blocks
  //    in prose (nearest closing fence) and triple-backticks inside JSON strings (furthest closing fence).
  const openMatches = [];
  const openFenceRe = /```(json)?[ \t]*\r?\n?/gi;
  let m;
  while ((m = openFenceRe.exec(text)) !== null) {
    openMatches.push({
      isJson: Boolean(m[1]),
      fenceIndex: m.index,
      contentStart: m.index + m[0].length,
    });
  }
  const orderedOpens = [
    ...openMatches.filter((x) => x.isJson),
    ...openMatches.filter((x) => !x.isJson),
  ];

  for (const open of orderedOpens) {
    const closePositions = [];
    let searchFrom = open.contentStart;
    while (true) {
      const closeIdx = text.indexOf('```', searchFrom);
      if (closeIdx === -1) break;
      closePositions.push(closeIdx);
      searchFrom = closeIdx + 3;
    }
    if (closePositions.length === 0) continue;

    // Try nearest closing fence first, then backward from furthest closing fence
    const candidateEnds = [closePositions[0]];
    for (let i = closePositions.length - 1; i >= 1; i--) {
      candidateEnds.push(closePositions[i]);
    }
    for (const endPos of candidateEnds) {
      const inner = text.slice(open.contentStart, endPos).trim();
      if (!inner) continue;
      try {
        return { ok: true, value: JSON.parse(inner) };
      } catch {}
    }
  }

  // 2. Extract string-aware balanced top-level `{ ... }` JSON object if grounded prose precedes unfenced JSON.
  //    (Scanning `{ ... }` objects avoids falsely matching inline numeric citations like `[1]` in prose.)
  let idx = text.indexOf('{');
  while (idx !== -1) {
    const endIdx = findBalancedJsonObjectEnd(text, idx);
    if (endIdx > idx) {
      const slice = text.slice(idx, endIdx + 1);
      try {
        const parsed = JSON.parse(slice);
        if (parsed && typeof parsed === 'object') {
          return { ok: true, value: parsed };
        }
      } catch {}
    }
    idx = text.indexOf('{', idx + 1);
  }

  return { ok: false, value: null };
}

export function sanitizeAndParseModelJson(rawText, { finishReason = null, refusal = null, role = 'worker' } = {}) {
  if (refusal) {
    throw new SwarmContractError(
      SWARM_ERROR_CODES.PROVIDER_HTTP,
      `Model refused structured output for '${role}': ${String(refusal).slice(0, 300)}`,
      { role, refusal }
    );
  }

  const normReason = finishReason ? String(finishReason).toUpperCase() : '';
  if (normReason === 'MAX_TOKENS' || normReason === 'LENGTH') {
    throw new SwarmContractError(
      SWARM_ERROR_CODES.OUTPUT_TRUNCATED,
      `Model output for '${role}' was truncated at token limit (finishReason=${finishReason}). Split the target module or raise max output tokens.`,
      { role, finish_reason: finishReason }
    );
  }
  if (normReason === 'SAFETY' || normReason === 'RECITATION' || normReason === 'CONTENT_FILTER') {
    throw new SwarmContractError(
      SWARM_ERROR_CODES.PROVIDER_HTTP,
      `Model blocked output for '${role}' (finishReason=${finishReason}).`,
      { role, finish_reason: finishReason }
    );
  }

  const trimmedRaw = String(rawText || '')
    .replace(/^\uFEFF/, '')
    .trim();
  let cleaned = trimmedRaw;
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();

  try {
    return JSON.parse(cleaned || '{}');
  } catch (err) {
    const extracted = tryExtractEmbeddedJson(trimmedRaw);
    if (extracted.ok) return extracted.value;
    throw new SwarmContractError(
      SWARM_ERROR_CODES.OUTPUT_PARSE,
      `Invalid JSON returned by model for '${role}': ${err.message}`,
      { role, snippet: cleaned.slice(0, 240) }
    );
  }
}

export async function fetchWithRetryAndTimeout(
  url,
  init,
  { timeoutMs = 90_000, maxRetries = 3, backoffBaseMs = 250, role = 'worker', repoRoot = null } = {}
) {
  let attempt = 0;
  while (true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('SWARM_HTTP_TIMEOUT')), timeoutMs);
    let res;
    try {
      res = await fetch(url, { ...init, signal: controller.signal });
    } catch (err) {
      clearTimeout(timer);
      const isTimeout =
        controller.signal.aborted || String(err?.message || err).includes('SWARM_HTTP_TIMEOUT') || err?.name === 'AbortError';
      if ((isTimeout || isTransientNetworkError(err)) && attempt < maxRetries) {
        const waitMs = Math.min(8_000, Math.round(backoffBaseMs * 2 ** attempt * (0.5 + Math.random() * 0.5)));
        attempt += 1;
        if (repoRoot) {
          recordRepoEvent(repoRoot, 'provider.retry', {
            role,
            attempt,
            reason: isTimeout ? 'timeout' : 'network_error',
            wait_ms: waitMs,
          });
        }
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      if (isTimeout) {
        throw new SwarmContractError(
          SWARM_ERROR_CODES.PROVIDER_TIMEOUT,
          `Model HTTP request for '${role}' timed out after ${timeoutMs} ms (${attempt + 1} attempt(s)).`,
          { role, timeout_ms: timeoutMs, attempts: attempt + 1 }
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    if (res.ok) return res;

    const status = res.status;
    if (RETRYABLE_HTTP_STATUS.has(status) && attempt < maxRetries) {
      const retryHeaderMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
      const expMs = Math.min(10_000, Math.round(backoffBaseMs * 2 ** attempt * (0.5 + Math.random() * 0.5)));
      const waitMs = retryHeaderMs !== null ? retryHeaderMs : expMs;
      attempt += 1;
      if (repoRoot) {
        recordRepoEvent(repoRoot, 'provider.retry', {
          role,
          attempt,
          http_status: status,
          wait_ms: waitMs,
        });
      }
      // Drain body before retry so keep-alive socket returns to pool cleanly
      try {
        await res.text();
      } catch {}
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    const bodySnip = (await res.text().catch(() => '')).slice(0, 600);
    throw new SwarmContractError(
      status === 429 ? SWARM_ERROR_CODES.PROVIDER_RATE_LIMIT : SWARM_ERROR_CODES.PROVIDER_HTTP,
      `Model endpoint HTTP ${status} for '${role}': ${bodySnip}`,
      { role, status, attempts: attempt + 1 }
    );
  }
}

function extractGeminiGroundingSources(cand0) {
  const seen = new Set();
  const sources = [];
  const chunks = cand0?.groundingMetadata?.groundingChunks;
  if (Array.isArray(chunks)) {
    for (const chunk of chunks) {
      const uri = chunk?.web?.uri || chunk?.retrievedContext?.uri;
      if (typeof uri === 'string' && uri.trim() && !seen.has(uri.trim())) {
        const cleanUri = uri.trim();
        seen.add(cleanUri);
        sources.push(cleanUri);
      }
    }
  }
  return sources;
}

function extractOpenAiResponsesResult(payload) {
  const seenUrls = new Set();
  const sources = [];
  const addUrl = (u) => {
    if (typeof u === 'string' && u.trim() && !seenUrls.has(u.trim())) {
      const cleanUrl = u.trim();
      seenUrls.add(cleanUrl);
      sources.push(cleanUrl);
    }
  };

  if (Array.isArray(payload?.sources)) {
    for (const s of payload.sources) addUrl(typeof s === 'string' ? s : s?.url || s?.uri);
  }
  if (Array.isArray(payload?.annotations)) {
    for (const a of payload.annotations) addUrl(a?.url || a?.url_citation?.url || a?.uri);
  }

  const textChunks = [];
  let refusal = payload?.refusal || null;

  if (Array.isArray(payload?.output)) {
    for (const item of payload.output) {
      if (!item || typeof item !== 'object') continue;
      if (Array.isArray(item?.action?.sources)) {
        for (const s of item.action.sources) addUrl(typeof s === 'string' ? s : s?.url || s?.uri);
      }
      if (Array.isArray(item?.annotations)) {
        for (const a of item.annotations) addUrl(a?.url || a?.url_citation?.url || a?.uri);
      }
      if (typeof item.text === 'string' && item.text) {
        textChunks.push(item.text);
      }
      if (Array.isArray(item.content)) {
        for (const block of item.content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'refusal' && block.refusal && !refusal) {
            refusal = block.refusal;
          }
          if (typeof block.text === 'string' && block.text) {
            textChunks.push(block.text);
          }
          if (Array.isArray(block.annotations)) {
            for (const a of block.annotations) {
              addUrl(a?.url || a?.url_citation?.url || a?.uri);
            }
          }
        }
      }
    }
  }

  const rawText =
    typeof payload?.output_text === 'string' && payload.output_text.trim().length > 0
      ? payload.output_text
      : textChunks.join('') || '{}';

  let finishReason = payload?.finish_reason || null;
  if (!finishReason && payload?.status === 'incomplete') {
    const incReason = payload?.incomplete_details?.reason;
    if (incReason === 'max_output_tokens') finishReason = 'MAX_TOKENS';
    else if (incReason === 'content_filter') finishReason = 'CONTENT_FILTER';
    else if (incReason) finishReason = String(incReason);
  }

  return { rawText, sources, finishReason, refusal };
}

function extractOpenAiChatSources(choice0, payload) {
  const seen = new Set();
  const sources = [];
  const addUrl = (u) => {
    if (typeof u === 'string' && u.trim() && !seen.has(u.trim())) {
      const cleanUrl = u.trim();
      seen.add(cleanUrl);
      sources.push(cleanUrl);
    }
  };
  if (Array.isArray(choice0?.message?.annotations)) {
    for (const a of choice0.message.annotations) {
      addUrl(a?.url_citation?.url || a?.url || a?.uri);
    }
  }
  if (Array.isArray(payload?.citations)) {
    for (const c of payload.citations) addUrl(typeof c === 'string' ? c : c?.url || c?.uri);
  }
  return sources;
}

export async function callStructuredModel(cfg, { role, prompt, schema, search = false } = {}) {
  const tStart = performance.now();
  const useSearch = search === true;
  const retryOpts = {
    timeoutMs: cfg.timeoutMs ?? 90_000,
    maxRetries: cfg.maxRetries ?? 3,
    backoffBaseMs: cfg.backoffBaseMs ?? 250,
    role,
    repoRoot: cfg.repoRoot || null,
  };

  if (cfg.provider === 'custom' || cfg.customUrl) {
    const reqBody = useSearch
      ? { model: cfg.model, role, prompt, schema, search: true }
      : { model: cfg.model, role, prompt, schema };
    const res = await fetchWithRetryAndTimeout(
      cfg.customUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reqBody),
      },
      retryOpts
    );
    const payload = await res.json();
    const data =
      payload.raw_text !== undefined
        ? sanitizeAndParseModelJson(payload.raw_text, {
            finishReason: payload.finish_reason,
            refusal: payload.refusal,
            role,
          })
        : payload.data;
    const out = {
      data,
      usage: {
        uncached_input_tokens: Number(payload.usage?.uncached_input_tokens || 0),
        cache_read_tokens: Number(payload.usage?.cache_read_tokens || 0),
        output_tokens: Number(payload.usage?.output_tokens || 0),
      },
      elapsed_s: Math.round(performance.now() - tStart) / 1000,
    };
    if (useSearch) {
      out.sources = Array.isArray(payload.sources) ? payload.sources : [];
    }
    return out;
  }

  if (cfg.provider === 'gemini') {
    const geminiBase = (
      cfg.geminiBase ||
      process.env.GEMINI_BASE_URL ||
      'https://generativelanguage.googleapis.com/v1beta'
    ).replace(/\/+$/, '');
    const url = `${geminiBase}/models/${encodeURIComponent(cfg.model)}:generateContent`;
    const headers = {
      'Content-Type': 'application/json',
      'x-goog-api-key': cfg.geminiKey,
    };
    const systemInstruction = {
      parts: [{ text: 'You are a single-turn compiler nanobot. Return valid JSON matching the schema.' }],
    };

    const postGemini = (bodyObj) =>
      fetchWithRetryAndTimeout(
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(bodyObj),
        },
        retryOpts
      );

    let res;
    if (!useSearch) {
      res = await postGemini({
        systemInstruction,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema: schema,
        },
      });
    } else {
      const groundedPrompt = `${prompt}\n\nReturn ONLY raw valid JSON matching this JSON Schema (no markdown commentary):\n${JSON.stringify(schema ?? {})}`;
      const sendGroundedWithoutResponseSchema = () =>
        postGemini({
          systemInstruction,
          contents: [{ role: 'user', parts: [{ text: groundedPrompt }] }],
          tools: [{ googleSearch: {} }],
          generationConfig: {
            temperature: 0.1,
          },
        });

      const attemptGrounded = async () => {
        if (cfg.geminiSearchResponseSchema) {
          try {
            return await postGemini({
              systemInstruction,
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              tools: [{ googleSearch: {} }],
              generationConfig: {
                temperature: 0.1,
                responseMimeType: 'application/json',
                responseSchema: schema,
              },
            });
          } catch (err) {
            if (err?.error_code === SWARM_ERROR_CODES.PROVIDER_HTTP && err?.details?.status === 400) {
              return await sendGroundedWithoutResponseSchema();
            }
            throw err;
          }
        }
        return await sendGroundedWithoutResponseSchema();
      };

      try {
        res = await attemptGrounded();
      } catch (err) {
        if (err?.error_code === SWARM_ERROR_CODES.PROVIDER_HTTP && err?.details?.status === 400) {
          res = await postGemini({
            systemInstruction,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: 'application/json',
              responseSchema: schema,
            },
          });
        } else {
          throw err;
        }
      }
    }

    const payload = await res.json();
    const cand0 = payload.candidates?.[0];
    const parts = Array.isArray(cand0?.content?.parts) ? cand0.content.parts : [];
    const nonThoughtParts = parts.filter((p) => !p?.thought);
    const activeParts = nonThoughtParts.length > 0 ? nonThoughtParts : parts;
    const rawText = activeParts.map((p) => p?.text || '').join('') || '{}';
    const parsedData = sanitizeAndParseModelJson(rawText, {
      finishReason: cand0?.finishReason,
      role,
    });
    const um = payload.usageMetadata || {};
    const cached = Number(um.cachedContentTokenCount || 0);
    const totalPrompt = Number(um.promptTokenCount || 0);
    const uncached = Math.max(0, totalPrompt - cached);
    const outTok = Number(um.candidatesTokenCount || 0) + Number(um.thoughtsTokenCount || 0);
    const out = {
      data: parsedData,
      usage: { uncached_input_tokens: uncached, cache_read_tokens: cached, output_tokens: outTok },
      elapsed_s: Math.round(performance.now() - tStart) / 1000,
    };
    if (useSearch) {
      out.sources = extractGeminiGroundingSources(cand0);
    }
    return out;
  }

  if (cfg.provider === 'openai') {
    const openaiBase = (cfg.openaiBase || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(
      /\/+$/,
      ''
    );
    const strictSchema = toOpenAiStrictSchema(schema);
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.openaiKey}`,
    };

    if (useSearch) {
      try {
        const res = await fetchWithRetryAndTimeout(
          `${openaiBase}/responses`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: cfg.model,
              instructions: 'You are a single-turn compiler nanobot. Return JSON matching the schema.',
              input: prompt,
              tools: [{ type: 'web_search_preview' }],
              text: {
                format: {
                  type: 'json_schema',
                  name: 'swarm_wave_output',
                  strict: true,
                  schema: strictSchema,
                },
              },
            }),
          },
          retryOpts
        );
        const payload = await res.json();
        const { rawText, sources, finishReason, refusal } = extractOpenAiResponsesResult(payload);
        const parsedData = sanitizeAndParseModelJson(rawText, {
          finishReason,
          refusal,
          role,
        });
        const u = payload.usage || {};
        const cached = Number(
          u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0
        );
        const totalIn = Number(u.input_tokens ?? u.prompt_tokens ?? 0);
        const uncached = Math.max(0, totalIn - cached);
        const outTok = Number(u.output_tokens ?? u.completion_tokens ?? 0);
        return {
          data: parsedData,
          usage: { uncached_input_tokens: uncached, cache_read_tokens: cached, output_tokens: outTok },
          elapsed_s: Math.round(performance.now() - tStart) / 1000,
          sources,
        };
      } catch (err) {
        const status = err?.details?.status;
        const canFallback =
          err?.error_code === SWARM_ERROR_CODES.PROVIDER_HTTP &&
          (status === 400 || status === 404 || status === 405 || status === 501);
        if (!canFallback) throw err;
      }
    }

    const res = await fetchWithRetryAndTimeout(
      `${openaiBase}/chat/completions`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: cfg.model,
          messages: [
            { role: 'system', content: 'You are a single-turn compiler nanobot. Return JSON matching the schema.' },
            { role: 'user', content: prompt },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'swarm_wave_output',
              strict: true,
              schema: strictSchema,
            },
          },
        }),
      },
      retryOpts
    );
    const payload = await res.json();
    const choice0 = payload.choices?.[0];
    const rawText = choice0?.message?.content || '{}';
    const parsedData = sanitizeAndParseModelJson(rawText, {
      finishReason: choice0?.finish_reason,
      refusal: choice0?.message?.refusal,
      role,
    });
    const u = payload.usage || {};
    const cached = Number(u.prompt_tokens_details?.cached_tokens || 0);
    const uncached = Math.max(0, Number(u.prompt_tokens || 0) - cached);
    const outTok = Number(u.completion_tokens || 0);
    const out = {
      data: parsedData,
      usage: { uncached_input_tokens: uncached, cache_read_tokens: cached, output_tokens: outTok },
      elapsed_s: Math.round(performance.now() - tStart) / 1000,
    };
    if (useSearch) {
      out.sources = extractOpenAiChatSources(choice0, payload);
    }
    return out;
  }

  throw new Error(`Unsupported provider: ${cfg.provider}`);
}
