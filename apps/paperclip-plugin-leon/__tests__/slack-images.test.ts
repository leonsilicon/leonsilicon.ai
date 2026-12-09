/**
 * A conversation's images stay where the agent can open them again.
 *
 * On 2026-12-09 the owner posted a screenshot in an issue channel and got an answer about it. A
 * minute later he asked for more about the same screenshot, and the agent asked him to upload it
 * again: the first turn had removed its copy when it ended, and the second turn's run had only
 * the session's memory of a path.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentSessionEvent, PluginContext } from "@-/com.npmjs.paperclipai__plugin-sdk";
import { config, OWNER } from "#fixtures";
import { SlackGateway } from "#slack-gateway";
import { EARLIER_IMAGES_TOLD, safeFileName, SlackImages } from "#slack-images";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+JM7sAAAAASUVORK5CYII=",
  "base64",
);
const EARLIER_BLOCK = /Images attached to earlier messages of this conversation are still at/;

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paperclip-slack-images-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(done: () => boolean, what: string): Promise<void> {
  for (let waited = 0; waited < 10_000; waited += 10) {
    if (done()) return;
    await delay(10);
  }
  assert.fail(`timed out waiting until ${what}`);
}

async function age(file: string, days: number): Promise<void> {
  const then = new Date(Date.now() - days * 86_400_000);
  await utimes(file, then, then);
}

// ── The store ─────────────────────────────────────────────────────────────────────────────────

test("an image a turn kept is listed for the later turns of its conversation, and for no other", async (t) => {
  const images = new SlackImages(tempDir(t));
  const first = await images.keep("slack:CISSUE", "100.000100", 1, "png", PNG);
  const second = await images.keep("slack:CISSUE", "100.000100", 2, "jpg", PNG);
  const later = await images.keep("slack:CISSUE", "100.000300", 1, "png", PNG);
  await images.keep("slack:COTHER", "100.000200", 1, "png", PNG);

  assert.deepEqual(await readFile(first), PNG);
  assert.match(first, /\/image-1\.png$/);
  // The turn that kept them is not told of its own.
  assert.deepEqual(await images.earlier("slack:CISSUE", "100.000100"), [
    { path: later, ts: "100.000300", kind: "image" },
  ]);
  // A later turn is told of all of them, oldest first.
  assert.deepEqual(await images.earlier("slack:CISSUE", "100.000400"), [
    { path: first, ts: "100.000100", kind: "image" },
    { path: second, ts: "100.000100", kind: "image" },
    { path: later, ts: "100.000300", kind: "image" },
  ]);
  assert.deepEqual(await images.earlier("slack:CNEVER", "100.000400"), []);
});

test("a turn that is sent again writes over what it kept, and its directory says nothing of the channel", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  const once = await images.keep("slack:CSECRETNAME:200.000001", "200.000001", 1, "png", PNG);
  const twice = await images.keep(
    "slack:CSECRETNAME:200.000001",
    "200.000001",
    1,
    "png",
    Buffer.from("again"),
  );
  assert.equal(once, twice);
  assert.deepEqual(await readFile(twice), Buffer.from("again"));
  assert.ok(once.startsWith(path.join(dataDir, "slack-images") + path.sep));
  assert.doesNotMatch(once, /CSECRETNAME/);
  assert.equal((await stat(once)).mode & 0o077, 0, "only the plugin's user can read it");
});

test("a message time or an extension that is no file name cannot leave the conversation's directory", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  const kept = await images.keep("slack:CISSUE", "../../../escape", 1, "../sh", PNG);
  assert.ok(kept.startsWith(path.join(dataDir, "slack-images") + path.sep));
  assert.equal(path.relative(path.join(dataDir, "slack-images"), kept).split(path.sep).length, 3);
  assert.match(kept, /\/image-1\.bin$/);
});

test("only the newest earlier images are listed", async (t) => {
  const images = new SlackImages(tempDir(t));
  const kept: string[] = [];
  for (let n = 1; n <= EARLIER_IMAGES_TOLD + 3; n++) {
    kept.push(
      await images.keep("slack:CISSUE", `300.${String(n).padStart(6, "0")}`, 1, "png", PNG),
    );
  }
  const listed = await images.earlier("slack:CISSUE", "400.000001");
  assert.deepEqual(
    listed.map((image) => image.path),
    kept.slice(-EARLIER_IMAGES_TOLD),
  );
});

test("an image past its two weeks is not listed and is removed, with the directories it leaves empty", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  const old = await images.keep("slack:CISSUE", "500.000001", 1, "png", PNG);
  const fresh = await images.keep("slack:CISSUE", "500.000002", 1, "png", PNG);
  const otherOld = await images.keep("slack:COTHER", "500.000003", 1, "png", PNG);
  await age(old, 15);
  await age(otherOld, 15);

  assert.deepEqual(await images.earlier("slack:CISSUE", "600.000001"), [
    { path: fresh, ts: "500.000002", kind: "image" },
  ]);
  await assert.rejects(stat(old), { code: "ENOENT" });

  await images.forgetOld();
  await assert.rejects(stat(otherOld), { code: "ENOENT" });
  assert.deepEqual(await readFile(fresh), PNG);
  // One conversation is left, with one turn's directory in it.
  const root = path.join(dataDir, "slack-images");
  const conversations = await readdir(root);
  assert.equal(conversations.length, 1);
  assert.deepEqual(await readdir(path.join(root, conversations[0] ?? "")), ["500.000002"]);
});

test("over the size limit the oldest images go first", async (t) => {
  const images = new SlackImages(tempDir(t), { maxBytes: PNG.length * 2 });
  const oldest = await images.keep("slack:CISSUE", "700.000001", 1, "png", PNG);
  const middle = await images.keep("slack:COTHER", "700.000002", 1, "png", PNG);
  const newest = await images.keep("slack:CISSUE", "700.000003", 1, "png", PNG);
  await age(oldest, 3);
  await age(middle, 2);
  await images.forgetOld();
  await assert.rejects(stat(oldest), { code: "ENOENT" });
  assert.deepEqual(await readFile(middle), PNG);
  assert.deepEqual(await readFile(newest), PNG);
});

/** A directory outside the store, holding an old `image-1.png` and, inside a turn directory, another. */
async function outsideWithOldImages(t: TestContext, dataDir: string) {
  const outside = path.join(dataDir, "outside");
  await mkdir(path.join(outside, "700.000001"), { recursive: true });
  const direct = path.join(outside, "image-1.png");
  const nested = path.join(outside, "700.000001", "image-1.png");
  for (const file of [direct, nested]) {
    await writeFile(file, PNG);
    await age(file, 20);
  }
  await age(path.join(outside, "700.000001"), 20);
  await age(outside, 20);
  return { outside, direct, nested };
}

