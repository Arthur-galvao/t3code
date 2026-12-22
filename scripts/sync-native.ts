// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone sync script with no Effect runtime: copies an allowlisted source tree and prints its report.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const TOP_LEVEL_FILES: ReadonlyArray<string> = [
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain",
  "rust-toolchain.toml",
  "LICENSE",
  "LICENSE.md",
  "LICENSE-MIT",
  "NOTICE",
  "NOTICE.md",
];

// README.md is maintained in native/t3-client and is never copied or pruned.
// The sync owns the whole native/t3-client folder: sibling projects under native/ are out of reach.
export const PRESERVED_DEST_FILES: ReadonlyArray<string> = ["README.md"];

export const SYNCED_DIRS: ReadonlyArray<string> = [".cargo", "crates", "fixtures"];

const EXCLUDED_DIR_NAMES = new Set([
  "target",
  "briefs",
  "reports",
  ".git",
  "logs",
  "screenshots",
  "node_modules",
  "__pycache__",
  ".idea",
  ".vscode",
]);

// Dev-only generator/validator scripts: not read by cargo test and they carry local paths.
const EXCLUDED_RELATIVE_PATHS = new Set(["fixtures/validate"]);

const EXCLUDED_FILE_EXTENSIONS = new Set([
  ".log",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".mp4",
  ".mov",
  ".exe",
  ".dll",
  ".pdb",
  ".zip",
  ".7z",
  ".tar",
  ".gz",
  ".pdf",
  ".db",
  ".sqlite",
]);

const EXCLUDED_FILE_NAMES = new Set([".DS_Store", "Thumbs.db"]);

const HOME_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`<>]+/g,
  /(?<![A-Za-z0-9._:-])\/Users\/[^/\s"'`<>]+/g,
  /(?<![A-Za-z0-9._:-])\/home\/[^/\s"'`<>]+/g,
];

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

const ALLOWED_EMAIL_DOMAIN =
  /^(?:[a-z0-9-]+\.)*example\.(?:com|org|net)$|^(?:[a-z0-9-]+\.)*(?:test|invalid|localhost)$/;

const TOKEN_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bnpm_[A-Za-z0-9]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi;

const SECRET_ASSIGNMENT_PATTERN =
  /\b(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|client[_-]?secret)\b\s*[:=]\s*["']([^"'\s]{12,})["']/gi;

const PLACEHOLDER_WORDS = /fixture|example|dummy|placeholder|sample|fake|test|redacted|changeme/i;

export interface Violation {
  readonly file: string;
  readonly line: number;
  readonly kind: "home-path" | "email" | "token" | "symlink";
  readonly excerpt: string;
}

