// Runtimes don't outlive the kernel when it exits by SIGTERM, SIGHUP or an
// uncaught error, even mid-start (#127, #218).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { descendantsFrom, interruptTargets, REAPER_SCRIPT } from "../src/children.ts";
import { connectionFile } from "./ports.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const MAIN = join(REPO, "src", "main.ts");
const linux = process.platform === "linux";
const has = (cmd: string) => spawnSync(cmd, ["--version"]).status === 0;

function childrenOf(pid: number): number[] {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits for `pid` to have a child matching `match`, returning its pid. */
async function runtimeOf(pid: number, match: RegExp): Promise<number> {
  for (let i = 0; i < 400; i++) {
    for (const child of childrenOf(pid)) {
      const cmdline = (() => {
        try {
          return execFileSync("ps", ["-o", "args=", "-p", String(child)], { encoding: "utf8" });
        } catch {
          return "";
        }
      })();
      if (match.test(cmdline)) return child;
    }
    await sleep(25);
  }
  throw new Error(`no runtime matching ${match} under ${pid}`);
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 120 && alive(pid); i++) await sleep(25);
  return !alive(pid);
}

const runtimes = [
  { runtime: "node", match: /bootstrap\.mjs/, available: true },
  { runtime: "deno", match: /bootstrap\.mjs/, available: has("deno") },
  { runtime: "bun", match: /bootstrap\.mjs/, available: has("bun") },
  { runtime: "workerd", match: /workerd serve/, available: existsSync(join(REPO, "node_modules", ".bin", "workerd")) },
] as const;

for (const { runtime, match, available } of runtimes) {
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    test(`${signal} to the kernel stops its ${runtime} runtime`, { skip: !linux || !available }, async (t) => {
      const dir = mkdtempSync(join(tmpdir(), "cdpk-children-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const kernel = spawn(process.execPath, [MAIN, "kernel", "--runtime", runtime, "--conn", await connectionFile(dir)], {
        cwd: REPO,
        stdio: "ignore",
      });
      t.after(() => kernel.kill("SIGKILL"));
      const pid = await runtimeOf(kernel.pid!, match);
      // workerd runs in its temp directory, which goes with it.
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      kernel.kill(signal);
      assert.ok(await gone(pid), `${runtime} (${pid}) still running`);
      if (runtime === "workerd") assert.ok(!existsSync(cwd), `${cwd} left behind`);
    });
  }
}

test("a host that dies of an uncaught error mid-start stops the starting runtime", { skip: !linux }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-children-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, "pid");
  // A runtime still starting: it never prints its inspector URL.
  const fake = join(dir, "fake-node");
  writeFileSync(fake, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`);
  chmodSync(fake, 0o755);
  const host = join(dir, "host.ts");
  writeFileSync(
    host,
    `import { Target } from ${JSON.stringify(join(REPO, "src", "target.ts"))};\n` +
      `void Target.launch("node", { stream() {}, message() {}, exit() {} }, { executable: ${JSON.stringify(fake)} });\n` +
      `setTimeout(() => { throw new Error("boom"); }, 500);\n`,
  );
  const child = spawn(process.execPath, [host], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  const code = await new Promise((resolve) => child.once("exit", resolve));
  assert.equal(code, 1, "the host died of its error");
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(await gone(pid), `runtime (${pid}) still running`);
});

test("the helper kills what is still registered, and removes its directories, when the pipe closes", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-reaper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const kept = spawn("sleep", ["60"], { stdio: "ignore" });
  const killed = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => {
    kept.kill("SIGKILL");
    killed.kill("SIGKILL");
  });
  const killedExit = new Promise((resolve) => killed.once("exit", (_code, signal) => resolve(signal)));
  const leftover = join(dir, "leftover dir");
  mkdirSync(join(leftover, "sub"), { recursive: true });
  const reaper = spawn("/bin/sh", ["-c", REAPER_SCRIPT], { stdio: ["pipe", "ignore", "inherit"] });
  const reaperExit = new Promise((resolve) => reaper.once("exit", resolve));
  // `kept` exited as far as the helper knows, so its pid may be reused.
  reaper.stdin!.end(`+${killed.pid}\n+${kept.pid}\nd${leftover}\n-${kept.pid}\n`);
  assert.equal(await reaperExit, 0);
  assert.equal(await killedExit, "SIGKILL");
  assert.ok(alive(kept.pid!), "a forgotten pid is left alone");
  assert.ok(!existsSync(leftover), `${leftover} left behind`);
});

test("BUNK-037: descendantsFrom lists every descendant of a pid from a ps table, excluding the pid itself", () => {
  const table: [number, number][] = [[1, 0], [10, 1], [11, 10], [12, 10], [13, 12], [20, 1], [21, 20]];
  assert.deepEqual(descendantsFrom(table, 10).sort((a, b) => a - b), [11, 12, 13]);
  assert.deepEqual(descendantsFrom(table, 13), []);
  assert.deepEqual(descendantsFrom(table, 99), []);
});

test("BUNK-037: interrupt targets exclude the cell-start snapshot", () => {
  assert.deepEqual(interruptTargets([11, 12, 13], new Set([11, 13])), [12]);
  assert.deepEqual(interruptTargets([11, 12], new Set()), [11, 12]);
  assert.deepEqual(interruptTargets([11], new Set([11, 99])), []);
});

test("BUNK-037: without a pre-cell snapshot an interrupt signals no descendant and says why", () => {
  assert.deepEqual(interruptTargets([11, 12], undefined), [], "no snapshot: nothing is signalled");
});

/** dash where installed (/bin/sh on Debian and Ubuntu, so Linux CI runs this under dash), else /bin/sh. */
const POSIX_SH = spawnSync("dash", ["-c", "true"]).status === 0 ? "dash" : "/bin/sh";

test("BUNK-023: the reaper kills a registered process group under a strict POSIX sh, and forgets one told to", { skip: process.platform === "win32" }, async () => {
  const group = (cmd: string) => spawn("/bin/sh", ["-c", cmd], { detached: true, stdio: "ignore" });
  const killed = group("sleep 300 & wait");
  const forgotten = group("sleep 300 & wait");
  try {
    const gone = new Promise((r) => killed.once("exit", r));
    const reaper = spawn(POSIX_SH, ["-c", REAPER_SCRIPT], { stdio: ["pipe", "ignore", "ignore"] });
    const exited = new Promise((r) => reaper.once("exit", r));
    reaper.stdin.end(`g${killed.pid}\ng${forgotten.pid}\n-g${forgotten.pid}\n`);
    await exited;
    await gone;
    assert.equal(isAlive(forgotten.pid!), true, "a forgotten group was killed");
  } finally {
    for (const child of [killed, forgotten]) {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch (err) {
        // ESRCH: already gone. EPERM: macOS refuses killpg on a group whose members are all exiting zombies.
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ESRCH" && code !== "EPERM") throw err;
      }
    }
  }
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw err;
  }
}