test("a link in the place of a message's directory is not followed, and what it leads to is not removed", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  const real = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG);
  const { outside, direct } = await outsideWithOldImages(t, dataDir);
  await symlink(outside, path.join(path.dirname(path.dirname(real)), "100.000002"));

  assert.deepEqual(await images.earlier("slack:CISSUE", "200.000001"), [
    { path: real, ts: "100.000001", kind: "image" },
  ]);
  await images.forgetOld();
  assert.deepEqual(await readFile(direct), PNG);
});

test("a link in the place of a conversation's directory is not followed, and what it leads to is not removed", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  const kept = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG);
  const conversation = path.dirname(path.dirname(kept));
  const { outside, direct, nested } = await outsideWithOldImages(t, dataDir);
  // The conversation's own directory is replaced by a link to the outside one.
  await rm(conversation, { recursive: true });
  await symlink(outside, conversation);

  assert.deepEqual(await images.earlier("slack:CISSUE", "200.000001"), []);
  await images.forgetOld();
  assert.deepEqual(await readFile(direct), PNG);
  assert.deepEqual(await readFile(nested), PNG);
});

test("a link named like a kept file is not listed, and its target is not removed", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  const real = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG);
  const target = path.join(dataDir, "secret.png");
  await writeFile(target, PNG);
  await age(target, 20);
  await symlink(target, path.join(path.dirname(real), "image-2.png"));

  assert.deepEqual(await images.earlier("slack:CISSUE", "200.000001"), [
    { path: real, ts: "100.000001", kind: "image" },
  ]);
  await age(real, 20);
  await images.forgetOld();
  assert.deepEqual(await readFile(target), PNG);
});

