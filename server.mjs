#!/usr/bin/env node
// cli-api-bridge — put an OpenAI/Anthropic-compatible HTTP API in front of a local CLI.
//
// Apps that only accept an API key get an address instead. The bridge receives the
// request, runs your CLI, and returns the answer in the shape the app expects.
//
// Binds to loopback, plus one optional extra address (e.g. a private VPN interface).
// Do not bind 0.0.0.0 — see README.
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'

const PORT = Number(process.env.PORT || 8787)
const HOST = process.env.HOST || '127.0.0.1'
const EXTRA_HOST = process.env.EXTRA_HOST || '' // second listener, optional

// CLI_BIN is the only thing most setups need to change.
const CLI_BIN = process.env.CLI_BIN || 'claude'
const CLI_ARGS = (process.env.CLI_ARGS ?? '-p').split(' ').filter(Boolean)
const CLI_MODEL_FLAG = process.env.CLI_MODEL_FLAG ?? '--model'
// 'stdin' pipes the prompt in (no argv limits, no quoting). 'arg' appends it as the
// last argument, for CLIs that do not read stdin.
const PROMPT_MODE = process.env.PROMPT_MODE === 'arg' ? 'arg' : 'stdin'
const WORK_DIR = process.env.WORK_DIR || process.cwd()
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 180_000)
const UI_LANG = process.env.UI_LANG === 'ko' ? 'ko' : 'en'
const MAX_BODY = 4 * 1024 * 1024
const RECENT_MAX = 100

// Advertised on /v1/models so an app's "test connection" finds the name it was given.
// 'auto' means "pass no model flag" — let the CLI use its own default.
const MODELS = (process.env.MODELS || 'auto,claude-opus-5,claude-sonnet-5,claude-haiku-4-5')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

// Some apps never put a language instruction in the prompt and simply echo whatever
// language their source material was in. Forcing it here fixes those without patching
// the app, because it lands at the end of the system block.
const LANGS = {
  auto: null,
  ko: '반드시 한국어로만 답한다. 자연스럽고 구어체에 가까운 한국어를 쓴다. 번역투를 쓰지 않는다.',
  en: 'Answer ONLY in natural, casual English.',
}

const config = {
  defaultModel: process.env.DEFAULT_MODEL || MODELS[0] || 'auto',
  language: process.env.FORCE_LANGUAGE in LANGS ? process.env.FORCE_LANGUAGE : 'auto',
}
const stats = { ok: 0, fail: 0, totalMs: 0, startedAt: Date.now() }
/** Newest first, memory only — nothing is written to disk. */
const recent = []

const now = () => Math.floor(Date.now() / 1000)
const rid = (p) => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
const log = (...a) => console.log(new Date().toISOString(), ...a)

function remember(entry) {
  recent.unshift(entry)
  if (recent.length > RECENT_MAX) recent.length = RECENT_MAX
  if (entry.ok) {
    stats.ok += 1
    stats.totalMs += entry.ms
  } else stats.fail += 1
}

/** Run the CLI once. `useShell` is the retry path for Windows, where a globally
 *  installed CLI is often a .cmd launcher that cannot be spawned directly. In stdin
 *  mode only fixed flags reach argv, so a shell has nothing to mangle. */
