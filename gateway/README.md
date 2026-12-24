# Gateway development

Start with the [Windows build instructions](../README.md) and [local checks](../CONTRIBUTING.md).

| Path | Responsibility |
| --- | --- |
| src/main.rs, src/config.rs | CLI dispatch, validated settings and platform data paths |
| src/server.rs | Loopback checks, request admission and forwarding |
| src/auth.rs, auth/ | OS keyring, Node helper and isolated Edge verification |
| src/stats.rs | JSON and SSE usage parsing, local usage records |
| models.json | Model IDs embedded at compile time |
| gui/src | TypeScript desktop UI |
| gui/src-tauri | Native commands, process ownership and Windows packaging |
| tests/, auth/test/, gui/test/ | Rust, authentication and simulated desktop checks |

## Development

Run `cargo build --locked --manifest-path gateway/Cargo.toml` before `npm run tauri --prefix gateway/gui -- dev` from the root. The development UI looks for the debug gateway. Rebuild after changing the Rust server. For Windows distribution use `package:windows` so the release executable and authentication runtime are included together.

Keep the upstream on the official GENAI origin. Desktop and CLI use the same settings and platform credential store. The GUI communicates with the local process over loopback. The account password is entered through native commands or the CLI prompt. The Node helper takes input over stdin. Do not log this stream or its output. Browser authentication requires the official UMPASS and Duo flow.

## Testing boundaries

The UI test drives the compiled frontend in Edge with simulated Tauri commands. It checks retry, port display, copying, account focus and failed autostart updates. It does not exercise a real account, an installed package or the upstream service. For a desktop smoke test use an unused port, confirm the window reaches standby, then close it and verify the models endpoint still works. Reopen the app, exit through the tray menu and confirm the owned child exits.