test("one file that cannot be removed does not end the clean-up", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root can remove anything");
    return;
  }
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  const stuck = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG);
  const other = await images.keep("slack:CISSUE", "100.000002", 1, "png", PNG);
  for (const file of [stuck, other]) {
    await age(file, 20);
    await age(path.dirname(file), 20);
  }
  // A directory that cannot be written to does not let its file go.
  await chmod(path.dirname(stuck), 0o500);
  try {
    await images.forgetOld();
    assert.deepEqual(await readFile(stuck), PNG);
    await assert.rejects(stat(other), { code: "ENOENT" });
  } finally {
    // Before the temp directory is removed.
    await chmod(path.dirname(stuck), 0o700);
  }
});

/** The two ways to keep something, each with the name it writes under. */
const KEEPS: [
  what: string,
  keep: (images: SlackImages, ts: string) => Promise<string>,
  name: string,
][] = [
  ["an image", (images, ts) => images.keep("slack:CISSUE", ts, 1, "png", PNG), "image-1.png"],
  [
    "a file",
    (images, ts) => images.keepFile("slack:CISSUE", ts, 1, "Report.pdf", PNG),
    `file-1-${safeFileName("Report.pdf")}`,
  ],
];

for (const [what, keep, name] of KEEPS) {
  test(`keeping ${what} is refused where a link stands in the place of the conversation's directory`, async (t) => {
    const dataDir = tempDir(t);
    const images = new SlackImages(dataDir);
    const probe = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG);
    const conversation = path.dirname(path.dirname(probe));
    const outside = path.join(dataDir, "outside");
    await rm(conversation, { recursive: true });
    await mkdir(outside);
    await symlink(outside, conversation);

    await assert.rejects(keep(images, "100.000002"));
    assert.deepEqual(await readdir(outside), []);
  });

  test(`keeping ${what} is refused where a link stands in the place of the message's directory`, async (t) => {
    const dataDir = tempDir(t);
    const images = new SlackImages(dataDir);
    const probe = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG);
    const outside = path.join(dataDir, "outside");
    await mkdir(outside);
    await symlink(outside, path.join(path.dirname(path.dirname(probe)), "100.000002"));

    await assert.rejects(keep(images, "100.000002"));
    assert.deepEqual(await readdir(outside), []);
  });

  test(`keeping ${what} is refused where a link stands in the place of the file itself`, async (t) => {
    const dataDir = tempDir(t);
    const images = new SlackImages(dataDir);
    const probe = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG);
    const target = path.join(dataDir, "precious.txt");
    await writeFile(target, "known content");
    const dir = path.join(path.dirname(path.dirname(probe)), "100.000002");
    await mkdir(dir, { mode: 0o700 });
    await symlink(target, path.join(dir, name));

    await assert.rejects(keep(images, "100.000002"));
    assert.equal(await readFile(target, "utf8"), "known content");
  });
}

