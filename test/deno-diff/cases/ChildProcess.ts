// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";

export default async ({ dir }) => {
  
  const p = new Deno.Command("true", { stdout: "null" }).spawn();
  const getter = (name) => attempt(() => p[name]);
  const out = {
    isFunction: typeof Deno.ChildProcess === "function",
    className: p.constructor.name,
    isInstance: p instanceof Deno.ChildProcess,
    pidType: typeof p.pid,
    statusIsPromise: p.status instanceof Promise,
    unpipedStdout: await getter("stdout"),
    unpipedStderr: await getter("stderr"),
    methods: ["output", "kill", "ref", "unref"].map((m) => typeof p[m]),
    unpipedStdin: await getter("stdin"),
  };
  await p.status;
  const piped = new Deno.Command("echo", { args: ["hi"], stdout: "piped", stderr: "piped" }).spawn();
  out.pipedStreams = [piped.stdout instanceof ReadableStream, piped.stderr instanceof ReadableStream];
  out.read = await new Response(piped.stdout).text();
  await piped.status;
  return out;
};
