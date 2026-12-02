// DENOC-017, DENOC-021, N16: test hooks for scripts/deno-corpus-check.mjs. Like test/deno-test-hooks.mjs (the
// fixture server is mapped to https://fx.test, read from `.deno-test-hooks.json` in the working directory), but
// npmInstall really writes the package the loader then resolves, and a request for /after.ts first empties the
// module cache so that what an earlier request cached is missing from the offline pass (a deterministic way to
// make `--prefetch` fail offline).
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetch as fixtureFetch } from "./deno-test-hooks.mjs";
import { FIXTURE_FILE } from "./deno-test-hooks.mjs";

const EMPTY_CACHE_PATH = "/after.ts";
const CACHE_DIR_ENV = "CDPK_DENO_CACHE_DIR";
const ADD_SPEC = /^([^@]+)@npm:(.+)@([^@]+)$/;
const INSTALL_COMMAND = "install";

export async function fetch(input, init) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const cacheDir = process.env[CACHE_DIR_ENV];
  if (url.pathname === EMPTY_CACHE_PATH && cacheDir) {
    for (const entry of readdirSync(cacheDir)) rmSync(join(cacheDir, entry), { recursive: true, force: true });
  }
  return await fixtureFetch(input, init);
}

function writePackage(dir, alias, name, version) {
  const pkg = join(dir, "node_modules", alias);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version, main: "index.js" }));
  writeFileSync(join(pkg, "index.js"), `module.exports = ${JSON.stringify(`${name}@${version}`)};\n`);
}

export async function npmInstall(dir, args) {
  const { npmLog } = JSON.parse(readFileSync(join(process.cwd(), FIXTURE_FILE), "utf8"));
  if (npmLog) appendFileSync(npmLog, JSON.stringify({ dir, args }) + "\n");
  if (args[0] === INSTALL_COMMAND) {
    const { dependencies } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    for (const [name, version] of Object.entries(dependencies)) writePackage(dir, name, name, version);
    return { status: 0 };
  }
  const match = ADD_SPEC.exec(args[args.length - 1]);
  if (match === null) return { status: 1, stderr: `unexpected install arguments: ${args.join(" ")}` };
  writePackage(dir, match[1], match[2], match[3]);
  return { status: 0 };
}