function runCli(prompt, model, useShell = false) {
  return new Promise((resolve, reject) => {
    const args = [...CLI_ARGS]
    if (model && model !== 'auto' && CLI_MODEL_FLAG && MODELS.includes(model)) {
      args.push(CLI_MODEL_FLAG, model)
    }
    if (PROMPT_MODE === 'arg') args.push(prompt)

    const child = spawn(CLI_BIN, args, { cwd: WORK_DIR, shell: useShell, windowsHide: true })

    // Chunks are concatenated and decoded once: decoding per chunk splits UTF-8
    // multibyte characters and corrupts non-ASCII output.
    const out = []
    const err = []
    let done = false

    const timer = setTimeout(() => {
      if (!done) {
        done = true
        child.kill()
        reject(new Error(`CLI timed out after ${Math.round(TIMEOUT_MS / 1000)}s`))
      }
    }, TIMEOUT_MS)

    const fail = (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(e instanceof Error ? e : new Error(String(e)))
    }

    child.on('error', fail)
    // Without this listener, a CLI that dies mid-write turns EPIPE into an uncaught
    // exception that takes the whole bridge down.
    child.stdin.on('error', fail)
    child.stdout.on('data', (c) => out.push(c))
    child.stderr.on('data', (c) => err.push(c))

    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      const text = Buffer.concat(out).toString('utf8').trim()
      if (code !== 0 && !text) {
        return reject(new Error(Buffer.concat(err).toString('utf8').trim() || `CLI exited ${code}`))
      }
      if (!text) return reject(new Error('CLI returned empty output'))
      resolve(text)
    })

    // Closing stdin matters in 'arg' mode too: CLIs that read stdin would hang.
    if (PROMPT_MODE === 'stdin') child.stdin.end(prompt, 'utf8')
    else child.stdin.end()
  })
}

/** A single ENOENT means the launcher could not be executed directly (typical on
 *  Windows, where npm installs a .cmd shim), not that the CLI is missing. */
async function ask(prompt, model) {
  try {
    return await runCli(prompt, model, false)
  } catch (e) {
    if (!/ENOENT/.test(String(e.message))) throw e
    log('spawn ENOENT — retrying through shell')
    return runCli(prompt, model, true)
  }
}

/** Flatten a chat transcript into one prompt. Roles are labelled only when there is
 *  more than the usual system + single user turn. */
function flatten(messages, systemField) {
  const list = Array.isArray(messages) ? messages : []
  const textOf = (c) =>
    typeof c === 'string'
      ? c
      : Array.isArray(c)
        ? c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('')
        : ''

  const systems = []
  if (typeof systemField === 'string' && systemField.trim()) systems.push(systemField.trim())
  else if (Array.isArray(systemField)) systems.push(textOf(systemField).trim())

  const turns = []
  for (const m of list) {
    const body = textOf(m?.content).trim()
    if (!body) continue
    if (m.role === 'system') systems.push(body)
    else turns.push({ role: m.role === 'assistant' ? 'Assistant' : 'User', body })
  }

  // Appended last so it outranks whatever the app asked for.
  const forced = LANGS[config.language]
  if (forced) systems.push(forced)

  const head = systems.filter(Boolean).join('\n\n')
  const conversation =
    turns.length <= 1
      ? turns.map((t) => t.body).join('\n\n')
      : turns.map((t) => `${t.role}: ${t.body}`).join('\n\n')

  return [head, conversation].filter(Boolean).join('\n\n---\n\n')
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

const send = (res, status, payload) => {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

const sendHtml = (res, html) => {
  const body = Buffer.from(html, 'utf8')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.length })
  res.end(body)
}

/** Single-shot SSE. A CLI has no token stream, so callers that require streaming
 *  receive the finished answer as one delta instead of an error. */
