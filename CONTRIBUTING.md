# Contributing to main

[Standalone gateway](https://github.com/Petalzu/GenaiLogin/tree/main) · [VS Code](https://github.com/Petalzu/GenaiLogin/tree/vscode) · [DeepSeek Harness](https://github.com/Petalzu/GenaiLogin/tree/deepseek-harness)

Start from `main` and select it as the pull request base. The three products have independent manifests, histories and versions. Port shared fixes selectively and test each affected product. Do not merge whole product branches.

## Local checks

Run these from the checkout root with Node.js 24. See [README](README.md) for platform prerequisites.

```sh
npm ci --prefix gateway/auth
npm ci --prefix gateway/gui
npm test --prefix gateway/auth
cargo fmt --manifest-path gateway/Cargo.toml --check
cargo fmt --manifest-path gateway/gui/src-tauri/Cargo.toml --check
cargo test --locked --manifest-path gateway/Cargo.toml --release
npm run package:windows --prefix gateway/gui
node --test gateway/gui/test/ui.test.cjs
```

Use temporary data directories, free loopback ports and synthetic accounts. Include a regression test for bug fixes. Describe any checks you skipped and keep build outputs out of Git. See [security reporting](SECURITY.md).