test("after refusals, a normal image and file are still kept, privately, inside the store", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  const probe = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG);
  const conversation = path.dirname(path.dirname(probe));
  const outside = path.join(dataDir, "outside");
  await mkdir(outside);
  await symlink(outside, path.join(conversation, "100.000002"));
  await assert.rejects(images.keep("slack:CISSUE", "100.000002", 1, "png", PNG));
  await assert.rejects(images.keepFile("slack:CISSUE", "100.000002", 1, "Report.pdf", PNG));

  const store = path.join(dataDir, "slack-images");
  for (const kept of [
    await images.keep("slack:CISSUE", "100.000003", 1, "png", PNG),
    await images.keepFile("slack:CISSUE", "100.000003", 2, "Report.pdf", PNG),
  ]) {
    assert.ok(kept.startsWith(store + path.sep), kept);
    assert.deepEqual(await readFile(kept), PNG);
    assert.equal((await stat(kept)).mode & 0o777, 0o600);
    assert.equal((await stat(path.dirname(kept))).mode & 0o777, 0o700);
  }
  assert.deepEqual(await readdir(outside), []);
});

// ── What a message's directory remembers: the Slack file IDs in the names ─────────────────────

test("a kept file with a Slack file ID is listed by that ID with its path, kind and size, and is named with it", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  const image = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG, "F0IMAGE1");
  const file = await images.keepFile("slack:CISSUE", "100.000001", 2, "Report.pdf", PNG, "F0FILE1");

  assert.equal(path.basename(image), "image-1.F0IMAGE1.png");
  assert.equal(path.basename(file), "file-2.F0FILE1-Report.pdf");
  const own = await images.own("slack:CISSUE", "100.000001");
  assert.deepEqual(
    [...own].sort(([a], [b]) => a.localeCompare(b)),
    [
      ["F0FILE1", { path: file, kind: "file", size: PNG.length }],
      ["F0IMAGE1", { path: image, kind: "image", size: PNG.length }],
    ],
  );
  // Nothing else is written beside them: the names are all the store remembers.
  assert.deepEqual((await readdir(path.dirname(image))).sort(), [
    "file-2.F0FILE1-Report.pdf",
    "image-1.F0IMAGE1.png",
  ]);
  assert.equal((await images.own("slack:CISSUE", "100.000002")).size, 0);
});

test("a file kept without an ID, or with one that is not a Slack file ID, has the old name and is not listed by own()", async (t) => {
  const images = new SlackImages(tempDir(t));
  const kept: string[] = [];
  // Numbers 1 to 4 are images, 5 to 8 other files, each with something that is no ID.
  const invalid = [undefined, null, "f0abc", "../x", ""];
  for (const [n, id] of invalid.entries()) {
    kept.push(await images.keep("slack:CISSUE", "100.000001", n + 1, "png", PNG, id));
  }
  for (const [n, id] of invalid.entries()) {
    kept.push(await images.keepFile("slack:CISSUE", "100.000001", n + 6, "a.pdf", PNG, id));
  }
  assert.deepEqual(
    kept.map((file) => path.basename(file)),
    [
      "image-1.png",
      "image-2.png",
      "image-3.png",
      "image-4.png",
      "image-5.png",
      "file-6-a.pdf",
      "file-7-a.pdf",
      "file-8-a.pdf",
      "file-9-a.pdf",
      "file-10-a.pdf",
    ],
  );
  assert.equal((await images.own("slack:CISSUE", "100.000001")).size, 0);
  for (const file of kept) assert.deepEqual(await readFile(file), PNG);
  assert.equal((await readdir(path.dirname(kept[0] ?? ""))).length, kept.length);
});

test("a kept file that is removed from disk is no longer given by own()", async (t) => {
  const images = new SlackImages(tempDir(t));
  const gone = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG, "F0GONE1");
  const stays = await images.keepFile("slack:CISSUE", "100.000001", 2, "a.pdf", PNG, "F0STAYS1");
  await rm(gone);
  assert.deepEqual([...(await images.own("slack:CISSUE", "100.000001")).keys()], ["F0STAYS1"]);
  assert.deepEqual(await readFile(stays), PNG);
});