function sendOpenAiStream(res, model, text) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'access-control-allow-origin': '*',
  })
  const id = rid('chatcmpl')
  const frame = (delta, finish) =>
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created: now(),
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`
  res.write(frame({ role: 'assistant', content: text }, null))
  res.write(frame({}, 'stop'))
  res.write('data: [DONE]\n\n')
  res.end()
}

const T = {
  en: {
    title: 'cli-api-bridge',
    sub: 'Apps think they are talking to a local model. Your CLI answers.',
    running: 'running',
    okfail: 'ok / failed',
    avg: 'avg response',
    uptime: 'uptime',
    backend: 'backend',
    defaultModel: 'default model',
    language: 'reply language',
    langAuto: 'as the app asked',
    langKo: 'force Korean',
    langEn: 'force English',
    refresh: 'Refresh',
    stop: 'Stop',
    saved: 'saved',
    thTime: 'time',
    thClient: 'caller',
    thModel: 'model',
    thShape: 'shape',
    thMs: 'took',
    thResult: 'result',
    thBody: 'preview',
    empty: 'No requests yet.',
    failed: 'failed',
    chars: ' chars',
    confirm: 'Stop the bridge? Apps using it will get errors until it is restarted.',
    stopped: 'Stopped',
    stoppedHint: 'Start it again from your process manager, or by running server.mjs.',
    min: 'min',
    hour: 'h',
  },
  ko: {
    title: 'CLI API 브리지',
    sub: '앱들은 로컬 모델과 얘기하는 줄 안다. 실제로는 네 CLI가 답한다.',
    running: '돌아가는 중',
    okfail: '성공 / 실패',
    avg: '평균 응답',
    uptime: '켜둔 시간',
    backend: '두뇌',
    defaultModel: '기본 모델',
    language: '답변 언어',
    langAuto: '앱이 시킨 대로',
    langKo: '한국어로 강제',
    langEn: '영어로 강제',
    refresh: '새로고침',
    stop: '중지',
    saved: '저장됨',
    thTime: '시각',
    thClient: '부른 앱',
    thModel: '모델',
    thShape: '형식',
    thMs: '걸린 시간',
    thResult: '결과',
    thBody: '내용',
    empty: '아직 아무도 안 불렀다.',
    failed: '실패',
    chars: '자',
    confirm: '브리지를 중지한다. 이걸 쓰는 앱들은 다시 켤 때까지 답을 못 받는다.',
    stopped: '중지했다',
    stoppedHint: '다시 켜려면 프로세스 관리자에서 실행하거나 server.mjs를 직접 돌리면 된다.',
    min: '분',
    hour: '시간',
  },
}

const dashboard = () => {
  const t = T[UI_LANG]
  return `<!doctype html>
