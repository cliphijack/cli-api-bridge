# cli-api-bridge

**Give a local CLI an OpenAI/Anthropic-compatible HTTP API, so apps that only accept an API key can use it.**

A lot of desktop apps have exactly one way to reach a model: a settings screen asking for a
base URL and an API key. If the tool you actually want to use is a command-line program, there
is no key to paste — so you either fork the app or give up.

This is ~500 lines of dependency-free Node that sits in the middle. The app sends a normal
chat-completions request; the bridge runs your CLI, takes what it prints, and returns it in the
shape the app expects. **The app is never modified**, so it keeps receiving upstream updates.

```
    app  ──(POST /v1/chat/completions)──▶  cli-api-bridge  ──(stdin)──▶  your-cli
         ◀──────(OpenAI JSON)────────────                  ◀──(stdout)──
```

## Requirements

Node 18+ and a CLI that reads a prompt and prints an answer. Nothing else — no npm install.

## Quick start

```bash
git clone https://github.com/<you>/cli-api-bridge
cd cli-api-bridge
CLI_BIN=claude node server.mjs
```

Then open `http://127.0.0.1:8787/` for the dashboard, and point your app at:

```
Base URL : http://127.0.0.1:8787/v1
Model    : auto
API key  : (leave empty — any value is accepted and ignored)
```

## Configuration

Everything is environment variables; there is no config file.

| Variable | Default | What it does |
| --- | --- | --- |
| `CLI_BIN` | `claude` | The executable to run. On Windows, point this at the real `.exe` (see Gotchas). |
| `CLI_ARGS` | `-p` | Fixed arguments, space-separated. |
| `CLI_MODEL_FLAG` | `--model` | Flag used to pass the model through. Empty string disables model forwarding. |
| `PROMPT_MODE` | `stdin` | `stdin` pipes the prompt in. `arg` appends it as the last argument. |
| `MODELS` | `auto,claude-opus-5,claude-sonnet-5,claude-haiku-4-5` | Comma-separated ids advertised on `/v1/models`. `auto` means "pass no model flag". |
| `DEFAULT_MODEL` | first entry of `MODELS` | Used when the app sends no model, or one that is not in the list. |
| `FORCE_LANGUAGE` | `auto` | `auto`, `ko`, or `en`. See "Forcing the reply language". |
| `PORT` / `HOST` | `8787` / `127.0.0.1` | Main listener. |
| `EXTRA_HOST` | — | A second address to bind, e.g. a private VPN IP so other machines can reach the dashboard. |
| `WORK_DIR` | cwd | Working directory for the CLI. Useful if your CLI reads project context from disk. |
| `TIMEOUT_MS` | `180000` | Kills the CLI if it runs longer. |
| `UI_LANG` | `en` | Dashboard language. `en` or `ko`. |

### Presets

```bash
# Claude Code
CLI_BIN=claude CLI_ARGS='-p' CLI_MODEL_FLAG='--model' node server.mjs

# Codex CLI (takes the prompt as an argument, ignores stdin)
CLI_BIN=codex CLI_ARGS='exec --skip-git-repo-check' PROMPT_MODE=arg \
  CLI_MODEL_FLAG='' MODELS=auto node server.mjs

# Gemini CLI
CLI_BIN=gemini CLI_ARGS='-p' CLI_MODEL_FLAG='-m' MODELS=auto,gemini-2.5-pro node server.mjs

# Anything else that reads stdin and prints an answer
CLI_BIN=./my-script.sh CLI_ARGS='' CLI_MODEL_FLAG='' MODELS=auto node server.mjs
```

## Endpoints

| Route | Purpose |
| --- | --- |
| `POST /v1/chat/completions` | OpenAI shape. Honours `stream: true`. |
| `POST /v1/messages` | Anthropic shape, for apps whose "Claude" provider lets you override the base URL. |
| `GET /v1/models` | Model list. Most apps call this for their "test connection" button. |
| `GET /health` | Liveness plus current config. |
| `GET /` | Dashboard. |

Authentication headers are accepted and ignored — the bridge is meant to be reachable only from
places you already trust.

