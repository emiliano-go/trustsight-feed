import { handleApi } from './api.js'
import { ingestDocument, MAX_BODY_BYTES } from './ingest.js'
import { handleMcp } from './mcp.js'
import { runCheckpoint } from './checkpoints.js'
import { rollupScans } from './retention.js'
import { EXPECTED_SCHEMA } from './schema.js'
import { stallThresholdSeconds, watchdogTick } from './watchdog.js'

//: The schedule that owns the daily checkpoint and the scan rollup.  Every
//: other cron entry is the watchdog tick.
const DAILY_CRON = '0 0 * * *'

function rateLimited() {
  return new Response(JSON.stringify({ error: 'rate_limited' }), {
    status: 429,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'retry-after': '60',
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  })
}

function redirect(location) {
  return new Response(null, {
    status: 308,
    headers: { location, 'cache-control': 'public, max-age=3600' },
  })
}

// Read responses served from the edge cache, so repeated polls (the feed page
// asks for stats every 30 seconds) do not become repeated D1 queries.  The
// first request after a TTL pays for the query; the rest are cache hits.
const CACHE_TTLS = [
  // The feed list is the one view a reader expects to move, so it keeps the
  // shortest TTL.  The key is the full URL, so a filtered view never answers
  // a different filter's request; ten seconds is short enough that a newly
  // ingested alert is at most one refresh away.
  [/^\/api\/feed$/, 10],
  [/^\/api\/feed\.(?:atom|json)$/, 60],
  [/^\/api\/latest(?:\/\d+)?$/, 30],
  [/^\/api\/date\//, 60],
  // Aggregates: expensive per call, and nothing on the page needs them to the
  // second.
  [/^\/api\/stats$/, 60],
  [/^\/api\/scan-stats\/timeseries$/, 300],
  [/^\/api\/scan-stats$/, 300],
  [/^\/api\/scans$/, 120],
  [/^\/api\/scans\//, 120],
  [/^\/api\/observations$/, 60],
  [/^\/api\/upstream$/, 300],
  [/^\/api\/analytics\//, 300],
  [/^\/api\/campaigns$/, 300],
  [/^\/api\/campaign\//, 300],
  [/^\/api\/triggers$/, 120],
  [/^\/api\/rules$/, 300],
  [/^\/api\/iocs$/, 300],
  [/^\/api\/keys$/, 3600],
  [/^\/api\/checkpoints$/, 300],
  [/^\/api\/checkpoints\//, 300],
  [/^\/api\/package\/[^/]+\/history$/, 300],
  [/^\/api\/package\//, 120],
  [/^\/api\/rule\//, 120],
  [/^\/api\/messages\//, 300],
  [/^\/api\/maintainers$/, 3600],
  [/^\/api\/maintainer\//, 300],
  [/^\/api\/source\//, 3600],
  [/^\/api\/diff\//, 3600],
  [/^\/api\/index\.json$/, 86400],
  [/^\/api\/openapi\.json$/, 86400],
]

function cacheTtl(pathname) {
  for (const [pattern, ttl] of CACHE_TTLS) {
    if (pattern.test(pathname)) return ttl
  }
  return 0
}

function apiCache(env) {
  if (env && env.API_CACHE_STORE) return env.API_CACHE_STORE
  return typeof caches !== 'undefined' && caches.default ? caches.default : null
}

/** Search routes are the only ones that can scan a fuzzy window. */
function isSearchRequest(url) {
  if (url.pathname.startsWith('/api/package/') || url.pathname.startsWith('/api/rule/')) return true
  if (url.pathname.startsWith('/api/maintainer/')) return true
  if (url.pathname.startsWith('/api/campaign/')) return true
  if (url.pathname === '/api/iocs') return true
  if (url.searchParams.get('rule')) return true
  if (url.pathname.startsWith('/api/checkpoints/')) return true
  return ['/api/feed', '/api/feed.atom', '/api/feed.json'].includes(url.pathname)
    && Boolean((url.searchParams.get('q') || '').trim())
}

async function cachedApi(request, env, ctx, url) {
  const ttl = cacheTtl(url.pathname)
  const cache = apiCache(env)
  if (!ttl || !cache || env.API_CACHE === 'off' || request.method !== 'GET') {
    return handleApi(request, env, url)
  }
  const key = new Request(url.toString())
  const hit = await cache.match(key)
  if (hit) return hit
  const response = await handleApi(request, env, url)
  if (response && response.status === 200) {
    const stored = new Response(response.body, response)
    stored.headers.set('cache-control', `public, max-age=${ttl}`)
    if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(key, stored.clone()))
    return stored
  }
  return response
}

// Root spellings of the API resources. Without this, /feed and /latest fall
// through to the SPA and silently render the home page.
const ROOT_ALIASES = ['/feed', '/feed.atom', '/feed.json', '/latest', '/date', '/package', '/rule', '/rules', '/triggers', '/stats', '/messages']

// A cheap liveness and readiness check. Not rate limited, so a monitor is
// never throttled, and no-store so it is always current.
async function health(env) {
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  try {
    const schema = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind('schema').first()
    const last = await env.DB.prepare('SELECT MAX(time) AS t FROM notifications').first()
    const checkpoint = await env.DB.prepare(
      `SELECT id, generated_at, through_rowid FROM feed_checkpoints
        WHERE complete = 1 ORDER BY generated_at DESC, id DESC LIMIT 1`
    ).first()
    const metaRows = await env.DB.prepare(
      `SELECT key, value FROM meta WHERE key IN
        ('last_ingest_ok_at', 'events_backfill_at', 'events_backfill_through_rowid')`
    ).all()
    const meta = Object.fromEntries((metaRows.results || []).map((row) => [row.key, row.value]))
    const current = schema ? String(schema.value) : null
    const ready = current === EXPECTED_SCHEMA
    const age = checkpoint ? Math.max(0, Math.floor(Date.now() / 1000) - checkpoint.generated_at) : null
    // Silence is measured here, on the receiver: the watcher can be healthy and
    // still unable to reach this endpoint, which is what a day-long stall looks
    // like from the feed's side.
    const threshold = stallThresholdSeconds(env)
    const ingested = Number(meta.last_ingest_ok_at)
    const heard = Number.isFinite(ingested) && ingested > 0
    const silent = heard ? Math.max(0, Math.floor(Date.now() / 1000) - ingested) : null
    return new Response(JSON.stringify({
      status: ready ? 'ok' : 'degraded',
      time: new Date().toISOString(),
      db: 'ok',
      schema: current,
      expected_schema: EXPECTED_SCHEMA,
      ready,
      last: last ? last.t : null,
      last_ingest: meta.last_ingest_ok_at || null,
      watcher: {
        responsive: heard ? silent <= threshold : null,
        silent_seconds: silent,
        threshold_seconds: threshold,
      },
      backfill: {
        at: meta.events_backfill_at || null,
        through_rowid: meta.events_backfill_through_rowid || null,
      },
      checkpoint: checkpoint ? {
        id: checkpoint.id,
        generated_at: checkpoint.generated_at,
        through_rowid: checkpoint.through_rowid,
        age_seconds: age,
        fresh: age !== null && age <= 48 * 3600,
      } : null,
    }), { status: ready ? 200 : 503, headers })
  } catch (err) {
    return new Response(JSON.stringify({
      status: 'degraded',
      time: new Date().toISOString(),
      db: 'error',
      error: String(err && err.message ? err.message : err),
    }), { status: 503, headers })
  }
}

/** Read a request body without trusting its declared length (A4).
 *
 * The bytes are kept for the Ed25519 check and the body hash; the decoded text
 * is only for JSON parsing and storage.  A signature must cover what the
 * sender signed, not a re-encoding of it.
 */
export async function readBodyCapped(request, limit = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get('content-length') || 0)
  if (declared > limit) return { tooLarge: true, text: '', bytes: new Uint8Array() }
  if (!request.body) return { tooLarge: false, text: '', bytes: new Uint8Array() }
  const reader = request.body.getReader()
  const chunks = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      return { tooLarge: true, text: '', bytes: new Uint8Array() }
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { tooLarge: false, text: new TextDecoder().decode(bytes), bytes }
}

/** POST /api/ingest: verify the Ed25519 signature, then store the document. */
async function ingest(request, env) {
  const json = { 'content-type': 'application/json; charset=utf-8' }
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'method_not_allowed' }), { status: 405, headers: json })
  }
  const payload = await readBodyCapped(request, MAX_BODY_BYTES)
  if (payload.tooLarge) {
    return new Response(JSON.stringify({ error: 'too_large' }), { status: 413, headers: json })
  }
  const result = await ingestDocument(env, payload.bytes, request.headers)
  const status = result.status || (result.ok ? 200 : 401)
  const body = result.ok ? { stored: result.stored, id: result.id } : { error: result.error }
  return new Response(JSON.stringify(body), { status, headers: json })
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)

    if (url.pathname === '/health' || url.pathname === '/healthz') {
      if (env.API_LIMITER) {
        const key = request.headers.get('CF-Connecting-IP') || 'anonymous'
        const { success } = await env.API_LIMITER.limit({ key: `health:${key}` })
        if (!success) return rateLimited()
      }
      return health(env)
    }

    // The bare /api path is the HTML reference page, served by the SPA; its
    // trailing-slash spelling goes to the same place.
    if (url.pathname === '/api') return env.ASSETS.fetch(request)
    if (url.pathname === '/api/') return redirect('/api')

    // Read-only MCP bridge over the same public API. It lives here, beside the
    // data it serves, so tool schemas and the routes they call move together.
    if (url.pathname === '/mcp/') return redirect('/mcp')
    if (url.pathname === '/mcp') {
      // The bridge fans out into the same reads a client could make directly,
      // so it shares the API budget rather than opening a second one.
      if (request.method !== 'OPTIONS' && env.API_LIMITER) {
        const key = request.headers.get('CF-Connecting-IP') || 'anonymous'
        const { success } = await env.API_LIMITER.limit({ key })
        if (!success) return rateLimited()
      }
      return handleMcp(request, env)
    }

    // Short API spellings at the root redirect to their /api equivalent.
    if (ROOT_ALIASES.some((base) => url.pathname === base || url.pathname.startsWith(`${base}/`))) {
      return redirect(`/api${url.pathname}${url.search}`)
    }

    if (url.pathname.startsWith('/api/')) {
      // Rate limit before any D1 work. 120 requests a minute per client; the
      // binding is absent under the test harness, where it is not needed.
      if (env.API_LIMITER) {
        const key = request.headers.get('CF-Connecting-IP') || 'anonymous'
        const { success } = await env.API_LIMITER.limit({ key })
        if (!success) return rateLimited()
      }
      // A tighter cap on the routes that can trigger the typo fallback, so a
      // single client cannot turn a miss into a large D1 scan.
      if (env.SEARCH_LIMITER && isSearchRequest(url)) {
        const key = `search:${request.headers.get('CF-Connecting-IP') || 'anonymous'}`
        const { success } = await env.SEARCH_LIMITER.limit({ key })
        if (!success) return rateLimited()
      }
      // The signed direct-ingest route. The watcher POSTs the alert document
      // here (outbound), so the feed never polls ntfy.
      if (url.pathname === '/api/ingest') return ingest(request, env)
      const response = await cachedApi(request, env, ctx, url)
      if (response) return response
      return new Response(JSON.stringify({ error: 'not_found' }), {
        status: 404,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    }

    // Static frontend; `not_found_handling: single-page-application` turns
    // the detail routes (/<date>/<time>/) into the app shell.
    return env.ASSETS.fetch(request)
  },

  async scheduled(event, env, ctx) {
    // Two schedules: the daily one owns the checkpoint and the scan rollup, the
    // quarter-hourly one is the watcher watchdog.  A failure in either must not
    // kill the invocation; /health and the logs carry it.
    if (event && event.cron && event.cron !== DAILY_CRON) {
      ctx.waitUntil(watchdogTick(env).then((result) => {
        if (result.action !== 'none') {
          console.log(`watcher watchdog: ${result.action} (silent ${result.silent_seconds}s)`)
        }
      }).catch((err) => {
        console.error('watchdog failed', String(err && err.message ? err.message : err))
      }))
      return
    }
    ctx.waitUntil(runCheckpoint(env).catch((err) => {
      console.error('checkpoint failed', String(err && err.message ? err.message : err))
    }))
    ctx.waitUntil(rollupScans(env).catch((err) => {
      console.error('scan rollup failed', String(err && err.message ? err.message : err))
    }))
  },
}
