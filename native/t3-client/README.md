# T3 Native

T3 Native is a lightweight, experimental native Windows client for T3 Code, written in Rust with the Rune UI toolkit. It is a separate program from the main T3 Code desktop app: it ships as its own download (`T3-Native-<version>-x64.exe`) on the same GitHub release, is not installed by the main installer, and is not updated by the main app's updater. The main app still runs the server and the agents; T3 Native connects to that server.

Experimental status: the UI, protocol handling, and flags can change or break between releases. This folder is a self-contained Cargo workspace synced from the local `t3-native` workspace with `scripts/sync-native.ts`; edit the source there and sync, do not hand-edit the synced files.

## Pairing

On the machine running T3 Code, open **Settings → Sharing & access → Authorized clients → Create link** and copy the pairing code. Start T3 Native, enter the server address and the code on the pairing screen, and press the pair button. The token is stored for this app only, in `%LOCALAPPDATA%/t3-native`, protected with Windows DPAPI.

## Flags

- `--server <url>` or `--server=<url>`: server origin to connect to. Defaults to `http://127.0.0.1:3773`.
- `--sample`: start with built-in sample data and no server connection. No stored credential is read.
- `--read-only`: never send commands that change the server. Only read/subscribe commands are sent; orchestration commands are refused locally and in the connection crate. Ignored with `--sample`, which never connects.

## Build

Requires Rust 1.100.1 with the `x86_64-pc-windows-msvc` target. From this `native/t3-client/` directory:

```
cargo test --workspace --locked
cargo build --release --locked
```

The binary is `target/release/t3-native-app.exe`. The first build fetches the Rune dependency pinned by git revision in `crates/app/Cargo.toml`.
