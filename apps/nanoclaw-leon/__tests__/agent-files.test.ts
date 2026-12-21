import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { AgentFiles } from "#agent-files";
import { SlackImages } from "#slack-images";
import { handDownload } from "#beeper-tools";

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agent-files-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "groups", "leon");
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(root, "env"), "SECRET=1");
  return { root, home, files: new AgentFiles(home) };
}

test("a file is handed to the agent inside its folder, by the agent's own path", async (t) => {
  const { root, home, files } = setup(t);
  const source = path.join(root, "report.pdf");
  writeFileSync(source, "pdf");
  const given = await files.give(source, "beeper");
  assert.match(given, /^\/workspace\/agent\/leon-files\/beeper\/[0-9a-f]{16}\/report\.pdf$/);
  assert.equal(
    readFileSync(path.join(home, given.slice("/workspace/agent/".length)), "utf8"),
    "pdf",
  );
  assert.equal(await files.toHost(given), path.join(home, given.slice("/workspace/agent/".length)));
  // What is not in its folder keeps its name.
  assert.equal(files.toAgent(source), source);
});

test("only a file in the agent's folder can be sent, whatever path or link names it", async (t) => {
  const { root, home, files } = setup(t);
  writeFileSync(path.join(home, "mine.txt"), "x");
  mkdirSync(path.join(home, "folder"));
  symlinkSync(path.join(root, "env"), path.join(home, "link"));
  symlinkSync(root, path.join(home, "out"));

  assert.equal(await files.toHost("/workspace/agent/mine.txt"), path.join(home, "mine.txt"));
  assert.equal(await files.toHost("mine.txt"), path.join(home, "mine.txt"));
  for (const name of [
    path.join(root, "env"),
    "/workspace/agent/../../env",
    "../../env",
    "/workspace/agent/link",
    "/workspace/agent/out/env",
    "/workspace/agentx/mine.txt",
    "/workspace/agent",
  ]) {
    await assert.rejects(files.toHost(name), /Only a file under \/workspace\/agent/, name);
  }
  await assert.rejects(files.toHost("/workspace/agent/none"), /There is no file/);
  await assert.rejects(files.toHost("/workspace/agent/folder"), /is not a file/);
});

test("nothing is written or pruned through a link the agent put in place of a folder", async (t) => {
  const { root, home, files } = setup(t);
  const elsewhere = path.join(root, "elsewhere");
  mkdirSync(path.join(elsewhere, "beeper", "old"), { recursive: true });
  const kept = path.join(elsewhere, "beeper", "old", "keep.txt");
  writeFileSync(kept, "keep");
  utimesSync(kept, 0, 0);
  symlinkSync(elsewhere, path.join(home, "leon-files"));
  await assert.rejects(files.give(path.join(root, "env"), "beeper"), /is not a folder/);
  await files.prune(["beeper"]);
  assert.ok(existsSync(kept));
});

test("Slack's attachments are kept in the agent's folder, and not through a link there", async (t) => {
  const { root, home, files } = setup(t);
  const store = () => new SlackImages(files.dir, { makeRoot: (dir) => files.ensure(dir) });
  const kept = await store().keepFile("C1:top", "1.000001", 0, "plan.pdf", Buffer.from("pdf"));
  assert.match(files.toAgent(kept), /^\/workspace\/agent\/leon-files\/slack-images\/.+plan\.pdf$/);
  assert.equal(readFileSync(kept, "utf8"), "pdf");
  const elsewhere = path.join(root, "elsewhere");
  mkdirSync(elsewhere);
  rmSync(files.dir, { recursive: true });
  symlinkSync(elsewhere, path.join(home, "leon-files"));
  await assert.rejects(
    store().keepFile("C1:top", "1.000001", 0, "plan.pdf", Buffer.from("pdf")),
    /is not a folder/,
  );
  assert.deepEqual(readdirSync(elsewhere), []);
});

test("old downloads are pruned, and newer ones stay", async (t) => {
  const { root, home, files } = setup(t);
  const source = path.join(root, "a.txt");
  writeFileSync(source, "a");
  const host = (given: string) => path.join(home, given.slice("/workspace/agent/".length));
  const old = host(await files.give(source, "gmail"));
  const recent = host(await files.give(source, "gmail"));
  const days = Date.now() / 1000 - 15 * 86_400;
  utimesSync(old, days, days);
  await files.prune(["gmail", "beeper"]);
  assert.ok(!existsSync(old));
  assert.ok(!existsSync(path.dirname(old)));
  assert.ok(existsSync(recent));
});

test("a Beeper download is given as a copy the agent can open; an error stays as it is", async (t) => {
  const { root, home, files } = setup(t);
  const saved = path.join(root, "photo.jpg");
  writeFileSync(saved, "jpg");
  const result = (await handDownload(files, {
    path: saved,
    mime: "image/jpeg",
    note: "on the Paperclip host's persistent volume",
  })) as Record<string, string>;
  assert.match(result.path!, /^\/workspace\/agent\/leon-files\/beeper\//);
  assert.ok(existsSync(path.join(home, result.path!.slice("/workspace/agent/".length))));
  assert.doesNotMatch(result.note!, /Paperclip/);
  assert.equal(result.mime, "image/jpeg");
  assert.deepEqual(await handDownload(files, { error: "no such event" }), {
    error: "no such event",
  });
});
