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

## Download the desktop app

Download **GenaiLogin** from [GitHub Releases](https://github.com/Petalzu/GenaiLogin/releases). Desktop tags start with `GenaiLogin-v`. Releases with only a VSIX belong to the VS Code extension.

| System | Choose one download | How to start |
| --- | --- | --- |
| Windows x64 | `windows-x64-setup.exe`, `.msi` or `.zip` | Run an installer or extract the entire ZIP and open `genai-login-gui.exe`. WebView2 is required. |
| macOS, Apple silicon | `macos-arm64.dmg` | Drag GENAI Login into Applications and open it there. |
| macOS, Intel | `macos-x64.dmg` | Drag GENAI Login into Applications and open it there. |
| Linux x64 | `.deb` or `.AppImage` | Install the Debian package or mark the AppImage executable and open it. Use a desktop with an unlocked Secret Service keyring. |

Desktop release packages include Node.js and the login helper. You need a standard installation of Microsoft Edge or Google Chrome for sign-in. No compiler or editor is needed. Linux builds target Ubuntu 24.04. The AppImage may require FUSE 2. macOS builds target 13.5 or later.

Check the filename and SHA-256 against `SHA256SUMS.txt` in the same release. The automated builds have no trusted publisher signature or Apple notarization. Your system may warn or block the download. Keep system security protections enabled.

## First connection

1. Open **GENAI Login**. **待命** means the local listener is ready. Use **账号与设置 → 监听端口** to choose a port from 1024 to 65535, even if the default port is occupied. Select **应用** to verify and save the new listener. This interrupts existing requests on the previous desktop listener. Update your clients to the displayed Base URL.
2. Open **UMPASS 账号**, save your credentials to the system keyring and select **连接 GENAI**. Complete Duo when prompted.
3. Use **复制地址** to copy the Base URL into your client. The default is `http://127.0.0.1:58379/v1`. Use `local-browser-session` as the compatibility key. List available IDs with the models endpoint.
4. **断开** returns to standby and keeps the saved session. Closing the window keeps the listener running in the system tray. Reopening within 15 seconds reuses the window. After that the app releases the hidden WebView to reduce memory use. Click the tray icon or start the program again to restore it. Choose **退出网关** to stop the app and its own gateway. A separately started CLI process keeps running.

## Windows without an installer

Extract the entire release ZIP to a writable folder. Keep the gateway and `auth` folder alongside the GUI. Settings and credentials remain in the normal per-user locations.

This avoids the NSIS temporary extraction step if Setup reports “Error writing temporary file”. Check free space and whether your user can write to the Windows temporary directory. If `icacls` reports Low Mandatory Level on the installer, rebuild from trusted source in a normal user workspace. Low-integrity processes cannot write to ordinary medium-integrity folders. The ZIP does not establish publisher trust. Keep SmartScreen enabled.

## Background mode

Start `genai-login-gui.exe --background` to run without opening a window. In **账号与设置 → 启动与后台运行**, **开机自动启动** starts the app at sign-in. **静默启动** starts in the tray on manual launch or sign-in. Click the tray icon or open the app again to show its window. Enable **启动时自动连接 GENAI** separately to connect once when the desktop starts its gateway. The app checks the saved session first. If login is required, the saved account and Duo confirmation may be needed. All three switches default to off. The CLI supports `serve --auto-connect` for a single startup attempt.

Set **空闲后自动待命** to 1–1440 minutes. The default is 30 minutes. Changes apply immediately and preserve elapsed idle time. Queued requests and active streams keep it awake. The timer starts when the last request ends. Reading status or listing models does not extend it. The local port stays open and the next generation request checks the saved session. Run `genai-login-gui.exe --quit` to exit the running desktop instance. Quitting interrupts active requests.

## CLI and API

For a development session follow the [build instructions](CONTRIBUTING.md), then run the following in separate terminals. The password prompt reads from the terminal.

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

Windows can display an unknown publisher warning. Do not turn off system security settings. For a trusted Windows x64 build, install the Windows SDK signing tools, make SignTool available on PATH, and use a code signing certificate already trusted by the target systems. After installing both sets of npm dependencies in [Contributing](CONTRIBUTING.md), use PowerShell 7 from the repository root. This separate signing script requires system Node.js on the destination computer.

```powershell
./gateway/gui/scripts/package-signed.ps1 -Thumbprint $env:GENAI_SIGN_THUMBPRINT -TimestampUrl $env:GENAI_TIMESTAMP_URL
```

The script uses the current user's personal certificate store, checks the selected certificate, stages a signed gateway, and requests Tauri signing and timestamping for the GUI and installers. It requires a valid signature and timestamp for all four outputs. Keep signing keys outside this repository. A valid signature identifies the publisher but does not guarantee SmartScreen reputation.
