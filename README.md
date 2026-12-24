# GENAI Login · Local gateway

[Standalone gateway](https://github.com/Petalzu/GenaiLogin/tree/main) · [VS Code](https://github.com/Petalzu/GenaiLogin/tree/vscode) · [DeepSeek Harness](https://github.com/Petalzu/GenaiLogin/tree/deepseek-harness)

An independent community desktop app and command-line reverse proxy for the University of Macau GENAI service. Connect local OpenAI-compatible clients without running an editor. Use an authorized UMPASS account and complete Duo verification. This project is unaffiliated with the university.

## Choose a branch

| Branch | What runs | Default loopback port |
| --- | --- | --- |
| [main](https://github.com/Petalzu/GenaiLogin/tree/main) | Rust gateway and Tauri desktop app | 58379 |
| [vscode](https://github.com/Petalzu/GenaiLogin/tree/vscode) | VS Code extension with Copilot integration | 58379 |
| [deepseek-harness](https://github.com/Petalzu/GenaiLogin/tree/deepseek-harness) | DeepSeek-only Harness plugin | 58380 |

Each checkout is self-contained. If you run the VS Code bridge too, set one of the listeners to a different port. The extension's release history is on [vscode](https://github.com/Petalzu/GenaiLogin/blob/vscode/CHANGELOG.md).

## Quick start on Windows

Version 0.0.1 is a development build. Install Rust with the MSVC toolchain, Visual Studio C++ Build Tools and Windows SDK, Node.js 24 with npm, Microsoft Edge and WebView2. Run these commands from the repository root.

```sh
npm ci --prefix gateway/auth
npm ci --prefix gateway/gui
npm run package:windows --prefix gateway/gui
```

Find the MSI and NSIS installers in `gateway/gui/src-tauri/target/release/bundle/`. Keep Node.js on PATH and Edge installed on the machine running the app. The Windows packages include the authentication scripts and their npm dependencies. The desktop app has not been validated on Linux or macOS.

1. Open **GENAI Login**. **待命** means the local listener is ready. If the listener fails to start, check for a port conflict and restart the app.
2. Open **UMPASS 账号**, save your credentials to the system keyring and select **连接 GENAI**. Complete Duo when prompted.
3. Use **复制地址** to copy the Base URL into your client. The default is `http://127.0.0.1:58379/v1`. Use `local-browser-session` as the compatibility key. List available IDs with the models endpoint.
4. **断开** returns to standby and keeps the saved session. Closing the window leaves the listener in the system tray and releases the WebView. Click the tray icon or start the program again to restore it. Choose **退出网关** to stop the app and its own gateway. A separately started CLI process keeps running.

## Background mode

Start `genai-login-gui.exe --background` to run without opening a window. In **账号与设置** you can opt into silent startup at sign-in. Run `genai-login-gui.exe --quit` to exit the running desktop instance. Quitting interrupts active requests.

## CLI and API

For a development session install the auth dependencies above, then run the following in separate terminals. The password prompt reads from the terminal.

```sh
cargo run --locked --manifest-path gateway/Cargo.toml -- credentials set YOUR_UMPASS_USERNAME
cargo run --locked --manifest-path gateway/Cargo.toml -- serve
```

```sh
curl -H "Authorization: Bearer local-browser-session" http://127.0.0.1:58379/v1/models
```

The CLI supports `--port`, `status`, `connect`, `disconnect`, `credentials clear` and `autostart status`. For a custom CLI port, pass the same port to control commands. A standalone release binary expects the `auth/` directory beside it, or an absolute path to the trusted helper in `GENAI_LOGIN_AUTH_HELPER`.

| Endpoint | Purpose |
| --- | --- |
| GET /v1/models | Local [model catalog](gateway/models.json), available in standby |
| POST /v1/chat/completions | JSON or streaming chat |
| POST /v1/images/generations | Image generation |

The listener is for trusted local clients. The shared compatibility key is public. Never expose this port externally. Real login and upstream model availability require separate verification.

[Architecture](gateway/README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT](LICENSE)

## Windows signing

Local builds are unsigned. Windows can display an unknown publisher warning. Do not turn off system security settings. For a trusted Windows x64 build, install the Windows SDK signing tools, make SignTool available on PATH, and use a code signing certificate already trusted by the target systems. After installing both sets of npm dependencies above, use PowerShell 7 from the repository root.

```powershell
./gateway/gui/scripts/package-signed.ps1 -Thumbprint $env:GENAI_SIGN_THUMBPRINT -TimestampUrl $env:GENAI_TIMESTAMP_URL
```

The script uses the current user's personal certificate store, checks the selected certificate, stages a signed gateway, and requests Tauri signing and timestamping for the GUI and installers. It requires a valid signature and timestamp for all four outputs. Keep signing keys outside this repository. A valid signature identifies the publisher but does not guarantee SmartScreen reputation.