test("names of the old format never carry an ID: own() gives nothing for them and earlier() still lists them", async (t) => {
  const images = new SlackImages(tempDir(t));
  // An old image, and an old file whose own name happens to begin like a Slack file ID.
  const image = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG);
  const file = await images.keepFile("slack:CISSUE", "100.000001", 2, "F0ABC-report.pdf", PNG);
  assert.equal(path.basename(image), "image-1.png");
  assert.equal(path.basename(file), "file-2-F0ABC-report.pdf");

  assert.equal((await images.own("slack:CISSUE", "100.000001")).size, 0);
  assert.deepEqual(await images.earlier("slack:CISSUE", "100.000002"), [
    { path: image, ts: "100.000001", kind: "image" },
    { path: file, ts: "100.000001", kind: "file" },
  ]);
});

test("what the store never writes gives nothing in own() and is not read through", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  const first = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG, "F0GOOD1");
  const dir = path.dirname(first);
  const outside = path.join(dataDir, "outside.png");
  await writeFile(outside, PNG);

  // A link named like a kept file, to a file outside the store.
  await symlink(outside, path.join(dir, "image-1.F0A.png"));
  // A directory named like one.
  await mkdir(path.join(dir, "image-2.F0B.png"));
  await mkdir(path.join(dir, "file-3.F0C-report.pdf"));
  // What a keep that ended in the middle leaves.
  await writeFile(path.join(dir, "part-0123456789abcdef"), PNG);
  // The list an older build wrote.
  await writeFile(path.join(dir, "kept.json"), JSON.stringify({ F0LISTED: "image-1.F0GOOD1.png" }));
  // Names that are not the store's: no number, and an ID in lowercase.
  await writeFile(path.join(dir, "image-x.F0D.png"), PNG);
  await writeFile(path.join(dir, "image-1.f0a.png"), PNG);
  await writeFile(path.join(dir, "file-4.f0e-report.pdf"), PNG);

  assert.deepEqual([...(await images.own("slack:CISSUE", "100.000001")).keys()], ["F0GOOD1"]);
});

test("two Slack files kept at the same number in one message's directory are two files, and own() gives each its own", async (t) => {
  const images = new SlackImages(tempDir(t));
  const a = Buffer.from("the first file");
  const b = Buffer.from("the second one, longer");
  const first = await images.keep("slack:CISSUE", "100.000001", 1, "png", a, "F0A");
  const second = await images.keep("slack:CISSUE", "100.000001", 1, "png", b, "F0B");
  assert.notEqual(first, second);
  assert.deepEqual(await readFile(first), a);
  assert.deepEqual(await readFile(second), b);

  const own = await images.own("slack:CISSUE", "100.000001");
  assert.deepEqual(
    [...own].sort(([x], [y]) => x.localeCompare(y)),
    [
      ["F0A", { path: first, kind: "image", size: a.length }],
      ["F0B", { path: second, kind: "image", size: b.length }],
    ],
  );
});

test("the same ID kept twice under different numbers gives one entry in own(), the first by name", async (t) => {
  const images = new SlackImages(tempDir(t));
  const one = await images.keep(
    "slack:CISSUE",
    "100.000001",
    1,
    "png",
    Buffer.from("one"),
    "F0SAME",
  );
  const two = await images.keep(
    "slack:CISSUE",
    "100.000001",
    2,
    "png",
    Buffer.from("two"),
    "F0SAME",
  );
  const own = await images.own("slack:CISSUE", "100.000001");
  assert.equal(own.size, 1);
  assert.equal(own.get("F0SAME")?.path, one);
  assert.equal(own.get("F0SAME")?.size, 3);
  assert.deepEqual(await readFile(two), Buffer.from("two"));
});

