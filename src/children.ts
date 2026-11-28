// Runtimes this process started, killed when it exits however it exits
// short of SIGKILL: a target left behind keeps running, reparented to pid 1,
// with whatever temp directory it uses (#127, #218).
//
// SIGKILL runs no exit hook, so a helper outside this process also knows the
// runtimes' pids (#240): a detached sh reading this process's pipe, which
// kills whatever is still registered, and removes the registered temp
// directories, once the pipe closes. That covers what nothing in a runtime
// can notice: celld dev and its server, and a Node or Deno runtime stuck in
// a cell's synchronous loop, where the #219 watchdog never gets to run.
import process from "node:process";
import { readdir, readFile } from "node:fs/promises";
import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";

const cleanups = new Set<() => void>();

function runAll(): void {
  for (const cleanup of cleanups) {
    try {
      cleanup();
    } catch {
      // Best effort: the process is exiting.
    }
  }
  cleanups.clear();
}

let hooked = false;

/**
 * The helper's script. Lines on stdin: `+pid` registers a pid, `-pid`
 * forgets it (it exited, and the pid may be reused), `d<path>` registers a
 * directory. In its own session, so a killpg of this process's group (as
 * Jupyter's kill does) doesn't take it down first. `g<pgid>` registers a
 * process group, killed whole (BUNK-023); `-g<pgid>` forgets it. Groups
 * are killed with `kill -9 -<pgid>` (no `--`: dash's kill builtin rejects
 * it) once stdin closes, after the registered pids.
 */
export const REAPER_SCRIPT = `trap '' HUP INT
pids=" "
pgids=" "
dirs=""
while IFS= read -r line; do
  case $line in
    -g*) pgids=$(printf '%s' "$pgids" | sed "s/ \${line#??} / /") ;;
    g*) pgids="$pgids\${line#?} " ;;
    +*) pids="$pids\${line#?} " ;;
    -*) pids=$(printf '%s' "$pids" | sed "s/ \${line#?} / /") ;;
    d*) dirs="$dirs\${line#?}
" ;;
  esac
done
kill -9 $pids 2>/dev/null
for g in $pgids; do kill -9 "-$g" 2>/dev/null; done
printf '%s' "$dirs" | while IFS= read -r dir; do rm -rf -- "$dir"; done
`;

let reaper: ChildProcess | null | undefined;

/** Sends `line` to the helper, starting it first; a no-op on Windows. */
function tellReaper(line: string): void {
  if (reaper === undefined) {
    reaper = null;
    if (process.platform === "win32") return;
    try {
      const child = spawn("/bin/sh", ["-c", REAPER_SCRIPT], { cwd: "/", detached: true, stdio: ["pipe", "ignore", "ignore"] });
      child.once("error", () => (reaper = null));
      child.stdin?.on("error", () => (reaper = null));
      // Neither the helper nor its pipe keeps this process running.
      child.unref();
      (child.stdin as { unref?: () => void } | null)?.unref?.();
      reaper = child;
    } catch {
      return;
    }
  }
  reaper?.stdin?.write(`${line}\n`);
}

/**
 * Kills `pid` if this process dies, until the returned function is called
 * (when the process is known to have exited: its pid may be reused).
 */
export function reap(pid: number): () => void {
  tellReaper(`+${pid}`);
  return () => tellReaper(`-${pid}`);
}

/**
 * Kills `pid`, which isn't this process's child (a runtime's own child in
 * its own process group), if this process dies while `owner` runs.
 */
export function reapWith(pid: number, owner: ChildProcess): void {
  if (owner.exitCode !== null || owner.signalCode !== null) return;
  owner.once("exit", reap(pid));
}

/** BUNK-023: kills process group `pgid` if this process dies while `owner` runs. */
export function reapGroup(pgid: number, owner: ChildProcess): void {
  if (owner.exitCode !== null || owner.signalCode !== null) return;
  tellReaper(`g${pgid}`);
  owner.once("exit", () => tellReaper(`-g${pgid}`));
}

