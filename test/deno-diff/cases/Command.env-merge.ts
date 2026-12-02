// @ts-nocheck: written against the Deno API; runs under the oracle Deno and the Bun shim. DENOC-008 DENOC-018
import { attempt, decode, encode } from "../util.ts";
export const title = "DENOC-008 Command env without clearEnv";

export default async ({ dir }) => {
  
  const o = await new Deno.Command("sh", {
    env: { PATH: "/usr/bin:/bin", DENOC_X: "1" },
    args: ["-c", 'echo "$HOME|$PATH|$DENOC_X"'],
  }).output();
  const [home, path, x] = decode(o.stdout).trim().split("|");
  const withoutHome = await new Deno.Command("sh", { env: { DENOC_X: "2" }, args: ["-c", 'echo "$HOME|$DENOC_X"'] }).output();
  return { homeMatches: home === process.env.HOME, path, x, withoutHome: decode(withoutHome.stdout).trim().replace(process.env.HOME, "<home>") };
};
