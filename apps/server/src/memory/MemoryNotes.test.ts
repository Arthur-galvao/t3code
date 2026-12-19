import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  clearMemoryDocCache,
  collectMemoryDocs,
  meaningfulQueryWords,
  memoryQualityMultiplier,
  searchMemoryDocs,
  toFtsQuery,
  writeMemoryNote,
  type MemoryDoc,
} from "./MemoryNotes.ts";

describe("MemoryNotes", () => {
  it("builds safe FTS queries", () => {
    expect(toFtsQuery("obsidian-sync C:\\x")).toBe('"obsidian"* OR "sync"* OR "C"* OR "x"*');
    expect(toFtsQuery(":: --")).toBeUndefined();
  });

  it.effect(
    "writes Claude-format memories, indexes them, and finds them across accents per project",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const memoryDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-" });
        const written = yield* writeMemoryNote({
          fs,
          path,
          memoryDir,
          title: "Validação do T4",
          content:
            "Próximo passo: validar no lab 2060S. token sk-ant-abcdefghijklmnopqrstuvwxyz123",
          projectRoot: "C:\\repo\\dory",
          nowIso: "2026-11-20T00:00:00.000Z",
        });
        expect(path.basename(written.path)).toBe("validacao-do-t4.md");
        const note = yield* fs.readFileString(written.path);
        expect(note).toContain("name: validacao-do-t4");
        expect(note).toContain("  type: project");
        expect(note).not.toContain("sk-ant-abcdefghij");
        yield* writeMemoryNote({
          fs,
          path,
          memoryDir,
          title: "Global preference",
          content: "Reply in Portuguese.",
          nowIso: "2026-11-20T00:00:00.000Z",
        });
        // An existing Claude memory (nested metadata, no projectRoot) is global.
        yield* fs.writeFileString(
          path.join(memoryDir, "vp.md"),
          '---\nname: workspace-vp\ndescription: "use vp.cmd for tests"\nmetadata:\n  type: reference\n---\n\nGlobal vp breaks vitest.\n',
        );
        const index = yield* fs.readFileString(path.join(memoryDir, "MEMORY.md"));
        expect(index.trim().split("\n")).toEqual([
          "- [Validação do T4](validacao-do-t4.md) - Próximo passo: validar no lab 2060S. token [REDACTED_TOKEN]",
          "- [Global preference](global-preference.md) - Reply in Portuguese.",
        ]);

        const dory = yield* collectMemoryDocs({
          fs,
          path,
          memoryDir,
          projectRoot: "c:/repo/dory/",
        });
        expect(searchMemoryDocs(dory, "validacao lab").map((hit) => hit.title)).toEqual([
          "validacao-do-t4",
        ]);
        expect(searchMemoryDocs(dory, "vitest")[0]?.snippet).toContain("[vitest]");
        const other = yield* collectMemoryDocs({
          fs,
          path,
          memoryDir,
          projectRoot: "C:\\repo\\t3",
        });
        expect(other.map((doc) => doc.title).toSorted()).toEqual([
          "global-preference",
          "workspace-vp",
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never overwrites a memory T3 did not write, and updates its own in place", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const memoryDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-own-" });
      const userNote = path.join(memoryDir, "deploy.md");
      yield* fs.writeFileString(userNote, "# Deploy\n\nmine\n");
      const base = { fs, path, memoryDir, title: "Deploy", nowIso: "2026-11-20T00:00:00.000Z" };

      const first = yield* writeMemoryNote({ ...base, content: "v1" });
      expect(path.basename(first.path)).toBe("deploy-2.md");
      expect(yield* fs.readFileString(userNote)).toBe("# Deploy\n\nmine\n");
      const second = yield* writeMemoryNote({ ...base, content: "v2" });
      expect(second.path).toBe(first.path);
      expect(yield* fs.readFileString(second.path)).toContain("v2");
      const index = yield* fs.readFileString(path.join(memoryDir, "MEMORY.md"));
      expect(index).toBe("- [Deploy](deploy-2.md) - v2\n");

      const tooBig = yield* Effect.flip(writeMemoryNote({ ...base, content: "x".repeat(9_000) }));
      expect(tooBig.message).toContain("exceeds");
      const noTitle = yield* Effect.flip(
        writeMemoryNote({ ...base, title: "../..", content: "x" }),
      );
      expect(noTitle.message).toContain("empty");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "preserves MEMORY.md headings/blank lines, uses reference type for global notes, and parses single-quoted frontmatter",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const memoryDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-fmt-" });
        yield* fs.writeFileString(
          path.join(memoryDir, "MEMORY.md"),
          "# Shared memory\n\n- [Existing](existing.md) - keep blank line above\n",
        );
        yield* fs.writeFileString(
          path.join(memoryDir, "quoted.md"),
          "---\nname: 'quoted-note'\ndescription: 'Single quoted'\nmetadata:\n  projectRoot: 'C:/repo/alpha'\n---\n\nAlpha only fact.\n",
        );
        const written = yield* writeMemoryNote({
          fs,
          path,
          memoryDir,
          title: "Global rule",
          content: "Applies everywhere.",
          nowIso: "2026-11-20T00:00:00.000Z",
        });
        expect(yield* fs.readFileString(written.path)).toContain("  type: reference");
        const index = yield* fs.readFileString(path.join(memoryDir, "MEMORY.md"));
        expect(index).toBe(
          "# Shared memory\n\n- [Existing](existing.md) - keep blank line above\n- [Global rule](global-rule.md) - Applies everywhere.\n",
        );
        const alpha = yield* collectMemoryDocs({
          fs,
          path,
          memoryDir,
          projectRoot: "C:\\repo\\alpha",
        });
        expect(alpha.map((d) => d.title).toSorted()).toEqual(["global-rule", "quoted-note"]);
        const beta = yield* collectMemoryDocs({
          fs,
          path,
          memoryDir,
          projectRoot: "C:\\repo\\beta",
        });
        expect(beta.map((d) => d.title)).toEqual(["global-rule"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a same-title memory of another project instead of overwriting it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const memoryDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-slug-" });
      const base = { fs, path, memoryDir, title: "Deploy", nowIso: "2026-11-20T00:00:00.000Z" };
      const alpha = yield* writeMemoryNote({
        ...base,
        content: "alpha secret",
        projectRoot: "C:\\repo\\alpha",
      });
      const beta = yield* writeMemoryNote({
        ...base,
        content: "beta secret",
        projectRoot: "C:/repo/beta",
      });
      const global = yield* writeMemoryNote({ ...base, content: "global fact" });
      expect(path.basename(alpha.path)).toBe("deploy.md");
      expect(path.basename(beta.path)).toBe("deploy-2.md");
      expect(path.basename(global.path)).toBe("deploy-3.md");
      expect(yield* fs.readFileString(alpha.path)).toContain("alpha secret");
      const index = yield* fs.readFileString(path.join(memoryDir, "MEMORY.md"));
      expect(index.trim().split("\n")).toHaveLength(3);

      // Same project (normalized) still updates its own note in place.
      const alphaAgain = yield* writeMemoryNote({
        ...base,
        content: "alpha v2",
        projectRoot: "c:/repo/alpha/",
      });
      expect(alphaAgain.path).toBe(alpha.path);
      expect(yield* fs.readFileString(alpha.path)).toContain("alpha v2");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("updates the index line whose link target matches, not one that only mentions it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const memoryDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-index-" });
      yield* fs.writeFileString(
        path.join(memoryDir, "MEMORY.md"),
        "- [Other](other.md) - see [detail](deploy-2.md)\n",
      );
      const written = yield* writeMemoryNote({
        fs,
        path,
        memoryDir,
        title: "Deploy 2",
        content: "second deploy",
        nowIso: "2026-11-20T00:00:00.000Z",
      });
      expect(path.basename(written.path)).toBe("deploy-2.md");
      const index = yield* fs.readFileString(path.join(memoryDir, "MEMORY.md"));
      expect(index.trim().split("\n")).toHaveLength(2);
      expect(index).toContain("- [Other](other.md) - see [detail](deploy-2.md)");
      expect(index).toContain("- [Deploy 2](deploy-2.md) - second deploy");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps every index line under concurrent writes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const memoryDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-concurrent-" });
      yield* Effect.forEach(
        Array.from({ length: 8 }, (_, index) => index),
        (index) =>
          writeMemoryNote({
            fs,
            path,
            memoryDir,
            title: `Concurrent note ${index}`,
            content: `body ${index}`,
            nowIso: "2026-11-20T00:00:00.000Z",
          }),
        { concurrency: "unbounded" },
      );
      const index = yield* fs.readFileString(path.join(memoryDir, "MEMORY.md"));
      const lines = index.trim().split("\n");
      expect(lines).toHaveLength(8);
      for (let note = 0; note < 8; note += 1) {
        expect(index).toContain(`](concurrent-note-${note}.md)`);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("dedupes index lines by link target and keeps manual lines untouched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const memoryDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-dedupe-" });
      yield* fs.writeFileString(
        path.join(memoryDir, "MEMORY.md"),
        "# Shared memory\n- [A](a.md) - first\n- [B](b.md) - b\n- [A again](a.md) - duplicate\n- plain manual line\n",
      );
      yield* writeMemoryNote({
        fs,
        path,
        memoryDir,
        title: "C",
        content: "c body",
        nowIso: "2026-11-20T00:00:00.000Z",
      });
      const index = yield* fs.readFileString(path.join(memoryDir, "MEMORY.md"));
      expect(index).toBe(
        "# Shared memory\n- [A](a.md) - first\n- [B](b.md) - b\n- plain manual line\n- [C](c.md) - c body\n",
      );
      // Existing note lines pointing at real files also survive.
      const again = yield* writeMemoryNote({
        fs,
        path,
        memoryDir,
        title: "C",
        content: "c body v2",
        nowIso: "2026-11-20T00:00:00.000Z",
      });
      const indexAgain = yield* fs.readFileString(path.join(memoryDir, "MEMORY.md"));
      expect(indexAgain).toContain(`](${path.basename(again.path)})`);
      expect(indexAgain).toContain("- [A](a.md) - first");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("concurrent same-title writes from two projects keep both notes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const memoryDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-race-" });
      const base = { fs, path, memoryDir, title: "Race", nowIso: "2026-11-20T00:00:00.000Z" };
      const written = yield* Effect.forEach(
        [
          { root: "C:\\repo\\alpha", content: "alpha race" },
          { root: "C:/repo/beta", content: "beta race" },
        ],
        (item) => writeMemoryNote({ ...base, projectRoot: item.root, content: item.content }),
        { concurrency: "unbounded" },
      );
      expect(new Set(written.map((note) => note.path)).size).toBe(2);
      expect(written.map((note) => path.basename(note.path)).toSorted()).toEqual([
        "race-2.md",
        "race.md",
      ]);
      const bodies = yield* Effect.forEach(written, (note) => fs.readFileString(note.path));
      expect(bodies.join("\n")).toContain("alpha race");
      expect(bodies.join("\n")).toContain("beta race");
      const index = yield* fs.readFileString(path.join(memoryDir, "MEMORY.md"));
      expect(index.trim().split("\n")).toHaveLength(2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("filters PT/EN stop-words, falling back to all words for stop-word-only queries", () => {
    expect(meaningfulQueryWords("the release for windows")).toEqual(["release", "windows"]);
    expect(meaningfulQueryWords("como usar o vp para testes em portugues")).toEqual([
      "como",
      "usar",
      "o",
      "vp",
      "testes",
      "portugues",
    ]);
    expect(meaningfulQueryWords("how what the")).toEqual(["how", "what", "the"]);
    expect(
      memoryQualityMultiplier(
        { source: "memory", title: "neutral", body: "neutral body" },
        1_800_000_000_000,
      ),
    ).toBeCloseTo(1.1, 5);
  });

  it("ranks exact AND matches before noisy partial matches, then fills with OR", () => {
    const docs: Array<MemoryDoc> = [
      { source: "memory", title: "partial-alpha", body: "alpha alpha alpha alpha alpha" },
      { source: "memory", title: "exact-note", body: "alpha beta" },
      { source: "memory", title: "partial-beta", body: "beta beta beta beta beta" },
    ];
    expect(searchMemoryDocs(docs, "alpha beta", 1).map((hit) => hit.title)).toEqual(["exact-note"]);
    const hits = searchMemoryDocs(docs, "alpha beta", 3);
    expect(hits[0]?.title).toBe("exact-note");
    expect(hits.map((hit) => hit.title).toSorted()).toEqual([
      "exact-note",
      "partial-alpha",
      "partial-beta",
    ]);
    // No doc has both terms: OR still fills the result instead of returning nothing.
    const fallback = searchMemoryDocs(docs.slice(0, 1), "alpha beta", 5);
    expect(fallback.map((hit) => hit.title)).toEqual(["partial-alpha"]);
    // Stop-words do not let a doc full of "the" beat the note matching the real terms.
    const stopDocs: Array<MemoryDoc> = [
      { source: "memory", title: "filler", body: "the the the the the the the the" },
      { source: "memory", title: "release-windows", body: "release windows nightly build" },
    ];
    expect(searchMemoryDocs(stopDocs, "the release windows", 1)[0]?.title).toBe("release-windows");
  });

  it("boosts recent, confident, often-hit docs over stale identical text", () => {
    const nowMs = 1_800_000_000_000;
    const body = "zebrafish zebrafish zebrafish facts";
    const fresh: MemoryDoc = {
      source: "memory",
      title: "fresh-note",
      body,
      modifiedMs: nowMs,
      confidence: 1,
      hits: 100,
    };
    const stale: MemoryDoc = {
      source: "memory",
      title: "stale-note",
      body,
      modifiedMs: nowMs - 400 * 24 * 60 * 60 * 1_000,
      confidence: 0.1,
      hits: 0,
    };
    expect(memoryQualityMultiplier(fresh, nowMs)).toBeGreaterThan(
      memoryQualityMultiplier(stale, nowMs),
    );
    expect(searchMemoryDocs([stale, fresh], "zebrafish", 2).map((hit) => hit.title)).toEqual([
      "fresh-note",
      "stale-note",
    ]);
  });

  it.effect("caches by (name, mtimeMs, size) and invalidates on size or mtime change", () =>
    Effect.gen(function* () {
      clearMemoryDocCache();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const memoryDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-cache-" });
      const notePath = path.join(memoryDir, "cached.md");
      yield* fs.writeFileString(
        notePath,
        "---\nname: cached-note\ndescription: alpha fact one\nmetadata:\n  modified: 2026-01-01T00:00:00.000Z\n---\n\nalpha fact one\n",
      );
      yield* fs.writeFileString(
        path.join(memoryDir, "plain.md"),
        "---\nname: plain-note\n---\n\nplain body\n",
      );
      const first = yield* collectMemoryDocs({ fs, path, memoryDir });
      const cachedDoc = first.find((doc) => doc.title === "cached-note");
      expect(cachedDoc?.modifiedMs).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
      const plainDoc = first.find((doc) => doc.title === "plain-note");
      expect(typeof plainDoc?.modifiedMs).toBe("number");

      // Same-size rewrite with the original mtime restored: the cache must serve the old text.
      const originalMtime = Option.getOrThrow((yield* fs.stat(notePath)).mtime);
      const cachedRaw = yield* fs.readFileString(notePath);
      yield* fs.writeFileString(notePath, cachedRaw.replaceAll("alpha fact one", "alpha fact two"));
      yield* fs.utimes(notePath, originalMtime, originalMtime);
      const second = yield* collectMemoryDocs({ fs, path, memoryDir });
      expect(second.find((doc) => doc.title === "cached-note")?.body).toContain("alpha fact one");
      expect(second.find((doc) => doc.title === "cached-note")?.body).not.toContain(
        "alpha fact two",
      );

      // A size change busts the cache even inside the same mtime tick.
      yield* fs.writeFileString(
        notePath,
        `${cachedRaw.replaceAll("alpha fact one", "alpha fact two")} extra\n`,
      );
      const third = yield* collectMemoryDocs({ fs, path, memoryDir });
      expect(third.find((doc) => doc.title === "cached-note")?.body).toContain("alpha fact two");
      expect(third.find((doc) => doc.title === "cached-note")?.body).not.toContain(
        "alpha fact one",
      );
      clearMemoryDocCache();
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
