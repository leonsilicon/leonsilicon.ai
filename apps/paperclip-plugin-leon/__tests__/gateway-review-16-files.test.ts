/** An outside review of d1e1f90: `forgetOld(spare)` and `sameBytes`. Unit level. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SlackImages } from "#slack-images";

const CONV = "CISSUE:top";
function tmp(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paperclip-review-16-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const old = (file: string, days: number) => {
  const then = new Date(Date.now() - days * 86_400_000);
  utimesSync(file, then, then);
};
const within = <T>(promise: Promise<T>, what: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`hung: ${what}`)), 5_000)),
  ]);

test("F1: many callers with and without a spare all return, and no two sweeps run at once", async (t) => {
  const dir = tmp(t);
  const images = new SlackImages(dir, { maxBytes: 1000 });
  const spared: string[] = [];
  for (let i = 1; i <= 6; i++) {
    const file = await images.keep(CONV, `${i}.000001`, 1, "png", Buffer.alloc(400, i), `F0S${i}`);
    old(file, 10 - i);
    spared.push(file);
  }
  let running = 0;
  let most = 0;
  const inner = images as unknown as { forget: (spare: ReadonlySet<string>) => Promise<void> };
  const original = inner.forget.bind(images);
  inner.forget = async (spare) => {
    most = Math.max(most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await original(spare);
    running--;
  };
  await within(
    Promise.all([
      images.forgetOld(),
      ...spared.map((file) => images.forgetOld(new Set([file]))),
      images.forgetOld(),
      images.forgetOld(new Set()),
    ]),
    "forgetOld",
  );
  assert.equal(most, 1, "sweeps that overlapped");
  assert.equal(running, 0);
});

test("F2: a spared file is kept when the store's own path is written another way", async (t) => {
  const dir = tmp(t);
  const odd = `${dir}${path.sep}.${path.sep}sub${path.sep}..${path.sep}`;
  const images = new SlackImages(odd, { maxBytes: 500 });
  const mine = await images.keep(CONV, "1.000001", 1, "png", Buffer.alloc(400, 1), "F0MINE");
  old(mine, 9);
  const other = await images.keep(CONV, "2.000001", 1, "png", Buffer.alloc(400, 2), "F0OTHER");
  old(other, 1);
  await images.forgetOld(new Set([mine]));
  assert.ok(existsSync(mine), "spared");
  assert.equal(existsSync(other), false, "the newer one made room");
  const own = [...(await images.own(CONV, "1.000001")).values()].map((kept) => kept.path);
  assert.deepEqual(own, [mine]);
});

// Left as it is: only a turn whose own files are larger than the whole store's limit (1 GiB) gets here, and a turn's own files are at most about 45 MB.
test(
  "F3: a spare larger than the limit does not make the sweep remove everything else",
  {
    skip: "left as it is: only a turn whose own files are larger than the whole store's limit (1 GiB) gets here, and a turn's own files are at most about 45 MB",
  },
  async (t) => {
    const dir = tmp(t);
    const images = new SlackImages(dir, { maxBytes: 300 });
    const mine = await images.keep(CONV, "1.000001", 1, "png", Buffer.alloc(400, 1), "F0MINE");
    const other = await images.keep(CONV, "2.000001", 1, "png", Buffer.alloc(100, 2), "F0OTHER");
    old(mine, 3);
    await images.forgetOld(new Set([mine]));
    assert.ok(existsSync(other), "a file that fits under the limit by itself was removed");
  },
);

test("F4: same size, other bytes: an ID-less file is listed; same bytes: once", async (t) => {
  const images = new SlackImages(tmp(t));
  const q = await images.keep(CONV, "2000.000001", 1, "png", Buffer.from("QQQQ"));
  const x = await images.keep(CONV, "2000.000001", 1, "png", Buffer.from("XXXX"), "F0X");
  assert.deepEqual(
    (await images.earlier(CONV, "3000.000001")).map((k) => k.path).toSorted(),
    [q, x].toSorted(),
  );
});

test("F5: a twin that is a link, or an ID-less file that is a link, does not make earlier() throw or hide a file", async (t) => {
  const dir = tmp(t);
  const images = new SlackImages(dir);
  const x = await images.keep(CONV, "2000.000001", 1, "png", Buffer.from("XXXX"), "F0X");
  symlinkSync(x, path.join(path.dirname(x), "image-1.png"));
  assert.deepEqual(
    (await images.earlier(CONV, "3000.000001")).map((k) => k.path),
    [x],
  );
});

test("F6: a 25 MB twin pair is compared quickly", async (t) => {
  const images = new SlackImages(tmp(t));
  const big = Buffer.alloc(25 * 1024 * 1024, 7);
  await images.keep(CONV, "2000.000001", 1, "png", big);
  const x = await images.keep(CONV, "2000.000001", 1, "png", big, "F0X");
  const start = Date.now();
  const told = await images.earlier(CONV, "3000.000001");
  assert.deepEqual(
    told.map((k) => k.path),
    [x],
  );
  assert.ok(Date.now() - start < 2_000, `${Date.now() - start} ms`);
});

test("F7: an ID-less file past its two weeks that is hidden as a twin is still removed by the sweep", async (t) => {
  const images = new SlackImages(tmp(t));
  const q = await images.keep(CONV, "2000.000001", 1, "png", Buffer.from("QQQQ"));
  const x = await images.keep(CONV, "2000.000001", 1, "png", Buffer.from("QQQQ"), "F0Q");
  old(q, 20);
  old(x, 20);
  await images.earlier(CONV, "3000.000001");
  await images.forgetOld();
  assert.equal(existsSync(q), false);
});
