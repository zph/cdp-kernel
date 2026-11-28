// Runs differential cases in the current runtime and writes the normalized observations.
// Shared by run-deno.ts (oracle Deno) and run-bun.mjs (the bun-compat shim). DENOC-008 DENOC-018
// Job arrives through DENOC_JOB (a JSON file) so Deno.args stays empty, as in a kernel.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describeError, type ErrorShape } from "./util.ts";

export const JOB_ENV = "DENOC_JOB";
// Deno trims leading zeros of the random u64 in temp names, so 14-16 digits appear.
const HEX_NAME = /[0-9a-f]{8,16}/g;
const DATE_MARK = "Date";
const UNDEFINED_MARK = { $: "undefined" };

export interface Job {
  root: string;
  out: string;
  cases: { name: string; file: string }[];
}

export interface Observation {
  value: unknown;
  error: ErrorShape | null;
  effects: string[];
}

function normalizeString(s: string, dirs: string[]): string {
  let out = s;
  for (const dir of dirs) out = out.split(dir).join("<dir>");
  return out.replace(HEX_NAME, "<rand>");
}

export function normalize(v: unknown, dirs: string[]): unknown {
  if (v === undefined) return UNDEFINED_MARK;
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isNaN(v) ? "NaN" : v;
  if (typeof v === "bigint") return `${v}n`;
  if (typeof v === "string") return normalizeString(v, dirs);
  if (typeof v === "symbol") return String(v);
  if (typeof v === "function") return "function";
  if (v instanceof Date) return DATE_MARK;
  if (v instanceof Uint8Array) return { u8: Array.from(v) };
  if (Array.isArray(v)) return v.map((x) => normalize(x, dirs));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(v as object).sort()) out[key] = normalize((v as Record<string, unknown>)[key], dirs);
  return out;
}

/** One line per entry under `dir`: relative path, kind, permission bits (file sizes, symlink targets). */
export function treeEffects(dir: string, dirs: string[]): string[] {
  const lines: string[] = [];
  const walk = (current: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = path.relative(dir, full);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) lines.push(`${rel} link -> ${normalizeString(fs.readlinkSync(full), dirs)}`);
      else if (st.isDirectory()) {
        lines.push(`${rel} dir ${(st.mode & 0o777).toString(8)}`);
        walk(full);
      } else lines.push(`${rel} file ${(st.mode & 0o777).toString(8)} ${st.size}`);
    }
  };
  walk(dir);
  return lines.map((l) => normalizeString(l, dirs));
}

async function runCase(name: string, file: string, root: string): Promise<Observation> {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const dirs = [dir, fs.realpathSync(dir)];
  let value: unknown = undefined;
  let error: ErrorShape | null = null;
  try {
    const mod = await import(pathToFileURL(file).href);
    value = await mod.default({ dir });
  } catch (e) {
    error = describeError(e);
  }
  return { value: normalize(value, dirs), error, effects: treeEffects(dir, dirs) };
}

export async function runJob(jobFile: string): Promise<void> {
  const job: Job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
  const results: Record<string, Observation> = {};
  fs.mkdirSync(job.root, { recursive: true });
  for (const c of job.cases) results[c.name] = await runCase(c.name, c.file, fs.realpathSync(job.root));
  fs.writeFileSync(job.out, JSON.stringify(results));
}