## Dashboard

`http://127.0.0.1:8787/` shows the addresses to paste into apps, success/failure counts, average
response time, and a live table of the last 100 requests: which app called, which model, how long
it took, and a preview of the answer. You can change the default model and the forced reply
language from here; both apply immediately.

The table lives in memory and resets when the bridge restarts.

### Forcing the reply language

Some apps never put a language instruction in their prompt, so the answer simply follows whatever
language the app's source material happened to be in. Since you cannot edit the app, the bridge
appends the instruction at the end of the system block, where it outranks the app's own wording.
Set it to `as the app asked` when you do not need it.

## What works, what does not

**Works** — one-shot generation of any kind (drafting, summarising, classifying, translating,
rewriting), both request shapes, apps that require streaming (the finished answer is delivered as
a single SSE delta), non-ASCII text.

**Does not work**

- **Tool calling / function calling.** A CLI has no way to express it.
- **Image input.** Only text is forwarded.
- **Real token accounting.** `usage` fields are returned as zero. Apps that meter or bill from
  them will read zero.
- **Token-by-token streaming.** The answer arrives in one piece.

If an app refuses to work, it is almost always one of these four.

## Security

**Bind to loopback, or to a private network interface you control. Never `0.0.0.0`.**

The bridge does not authenticate requests, and anything that can reach it can spend whatever
capacity your CLI has. Use `EXTRA_HOST` only for a private VPN address (Tailscale, WireGuard,
etc.), never a public one. If you need it reachable from elsewhere, put it behind something that
does authentication.

**Use only CLIs you are entitled to use this way.** This project does not bundle, proxy, or
provide access to any vendor's service — it runs a program that is already installed on your
machine, under your own account. Check the terms of whatever CLI you point it at, especially
before exposing the bridge to other people. Sharing access with others is very likely to violate
a consumer subscription's terms; keep it to yourself.

Whatever runs behind the bridge shares one pool of capacity with your own use of that CLI. An app
polling on a short interval will consume it steadily — check the app's automation settings before
leaving it running.

## Gotchas

These all came out of getting a real Electron app onto the bridge.

1. **On Windows, a globally npm-installed CLI is a `.cmd` launcher.** `spawn()` without a shell
   cannot execute it and fails with `ENOENT`. The bridge retries once through a shell, but the
   reliable fix is to point `CLI_BIN` at the real executable, e.g.
   `%APPDATA%\npm\node_modules\<pkg>\bin\<cli>.exe`.
2. **Decode CLI output once, at the end.** Calling `toString()` per stdout chunk splits UTF-8
   multibyte characters across chunk boundaries and corrupts non-ASCII text. The bridge collects
   Buffers and decodes after the process closes.
3. **Attach an error listener to `child.stdin`.** If the CLI dies mid-write, the resulting EPIPE
   becomes an uncaught exception and takes the whole server down.
4. **Loopback is invisible from anywhere else.** On a headless machine, binding only `127.0.0.1`
   means you can never open the dashboard. That is what `EXTRA_HOST` is for.
5. **Do not edit a running app's settings file to point it here.** Desktop apps hold settings in
   memory and rewrite the file on save, so your edit is either lost or clobbers what the user was
   typing. Type the address into the app's own settings screen. Related: writing that file with
   PowerShell's `Set-Content -Encoding UTF8` adds a BOM, which some apps treat as a corrupt config
   and silently replace with defaults — use
   `[IO.File]::WriteAllText($f,$json,(New-Object Text.UTF8Encoding($false)))`.
6. **Check whether the app's base URL is actually editable.** Some apps hardcode a vendor URL for
   their first-party provider and only expose a base URL field on the "local model" or "custom"
   option. Pick the editable slot.

## Running it as a service

There is nothing to daemonise — it is a single process. Use whatever your OS already has:
`systemd` on Linux, a LaunchAgent on macOS, or a Task Scheduler task with an *At log on* trigger on
Windows. On Windows, put the environment variables in a small `.cmd` file and point the task at
that file rather than passing them as task arguments.

## License

MIT