export interface SyncResult {
  readonly files: ReadonlyArray<string>;
  readonly violations: ReadonlyArray<Violation>;
  readonly missing: ReadonlyArray<string>;
  readonly changed: ReadonlyArray<string>;
  readonly stale: ReadonlyArray<string>;
  readonly copied: number;
  readonly removed: number;
  readonly check: boolean;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- standalone Node script with no Effect failure channel.
export class SyncNativeError extends Error {
  override readonly name = "SyncNativeError";
}

function maskExcerpt(value: string): string {
  const trimmed = value.trim();
  return trimmed.length <= 8 ? trimmed : `${trimmed.slice(0, 4)}…(${trimmed.length} chars)`;
}

function isExcludedRelativePath(relativePath: string): boolean {
  for (const excluded of EXCLUDED_RELATIVE_PATHS) {
    if (relativePath === excluded || relativePath.startsWith(`${excluded}/`)) {
      return true;
    }
  }
  return false;
}

function isExcludedFileName(name: string): boolean {
  return (
    EXCLUDED_FILE_NAMES.has(name) ||
    EXCLUDED_FILE_EXTENSIONS.has(NodePath.extname(name).toLowerCase())
  );
}

export function collectSourceFiles(sourceDir: string): ReadonlyArray<string> {
  const root = NodePath.resolve(sourceDir);
  const selected: Array<string> = [];

  const walk = (relativeDir: string, skipExcludedNames: boolean): void => {
    const absoluteDir = NodePath.join(root, relativeDir);
    const entries = NodeFS.readdirSync(absoluteDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const relativePath = relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`;
      if (isExcludedRelativePath(relativePath)) continue;
      if (entry.isSymbolicLink()) {
        selected.push(relativePath);
        continue;
      }
      if (entry.isDirectory()) {
        if (skipExcludedNames && EXCLUDED_DIR_NAMES.has(entry.name)) continue;
        walk(relativePath, true);
        continue;
      }
      if (!entry.isFile()) continue;
      if (skipExcludedNames && isExcludedFileName(entry.name)) continue;
      selected.push(relativePath);
    }
  };

  for (const name of TOP_LEVEL_FILES) {
    const absolute = NodePath.join(root, name);
    if (!NodeFS.existsSync(absolute)) continue;
    const stat = NodeFS.lstatSync(absolute);
    if (stat.isSymbolicLink() || stat.isFile()) selected.push(name);
  }
  for (const dir of SYNCED_DIRS) {
    const absolute = NodePath.join(root, dir);
    if (!NodeFS.existsSync(absolute)) continue;
    if (NodeFS.lstatSync(absolute).isDirectory()) walk(dir, true);
  }
  return selected.sort();
}

export function findContentViolations(
  relativePath: string,
  content: string,
): ReadonlyArray<Violation> {
  if (content.includes("\u0000")) return [];
  const violations: Array<Violation> = [];
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;
    for (const pattern of HOME_PATH_PATTERNS) {
      for (const match of line.matchAll(pattern)) {
        violations.push({
          file: relativePath,
          line: lineNumber,
          kind: "home-path",
          excerpt: maskExcerpt(match[0]),
        });
      }
    }
    for (const match of line.matchAll(EMAIL_PATTERN)) {
      const domain = (match[1] ?? "").toLowerCase();
      if (!ALLOWED_EMAIL_DOMAIN.test(domain)) {
        violations.push({
          file: relativePath,
          line: lineNumber,
          kind: "email",
          excerpt: maskExcerpt(match[0]),
        });
      }
    }
    for (const pattern of TOKEN_PATTERNS) {
      for (const match of line.matchAll(pattern)) {
        violations.push({
          file: relativePath,
          line: lineNumber,
          kind: "token",
          excerpt: maskExcerpt(match[0]),
        });
      }
    }
    for (const match of line.matchAll(BEARER_PATTERN)) {
      if (PLACEHOLDER_WORDS.test(match[0])) continue;
      violations.push({
        file: relativePath,
        line: lineNumber,
        kind: "token",
        excerpt: maskExcerpt(match[0]),
      });
    }
    for (const match of line.matchAll(SECRET_ASSIGNMENT_PATTERN)) {
      const value = match[1] ?? "";
      if (PLACEHOLDER_WORDS.test(value)) continue;
      violations.push({
        file: relativePath,
        line: lineNumber,
        kind: "token",
        excerpt: maskExcerpt(match[0]),
      });
    }
  }
  return violations;
}

function walkDestFiles(destDir: string): ReadonlyArray<string> {
  if (!NodeFS.existsSync(destDir)) return [];
  const files: Array<string> = [];
  const walk = (relativeDir: string): void => {
    const absoluteDir = relativeDir === "" ? destDir : NodePath.join(destDir, relativeDir);
    for (const entry of NodeFS.readdirSync(absoluteDir, { withFileTypes: true })) {
      const relativePath = relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        files.push(relativePath);
        continue;
      }
      if (entry.isDirectory()) {
        walk(relativePath);
        continue;
      }
      files.push(relativePath);
    }
  };
  walk("");
  return files.sort();
}

function removeEmptyDirs(destDir: string, relativeDir: string): void {
  const absoluteDir = relativeDir === "" ? destDir : NodePath.join(destDir, relativeDir);
  if (!NodeFS.existsSync(absoluteDir)) return;
  for (const entry of NodeFS.readdirSync(absoluteDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    removeEmptyDirs(destDir, relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`);
  }
  if (relativeDir !== "" && NodeFS.readdirSync(absoluteDir).length === 0)
    NodeFS.rmdirSync(absoluteDir);
}

export interface SyncNativeOptions {
  readonly sourceDir: string;
  readonly destDir: string;
  readonly check?: boolean;
}

export function syncNative(options: SyncNativeOptions): SyncResult {
  const check = options.check ?? false;
  const sourceDir = NodePath.resolve(options.sourceDir);
  const destDir = NodePath.resolve(options.destDir);

  if (!NodeFS.existsSync(sourceDir) || !NodeFS.statSync(sourceDir).isDirectory()) {
    throw new SyncNativeError(`Source directory does not exist: ${sourceDir}`);
  }
  const workspaceManifest = NodePath.join(sourceDir, "Cargo.toml");
  if (
    !NodeFS.existsSync(workspaceManifest) ||
    !NodeFS.readFileSync(workspaceManifest, "utf8").includes("[workspace]")
  ) {
    throw new SyncNativeError(
      `Source is not the t3-native workspace (no [workspace] Cargo.toml): ${sourceDir}`,
    );
  }
  if (!NodeFS.existsSync(NodePath.join(sourceDir, "Cargo.lock"))) {
    throw new SyncNativeError(`Source has no Cargo.lock, refusing an unlocked sync: ${sourceDir}`);
  }

  const files = collectSourceFiles(sourceDir);
  const violations: Array<Violation> = [];
  const contents = new Map<string, Buffer>();

  for (const relativePath of files) {
    const absolute = NodePath.join(sourceDir, relativePath);
    const stat = NodeFS.lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      violations.push({
        file: relativePath,
        line: 0,
        kind: "symlink",
        excerpt: "symbolic links are not synced",
      });
      continue;
    }
    const bytes = NodeFS.readFileSync(absolute);
    contents.set(relativePath, bytes);
    violations.push(...findContentViolations(relativePath, bytes.toString("utf8")));
  }

