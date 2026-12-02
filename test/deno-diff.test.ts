// Differential tests (design 9.1): each case runs under the oracle Deno and under Bun with the
// bun-compat shim installed as `Deno`; the normalized observations must be equal.
// Cases that end or poison the process (`isolate`) get a process of their own. DENOC-008 DENOC-018
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error plain .mjs script without types
import { findOracle } from "../scripts/deno-oracle.mjs";
import { IMPLEMENTED_MEMBERS } from "../runtime/deno-members.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const CASES_DIR = path.join(HERE, "deno-diff", "cases");
const JOB_ENV = "DENOC_JOB";
const RUN_DENO = path.join(HERE, "deno-diff", "run-deno.ts");
const RUN_BUN = path.join(HERE, "deno-diff", "run-bun.mjs");
const DENO_ARGS = ["run", "-A", "--no-lock", "--no-config"];
const BUN_ARGS = ["--no-install", "--no-env-file", "--no-macros"];
const RUN_TIMEOUT_MS = 240_000;
const CASE_EXT = ".ts";
const HELPER_PREFIX = "_";
const ISOLATE_PATTERN = /^export const isolate = true;$/m;
const TITLE_PATTERN = /^export const title = (".*");$/m;
// A case whose file name cannot be the member name (case-insensitive filesystems) says which member it covers.
const MEMBER_PATTERN = /^export const member = (".*");$/m;

interface Case {
  name: string;
  member: string;
  file: string;
  isolate: boolean;
  title: string;
}
interface Observation {
  value: unknown;
  error: unknown;
  effects: string[];
}
interface Runtime {
  label: string;
  command: string;
  args: string[];
}
interface IsolatedResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  observation: Observation | null;
}

function loadCases(): Case[] {
  return fs
    .readdirSync(CASES_DIR)
    .filter((f) => f.endsWith(CASE_EXT) && !f.startsWith(HELPER_PREFIX))
    .sort()
    .map((f) => {
      const file = path.join(CASES_DIR, f);
      const name = f.slice(0, -CASE_EXT.length);
      const text = fs.readFileSync(file, "utf8");
      const title = TITLE_PATTERN.exec(text);
      const member = MEMBER_PATTERN.exec(text);
      const covers = member ? JSON.parse(member[1]) : name;
      return {
        name,
        member: covers,
        file,
        isolate: ISOLATE_PATTERN.test(text),
        title: title ? JSON.parse(title[1]) : `DENOC-008 shim Deno.${covers} matches the oracle`,
      };
    });
}

const oracle = findOracle() as { path: string };
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "deno-diff-"));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const denoDir = path.join(scratch, "deno-dir");

const RUNTIMES: Runtime[] = [
  { label: "oracle", command: oracle.path, args: [...DENO_ARGS, RUN_DENO] },
  { label: "bun", command: "bun", args: [...BUN_ARGS, RUN_BUN] },
];

function run(rt: Runtime, cases: Case[], tag: string): { observations: Record<string, Observation>; status: number | null; stdout: string; stderr: string } {
  const root = path.join(scratch, `${tag}-${rt.label}`);
  fs.mkdirSync(root, { recursive: true });
  const out = path.join(root, "out.json");
  const jobFile = path.join(root, "job.json");
  fs.writeFileSync(jobFile, JSON.stringify({ root: path.join(root, "cases"), out, cases: cases.map((c) => ({ name: c.name, file: c.file })) }));
  const r = spawnSync(rt.command, rt.args, {
    cwd: REPO,
    encoding: "utf8",
    timeout: RUN_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, [JOB_ENV]: jobFile, DENO_NO_UPDATE_CHECK: "1", DENO_DIR: denoDir },
  });
  const observations = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : {};
  const scrub = (s: string): string => s.split(root).join("<root>");
  return { observations, status: r.status, stdout: scrub(r.stdout ?? ""), stderr: scrub(r.stderr ?? "") };
}

const allCases = loadCases();
const sharedCases = allCases.filter((c) => !c.isolate);

let batchResults: Record<string, Record<string, Observation>> | undefined;
function batch(): Record<string, Record<string, Observation>> {
  if (batchResults) return batchResults;
  const results: Record<string, Record<string, Observation>> = {};
  for (const rt of RUNTIMES) {
    const r = run(rt, sharedCases, "batch");
    assert.ok(Object.keys(r.observations).length > 0, `${rt.label} batch produced no observations (exit ${r.status}): ${r.stderr.slice(-2000)}`);
    results[rt.label] = r.observations;
  }
  batchResults = results;
  return results;
}

function isolated(c: Case): Record<string, IsolatedResult> {
  const out: Record<string, IsolatedResult> = {};
  for (const rt of RUNTIMES) {
    const r = run(rt, [c], `iso-${c.name}`);
    out[rt.label] = { exitCode: r.status, stdout: r.stdout, stderr: r.stderr, observation: r.observations[c.name] ?? null };
  }
  return out;
}

for (const c of allCases) {
  test(c.title, () => {
    if (c.isolate) {
      const r = isolated(c);
      assert.deepStrictEqual(r.bun, r.oracle);
      return;
    }
    const results = batch();
    assert.ok(results.oracle[c.name], `oracle produced no observation for ${c.name}`);
    assert.deepStrictEqual(results.bun[c.name], results.oracle[c.name]);
  });
}

test("DENOC-008 every implemented member has a case", () => {
  const names = new Set(allCases.map((c) => c.member));
  const missing = (IMPLEMENTED_MEMBERS as string[]).filter((m) => !names.has(m));
  assert.deepEqual(missing, []);
});
