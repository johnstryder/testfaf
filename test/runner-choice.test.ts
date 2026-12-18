import { expect, test } from "bun:test";
import * as Fs from "node:fs";
import * as Os from "node:os";
import * as Path from "node:path";
import { makeWebHandler } from "../src/server.ts";

test("an edit keeps the runner you chose, until you choose another", async () => {
  const dataDir = Fs.mkdtempSync(Path.join(Os.tmpdir(), "testfaf-runner-"));
  const web = makeWebHandler({ dataDir });
  const post = async (path: string, body: unknown) =>
    (await (
      await web.handler(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      )
    ).json()) as any;
  try {
    // On its own, testfaf would pick vitest here.
    const files = { "package.json": `{"devDependencies":{"vitest":"4"}}`, "a.test.ts": "" };
    const { workspaceId, detected } = await post("/v0/upload_test", { files, runner: "node-test" });
    expect(detected.kind).toBe("node-test");
    const edit = async (more = {}) =>
      (await post("/v0/modify_test", { workspaceId, files: { "b.ts": "" }, ...more })).detected.kind;
    expect(await edit()).toBe("node-test");
    expect(await edit()).toBe("node-test");
    expect(await edit({ runner: "jest" })).toBe("jest");
    expect(await edit()).toBe("jest");

    const auto = await post("/v0/upload_test", { files });
    const changed = await post("/v0/modify_test", {
      workspaceId: auto.workspaceId,
      files: { "package.json": `{"devDependencies":{"jest":"30"}}` },
    });
    expect([auto.detected.kind, changed.detected.kind]).toEqual(["vitest", "jest"]);
  } finally {
    await web.dispose();
    Fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
