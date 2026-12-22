// oxlint-disable effecttsgo/node-builtin-import -- Builds real t3-native layouts in temp directories.
import { assert, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  SyncNativeError,
  collectSourceFiles,
  findContentViolations,
  parseArgs,
  syncNative,
} from "./sync-native.ts";

function withTempDir(run: (root: string) => void): void {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sync-native-"));
  try {
    run(root);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

function writeFile(root: string, relativePath: string, content: string): void {
  const absolute = NodePath.join(root, relativePath);
  NodeFS.mkdirSync(NodePath.dirname(absolute), { recursive: true });
  NodeFS.writeFileSync(absolute, content);
}

function makeSource(root: string): string {
  const source = NodePath.join(root, "t3-native");
  writeFile(source, "Cargo.toml", '[workspace]\nmembers = ["crates/app"]\n');
  writeFile(
    source,
    "Cargo.lock",
    'version = 4\n[[package]]\nname = "t3-native-app"\nversion = "0.1.0"\n',
  );
  writeFile(source, "rust-toolchain.toml", '[toolchain]\nchannel = "1.100.1"\n');
  writeFile(source, "LICENSE", "MIT\n");
  writeFile(source, ".cargo/config.toml", "[build]\njobs = 3\n");
  writeFile(source, "crates/app/Cargo.toml", '[package]\nname = "t3-native-app"\n');
  writeFile(source, "crates/app/src/main.rs", 'fn main() { println!("ok"); }\n');
  writeFile(source, "fixtures/session.json", '{"origin":"http://127.0.0.1:3773"}\n');
  writeFile(source, "fixtures/validate/generate.mjs", "// C:/Users/Somebody/dev\n");
  writeFile(source, "target/release/t3-native-app.exe", "binary");
  writeFile(source, "briefs/1-protocol.md", "notes\n");
  writeFile(source, "reports/1-protocol.md", "notes\n");
  writeFile(source, "reports/snaps/default.png", "png");
  writeFile(source, "crates/app/debug.log", "log");
  writeFile(
    source,
    "README.md",
    "# t3-native readme that must not overwrite the client README.md\n",
  );
  writeFile(source, "docs/protocol.md", "not in the allowlist\n");
  writeFile(source, "scripts/verify.ps1", "C:/Users/Somebody/tools/verus\n");
  return source;
}

it("collectSourceFiles selects only the allowlist and skips excluded trees", () => {
  withTempDir((root) => {
    const source = makeSource(root);
    const files = collectSourceFiles(source);
    assert.deepEqual(files, [
      ".cargo/config.toml",
      "Cargo.lock",
      "Cargo.toml",
      "LICENSE",
      "crates/app/Cargo.toml",
      "crates/app/src/main.rs",
      "fixtures/session.json",
      "rust-toolchain.toml",
    ]);
  });
});

it("copies the source tree into native/t3-client, is idempotent, and keeps README.md and sibling projects", () => {
  withTempDir((root) => {
    const source = makeSource(root);
    const nativeDir = NodePath.join(root, "t3code", "native");
    const dest = NodePath.join(nativeDir, "t3-client");
    writeFile(dest, "README.md", "# T3 Native\n");
    writeFile(nativeDir, "resource-monitor/Cargo.toml", '[package]\nname = "resource-monitor"\n');

    const first = syncNative({ sourceDir: source, destDir: dest });
    assert.equal(first.violations.length, 0);
    assert.equal(first.copied, 8);
    assert.equal(first.removed, 0);
    assert.isTrue(NodeFS.existsSync(NodePath.join(dest, "crates/app/src/main.rs")));
    assert.isTrue(NodeFS.existsSync(NodePath.join(dest, "fixtures/session.json")));
    assert.isFalse(NodeFS.existsSync(NodePath.join(dest, "target")));
    assert.isFalse(NodeFS.existsSync(NodePath.join(dest, "briefs")));
    assert.isFalse(NodeFS.existsSync(NodePath.join(dest, "reports")));
    assert.isFalse(NodeFS.existsSync(NodePath.join(dest, "fixtures/validate")));
    assert.isFalse(NodeFS.existsSync(NodePath.join(dest, "docs")));
    assert.equal(NodeFS.readFileSync(NodePath.join(dest, "README.md"), "utf8"), "# T3 Native\n");
    assert.isTrue(NodeFS.existsSync(NodePath.join(nativeDir, "resource-monitor/Cargo.toml")));

    const second = syncNative({ sourceDir: source, destDir: dest });
    assert.equal(second.copied, 0);
    assert.equal(second.removed, 0);
  });
});

it("prunes anything in native/t3-client that is not in the source except README.md, leaving siblings alone", () => {
  withTempDir((root) => {
    const source = makeSource(root);
    const nativeDir = NodePath.join(root, "t3code", "native");
    const dest = NodePath.join(nativeDir, "t3-client");
    writeFile(dest, "README.md", "# T3 Native\n");
    writeFile(dest, "crates/app/src/removed.rs", "old\n");
    writeFile(dest, "fixtures/validate/old.mjs", "old\n");
    writeFile(dest, "crates/old-crate/src/lib.rs", "old\n");
    writeFile(dest, "docs/notes.md", "old\n");
    writeFile(dest, "scripts/verify.ps1", "old\n");
    writeFile(dest, "LICENSE", "stale license\n");
    writeFile(nativeDir, "libghostty-vt/LICENSE", "MIT\n");
    writeFile(nativeDir, "resource-monitor/src/main.rs", "fn main() {}\n");

    const result = syncNative({ sourceDir: source, destDir: dest });
    assert.equal(result.violations.length, 0);
    assert.deepEqual([...result.stale].sort(), [
      "crates/app/src/removed.rs",
      "crates/old-crate/src/lib.rs",
      "docs/notes.md",
      "fixtures/validate/old.mjs",
      "scripts/verify.ps1",
    ]);
    assert.equal(result.removed, 5);
    assert.isFalse(NodeFS.existsSync(NodePath.join(dest, "crates/app/src/removed.rs")));
    assert.isFalse(NodeFS.existsSync(NodePath.join(dest, "crates/old-crate")));
    assert.isFalse(NodeFS.existsSync(NodePath.join(dest, "fixtures/validate")));
    assert.isFalse(NodeFS.existsSync(NodePath.join(dest, "docs")));
    assert.isFalse(NodeFS.existsSync(NodePath.join(dest, "scripts")));
    assert.equal(NodeFS.readFileSync(NodePath.join(dest, "LICENSE"), "utf8"), "MIT\n");
    assert.equal(NodeFS.readFileSync(NodePath.join(dest, "README.md"), "utf8"), "# T3 Native\n");
    assert.isTrue(NodeFS.existsSync(NodePath.join(nativeDir, "libghostty-vt/LICENSE")));
    assert.isTrue(NodeFS.existsSync(NodePath.join(nativeDir, "resource-monitor/src/main.rs")));
  });
});

it("flags home paths, non-example emails and tokens without copying anything", () => {
  withTempDir((root) => {
    const source = makeSource(root);
    writeFile(source, "crates/app/src/personal.rs", "// C:/Users/Somebody/secret\n");
    writeFile(source, "crates/app/src/contact.rs", "// reach me at someone@real-domain.dev\n");
    writeFile(
      source,
      "crates/app/src/leak.rs",
      'const TOKEN: &str = "ghp_abcdefghijklmnopqrstuvwxyz012345";\n',
    );
    const dest = NodePath.join(root, "t3code", "native", "t3-client");
    writeFile(dest, "crates/app/src/main.rs", "untouched\n");

    const result = syncNative({ sourceDir: source, destDir: dest });
    const kinds = result.violations
      .map((violation) => `${violation.file}:${violation.kind}`)
      .sort();
    assert.deepEqual(kinds, [
      "crates/app/src/contact.rs:email",
      "crates/app/src/leak.rs:token",
      "crates/app/src/personal.rs:home-path",
    ]);
    assert.equal(result.copied, 0);
    assert.equal(
      NodeFS.readFileSync(NodePath.join(dest, "crates/app/src/main.rs"), "utf8"),
      "untouched\n",
    );
    assert.isFalse(NodeFS.existsSync(NodePath.join(dest, "Cargo.toml")));
  });
});

it("allows example-domain emails and obvious placeholder tokens", () => {
  withTempDir(() => {
    assert.deepEqual(
      findContentViolations("a.rs", "// dev@example.com, ops@sub.example.org\n"),
      [],
    );
    assert.deepEqual(findContentViolations("a.rs", 'let token = "fixture-access-token";\n'), []);
    assert.deepEqual(
      findContentViolations("a.rs", 'assert_eq!(h, "Bearer {expected_token}");\n'),
      [],
    );
    assert.equal(
      findContentViolations("a.rs", 'let password = "hunter2-real-secret";\n').length,
      1,
    );
    assert.equal(
      findContentViolations("a.rs", 'let url = "https://x.dev/Users/bob/file";\n').length,
      0,
    );
    assert.equal(findContentViolations("a.rs", "// /Users/bob/work\n").length, 1);
  });
});

it("--check reports drift without writing and succeeds once in sync", () => {
  withTempDir((root) => {
    const source = makeSource(root);
    const dest = NodePath.join(root, "t3code", "native", "t3-client");
    writeFile(dest, "crates/app/src/main.rs", "outdated\n");
    writeFile(dest, "crates/app/src/stale.rs", "stale\n");

    const before = syncNative({ sourceDir: source, destDir: dest, check: true });
    assert.equal(before.copied, 0);
    assert.equal(before.removed, 0);
    assert.deepEqual([...before.changed], ["crates/app/src/main.rs"]);
    assert.deepEqual([...before.stale], ["crates/app/src/stale.rs"]);
    assert.equal(before.missing.length, 7);
    assert.equal(
      NodeFS.readFileSync(NodePath.join(dest, "crates/app/src/main.rs"), "utf8"),
      "outdated\n",
    );
    assert.isTrue(NodeFS.existsSync(NodePath.join(dest, "crates/app/src/stale.rs")));

    syncNative({ sourceDir: source, destDir: dest });
    const after = syncNative({ sourceDir: source, destDir: dest, check: true });
    assert.equal(after.missing.length, 0);
    assert.equal(after.changed.length, 0);
    assert.equal(after.stale.length, 0);
  });
});

it("rejects a source that is not the t3-native workspace and parses CLI flags", () => {
  withTempDir((root) => {
    assert.throws(
      () =>
        syncNative({
          sourceDir: NodePath.join(root, "missing"),
          destDir: NodePath.join(root, "t3-client"),
        }),
      SyncNativeError,
    );
    NodeFS.mkdirSync(NodePath.join(root, "empty"));
    assert.throws(
      () =>
        syncNative({
          sourceDir: NodePath.join(root, "empty"),
          destDir: NodePath.join(root, "t3-client"),
        }),
      SyncNativeError,
    );
    writeFile(root, "no-lock/Cargo.toml", "[workspace]\n");
    assert.throws(
      () =>
        syncNative({
          sourceDir: NodePath.join(root, "no-lock"),
          destDir: NodePath.join(root, "t3-client"),
        }),
      SyncNativeError,
    );
    assert.deepEqual(parseArgs(["../t3-native", "--check"]), {
      source: "../t3-native",
      check: true,
    });
    assert.deepEqual(parseArgs(["../t3-native"]), { source: "../t3-native", check: false });
    assert.throws(() => parseArgs([]), SyncNativeError);
    assert.throws(() => parseArgs(["../t3-native", "--force"]), SyncNativeError);
  });
});
