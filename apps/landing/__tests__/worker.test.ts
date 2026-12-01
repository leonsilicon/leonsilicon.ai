import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { DESTINATION } from "../worker.ts";

test("every path on leonsilicon.ai redirects to the Hostinger site", () => {
  for (const path of ["/", "/autolinear", "/autolinear/", "/foo/bar?x=1"]) {
    const response = worker.fetch(new Request(`https://leonsilicon.ai${path}`));
    assert.equal(response.status, 301);
    assert.equal(response.headers.get("location"), DESTINATION);
  }
});