<html lang="${UI_LANG}"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${t.title}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; background:#0d0f12; color:#e8eaed; font:14px/1.6 ui-sans-serif,system-ui,"Malgun Gothic",sans-serif; }
  .wrap { max-width:1100px; margin:0 auto; padding:28px 20px 60px; }
  h1 { font-size:19px; margin:0 0 4px; letter-spacing:-.2px; }
  .sub { color:#8b929d; font-size:13px; margin-bottom:24px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:12px; margin-bottom:22px; }
  .card { background:#15181d; border:1px solid #232830; border-radius:10px; padding:14px 16px; }
  .k { color:#8b929d; font-size:12px; margin-bottom:5px; }
  .v { font-size:17px; font-weight:600; word-break:break-all; }
  .v.small { font-size:12px; font-weight:400; color:#c3c9d2; }
  .dot { display:inline-block; width:8px; height:8px; border-radius:50%; background:#3ecf6d; margin-right:7px; }
  .bar { display:flex; gap:10px; align-items:center; flex-wrap:wrap; margin-bottom:18px; }
  select,button { background:#1b1f26; color:#e8eaed; border:1px solid #2c323c; border-radius:7px; padding:7px 12px; font:inherit; cursor:pointer; }
  button:hover,select:hover { border-color:#3d4552; }
  button.danger { border-color:#4a2b2b; color:#ff9d9d; }
  .addr { background:#15181d; border:1px solid #232830; border-radius:8px; padding:10px 13px; font-family:ui-monospace,Consolas,monospace; font-size:13px; color:#9fd0ff; margin-bottom:18px; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th { text-align:left; color:#8b929d; font-weight:500; font-size:12px; padding:8px 10px; border-bottom:1px solid #232830; }
  td { padding:9px 10px; border-bottom:1px solid #1b1f26; vertical-align:top; }
  tr.bad td { background:#1e1416; }
  .mono { font-family:ui-monospace,Consolas,monospace; font-size:12px; color:#b9c0ca; }
  .snip { color:#8b929d; max-width:430px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .empty { color:#6b727d; padding:26px 10px; }
  .ok { color:#3ecf6d; } .no { color:#ff8080; }
</style></head><body><div class="wrap">
<h1><span class="dot"></span>${t.title}</h1>
<div class="sub">${t.sub}</div>
<div class="addr" id="addr">…</div>
<div class="grid" id="cards"></div>
<div class="bar">
  <span class="k" style="margin:0">${t.defaultModel}</span>
  <select id="model"></select>
  <span class="k" style="margin:0 0 0 8px">${t.language}</span>
  <select id="lang">
    <option value="auto">${t.langAuto}</option>
    <option value="ko">${t.langKo}</option>
    <option value="en">${t.langEn}</option>
  </select>
  <button id="refresh">${t.refresh}</button>
  <button id="stop" class="danger">${t.stop}</button>
  <span class="k" id="saved" style="margin:0"></span>
</div>
<table><thead><tr>
<th>${t.thTime}</th><th>${t.thClient}</th><th>${t.thModel}</th><th>${t.thShape}</th>
<th>${t.thMs}</th><th>${t.thResult}</th><th>${t.thBody}</th></tr></thead>
<tbody id="rows"><tr><td colspan="7" class="empty">${t.empty}</td></tr></tbody></table>
</div><script>
const T = ${JSON.stringify(T[UI_LANG])};
const $ = (s) => document.querySelector(s)
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])
const hhmm = (t) => new Date(t).toLocaleTimeString(undefined, { hour12: false })
const dur = (ms) => (ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : ms + 'ms')

async function load() {
  const s = await (await fetch('admin/state')).json()
  $('#addr').textContent = s.addresses.map((a) => 'http://' + a + '/v1').join('    ·    ')
  const up = Math.floor((Date.now() - s.stats.startedAt) / 60000)
  const avg = s.stats.ok ? Math.round(s.stats.totalMs / s.stats.ok) : 0
  $('#cards').innerHTML = [
    ['', '<span class="dot"></span>' + T.running],
    [T.okfail, s.stats.ok + ' / ' + s.stats.fail],
    [T.avg, s.stats.ok ? dur(avg) : '—'],
    [T.uptime, up < 60 ? up + T.min : Math.floor(up / 60) + T.hour + ' ' + (up % 60) + T.min],
    [T.backend, '<span class="v small">' + esc(s.backend) + '</span>'],
  ].map(([k, v]) => '<div class="card"><div class="k">' + k + '</div><div class="v">' + v + '</div></div>').join('')

  if (!$('#model').options.length) {
    $('#model').innerHTML = s.models.map((m) => '<option>' + esc(m) + '</option>').join('')
    $('#model').value = s.config.defaultModel
    $('#lang').value = s.config.language
  }

  $('#rows').innerHTML = s.recent.length
    ? s.recent.map((r) =>
        '<tr class="' + (r.ok ? '' : 'bad') + '"><td class="mono">' + hhmm(r.t) + '</td><td>' + esc(r.client) +
        '</td><td class="mono">' + esc(r.model) + '</td><td class="mono">' + esc(r.shape) +
        '</td><td class="mono">' + dur(r.ms) + '</td><td class="' + (r.ok ? 'ok' : 'no') + '">' +
        (r.ok ? r.replyChars + T.chars : T.failed) + '</td><td class="snip">' + esc(r.snippet) + '</td></tr>').join('')
    : '<tr><td colspan="7" class="empty">' + T.empty + '</td></tr>'
}

$('#refresh').onclick = load
const saveConfig = async (patch) => {
  await fetch('admin/config', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch) })
  $('#saved').textContent = T.saved
  setTimeout(() => ($('#saved').textContent = ''), 1500)
}
$('#model').onchange = (e) => saveConfig({ defaultModel: e.target.value })
$('#lang').onchange = (e) => saveConfig({ language: e.target.value })
$('#stop').onclick = async () => {
  if (!confirm(T.confirm)) return
  await fetch('admin/stop', { method: 'POST' }).catch(() => {})
  document.body.innerHTML = '<div class="wrap"><h1>' + T.stopped + '</h1><div class="sub">' + T.stoppedHint + '</div></div>'
}
load(); setInterval(load, 4000)
</script></body></html>`
}

const listeners = []

const handler = async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  const path = url.pathname.replace(/\/+$/, '') || '/'

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
    })
    return res.end()
  }

  if (req.method === 'GET' && path === '/') return sendHtml(res, dashboard())

  if (req.method === 'GET' && path === '/admin/state') {
    return send(res, 200, {
      addresses: listeners.map((l) => `${l.host}:${PORT}`),
      backend: CLI_BIN,
      cwd: WORK_DIR,
      models: MODELS,
      config,
      stats,
      recent,
    })
  }

  if (req.method === 'POST' && path === '/admin/config') {
    let patch = {}
    try {
      patch = JSON.parse((await readBody(req)) || '{}')
    } catch {
      return send(res, 400, { error: { message: 'invalid JSON' } })
    }
    if (typeof patch.defaultModel === 'string' && MODELS.includes(patch.defaultModel)) {
      config.defaultModel = patch.defaultModel
      log('default model ->', config.defaultModel)
    }
    if (typeof patch.language === 'string' && patch.language in LANGS) {
      config.language = patch.language
      log('forced language ->', config.language)
    }
    return send(res, 200, { ok: true, config })
  }

  if (req.method === 'POST' && path === '/admin/stop') {
    send(res, 200, { ok: true, stopping: true })
    log('stop requested from dashboard')
    return setTimeout(() => process.exit(0), 200)
  }

  // Every host app calls this to decide the connection is healthy.
  if (req.method === 'GET' && /\/(v1\/)?models$/.test(path)) {
    return send(res, 200, {
      object: 'list',
      data: MODELS.map((id) => ({
        id,
        object: 'model',
        type: 'model',
        created: now(),
        owned_by: 'local',
        display_name: id,
      })),
      has_more: false,
    })
  }

  if (req.method === 'GET' && path === '/health') {
    return send(res, 200, { ok: true, backend: CLI_BIN, cwd: WORK_DIR, models: MODELS, config })
  }

  const isChat = req.method === 'POST' && /\/chat\/completions$/.test(path)
  const isMessages = req.method === 'POST' && /\/messages$/.test(path)
  if (!isChat && !isMessages) {
    return send(res, 404, { error: { message: `no route for ${req.method} ${path}` } })
  }

  let body
  try {
    body = JSON.parse((await readBody(req)) || '{}')
  } catch (e) {
    return send(res, 400, { error: { message: `invalid JSON body — ${e.message}` } })
  }

  const model = typeof body.model === 'string' && body.model ? body.model : config.defaultModel
  const prompt = flatten(body.messages, body.system)
  if (!prompt) return send(res, 400, { error: { message: 'no message content' } })

  // Desktop apps rarely send a useful User-Agent; Electron's main process sends none.
  const client = req.headers['x-title'] || req.headers['user-agent'] || 'unnamed app'
  const shape = isMessages ? 'anthropic' : body.stream ? 'openai(stream)' : 'openai'
  const started = Date.now()
  let text
  try {
    text = await ask(prompt, model)
  } catch (e) {
    const ms = Date.now() - started
    remember({ t: Date.now(), client, model, shape, ms, ok: false, replyChars: 0, snippet: e.message })
    log('FAIL', model, e.message)
    return send(res, 502, { error: { type: 'upstream_error', message: e.message } })
  }
  const ms = Date.now() - started
  remember({
    t: Date.now(),
    client,
    model,
    shape,
    ms,
    ok: true,
    replyChars: text.length,
    snippet: text.replace(/\s+/g, ' ').slice(0, 160),
  })
  log('ok', model, `${text.length} chars`, `${ms}ms`, client)

  if (isMessages) {
    return send(res, 200, {
      id: rid('msg'),
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    })
  }

  if (body.stream) return sendOpenAiStream(res, model, text)

  return send(res, 200, {
    id: rid('chatcmpl'),
    object: 'chat.completion',
    created: now(),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  })
}

// One listener per address. A second bind that fails (interface not up yet) must not
// take the loopback listener down with it.
for (const host of [HOST, EXTRA_HOST].filter(Boolean)) {
  const srv = createServer(handler)
  srv.on('error', (e) => log(`bind failed ${host}:${PORT} — ${e.message}`))
  srv.listen(PORT, host, () => {
    listeners.push({ host })
    log(`listening http://${host}:${PORT}  (cli=${CLI_BIN} ${CLI_ARGS.join(' ')}, cwd=${WORK_DIR})`)
  })
}
