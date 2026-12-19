import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { BUNDLED_SKILLS } from "./bundledSkills.generated.ts";
import { installBundledSkills } from "./installBundledSkills.ts";

it.layer(NodeServices.layer)("installBundledSkills", (it) => {
  it.effect("matches the skill sources in .agents/skills", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = path.resolve(import.meta.dirname, "../../../..");
      for (const skill of BUNDLED_SKILLS) {
        for (const [file, contents] of Object.entries(skill.files)) {
          const source = yield* fs.readFileString(
            path.join(root, ".agents", "skills", skill.name, file),
          );
          assert.strictEqual(contents, source, `run scripts/sync-bundled-skills.py (${file})`);
        }
      }
    }),
  );

  it.effect("installs missing skills and keeps an existing one untouched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bundled-skills-" });
      const environment = { CLAUDE_CONFIG_DIR: configDir };
      const skillMd = path.join(configDir, "skills", "conselho", "SKILL.md");

      yield* installBundledSkills(environment);
      assert.strictEqual(
        yield* fs.readFileString(skillMd),
        BUNDLED_SKILLS.find((skill) => skill.name === "conselho")?.files["SKILL.md"],
      );

      yield* fs.writeFileString(skillMd, "edited");
      yield* installBundledSkills(environment);
      assert.strictEqual(yield* fs.readFileString(skillMd), "edited");
      assert.isFalse(yield* fs.exists(path.join(configDir, "skills", "conselho.installing")));
    }),
  );

  it.effect("also seeds ~/.agents/skills when the harness folder exists, touching no skill", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bundled-home-" });
      const configDir = path.join(home, ".claude");
      const agentsSkills = path.join(home, ".agents", "skills");
      const userSkill = path.join(agentsSkills, "user-skill", "SKILL.md");
      yield* fs.makeDirectory(path.dirname(userSkill), { recursive: true });
      yield* fs.writeFileString(userSkill, "mine");

      yield* installBundledSkills({
        CLAUDE_CONFIG_DIR: configDir,
        HOME: home,
        USERPROFILE: home,
      });

      assert.isTrue(
        yield* fs.exists(path.join(configDir, "skills", "conselho", "SKILL.md")),
        "Claude skills folder is seeded",
      );
      assert.isTrue(
        yield* fs.exists(path.join(agentsSkills, "conselho", "SKILL.md")),
        "canonical ~/.agents/skills is seeded",
      );
      assert.strictEqual(yield* fs.readFileString(userSkill), "mine");

      // No harness folder: leave the home alone instead of creating ~/.agents.
      const bareHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bundled-bare-home-" });
      yield* installBundledSkills({
        CLAUDE_CONFIG_DIR: path.join(bareHome, ".claude"),
        HOME: bareHome,
        USERPROFILE: bareHome,
      });
      assert.isFalse(yield* fs.exists(path.join(bareHome, ".agents")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
