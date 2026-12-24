import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeHandoffFile } from "./handoff-file";

let cwd: string | null = null;

afterEach(async () => {
  if (cwd) await rm(cwd, { recursive: true, force: true });
  cwd = null;
});

describe("writeHandoffFile", () => {
  it("always asks for working directory inspection and makes git commands conditional", async () => {
    cwd = await mkdtemp(join(tmpdir(), "continuity-handoff-"));
    const handoff = "# Original task\n\nFix the bug";
    const prompt = await writeHandoffFile(cwd, "agent-12345678", handoff);

    expect(prompt).toContain("Inspect the current state of the working directory before acting.");
    expect(prompt).toContain(
      "If it is a git repository, use `git status` and `git diff` to review the working tree.",
    );
    expect(prompt).not.toContain("Then inspect the working tree (`git status`, `git diff`)");
    const file = prompt.split("\n")[1]!.replace("Read the handoff file first: ", "");
    expect(await readFile(file, "utf8")).toBe(`${handoff}\n`);
  });
});
