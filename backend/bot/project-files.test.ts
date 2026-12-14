import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { listProjectDirectory, readProjectFile, searchProjectText } from "./project-files";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))); });
it("reads and searches bounded project files while rejecting escaping paths and links", async () => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-project-reader-")); roots.push(parent);
  const project = path.join(parent, "project"); await fs.mkdir(project);
  await fs.writeFile(path.join(project, "text"), "needle\n" + "a".repeat(70_000));
  await fs.writeFile(path.join(project, "binary"), Buffer.from([0, 1]));
  await fs.writeFile(path.join(parent, "outside"), "secret");
  await fs.symlink(path.join(parent, "outside"), path.join(project, "link"));
  expect((await readProjectFile(project, "text")).nextOffset).toBe(65_536);
  expect((await readProjectFile(project, "binary")).binary).toBe(true);
  await expect(readProjectFile(project, "../outside")).rejects.toThrow();
  await expect(readProjectFile(project, path.join(parent, "outside"))).rejects.toThrow();
  await expect(readProjectFile(project, "link")).rejects.toThrow();
  expect((await listProjectDirectory(project, ".")).entries.map((item) => item.name)).not.toContain("link");
  expect((await searchProjectText(project, "needle")).matches).toMatchObject([{ path: "text", line: 1 }]);
});