  const selectedSet = new Set(files);
  const existingFiles = walkDestFiles(destDir);
  const preserved = new Set(PRESERVED_DEST_FILES);
  const stale = existingFiles.filter((path) => !selectedSet.has(path) && !preserved.has(path));
  const missing: Array<string> = [];
  const changed: Array<string> = [];

  for (const relativePath of files) {
    const destPath = NodePath.join(destDir, relativePath);
    const sourceBytes = contents.get(relativePath);
    if (sourceBytes === undefined) continue;
    if (!NodeFS.existsSync(destPath)) {
      missing.push(relativePath);
      continue;
    }
    const destBytes = NodeFS.readFileSync(destPath);
    if (!sourceBytes.equals(destBytes)) changed.push(relativePath);
  }

  if (violations.length > 0 || check) {
    return {
      files,
      violations,
      missing,
      changed,
      stale,
      copied: 0,
      removed: 0,
      check,
    };
  }

  let copied = 0;
  for (const relativePath of files) {
    const sourceBytes = contents.get(relativePath);
    if (sourceBytes === undefined) continue;
    const destPath = NodePath.join(destDir, relativePath);
    const exists = NodeFS.existsSync(destPath);
    if (exists && NodeFS.readFileSync(destPath).equals(sourceBytes)) continue;
    NodeFS.mkdirSync(NodePath.dirname(destPath), { recursive: true });
    NodeFS.writeFileSync(destPath, sourceBytes);
    copied += 1;
  }

  let removed = 0;
  for (const relativePath of stale) {
    const destPath = NodePath.join(destDir, relativePath);
    NodeFS.rmSync(destPath, { force: true });
    removed += 1;
  }
  removeEmptyDirs(destDir, "");

  return {
    files,
    violations,
    missing,
    changed,
    stale,
    copied,
    removed,
    check,
  };
}

function formatViolation(violation: Violation): string {
  const location = violation.line > 0 ? `${violation.file}:${violation.line}` : violation.file;
  return `  ${location} [${violation.kind}] ${violation.excerpt}`;
}

export function parseArgs(argv: ReadonlyArray<string>): {
  readonly source: string;
  readonly check: boolean;
} {
  const unknownFlags = argv.filter((arg) => arg.startsWith("-") && arg !== "--check");
  if (unknownFlags.length > 0) {
    throw new SyncNativeError(
      `Unknown flag(s): ${unknownFlags.join(", ")}. Usage: sync-native.ts <t3-native-path> [--check]`,
    );
  }
  const positional = argv.filter((arg) => !arg.startsWith("-"));
  if (positional.length !== 1) {
    throw new SyncNativeError("Usage: sync-native.ts <t3-native-path> [--check]");
  }
  return { source: positional[0]!, check: argv.includes("--check") };
}

function main(): number {
  let args: { readonly source: string; readonly check: boolean };
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const destDir = NodePath.resolve(import.meta.dirname, "..", "native", "t3-client");
  let result: SyncResult;
  try {
    result = syncNative({ sourceDir: args.source, destDir, check: args.check });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }

  if (result.violations.length > 0) {
    console.error(
      `Refusing to sync: ${result.violations.length} sensitive value(s) in selected files; nothing was copied.`,
    );
    for (const violation of result.violations) console.error(formatViolation(violation));
    return 1;
  }

  if (result.check) {
    const drift = result.missing.length + result.changed.length + result.stale.length;
    if (drift === 0) {
      console.log(
        `native/t3-client/ is in sync with ${args.source} (${result.files.length} files).`,
      );
      return 0;
    }
    console.error(`native/t3-client/ is out of sync with ${args.source}:`);
    for (const path of result.missing) console.error(`  missing: ${path}`);
    for (const path of result.changed) console.error(`  changed: ${path}`);
    for (const path of result.stale) console.error(`  stale:   ${path}`);
    return 1;
  }

  console.log(
    `Synced ${result.files.length} files from ${args.source} into ${destDir}: ${result.copied} copied, ${result.removed} removed.`,
  );
  return 0;
}

if (import.meta.main) {
  process.exitCode = main();
}
