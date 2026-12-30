# TinyASR engine

Shared library for the TinyASR dictation model. `vendor/tinyasr` is an unmodified copy of `src`,
`include`, `Cargo.toml` and `LICENSE` from https://github.com/dkaraush/tinyasr at `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`
(Apache-2.0). It is copied because the upstream repository carries about 1 GB of models.

`silero_vad.onnx.gz` (Silero VAD, MIT) comes from the `TelegramMessenger/TinyASR` Hugging Face
repository at `0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239`. The recognition model itself is GPL-3.0 and is downloaded by the user.

Build: `cargo build --locked --release --manifest-path native/tinyasr/Cargo.toml`
