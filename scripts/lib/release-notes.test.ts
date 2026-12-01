import { describe, expect, test } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getStableReleaseCreateArgs } from "./release-notes.ts";

// The unit setup gives each file its own TMPDIR and removes it afterwards.
const makeTempDir = () => mkdtemp(join(tmpdir(), "release-notes-"));

describe("getStableReleaseCreateArgs", () => {
  test("uses plain generated notes when no intro file exists", async () => {
    const tempDir = await makeTempDir();
    expect(await getStableReleaseCreateArgs("1.0.0", tempDir)).toEqual({
      args: ["gh", "release", "create", "v1.0.0", "--generate-notes"],
    });
  });

  test("prepends version-specific notes when the intro file exists", async () => {
    const tempDir = await makeTempDir();
    const notesPath = join(tempDir, "v1.0.0.md");
    await Bun.write(notesPath, "Intro line\n\n- Highlight");

    expect(await getStableReleaseCreateArgs("1.0.0", tempDir)).toEqual({
      args: [
        "gh",
        "release",
        "create",
        "v1.0.0",
        "--generate-notes",
        "--notes",
        "Intro line\n\n- Highlight",
      ],
      notesPath,
    });
  });

  test("ignores empty intro files", async () => {
    const tempDir = await makeTempDir();
    await Bun.write(join(tempDir, "v1.0.0.md"), "\n  \n");

    expect(await getStableReleaseCreateArgs("1.0.0", tempDir)).toEqual({
      args: ["gh", "release", "create", "v1.0.0", "--generate-notes"],
    });
  });
});
