// Import-map resolution against the oracle Deno (DENOC-001, design D3 and probe P10).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { parseImportMap, resolveImport } from "../runtime/deno-import-map.mjs";
// @ts-expect-error plain .mjs script without types
import { findOracle } from "../scripts/deno-oracle.mjs";
import { startFixtureServer } from "./deno-fixture-server.ts";

const ORACLE_ERROR = "ERR";
const MAIN_REFERRER = "main.ts";
const SUB_REFERRER = "sub/mod.ts";
const LOOPBACK = "127.0.0.1";
const REMOTE_MODULE_PATH = "/remote/mod.ts";

const CONFIG = {
  imports: {
    "@std/yaml": "jsr:@std/yaml@^1.0.0",
    yaml: "npm:yaml@2",
    chalk: "npm:chalk@5.3.0",
    "lib/": "./lib/",
    "lib/deep/": "./deeper/",
    exact: "./exact.ts",
    "https://example.com/x.ts": "./local.ts",
    "./rel.ts": "./relmapped.ts",
  },
  scopes: {
    "./sub/": { "lib/": "./other/", exact: "./sub-exact.ts" },
    "./sub/mod.ts": { yaml: "npm:yaml@3" },
  },
};

interface Case {
  name: string;
  referrer: string;
  specifier: string;
}

const CASES: Case[] = [
  { name: "prefix alias", referrer: MAIN_REFERRER, specifier: "lib/a.ts" },
  { name: "jsr key expansion", referrer: MAIN_REFERRER, specifier: "@std/yaml/parse" },
  { name: "jsr exact key", referrer: MAIN_REFERRER, specifier: "@std/yaml" },
  { name: "npm key expansion", referrer: MAIN_REFERRER, specifier: "yaml/dist/x.js" },
  { name: "npm exact key", referrer: MAIN_REFERRER, specifier: "yaml" },
  { name: "npm pinned version key expansion", referrer: MAIN_REFERRER, specifier: "chalk/source/x.js" },
  { name: "exact key", referrer: MAIN_REFERRER, specifier: "exact" },
  { name: "URL-like absolute key", referrer: MAIN_REFERRER, specifier: "https://example.com/x.ts" },
  { name: "relative specifier resolving to a mapped URL", referrer: MAIN_REFERRER, specifier: "./rel.ts" },
  { name: "relative specifier unmapped", referrer: MAIN_REFERRER, specifier: "./plain/z.ts" },
  { name: "longest prefix", referrer: MAIN_REFERRER, specifier: "lib/deep/a.ts" },
  { name: "scope prefix", referrer: SUB_REFERRER, specifier: "lib/a.ts" },
  { name: "scope exact referrer", referrer: SUB_REFERRER, specifier: "yaml" },
  { name: "scope falls back to imports", referrer: SUB_REFERRER, specifier: "@std/yaml" },
  { name: "scope not applying to the root", referrer: MAIN_REFERRER, specifier: "exact" },
  { name: "scope exact key in scope", referrer: SUB_REFERRER, specifier: "exact" },
  { name: "unmapped bare falls through", referrer: MAIN_REFERRER, specifier: "nothere" },
];

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "deno-import-map-")));
  dirs.push(dir);
  return dir;
}

function oracleDeno(): string {
  return findOracle().path as string; // throws, failing the test, when the oracle is unusable
}

function denoEnv(denoDir: string): NodeJS.ProcessEnv {
  return { ...process.env, DENO_NO_UPDATE_CHECK: "1", DENO_DIR: denoDir };
}

function resolverScript(specifiers: string[]): string {
  return `for (const s of ${JSON.stringify(specifiers)}) {
  try { console.log(JSON.stringify([s, import.meta.resolve(s)])); }
  catch (e) { console.log(JSON.stringify([s, ${JSON.stringify(ORACLE_ERROR)}])); }
}\n`;
}

function runAsync(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: denoEnv(join(cwd, ".deno")) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function parseOracleOutput(stdout: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of stdout.split("\n").filter((l) => l.startsWith("["))) {
    const [spec, result] = JSON.parse(line) as [string, string];
    out.set(spec, result);
  }
  return out;
}

