// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  const sh = (script, options = {}) => new Deno.Command("sh", { args: ["-c", script], ...options });
  const shape = (o) => ({ keys: Object.keys(o), success: o.success, code: o.code, signal: o.signal });
  const o = await sh("echo out; echo err >&2; exit 3").output();
  const s = sh("echo out; echo err >&2; exit 3").outputSync();
  const p = sh("exit 0", { stdout: "piped", stderr: "piped" }).spawn();
  const spawned = await p.output();
  const inCwd = await new Deno.Command("pwd", { cwd: dir }).output();
  return {
    isFunction: typeof Deno.Command === "function",
    async: { ...shape(o), out: decode(o.stdout), err: decode(o.stderr) },
    sync: { ...shape(s), out: decode(s.stdout), err: decode(s.stderr) },
    spawned: shape(spawned),
    cwdOk: decode(inCwd.stdout).trim().endsWith(dir.slice(dir.lastIndexOf("/"))),
    methods: ["spawn", "output", "outputSync"].map((m) => typeof Deno.Command.prototype[m]),
  };
};