test("own() gives nothing where a link stands in the place of the conversation's or the message's directory", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  const kept = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG, "F0GOOD1");
  const message = path.dirname(kept);
  const conversation = path.dirname(message);
  assert.equal((await images.own("slack:CISSUE", "100.000001")).size, 1);

  // The message's directory is replaced by a link to a copy outside the store.
  const copy = path.join(dataDir, "copy");
  await mkdir(copy);
  await writeFile(path.join(copy, "image-1.F0GOOD1.png"), PNG);
  await rm(message, { recursive: true });
  await symlink(copy, message);
  assert.equal((await images.own("slack:CISSUE", "100.000001")).size, 0);

  // The conversation's directory is replaced by a link to the outside.
  const outside = path.join(dataDir, "outside");
  await mkdir(path.join(outside, "100.000001"), { recursive: true });
  await writeFile(path.join(outside, "100.000001", "image-1.F0GOOD1.png"), PNG);
  await rm(conversation, { recursive: true });
  await symlink(outside, conversation);
  assert.equal((await images.own("slack:CISSUE", "100.000001")).size, 0);
});

test("after a keep no part file is left in the message directory, and none after a refused one either", async (t) => {
  const images = new SlackImages(tempDir(t));
  const kept = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG, "F0GOOD1");
  const dir = path.dirname(kept);
  assert.deepEqual(
    (await readdir(dir)).filter((name) => name.startsWith("part-")),
    [],
  );

  // A directory stands in the place of the file: the keep is refused.
  await mkdir(path.join(dir, "image-2.F0BAD1.png"));
  await assert.rejects(images.keep("slack:CISSUE", "100.000001", 2, "png", PNG, "F0BAD1"));
  assert.deepEqual(
    (await readdir(dir)).filter((name) => name.startsWith("part-")),
    [],
  );
});

test("earlier() lists the files of both formats of an earlier message, images before other files, by number, and never a part file or kept.json", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  // Kept in an order that is neither the listing's nor the number's.
  const file10 = await images.keepFile("slack:CISSUE", "100.000001", 10, "a.pdf", PNG, "F0FILE10");
  const oldFile = await images.keepFile("slack:CISSUE", "100.000001", 3, "old.pdf", PNG);
  const image2 = await images.keep("slack:CISSUE", "100.000001", 2, "png", PNG, "F0IMAGE2");
  const oldImage = await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG);
  const file4 = await images.keepFile("slack:CISSUE", "100.000001", 4, "b.pdf", PNG, "F0FILE4");
  const dir = path.dirname(image2);
  await writeFile(path.join(dir, "part-0123456789abcdef"), PNG);
  await writeFile(path.join(dir, "kept.json"), "{}");

  assert.deepEqual(await images.earlier("slack:CISSUE", "100.000002"), [
    { path: oldImage, ts: "100.000001", kind: "image" },
    { path: image2, ts: "100.000001", kind: "image" },
    { path: oldFile, ts: "100.000001", kind: "file" },
    { path: file4, ts: "100.000001", kind: "file" },
    { path: file10, ts: "100.000001", kind: "file" },
  ]);
});

test("forgetOld() removes old files of both formats, and the directories go", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  const kept = [
    await images.keep("slack:CISSUE", "100.000001", 1, "png", PNG, "F0OLD1"),
    await images.keep("slack:CISSUE", "100.000001", 2, "png", PNG),
    await images.keepFile("slack:CISSUE", "100.000001", 3, "a.pdf", PNG, "F0OLD2"),
    await images.keepFile("slack:CISSUE", "100.000001", 4, "b.pdf", PNG),
  ];
  const dir = path.dirname(kept[0] ?? "");
  for (const file of kept) await age(file, 20);
  await age(dir, 20);
  await images.forgetOld();
  assert.deepEqual(await readdir(path.join(dataDir, "slack-images")), []);
});

