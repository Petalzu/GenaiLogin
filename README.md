# GENAI DeepSeek for DeepSeek Harness

[Standalone gateway](https://github.com/Petalzu/GenaiLogin/tree/main) · [VS Code](https://github.com/Petalzu/GenaiLogin/tree/vscode) · [DeepSeek Harness](https://github.com/Petalzu/GenaiLogin/tree/deepseek-harness)

A DeepSeek Harness bundle that ports the GENAI Login VS Code extension to the DSH Web client. It signs in to the University of Macau GENAI service with UMPASS and Duo, runs a local OpenAI-compatible bridge, exposes **only DeepSeek models** to DSH and direct clients, and renders the same usage dashboard inside the DSH sidebar.

This is an independent community project, not a university product. Use an authorized UMPASS account and follow the university's usage policies.

## What it does

- **UMPASS / Duo sign-in** — a temporary headless Microsoft Edge helper checks the saved session and completes the official sign-in flow when needed. The optional **可见诊断** action opens a visible Edge window and keeps it until disconnect.
- **DeepSeek-only bridge** — `http://127.0.0.1:58380/v1` is available while DSH is running. `/v1/models` lists only `DeepSeek-V4.1-Flash-1214`; `/v1/chat/completions` rejects every non-DeepSeek model before upstream I/O. `/v1/images/generations` and image chat are intentionally absent because they use non-DeepSeek models.
- **DSH model route** — the plugin registers the `genai` provider with one model, `DeepSeek-V4.1-Flash-1214`, and uses DSH's own LLM runtime. No Copilot configuration is involved. The `genai` route registered by this bundle takes precedence over the older manual `llm-pi-ai` dictionary entry while the bundle is enabled.
- **Same dashboard** — the **GENAI DeepSeek** sidebar entry opens the same status, live metric cards, model request list, action tiles, history bar, and hover breakdowns as the VS Code extension. It adds modals for port, credentials, clear confirmation, DeepSeek model/default selection, and sanitized logs.
- **Usage and history** — tokens, cache hit rate, and estimated USD costs are recorded per model and survive restarts. History is cumulative and independent of disconnects and credential clearing. Live stats reset on disconnect. Costs are reference estimates, not university bills.
- **Standby and recovery** — the listener stays on standby until the first chat request or **连接 GENAI**. After 30 minutes without client requests, background checks and retries stop and the listener returns to standby. The next request can reconnect. Temporary authentication and gateway failures use bounded backoff; a 401 during forwarding triggers one reauthentication attempt and one retry. A second 401 requires an explicit reconnect.

## Install and use

1. In DSH, open **Plugins** → **Add plugin**, enter the absolute path to the root of the `deepseek-harness` branch checkout (run `npm ci` there first), and install it. The bundle is installed as a local linked package. It requires DSH `0.3.0-rc.4` or a compatible `0.3.x` release.
2. Ensure Microsoft Edge is installed on the same machine. Open the **GENAI DeepSeek** entry in the sidebar.
3. Select **账号设置** and save the UMPASS account and password. Credentials are stored as DSH credential records, not in plugin configuration or logs. Saving clears the old cookie and disconnects the current session.
4. Select **连接 GENAI** to start sign-in, or send a chat request to the `genai` DeepSeek model and let the bridge connect automatically. Complete UMPASS and Duo verification in Edge. The temporary Edge closes after GENAI verifies the session.
5. Starting this plugin preserves your current default model. The default model is `genai` / `DeepSeek-V4.1-Flash-1214` when the profile already selects it. Open **DeepSeek 模型** to inspect the model and, if needed, select **设为 DSH 默认模型**. The model selector only offers this one DeepSeek model through this bundle.
6. For direct clients, use the Base URL `http://127.0.0.1:58380/v1` (or the configured port) and API key `local-browser-session`. The bridge accepts only loopback clients and rejects browser origins.

## Actions

| Action | What it does |
| --- | --- |
| **设置端口** | Changes the local listener port (1024–65535). Rebinds the listener and the `genai` model route; disconnects the current session. Update direct clients' Base URL after a change. |
| **DeepSeek 模型** | Shows the single supported model, current DSH default model, Base URL, and compatibility key. Sets the DSH default model to `genai` / `DeepSeek-V4.1-Flash-1214`. |
| **连接 GENAI** / **重新连接** | Starts a normal headless Edge sign-in. When credentials are missing, the dashboard opens **账号设置** instead. |
| **账号设置** | Saves a UMPASS account and password, clears the old cookie and disconnects. |
| **断开连接** | Cancels active requests and checks, returns to standby, and keeps credentials, cookies, and history. |
| **清除数据** | Confirms, disconnects, and deletes the saved account and cookie. History is kept; the server-side session is not revoked. |
| **可见诊断** | Opens a visible Edge window for troubleshooting and keeps it until disconnect. |

## Settings and data

Non-secret settings are stored in `$DSH_HOME/storages/genai-deepseek/settings.json`:

| Key | Default | Meaning |
| --- | ---: | --- |
| `port` | `58380` | Loopback listener port (1024–65535). |
| `idleTimeoutSeconds` | `0` | Upstream inactivity timeout for new requests; `0` disables it. Paused during authentication. |
| `maxConcurrentRequests` | `32` | Active requests, including login waits and streaming. |
| `maxQueuedRequests` | `64` | FIFO waiting slots; excess requests receive HTTP 503 with `Retry-After`. |
| `maxBufferedRequestMiB` | `128` | Request-body reservation, including assembly copies. Individual uploads are limited to 20 MiB. |
| `queueTimeoutSeconds` | `60` | Maximum admission wait, separate from login and upstream timeouts. |

The five non-port limits are read when the admission controller is first created. Restart the bundle row or DSH after editing them manually. The dashboard's **设置端口** action updates the port immediately.

Usage history is stored under `$DSH_HOME/storages/genai-deepseek/usage-history/` in per-window `usageHistory.window.v3.<id>.json` files plus a derived `usageHistory.total.v1.json` cache. Corrupt records are preserved and skipped. No history is uploaded anywhere.

Credentials and cookies are stored in DSH's credential store as the records `genai-deepseek/account` and `genai-deepseek/session`. Saving requires the DSH credential service. Older local fallback files are neither read nor deleted. If you previously used a fallback, re-enter the account and securely retire the old file. Logs contain only stages, status codes, and transport error categories — never credentials, cookies, callback URLs, or conversation content.

## DeepSeek-only behavior

- Only model IDs matching DeepSeek are accepted by the bridge. The bundled catalog has exactly one model: `DeepSeek-V4.1-Flash-1214`.
- `/v1/models` always returns the DeepSeek-only list, including on standby and when connected.
- The `genai` DSH model route exposes one model with context window 917,504, output cap 131,072, text/image input, and reasoning efforts `off`, `low`, `medium`, `high`, `max` (default `max`).
- DeepSeek-V4.1-Flash-1214 is priced with the existing DeepSeek-V4.1-Flash reference rates: USD 0.15 input, 0.003 cached input, 0.60 output per 1M tokens; peak multiplier 2 during UTC weekdays 01:00–04:00 and 06:00–10:00. This is an estimate for continuity with the extension, not a university quote.
- Image generation and non-DeepSeek chat models are intentionally not supported.

## Development and verification

Use Node.js 24 and Edge. Run `npm ci` before building. The browser fixture uses a simulated DSH host to test clipboard operations, dialog focus, port validation and responsive layouts. It does not contact GENAI.

The shared connection core (`src/auth.cjs`, `src/browser-auth.cjs`, `src/bridge-stream.cjs`, `src/stats.cjs`, `src/upstream.cjs`, and `src/legacy-extension.cjs`) is adapted from the VS Code extension with a small VS Code compatibility shim. The DSH host wrapper is `src/host.cjs`; the browser half is built from `src/client.template.js` and `src/client.css` into `client.js`.

| Command | What it checks |
| --- | --- |
| `npm run build` | Rebuilds `client.js` from the client template and CSS. |
| `npm run lint` | Syntax-checks the host and client artifacts. |
| `npm test` | Checks model policy, the configured provider, and the loopback catalog with a temporary host. |

Tests use temporary storage and a free loopback port. They do not authenticate or contact the university service.

To reload after changing plugin files, switch the bundle row off and on in **Plugins**, or install again if needed. The local directory is linked, so rebuild `client.js` before reloading the Client half.
