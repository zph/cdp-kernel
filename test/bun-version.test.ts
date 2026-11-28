import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TESTED_BUN_VERSION } from "../src/bun-version.ts";

const MAKEFILE = new URL("../Makefile", import.meta.url);
const BUN_VERSION_LINE = /^BUN_VERSION \?= (\S+)$/m;

test("DENOC-022 tested Bun equals the Makefile BUN_VERSION", () => {
  const match = BUN_VERSION_LINE.exec(readFileSync(MAKEFILE, "utf8"));
  assert.ok(match, "Makefile has no BUN_VERSION ?= line");
  assert.equal(TESTED_BUN_VERSION, match[1]);
});

const PINNED_WORKFLOWS = ["ci.yml", "bench.yml", "soak.yml"];
const BUN_VERSION_INPUT = /^\s*bun-version:\s*(\S+)/gm;

test("DENOC-022 CI installs exactly the tested Bun", () => {
  for (const name of PINNED_WORKFLOWS) {
    const text = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
    const versions = [...text.matchAll(BUN_VERSION_INPUT)].map((m) => m[1]);
    assert.ok(versions.length > 0, `${name} sets no bun-version`);
    for (const v of versions) assert.equal(v, TESTED_BUN_VERSION, `${name} installs Bun ${v}`);
  }
});
