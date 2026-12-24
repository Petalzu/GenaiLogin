# Change Log

## [0.0.32] - 2026-12-24

- Update Copilot and standby model lists to include DeepSeek-V4.1-Flash-1214, Qwen4-35B-A3B-FP8 and PaddleOCR-VL-1.8-0.9B. Users can still remove retired presets.
- Pause background checks and retries after 30 minutes without client requests. Keep the local listener ready for the next request.
- Reduce dashboard redraws by reusing rows, batching usage updates and skipping unchanged snapshots from other windows. Connection controls still respond immediately.
- Batch history writes per window, limit concurrent file checks and refresh the history cache less often. Flush pending records on normal shutdown.
- Reduce copying by assembling fragmented uploads directly in the final buffer when the request length is known.

## [0.0.31-beta3] - 2026-12-10

- Retry temporary connection failures in the background and keep routine reconnects headless.
- Recheck the saved session after a Duo connection failure or MFA timeout and resume forwarding once GENAI verifies the session.

## [0.0.31-beta2] - 2026-12-03

- Keep routine logs focused on connection changes, errors and retry delays. Use visible diagnostics for browser navigation and stream formatting details.
- Reduce streaming overhead, speed up queued request cancellation, and release upstream connections and unread responses sooner.

## [0.0.31-beta1] - 2026-12-03

- Use recent session-check failures to guide pending retries during gateway outages. Verify new browser cookies while Edge closes and adopt them after GENAI confirms the session.

## [0.0.31-beta] - 2026-12-03

- Keep the sidebar stable through brief status timeouts and show connection preparation and health-check results.
- Let one unsent request wait through a short cooldown. Report the retry delay and distinguish model limits from gateway failures.

## [0.0.30] - 2026-12-01

- Share recent health checks during outages and honor server cooldowns across reconnects.

## [0.0.29] - 2026-11-24

- Keep quiet chat streams open with local heartbeats and detect transport failures sooner.
- Recheck the existing session after temporary authentication failures and respect `Retry-After`.

## [0.0.28] - 2026-11-23

- Remove the built-in drawing MCP. Retain image API and image-chat compatibility.
- Batch unchanged stream events, bound usage inspection, and share recovery after gateway or transport failures.

## [0.0.27] - 2026-11-20

- Restore the shared listener when its owner closes during login and let the remaining window prompt for explicit reconnection.
- Preserve the latest session and usage writes and reduce memory and decoding overhead for large responses.

## [0.0.26] - 2026-11-16

- Stable version with Agents-window support, cross-window account management, browser-session recovery and continuous reasoning streams.

## [0.0.26-beta.1] - 2026-11-05

- Start the bridge in Agents windows and transfer it between editor and Agents windows.
- Run visible diagnostics and manage credentials from any participating window. Improve login callback recovery and preserve reasoning IDs throughout a thinking block.

## [0.0.25] - 2026-11-05

- Keep Copilot thinking blocks continuous across empty control chunks and omit repeated reasoning metadata.

## [0.0.25-beta.1] - 2026-11-04

- Share connection controls across windows and restore the bridge when its owner exits. Reuse the saved session during handover.
- Reduce startup and background status costs through lazy loading and cached connection state.

## [0.0.25-beta] - 2026-11-04

- Keep reasoning blocks open across empty control deltas and preserve upstream reasoning metadata.

## [0.0.24] - 2026-10-29

- Track models in long chats and add the DeepSeek-V4.1-Flash-1017 preset. Display token totals in millions and add historical cost estimates.
- Cache usage history for faster dashboard startup and add configurable request and memory limits.
- Forward retry hints and request IDs, and update production dependencies for security fixes.

## [0.0.23]

- Use the same temporary headless Edge flow for automatic and manual connection. Resume the first request after login and back off temporary failures.

## [0.0.22]

- Distinguish session-check timeouts from MFA timeouts. Allow later requests to reconnect after a temporary check timeout.

## [0.0.21]

- Recover eligible temporary outages with bounded retries. Let Connect recover the session while preserving active streams and ignore errors from replaced sessions.

## [0.0.20]

- Start UMPASS from the GENAI home page and retry temporary gateway failures before credential submission.

## [0.0.19]

- Recognize the Open WebUI sign-in redirect during session checks.

## [0.0.18]

- Start the bridge on standby and share on-demand sign-in. Run browser login in a temporary process and load feature modules on demand.
- Add a built-in drawing MCP with Qwen Image previews and local saving.

## [0.0.17]

- Add the OpenAI-compatible image endpoint and preserve image generation through chat. Remove the Qwen Image preset from the chat picker.

## [0.0.16]

- Publish the first Marketplace version and the final GitHub Release.

## [0.0.15]

- Distinguish temporary health failures from session expiry and adapt checks to recent activity.
- Save cookies and per-window usage in the background. Show login phases and recovery actions in the dashboard.

## [0.0.14]

- Move to the `Petalzu.genai-login` extension ID and show the version in the dashboard.

## [0.0.13]

- Add visible Edge diagnostics and support Duo device confirmation after phone approval.

## [0.0.12]

- Add per-model usage, cache, and estimated costs, including DeepSeek peak and off-peak pricing.

## [0.0.11]

- Persist historical request and token totals across disconnects and credential clearing. Improve stream handling.

## [0.0.10]

- Add Copilot model management, configurable bridge port and idle timeout, and more reliable stream cancellation.

## [0.0.8]

- Replace the sidebar tree with a Webview dashboard for connections and usage. Serialize session keepalive and persist refreshed cookies.
