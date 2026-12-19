import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { BUNDLED_SKILLS } from "./bundledSkills.generated.ts";

/**
 * Seeds skills shipped with T3 Code into the user's Claude skills folder and, when the shared
 * harness folder already exists, the canonical `~/.agents/skills`. An existing skill folder is
 * never touched, so the user's edits (e.g. council.json) survive updates.
 */
// shortcut: ignores a Claude instance's custom homePath; read it from settings if someone uses one.
export const installBundledSkills = Effect.fn("installBundledSkills")(
  function* (environment: NodeJS.ProcessEnv) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home =
      environment.HOME?.trim() ||
      environment.USERPROFILE?.trim() ||
      (yield* HostProcess.HomeDirectory);
    const configDir = environment.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");

    const seed = Effect.fn("installBundledSkills.seed")(function* (skillsDir: string) {
      for (const skill of BUNDLED_SKILLS) {
        const directory = path.join(skillsDir, skill.name);
        if (yield* fs.exists(directory)) continue;
        // Write to a sibling and rename, so a failed write never leaves a half skill that blocks reinstall.
        const staging = `${directory}.installing`;
        yield* fs.remove(staging, { recursive: true, force: true });
        yield* fs.makeDirectory(staging, { recursive: true });
        for (const [file, contents] of Object.entries(skill.files)) {
          yield* fs.writeFileString(path.join(staging, file), contents);
        }
        yield* fs.rename(staging, directory);
      }
    });

    yield* seed(path.join(configDir, "skills"));
    // Gemini/Antigravity read the canonical folder; only fill it in for users who already have it.
    const agentsDir = path.join(home, ".agents");
    if (yield* fs.exists(agentsDir)) {
      yield* seed(path.join(agentsDir, "skills"));
    }
  },
  Effect.catchCause((cause) => Effect.logWarning("Failed to install bundled skills.", cause)),
);