test("nothing kept, and a store that cannot be read, list no images and fail no turn", async (t) => {
  const dataDir = tempDir(t);
  const images = new SlackImages(dataDir);
  assert.deepEqual(await images.earlier("slack:CISSUE", "800.000001"), []);
  await images.forgetOld();
  // A file where the store's directory should be.
  const blocked = new SlackImages(path.join(await images.keep("slack:C", "1.1", 1, "png", PNG)));
  assert.deepEqual(await blocked.earlier("slack:CISSUE", "800.000001"), []);
  await blocked.forgetOld();
  await assert.rejects(blocked.keep("slack:CISSUE", "800.000001", 1, "png", PNG));
});

// ── The gateway ───────────────────────────────────────────────────────────────────────────────

/** Slack's clock: every message of a test file has a time of its own. */
let clock = 1000;

/** A gateway whose agent records each prompt, and what the image paths in it held at the time. */
function gatewayThatLooks(t: TestContext, dataDir = tempDir(t)) {
  const prompts: string[] = [];
  const seen: { path: string; bytes: Buffer | null }[][] = [];
  const downloads: string[] = [];
  let slackFiles = true;

  t.mock.method(globalThis, "fetch", async (input: URL | string) => {
    const url = new URL(input);
    if (url.hostname === "files.slack.com") {
      downloads.push(url.pathname);
      if (!slackFiles) return new Response("gone", { status: 404 });
      return new Response(new Uint8Array(PNG), { headers: { "content-type": "image/png" } });
    }
    if (url.pathname === "/api/auth.test") {
      return Response.json({ ok: true, user_id: "UBOT", bot_id: "BBOT", team_id: "TTEST" });
    }
    return Response.json({ ok: true });
  });

  let runs = 0;
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    agents: {
      sessions: {
        async create(_agentId: string, _companyId: string, session: { taskKey: string }) {
          return { sessionId: `session:${session.taskKey}` };
        },
        async sendMessage(
          sessionId: string,
          _companyId: string,
          options: { prompt: string; onEvent: (event: AgentSessionEvent) => void },
        ) {
          const runId = `run-${++runs}`;
          const looked: { path: string; bytes: Buffer | null }[] = [];
          for (const [file] of options.prompt.matchAll(
            /^\/\S*\/image-\d+(?:\.F[A-Z0-9]+)?\.\w+/gm,
          )) {
            looked.push({ path: file, bytes: await readFile(file).catch(() => null) });
          }
          prompts.push(options.prompt);
          seen.push(looked);
          setImmediate(() =>
            options.onEvent({
              sessionId,
              runId,
              seq: 1,
              eventType: "done",
              stream: "system",
              message: "NO_REPLY",
              payload: null,
            }),
          );
          return { runId };
        },
      },
    },
  } as unknown as PluginContext;
  const gateway = new SlackGateway({ ctx, config: config(dataDir), hooks: {} });
  t.after(() => gateway.stop());

  const say = async (channel: string, text: string, files = 0) => {
    const ts = `${++clock}.000100`;
    const before = prompts.length;
    await gateway.handleSlackMessage(
      {
        type: "message",
        ...(files && { subtype: "file_share" }),
        channel,
        ts,
        user: OWNER,
        text,
        ...(files && {
          files: Array.from({ length: files }, (_, n) => ({
            id: `F${clock}${n}`,
            mimetype: "image/png",
            url_private_download: `https://files.slack.com/files-pri/TTEST-F${clock}${n}/download/shot.png`,
          })),
        }),
      },
      "TTEST",
    );
    await until(() => prompts.length > before, `the agent is given "${text}"`);
    return ts;
  };
  return {
    dataDir,
    prompts,
    seen,
    downloads,
    say,
    stop: () => gateway.stop(),
    slackLosesItsFiles: () => {
      slackFiles = false;
    },
  };
}

