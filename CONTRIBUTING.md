# Contributing to main

[Standalone gateway](https://github.com/Petalzu/GenaiLogin/tree/main) · [VS Code](https://github.com/Petalzu/GenaiLogin/tree/vscode) · [DeepSeek Harness](https://github.com/Petalzu/GenaiLogin/tree/deepseek-harness)

Start from `main` and select it as the pull request base. The three products have independent manifests, histories and versions. Port shared fixes selectively and test each affected product. Do not merge whole product branches.

## Local checks

Run these from the checkout root with an official Node.js 24 distribution and stable Rust. Windows needs the MSVC toolchain, Visual Studio C++ Build Tools and Windows SDK. macOS needs Xcode Command Line Tools. See [the workflow](.github/workflows/check.yml) for Linux packages. The browser tests use Edge on Windows and Chrome on macOS and Linux.

```sh
npm ci --prefix gateway/auth
npm ci --prefix gateway/gui
npm test --prefix gateway/auth
cargo fmt --manifest-path gateway/Cargo.toml --check
cargo fmt --manifest-path gateway/gui/src-tauri/Cargo.toml --check
cargo test --locked --manifest-path gateway/Cargo.toml --release
node --test gateway/gui/scripts/desktop.test.mjs
npm run package:desktop --prefix gateway/gui
```

On Windows, run `./gateway/gui/scripts/package-portable.ps1 -WithRuntime` in PowerShell 7 after the build. On every platform run `node gateway/gui/scripts/verify-desktop.mjs` to check the native packages and stage the files under `gateway/gui/src-tauri/target/release/bundle/verified-*`. The older `package:windows` command and the portable script without the switch still produce developer builds that need Node.js on PATH.

Use temporary data directories, free loopback ports and synthetic accounts. Include a regression test for bug fixes. Describe any checks you skipped and keep build outputs out of Git. See [security reporting](SECURITY.md).

## Publish a desktop release

1. Keep the version in `gateway/gui/src-tauri/tauri.conf.json`, both Cargo packages, both npm packages and their lockfiles in sync. Use a new stable version for every release. Run `node gateway/gui/scripts/desktop.mjs plan` to check the version and platform matrix.
2. Push the reviewed changes to `main`. The [Desktop builds and releases](https://github.com/Petalzu/GenaiLogin/actions/workflows/check.yml) workflow builds native Windows x64, macOS arm64, macOS x64 and Linux x64 packages. Pull requests run the Windows checks. Build artifacts from main are available for seven days.
3. For an authorized release, select **Run workflow**, choose **main**, enable **Publish** and run it. Leaving the checkbox off performs a build only. No personal access token or signing key is needed. Only the final job receives repository write permission.
4. After all four builds pass, the workflow checks the seven expected filenames and generates `SHA256SUMS.txt`. The publishing job verifies the hashes, checks that main still points to the tested commit, and stops if the tag exists. A successful publication creates `GenaiLogin-v<version>` and a public GitHub Release marked latest. Verify the downloads on [Releases](https://github.com/Petalzu/GenaiLogin/releases).

The packaged authentication check uses intercepted browser requests and synthetic data. Verify real login separately on an authorized machine. The automated workflow does not sign Windows binaries with a trusted certificate or notarize macOS packages.