// P10 normalizations: Deno prints jsr:/ and npm:/ where we print jsr: and npm: (we normalize, D3), and an
// unmapped bare specifier is an error in Deno but null (falls through to Bun) for us.
function normalizeOracle(result: string): string | null {
  if (result === ORACLE_ERROR) return null;
  return result.replace(/^jsr:\//, "jsr:").replace(/^npm:\//, "npm:");
}

function runLocalOracle(referrer: string, specifiers: string[]): { dir: string; results: Map<string, string> } {
  const dir = tmp();
  writeFileSync(join(dir, "deno.json"), JSON.stringify(CONFIG));
  mkdirSync(dirname(join(dir, referrer)), { recursive: true });
  writeFileSync(join(dir, referrer), resolverScript(specifiers));
  const run = spawnSync(oracleDeno(), ["run", "--no-lock", "--no-remote", "-A", referrer], {
    cwd: dir,
    env: denoEnv(join(dir, ".deno")),
    encoding: "utf8",
  });
  assert.equal(run.status, 0, `oracle failed: ${run.stderr}`);
  return { dir, results: parseOracleOutput(run.stdout) };
}

for (const referrer of [MAIN_REFERRER, SUB_REFERRER]) {
  const cases = CASES.filter((c) => c.referrer === referrer);
  const oracle = new Map<string, { dir: string; result: string }>();
  let prepared = false;
  const prepare = () => {
    if (prepared) return;
    prepared = true;
    const { dir, results } = runLocalOracle(referrer, cases.map((c) => c.specifier));
    for (const [spec, result] of results) oracle.set(spec, { dir, result });
  };
  for (const c of cases) {
    test(`DENOC-001 matches the oracle: ${c.name}`, () => {
      prepare();
      const entry = oracle.get(c.specifier);
      assert.ok(entry, `oracle printed nothing for ${c.specifier}`);
      const configUrl = pathToFileURL(join(entry.dir, "deno.json")).href;
      const map = parseImportMap(CONFIG, configUrl);
      const referrerUrl = pathToFileURL(join(entry.dir, c.referrer)).href;
      assert.equal(resolveImport(map, c.specifier, referrerUrl), normalizeOracle(entry.result));
    });
  }
}

test("DENOC-001 matches the oracle: remote-URL scope", async () => {
  const specifiers = ["yaml", "lib/a.ts", "nothere"];
  const server = await startFixtureServer({
    [REMOTE_MODULE_PATH]: { body: resolverScript(specifiers), contentType: "application/typescript" },
  });
  try {
    const referrerUrl = `${server.origin}${REMOTE_MODULE_PATH}`;
    const config = {
      imports: { yaml: "npm:yaml@2", "lib/": "./lib/" },
      scopes: { [referrerUrl]: { yaml: "npm:yaml@3" } },
    };
    const dir = tmp();
    writeFileSync(join(dir, "deno.json"), JSON.stringify(config));
    // Async spawn: the fixture server lives in this process and must keep serving while Deno runs.
    const run = await runAsync(
      oracleDeno(),
      ["run", "--config", "deno.json", "--no-lock", `--allow-net=${LOOPBACK}:${new URL(server.origin).port}`, referrerUrl],
      dir,
    );
    assert.equal(run.status, 0, `oracle failed: ${run.stderr}`);
    const oracle = parseOracleOutput(run.stdout);
    const map = parseImportMap(config, pathToFileURL(join(dir, "deno.json")).href);
    for (const spec of specifiers) {
      const expected = oracle.get(spec);
      assert.ok(expected, `oracle printed nothing for ${spec}`);
      assert.equal(resolveImport(map, spec, referrerUrl), normalizeOracle(expected), spec);
    }
    assert.equal(resolveImport(map, "yaml", referrerUrl), "npm:yaml@3");
  } finally {
    await server.close();
  }
});

test("DENOC-001 parseImportMap names the bad key", () => {
  assert.throws(() => parseImportMap({ imports: { a: 1 } }, "file:///d/deno.json"), /key "a"/);
  assert.throws(() => parseImportMap({ imports: { "a/": "./b" } }, "file:///d/deno.json"), /key "a\/"/);
});