test("the owner's next message in a conversation is answered with the earlier screenshot still at hand", async (t) => {
  const h = gatewayThatLooks(t);
  const first = await h.say("CISSUE", "what did i do wrong here", 1);
  assert.match(h.prompts[0] ?? "", /Inspect them with the image-viewing tool before answering/);
  assert.doesNotMatch(h.prompts[0] ?? "", EARLIER_BLOCK);
  assert.equal(h.seen[0]?.length, 1);
  assert.deepEqual(h.seen[0]?.[0]?.bytes, PNG);
  const shot = h.seen[0]?.[0]?.path ?? "";

  // The turn is over, and its image is still there.
  assert.deepEqual(await readFile(shot), PNG);

  await h.say("CISSUE", "give me a full corrected proof i'd write");
  const second = h.prompts[1] ?? "";
  assert.match(second, EARLIER_BLOCK);
  assert.ok(second.includes(`${shot} (Slack message ts=${first})`), "the earlier image is named");
  assert.doesNotMatch(second, /Images attached to the original Slack message/);
  // The second run opens the same file and reads the picture.
  assert.deepEqual(h.seen[1], [{ path: shot, bytes: PNG }]);
  // Slack was asked for the image once.
  assert.equal(h.downloads.length, 1);
});

test("a message with its own image is given both, each under what it is", async (t) => {
  const h = gatewayThatLooks(t);
  await h.say("CISSUE", "first shot", 1);
  await h.say("CISSUE", "second shot", 2);
  const second = h.prompts[1] ?? "";
  const own = second.slice(
    second.indexOf("Images attached to the original Slack message"),
    second.indexOf("Images attached to earlier messages"),
  );
  const earlier = second.slice(second.indexOf("Images attached to earlier messages"));
  assert.equal(own.match(/image-\d+(?:\.F[A-Z0-9]+)?\.png/g)?.length, 2);
  assert.equal(earlier.match(/image-\d+(?:\.F[A-Z0-9]+)?\.png/g)?.length, 1);
  assert.ok(earlier.includes(h.seen[0]?.[0]?.path ?? "none"));
  assert.ok(h.seen[1]?.every((image) => image.bytes?.equals(PNG)));
  assert.equal(h.seen[1]?.length, 3);
});

test("another conversation is not given the image", async (t) => {
  const h = gatewayThatLooks(t);
  const first = await h.say("CISSUE", "what did i do wrong here", 1);
  await h.say("COTHER", "unrelated");
  assert.doesNotMatch(h.prompts[1] ?? "", EARLIER_BLOCK);
  assert.deepEqual(h.seen[1], []);
  // The conversation the image was posted in still has it afterwards.
  await h.say("CISSUE", "and now?");
  assert.match(h.prompts[2] ?? "", EARLIER_BLOCK);
  assert.ok((h.prompts[2] ?? "").includes(`ts=${first}`));
});

test("an image Slack no longer serves is still at hand for the conversation's later turns", async (t) => {
  const h = gatewayThatLooks(t);
  await h.say("CISSUE", "what did i do wrong here", 1);
  h.slackLosesItsFiles();
  await h.say("CISSUE", "give me a full corrected proof i'd write");
  assert.deepEqual(h.seen[1], [{ path: h.seen[0]?.[0]?.path ?? "", bytes: PNG }]);
});

test("a new worker on the same data directory still gives the conversation its earlier image", async (t) => {
  const before = gatewayThatLooks(t);
  const first = await before.say("CISSUE", "what did i do wrong here", 1);
  const shot = before.seen[0]?.[0]?.path ?? "";
  await before.stop();

  const after = gatewayThatLooks(t, before.dataDir);
  await after.say("CISSUE", "give me a full corrected proof i'd write");
  assert.match(after.prompts[0] ?? "", EARLIER_BLOCK);
  assert.ok((after.prompts[0] ?? "").includes(`${shot} (Slack message ts=${first})`));
  assert.deepEqual(after.seen[0], [{ path: shot, bytes: PNG }]);
  assert.equal(after.downloads.length, 0);
});
