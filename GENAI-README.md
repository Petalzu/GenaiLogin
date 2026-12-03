# GENAI Login

Use your authorized University of Macau UMPASS account with local OpenAI-compatible clients and GitHub Copilot. GENAI Login is an independent community extension, not a university product. It follows the UMPASS and Duo verification flow.

## Install and connect

1. Install [GENAI Login](https://marketplace.visualstudio.com/items?itemName=Petalzu.genai-login) in desktop VS Code 1.110 or later. Microsoft Edge must be installed on the client machine. Node.js and npm are not required.
2. Open **GENAI Login** in the activity bar. Select **账号设置** (**Save account and password**). Credentials and cookies are kept in VS Code SecretStorage, not in your client settings.
3. For Copilot, run **GENAI Login: Manage Copilot models** and select chat presets for the current Profile. Adding and removing are separate, confirmed operations; a backup is created first. For other clients, set the base URL to `http://127.0.0.1:58379/v1` and the API key to `local-browser-session`. Use your configured port if different.
4. Send a chat or image request and wait for Duo to connect and return to GENAI. The original request waits for the shared login. Allow enough time in the client; cancelling the request does not cancel another client's login. You can also select **连接 GENAI** to sign in first.

**待命** means the port is listening, not that you are logged in. Model discovery on standby does not start authentication. The first generation request opens a temporary headless Edge helper to check saved cookies. A valid session skips UMPASS/MFA; otherwise the helper follows the official sign-in flow and closes after verification. If credentials are missing, VS Code prompts for them. Device confirmation is not MFA approval; use the extension only on a trusted machine.

## Manage the connection

| Action | Effect |
| --- | --- |
| **Disconnect** | Cancels active requests and health checks across participating windows. The listener returns to standby; the next authorized chat or image request can reconnect. Credentials and history are kept. |
| **Clear saved credentials and session** | Requires confirmation, disconnects, and removes the local credentials and cookies. Does not clear history or revoke the server-side session. |
| **重新连接** | Retries a blocked or failed session. You do not need to disconnect healthy streams or clear credentials first. |
| **可见诊断** | Opens visible Edge for troubleshooting. Inspect the current verification step; the diagnostic browser stays open until disconnect. |

Use any up-to-date participating window for these actions. Account prompts appear in the invoking window. Saving or clearing credentials pauses new authentication; cancelling leaves the connection unchanged. If the connection changed while you were entering details, retry from the current state.

## Agents window without an editor

In desktop versions with an Agents window, keep the extension enabled in the same Profile and use the same port. Use the Command Palette if there is no activity bar. No open folder or separate background service is needed.

One window holds the port. If it closes, an open peer normally detects that at its next two-second check. A peer that observed an active session verifies the saved session without triggering MFA. If verification was interrupted or the saved session is invalid, the new owner listens but returns `401` until you explicitly connect. Requests from the closing window are not replayed. Closing every window stops the service.

After an update, finish active requests and reload **all** participating editor and Agents windows. Marketplace handles updates; enable **Auto Update** in VS Code if desired. A normal cold start stays on standby, even after a previously connected session.

## Image generation

Direct clients can send a `prompt`, optional `size` (default `1024x1024`) and `n` (1–6) to `/v1/images/generations` with `model: qwen-image-2.1`. The platform selects the actual engine. The bridge returns `data[].b64_json` with a 20 MiB limit on decoded image data per request. The seven Copilot presets are for chat.

The built-in drawing MCP was removed in 0.0.28. Previously saved images remain in `generated-images` in the extension data directory.

## Session health

While connected, only the window that owns the bridge port sends session checks. A healthy session normally gets one check after two idle minutes (30 per hour), or one every five minutes during continuous activity (12 per hour). Standby sends zero. Known token expiry can bring a check forward. Routine check failures back off from 30 seconds to five minutes. A gateway or transport failure on a user request can trigger one shared recovery check with faster backoff. Reconnect reuses a recent verified session and respects the scheduled retry. A confirmed `401` can start authentication.

For a quiet streaming chat, the bridge sends an SSE comment to the local client every 15 seconds once the upstream has returned successful SSE headers. These comments generate zero upstream HTTP requests. With the default `idleTimeoutSeconds` of `0`, the bridge continues waiting for headers or data. Upstream and client timeouts still apply. A stream that actually breaks reports the interruption and leaves any partial output with the client.

When a generation returns `429`, `502`, `503`, or `504`, or the connection fails before response headers arrive, the bridge defers new requests for that model and endpoint. `Retry-After` reports the remaining cooldown, using the later deadline when the provider supplies two retry hints. A `429` also postpones background session checks (30 seconds when the provider gives no delay). One unsent request per affected model and endpoint can wait through up to 30 seconds of cooldown. Longer provider delays are returned in both the error message and `Retry-After`. A local cooldown reports `429` for a provider rate limit and `502` for a gateway or connection failure. The original provider response retains its status and body.

If a generation fails and two consecutive session checks also find the gateway unavailable, the waiting request gives the existing session checks up to five minutes in total, including its model cooldown. A successful check or reauthentication lets it try the model once. If checks are still unavailable at the deadline, it can make one attempt when the model is eligible. Cancelling the request or disconnecting the bridge cancels the wait. A request already sent to the provider can have generated output even after a socket reset, so the bridge does not replay it on a transport or gateway failure.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Login stalls, or verification requires attention (`401`) | Select **连接 GENAI** and wait for Duo to return to GENAI. If the page stalls, use **可见诊断** to see where verification is waiting. |
| Duo MFA connection fails | The bridge checks the saved session when available. Retry the model request after it recovers. If the session is rejected, restore network access to Duo, select **重新连接** or **连接 GENAI**, and wait for the verification redirect. |
| Temporary upstream failure (`503`, `no healthy upstream`) or rate limit (`429`) | Wait for `Retry-After` before retrying the affected model. A healthy session can coexist with an unavailable model provider. If a stream was interrupted, review its partial output before resending. |
| Local bridge busy or queue timed out (`503`) | Wait for an active request or cancel an unused stream. Defaults: 32 active, 64 waiting, 128 MiB reserved for request bodies and a 60-second queue deadline. Increasing limits does not increase university quotas. See [settings](README.md#settings). |
| Port in use or remote client cannot connect | Check the local port, not the SSH host's loopback. If another application owns it, change `genai-login.port`, reload participating windows, and update client URLs. Do not expose or forward the port to untrusted networks. |
| Cookie-storage warning | Live requests may continue, but a later reload may require sign-in. Clearing credentials is not a remedy for a temporary network error. |

For diagnostics, open **View > Output > GENAI Login**. Share only sanitized stages or transport codes, never passwords, cookies, callback URLs or conversation content.

## Usage and cost estimates

Requests count even when GENAI provides no usable token counts. Unknown usage is not estimated; images have no invented tokens. Per-window history survives disconnects and credential clearing. [Reference costs](PRICING.md) are estimates, not university charges. See the [project README](README.md) for configuration and development.