/** BUNK-037: every descendant of `root` in a [pid, ppid] table, excluding `root`. */
export function descendantsFrom(table: [number, number][], root: number): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of table) {
    const list = children.get(ppid);
    if (list === undefined) children.set(ppid, [pid]);
    else list.push(pid);
  }
  const found: number[] = [];
  const seen = new Set<number>([root]);
  for (let i = -1; i < found.length; i++) {
    for (const pid of children.get(i < 0 ? root : found[i]) ?? []) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      found.push(pid);
    }
  }
  return found;
}

/**
 * BUNK-037: what an interrupt signals: the descendants that were not already there when the cell began.
 * Without a snapshot (its lookup failed) none: the descendants cannot be told from an earlier cell's.
 */
export function interruptTargets(descendants: readonly number[], snapshot: ReadonlySet<number> | undefined): number[] {
  return snapshot === undefined ? [] : descendants.filter((pid) => !snapshot.has(pid));
}

export const DESCENDANT_LOOKUP_TIMEOUT_MS = 2_000;

function psTable(command: string, timeoutMs: number): Promise<[number, number][]> {
  return new Promise((resolve, reject) => {
    execFile(command, ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: timeoutMs }, (err, stdout) => {
      if (err) return reject(err);
      const table: [number, number][] = [];
      for (const line of stdout.split("\n")) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        if (Number.isInteger(pid) && Number.isInteger(ppid)) table.push([pid, ppid]);
      }
      if (table.length === 0) return reject(new Error(`${command} listed no processes`));
      resolve(table);
    });
  });
}

/** ppid is the 4th field of /proc/<pid>/stat, after a `(comm)` that may contain spaces and parens. */
export function parseProcStat(stat: string): [number, number] | undefined {
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const pid = Number(stat.slice(0, stat.indexOf(" ")));
  const ppid = Number(stat.slice(close + 1).trim().split(/\s+/)[1]);
  return Number.isInteger(pid) && Number.isInteger(ppid) ? [pid, ppid] : undefined;
}

async function procTable(): Promise<[number, number][]> {
  const table: [number, number][] = [];
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = await readFile(`/proc/${name}/stat`, "utf8");
    } catch {
      continue; // exited since the listing
    }
    const row = parseProcStat(stat);
    if (row !== undefined) table.push(row);
  }
  if (table.length === 0) throw new Error("/proc listed no processes");
  return table;
}

/**
 * BUNK-037: every descendant of `root`, from one `ps` listing bounded by
 * `timeoutMs`; on Linux a failed `ps` falls back to /proc. Rejects naming
 * both causes if neither works; the caller logs it.
 */
export async function descendantPids(
  root: number,
  { command = "ps", timeoutMs = DESCENDANT_LOOKUP_TIMEOUT_MS }: { command?: string; timeoutMs?: number } = {},
): Promise<number[]> {
  try {
    return descendantsFrom(await psTable(command, timeoutMs), root);
  } catch (psError) {
    if (process.platform !== "linux") throw psError;
    try {
      return descendantsFrom(await procTable(), root);
    } catch (procError) {
      throw new Error(`descendant lookup failed: ${command}: ${errorText(psError)}; /proc: ${errorText(procError)}`);
    }
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** `pid`'s children whose command line matches `pattern` (pgrep's -f). */
export function childPids(pid: number, pattern?: string): number[] {
  try {
    const args = ["-P", String(pid), ...(pattern === undefined ? [] : ["-f", pattern])];
    return execFileSync("pgrep", args, { encoding: "utf8" }).split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return []; // none, or no pgrep
  }
}

/**
 * Kills `child` if it's still running when this process exits. `cleanup`
 * replaces the default SIGKILL; it must be synchronous, as exit hooks are,
 * and do whatever the child's own exit listener would have done. If this
 * process is SIGKILLed, the helper kills `child` and removes `dir`.
 */
export function killOnExit(
  child: ChildProcess,
  cleanup: () => void = () => child.kill("SIGKILL"),
  { dir }: { dir?: string } = {},
): void {
  if (!hooked) {
    hooked = true;
    process.on("exit", runAll);
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  cleanups.add(cleanup);
  child.once("exit", () => cleanups.delete(cleanup));
  if (dir !== undefined) tellReaper(`d${dir}`);
  if (child.pid !== undefined) reapWith(child.pid, child);
}
