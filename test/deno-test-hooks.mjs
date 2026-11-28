// N16, DENOC-020: test-only hooks for the Deno-compat Bun kernel. The kernel imports this module when it is started
// with `--deno-test-hooks <this file>`, which it honours only for a file inside the package's own test/ directory,
// and does so before installing the loader. No environment variable enables it.
//
// The fixture server's address is not known when the kernel starts, so it is read when needed from
// `.deno-test-hooks.json` in the runtime's working directory (the notebook directory, a temp directory the e2e test
// owns and writes into; never the repository): {"origin": "http://127.0.0.1:PORT", "npmLog": "<file>"}.
//   fetch(request)       maps https://fx.test/... to `origin`, like test/deno-fake-fetch.mjs; any other host is unreachable.
//   npmInstall(dir, args) records the call as one JSON line in `npmLog` (when set) and succeeds without installing.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeFetch } from "./deno-fake-fetch.mjs";

export const FIXTURE_FILE = ".deno-test-hooks.json";

function fixture() {
  const path = join(process.cwd(), FIXTURE_FILE);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`deno test hooks: cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function fetch(input, init) {
  return await createFakeFetch(fixture().origin)(input, init);
}

export async function npmInstall(dir, args) {
  const { npmLog } = fixture();
  if (npmLog) appendFileSync(npmLog, JSON.stringify({ dir, args }) + "\n");
  return { status: 0 };
}
