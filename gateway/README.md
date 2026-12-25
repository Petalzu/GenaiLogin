# Gateway development

Start with the [desktop downloads](../README.md) and [native build and release instructions](../CONTRIBUTING.md).

| Path | Responsibility |
| --- | --- |
| src/main.rs, src/config.rs | CLI dispatch, validated settings and platform data paths |
| src/server.rs | Loopback checks, request admission and forwarding |
| src/auth.rs, auth/ | OS keyring, Node helper and isolated Edge or Chrome verification |
| src/stats.rs | JSON and SSE usage parsing, local usage records |
| models.json | Model IDs embedded at compile time |
| gui/src | TypeScript desktop UI |
| gui/src-tauri, gui/scripts | Native commands, process ownership, desktop packaging and verification |
| tests/, auth/test/, gui/test/ | Rust, authentication and simulated desktop checks |

## Development

Run `cargo build --locked --manifest-path gateway/Cargo.toml` before `npm run tauri --prefix gateway/gui -- dev` from the root. The development UI looks for the debug gateway. Rebuild after changing the Rust server. Use `package:desktop` for distribution. It includes the native gateway, authentication scripts and a private Node.js runtime with its license.

Keep the upstream on the official GENAI origin. Desktop and CLI use the same settings and platform credential store. The GUI communicates with the local process over loopback. The account password is entered through native commands or the CLI prompt. The Node helper takes input over stdin. Do not log this stream or its output. Browser authentication requires the official UMPASS and Duo flow.

## Usage statistics

The desktop dashboard counts authorized chat and image requests, including failures and cancellations. The model chart shows cumulative request or reported token shares. Hourly counters cover up to 168 hours. The seven-day view groups those counters into six-hour intervals. The newest 100 request summaries include model, type, status, timing and reported token counts. Missing usage is displayed as a dash. First-byte time measures the first upstream body bytes and may include authentication and queueing.

Local status 499 denotes cancellation. A stream error may be counted as 502 even after an initial HTTP 200. Success rate and average duration cover classified records only. Older cumulative totals remain available without inventing timestamps or outcomes. The local history excludes prompt text, response bodies and credentials.

The trend chart pairs total, input or output tokens with the cache hit rate on a separate 0–100% axis. The rate divides cached input tokens by input tokens from requests reporting cache data. Each interval uses summed counts. Missing cache reports and zero denominators leave gaps.

## Testing boundaries

The UI test drives the compiled frontend in Edge or Chrome with simulated Tauri commands. It checks retry, port display, copying, account focus and failed autostart updates. It does not exercise a real account, an installed package or the upstream service. For a desktop smoke test use an unused port, confirm the window reaches standby, then close it and verify the models endpoint still works. Reopen the app, exit through the tray menu and confirm the owned child exits.
