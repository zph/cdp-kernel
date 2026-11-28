// `cdp-kernel list` and `uninstall` manage kernelspecs without Jupyter (#249).
// `install` takes the same names (#338).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

function cli(dataDir: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [MAIN, ...args], {
    encoding: "utf8",
    env: { ...process.env, JUPYTER_DATA_DIR: dataDir },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function dataDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "cdpk-specs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A kernelspec another kernel wrote, which list and uninstall must leave alone.
function foreignSpec(dir: string, name: string): string {
  const spec = join(dir, "kernels", name);
  mkdirSync(spec, { recursive: true });
  writeFileSync(join(spec, "kernel.json"), JSON.stringify({ argv: ["python", "-m", "ipykernel", "-f", "{connection_file}"], language: "python" }));
  return spec;
}

test("list shows only cdp-kernel kernelspecs, with runtime and version", (t) => {
  const dir = dataDir(t);
  assert.match(cli(dir, "list").stdout, /no cdp-kernel kernelspecs/);
  assert.equal(cli(dir, "install", "--runtime", "node").status, 0);
  assert.equal(cli(dir, "install", "--runtime", "deno", "--name", "my-deno").status, 0);
  foreignSpec(dir, "python3");
  const r = cli(dir, "list");
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 2, r.stdout);
  assert.match(lines[0], new RegExp(`^cdp-node\\s+node\\s+\\S+\\s+${join(dir, "kernels", "cdp-node").replace(/\\/g, "\\\\")}$`));
  assert.match(lines[1], /^my-deno\s+deno\s/);
});

test("uninstall removes named kernelspecs and refuses others'", (t) => {
  const dir = dataDir(t);
  cli(dir, "install", "--runtime", "node");
  cli(dir, "install", "--runtime", "bun");
  const python = foreignSpec(dir, "python3");

  let r = cli(dir, "uninstall", "cdp-node");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /removed kernelspec cdp-node/);
  assert.ok(!existsSync(join(dir, "kernels", "cdp-node")));
  assert.ok(existsSync(join(dir, "kernels", "cdp-bun")));

  r = cli(dir, "uninstall", "--name", "python3");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /wasn't installed by cdp-kernel/);
  assert.ok(existsSync(python));

  r = cli(dir, "uninstall", "missing");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no kernelspec missing/);

  r = cli(dir, "uninstall", "../kernels");
  assert.equal(r.status, 1);
  assert.ok(existsSync(join(dir, "kernels")));
});

test("uninstall with no name lists what's installed; --all removes only cdp-kernel's", (t) => {
  const dir = dataDir(t);
  cli(dir, "install", "--runtime", "node");
  cli(dir, "install", "--runtime", "node", "--deno-compat");
  const python = foreignSpec(dir, "python3");

  let r = cli(dir, "uninstall");
  assert.equal(r.status, 2);
  assert.match(r.stdout, /cdp-node-deno/);
  assert.ok(existsSync(join(dir, "kernels", "cdp-node")));

  r = cli(dir, "uninstall", "--all");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /removed kernelspec cdp-node\b/);
  assert.match(r.stdout, /removed kernelspec cdp-node-deno/);
  assert.ok(existsSync(python));
  assert.match(cli(dir, "list").stdout, /no cdp-kernel kernelspecs/);

  r = cli(dir, "uninstall", "--all");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /no cdp-kernel kernelspecs/);
});

test("install refuses a name that isn't a kernel name", (t) => {
  const dir = dataDir(t);
  for (const name of ["../evil", "a/b", "..", ".", ""]) {
    const r = cli(dir, "install", "--name", name);
    assert.equal(r.status, 2, name);
    assert.match(r.stderr, /invalid kernelspec name/);
  }
  assert.ok(!existsSync(join(dir, "evil")));
  assert.ok(!existsSync(join(dir, "kernels")));
});

test("--help prints the usage; an unknown option says which, without a stack trace", (t) => {
  const dir = dataDir(t);
  for (const arg of ["--help", "-h", "help"]) {
    const r = cli(dir, arg);
    assert.equal(r.status, 0, arg);
    assert.match(r.stdout, /^usage: cdp-kernel install/, arg);
  }
  const r = cli(dir, "install", "--bogus");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^cdp-kernel: Unknown option '--bogus'\nusage: cdp-kernel/);
  assert.doesNotMatch(r.stderr, /\n\s+at /);
  assert.ok(!existsSync(join(dir, "kernels")), "nothing was installed");
});

test("install --pin keeps the exact node; a checkout isn't copied", (t) => {
  const dir = dataDir(t);
  const r = cli(dir, "install", "--pin");
  assert.equal(r.status, 0, r.stderr);
  const argv = JSON.parse(readFileSync(join(dir, "kernels", "cdp-node", "kernel.json"), "utf8")).argv;
  assert.equal(argv[0], process.execPath);
  assert.equal(argv[1], MAIN);
  assert.ok(!existsSync(join(dir, "cdp-kernel")), "a checkout runs in place");
});

test("install keeps other versions' package copies; uninstall prunes unused ones and nothing else (#508)", (t) => {
  const dir = dataDir(t);
  const root = join(dir, "cdp-kernel");
  // A spec running 0.2.0's copy, as an npm install writes.
  cli(dir, "install", "--runtime", "node");
  for (const d of ["0.1.0", "0.2.0", "keep-me"]) mkdirSync(join(root, d), { recursive: true });
  const file = join(dir, "kernels", "cdp-node", "kernel.json");
  const spec = JSON.parse(readFileSync(file, "utf8"));
  spec.argv[1] = join(root, "0.2.0", "dist", "main.js");
  writeFileSync(file, JSON.stringify(spec));

  // Installing (here a checkout's version over it) must not remove copies
  // that running kernels may still use.
  const r = cli(dir, "install", "--runtime", "bun");
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /removed/);
  assert.ok(existsSync(join(root, "0.1.0")));
  assert.ok(existsSync(join(root, "0.2.0")));

  // cdp-bun runs the checkout, so only cdp-node's 0.2.0 is referenced.
  let u = cli(dir, "uninstall", "cdp-bun");
  assert.equal(u.status, 0, u.stderr);
  assert.match(u.stdout, /removed unused package copy .*0\.1\.0/);
  assert.ok(!existsSync(join(root, "0.1.0")));
  assert.ok(existsSync(join(root, "0.2.0")));

  u = cli(dir, "uninstall", "--all");
  assert.equal(u.status, 0, u.stderr);
  assert.ok(!existsSync(join(root, "0.2.0")));
  assert.ok(existsSync(join(root, "keep-me")));
});

test("install doesn't blame fnm for a node-versions path outside an fnm root", (t) => {
  if (process.platform === "win32") return t.skip("no fnm aliases on Windows");
  const tmpRoot = realpathSync(dataDir(t));
  const bin = join(tmpRoot, "opt", "node-versions", "v22.0.0", "installation", "bin");
  mkdirSync(bin, { recursive: true });
  const node = join(bin, "node");
  try {
    linkSync(process.execPath, node);
  } catch {
    copyFileSync(process.execPath, node);
  }
  const env: Record<string, string | undefined> = { ...process.env, JUPYTER_DATA_DIR: join(tmpRoot, "data") };
  delete env.FNM_DIR;
  const r = spawnSync(node, [MAIN, "install"], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /fnm/);
});

test("install names fnm's default alias, and notes when it is another node", (t) => {
  if (process.platform === "win32") return t.skip("no fnm aliases on Windows");
  const tmpRoot = realpathSync(dataDir(t));
  const fnm = join(tmpRoot, "fnm");
  const linkNode = (version: string) => {
    const bin = join(fnm, "node-versions", version, "installation", "bin");
    mkdirSync(bin, { recursive: true });
    const node = join(bin, "node");
    try {
      linkSync(process.execPath, node);
    } catch {
      copyFileSync(process.execPath, node);
    }
    return node;
  };
  const node = linkNode("v22.0.0");
  const other = linkNode("v20.0.0");
  mkdirSync(join(fnm, "aliases"));
  const alias = join(fnm, "aliases", "default");
  const data = join(tmpRoot, "data");
  const run = () => {
    const r = spawnSync(node, [MAIN, "install"], { encoding: "utf8", env: { ...process.env, JUPYTER_DATA_DIR: data } });
    assert.equal(r.status, 0, r.stderr);
    return { argv0: JSON.parse(readFileSync(join(data, "kernels", "cdp-node", "kernel.json"), "utf8")).argv[0], err: r.stderr };
  };
  symlinkSync(dirname(dirname(node)), alias);
  let r = run();
  assert.equal(r.argv0, join(alias, "bin", "node"));
  assert.doesNotMatch(r.err, /note:/);
  unlinkSync(alias);
  symlinkSync(dirname(dirname(other)), alias);
  r = run();
  assert.equal(r.argv0, join(alias, "bin", "node"));
  assert.match(r.err, new RegExp(`note: .* is ${other.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} now`));
});

test("install names a version manager's shim, and --pin the exact node", (t) => {
  if (process.platform === "win32") return t.skip("no shims on Windows");
  // process.execPath is the real path (macOS's tmpdir is under /private).
  const tmpRoot = realpathSync(dataDir(t));
  const bin = join(tmpRoot, "mise", "installs", "node", "22.0.0", "bin");
  const shims = join(tmpRoot, "mise", "shims");
  mkdirSync(bin, { recursive: true });
  mkdirSync(shims, { recursive: true });
  const node = join(bin, "node");
  try {
    linkSync(process.execPath, node);
  } catch {
    copyFileSync(process.execPath, node);
  }
  const shim = join(shims, "node");
  writeFileSync(shim, "#!/bin/sh\n");
  chmodSync(shim, 0o755);
  const data = join(tmpRoot, "data");
  const run = (...args: string[]) => {
    const r = spawnSync(node, [MAIN, "install", ...args], { encoding: "utf8", env: { ...process.env, JUPYTER_DATA_DIR: data } });
    assert.equal(r.status, 0, r.stderr);
    return { argv: JSON.parse(readFileSync(join(data, "kernels", "cdp-node", "kernel.json"), "utf8")).argv, out: r.stdout };
  };
  let r = run();
  assert.equal(r.argv[0], shim);
  assert.match(r.out, new RegExp(`runs node via ${shim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(--pin to use`));
  r = run("--pin");
  assert.equal(r.argv[0], node);
  assert.match(r.out, /\(pinned\)/);
});

test("BUNK-008: install --no-checkpoints writes the flag", (t) => {
  const dir = dataDir(t);
  assert.equal(cli(dir, "install", "--runtime", "bun").status, 0);
  const r = cli(dir, "install", "--runtime", "bun", "--no-checkpoints");
  assert.equal(r.status, 0, r.stderr);
  const read = (name: string) => JSON.parse(readFileSync(join(dir, "kernels", name, "kernel.json"), "utf8"));
  const off = read("cdp-bun-nockpt");
  assert.ok(off.argv.includes("--no-checkpoints"));
  assert.equal(off.metadata.checkpoints, false);
  assert.notEqual(off.display_name, read("cdp-bun").display_name);
  assert.match(off.display_name, /\(no checkpoints\)$/);
  const on = read("cdp-bun");
  assert.ok(!on.argv.includes("--no-checkpoints"));
  assert.equal(on.metadata.checkpoints, true);
  assert.equal(cli(dir, "install", "--runtime", "bun", "--no-checkpoints", "--name", "mine").status, 0);
  assert.ok(existsSync(join(dir, "kernels", "mine")));
});

test("BUNK-008: --no-checkpoints is refused for a runtime without checkpoints", (t) => {
  const dir = dataDir(t);
  for (const runtime of ["node", "deno", "workerd", "celld"]) {
    const install = cli(dir, "install", "--runtime", runtime, "--no-checkpoints");
    assert.equal(install.status, 2, `${runtime}: ${install.stderr}`);
    assert.match(install.stderr, /--no-checkpoints is only valid with --runtime bun/);
    assert.ok(!existsSync(join(dir, "kernels", `cdp-${runtime}-nockpt`)));
  }
  const kernel = cli(dir, "kernel", "--runtime", "node", "--no-checkpoints", "--conn", join(dir, "none.json"));
  assert.equal(kernel.status, 2, kernel.stderr);
  assert.match(kernel.stderr, /--no-checkpoints is only valid with --runtime bun/);
});

// --- install --runtime bun --as-deno (DENOC-015, DENOC-022) -------------------------------------------------

const AS_DENO = ["install", "--runtime", "bun", "--as-deno"];

function cliPath(dataDir: string, jupyterPath: string[], ...args: string[]) {
  const r = spawnSync(process.execPath, [MAIN, ...args], {
    encoding: "utf8",
    env: { ...process.env, JUPYTER_DATA_DIR: dataDir, JUPYTER_PATH: jupyterPath.join(delimiter) },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function readSpec(dir: string, name = "deno") {
  return JSON.parse(readFileSync(join(dir, "kernels", name, "kernel.json"), "utf8"));
}

function savedDir(dir: string): string {
  return join(dir, "cdp-kernel", "replaced-kernelspecs", "deno");
}

function denoSpec(dir: string, argv0 = "/opt/deno/bin/deno"): string {
  const spec = join(dir, "kernels", "deno");
  mkdirSync(spec, { recursive: true });
  writeFileSync(join(spec, "kernel.json"), JSON.stringify({ argv: [argv0, "jupyter", "--kernel", "--conn", "{connection_file}"], language: "typescript", display_name: "Deno" }));
  writeFileSync(join(spec, "logo-64x64.svg"), "<svg/>");
  return spec;
}

test("DENOC-015 --as-deno writes kernelspec deno", (t) => {
  const dir = dataDir(t);
  const r = cli(dir, ...AS_DENO);
  assert.equal(r.status, 0, r.stderr);
  const spec = readSpec(dir);
  assert.equal(spec.language, "typescript");
  assert.equal(spec.display_name, "Deno (cdp-kernel, Bun)");
  assert.equal(spec.interrupt_mode, "message");
  assert.deepEqual({ runtime: spec.metadata.runtime, denoCompat: spec.metadata.denoCompat, asDeno: spec.metadata.asDeno }, { runtime: "bun", denoCompat: true, asDeno: true });
  const at = spec.argv.indexOf("kernel");
  assert.deepEqual(spec.argv.slice(at, at + 4), ["kernel", "--runtime", "bun", "--deno-compat"]);
  assert.equal(spec.argv.at(-1), "{connection_file}");
  assert.ok(!spec.argv.includes("--allow-untested-bun"));
  assert.ok(!existsSync(savedDir(dir)), "nothing to save");
  assert.match(cli(dir, "list").stdout, /^deno\s+bun\s/m);
});

test("DENOC-015 refuses an existing deno spec naming its path", (t) => {
  const dir = dataDir(t);
  const existing = denoSpec(dir);
  let r = cli(dir, ...AS_DENO);
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes(`kernelspec "deno" already exists at ${existing}; pass --force to replace it`), r.stderr);
  assert.equal(readSpec(dir).display_name, "Deno", "left alone");
  // Ours counts too.
  command_rm(existing);
  assert.equal(cli(dir, ...AS_DENO).status, 0);
  r = cli(dir, ...AS_DENO);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /already exists at .*; pass --force to replace it/);
  // On another Jupyter path it is found as well.
  const other = dataDir(t);
  const elsewhere = denoSpec(other);
  const fresh = dataDir(t);
  r = cliPath(fresh, [other], ...AS_DENO);
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes(elsewhere), r.stderr);
});

function command_rm(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

test("DENOC-015 --force replaces and saves the replaced spec", (t) => {
  const dir = dataDir(t);
  const existing = denoSpec(dir);
  const r = cli(dir, ...AS_DENO, "--force");
  assert.equal(r.status, 0, r.stderr);
  const spec = readSpec(dir);
  assert.equal(spec.metadata.asDeno, true);
  assert.equal(spec.metadata.replaced.path, existing);
  assert.equal(spec.metadata.replaced.argv[0], "/opt/deno/bin/deno");
  const saved = savedDir(dir);
  assert.equal(JSON.parse(readFileSync(join(saved, "kernel.json"), "utf8")).display_name, "Deno");
  assert.ok(existsSync(join(saved, "logo-64x64.svg")), "the whole directory is saved");
  assert.deepEqual(JSON.parse(readFileSync(join(saved, "origin.json"), "utf8")), { path: existing });
  assert.ok(!existsSync(join(dir, "kernels", "replaced-kernelspecs")), "outside kernels/, so Jupyter does not list it");
});

test("DENOC-015 --force keeps the first saved copy when replacing our own spec", (t) => {
  const dir = dataDir(t);
  denoSpec(dir, "/first/deno");
  assert.equal(cli(dir, ...AS_DENO, "--force").status, 0);
  assert.equal(cli(dir, ...AS_DENO, "--force").status, 0);
  assert.equal(JSON.parse(readFileSync(join(savedDir(dir), "kernel.json"), "utf8")).argv[0], "/first/deno");
  assert.equal(readSpec(dir).metadata.asDeno, true);
});

test("DENOC-015 --force refuses to drop a second foreign spec when a saved copy exists", (t) => {
  const dir = dataDir(t);
  denoSpec(dir, "/first/deno");
  assert.equal(cli(dir, ...AS_DENO, "--force").status, 0);
  const current = join(dir, "kernels", "deno");
  writeFileSync(join(current, "kernel.json"), JSON.stringify({ argv: ["/second/deno"], language: "typescript" }));
  const r = cli(dir, ...AS_DENO, "--force");
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes(current), r.stderr);
  assert.ok(r.stderr.includes(savedDir(dir)), r.stderr);
  assert.match(r.stderr, /uninstall --as-deno/);
  assert.equal(JSON.parse(readFileSync(join(current, "kernel.json"), "utf8")).argv[0], "/second/deno");
  assert.equal(JSON.parse(readFileSync(join(savedDir(dir), "kernel.json"), "utf8")).argv[0], "/first/deno");
});

test("DENOC-015 an unreadable deno spec counts as existing and is saved", (t) => {
  for (const content of [null, "{not json"]) {
    const dir = dataDir(t);
    const spec = join(dir, "kernels", "deno");
    mkdirSync(spec, { recursive: true });
    writeFileSync(join(spec, "logo.svg"), "<svg/>");
    if (content !== null) writeFileSync(join(spec, "kernel.json"), content);
    const refused = cli(dir, ...AS_DENO);
    assert.equal(refused.status, 2);
    assert.ok(refused.stderr.includes(spec), refused.stderr);
    const r = cli(dir, ...AS_DENO, "--force");
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(savedDir(dir), "logo.svg")), "the unreadable spec was saved");
    assert.equal(readSpec(dir).metadata.asDeno, true);
  }
});

test("DENOC-015 uninstall deno restores the saved spec", (t) => {
  const dir = dataDir(t);
  const existing = denoSpec(dir);
  assert.equal(cli(dir, ...AS_DENO, "--force").status, 0);
  const r = cli(dir, "uninstall", "deno");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(readFileSync(join(existing, "kernel.json"), "utf8")).display_name, "Deno");
  assert.ok(!existsSync(savedDir(dir)), "the saved copy is consumed");
});

test("DENOC-015 uninstall --all restores the saved spec", (t) => {
  const dir = dataDir(t);
  const existing = denoSpec(dir);
  assert.equal(cli(dir, ...AS_DENO, "--force").status, 0);
  const r = cli(dir, "uninstall", "--all");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(readFileSync(join(existing, "kernel.json"), "utf8")).display_name, "Deno");
  assert.ok(!existsSync(savedDir(dir)), "the saved copy is consumed");
});

test("DENOC-015 refuses when shadowed", (t) => {
  const dir = dataDir(t);
  const high = dataDir(t);
  const shadowing = denoSpec(high);
  const r = cliPath(dir, [high], ...AS_DENO, "--force");
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes(shadowing), r.stderr);
  assert.match(r.stderr, /shadow/);
  assert.ok(!existsSync(join(dir, "kernels", "deno")), "nothing written");
  assert.ok(!existsSync(savedDir(dir)), "nothing saved");
});

test("DENOC-015 uninstall --as-deno restores it", (t) => {
  const dir = dataDir(t);
  const existing = denoSpec(dir);
  assert.equal(cli(dir, ...AS_DENO, "--force").status, 0);
  const r = cli(dir, "uninstall", "--as-deno");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`restored kernelspec deno to ${existing.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(JSON.parse(readFileSync(join(existing, "kernel.json"), "utf8")).display_name, "Deno");
  assert.ok(existsSync(join(existing, "logo-64x64.svg")));
  assert.ok(!existsSync(savedDir(dir)), "the saved copy is deleted");
  // With nothing saved, it only removes ours.
  const clean = dataDir(t);
  assert.equal(cli(clean, ...AS_DENO).status, 0);
  assert.equal(cli(clean, "uninstall", "--as-deno").status, 0);
  assert.ok(!existsSync(join(clean, "kernels", "deno")));
  // It refuses a deno spec that is not ours.
  const foreign = dataDir(t);
  denoSpec(foreign);
  const refused = cli(foreign, "uninstall", "--as-deno");
  assert.notEqual(refused.status, 0);
  assert.ok(existsSync(join(foreign, "kernels", "deno")));
});

test("DENOC-015 uninstall --as-deno does not overwrite a spec at the saved origin", (t) => {
  const dir = dataDir(t);
  const venv = dataDir(t);
  const lower = denoSpec(venv);
  // The environment's data dir ($VIRTUAL_ENV/share/jupyter) is searched after the user data dir.
  const env = { ...process.env, JUPYTER_DATA_DIR: dir, JUPYTER_PATH: "", VIRTUAL_ENV: "" };
  const venvRoot = mkdtempSync(join(tmpdir(), "cdpk-venv-"));
  t.after(() => rmSync(venvRoot, { recursive: true, force: true }));
  mkdirSync(join(venvRoot, "share"), { recursive: true });
  symlinkSync(venv, join(venvRoot, "share", "jupyter"));
  env.VIRTUAL_ENV = venvRoot;
  const run = (...args: string[]) => spawnSync(process.execPath, [MAIN, ...args], { encoding: "utf8", env });
  const forced = run(...AS_DENO, "--force");
  assert.equal(forced.status, 0, forced.stderr);
  assert.ok(existsSync(join(dir, "kernels", "deno", "kernel.json")), "ours is in the user data dir");
  assert.equal(JSON.parse(readFileSync(join(savedDir(dir), "origin.json"), "utf8")).path, join(venvRoot, "share", "jupyter", "kernels", "deno"));
  const r = run("uninstall", "--as-deno");
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(join(dir, "kernels", "deno")));
  assert.equal(JSON.parse(readFileSync(join(lower, "kernel.json"), "utf8")).display_name, "Deno", "the spec at the origin is untouched");
  assert.ok(!existsSync(savedDir(dir)));
  assert.match(r.stdout, /not restoring/);
});

test("DENOC-015 shim launcher warns", (t) => {
  const shim = dataDir(t);
  denoSpec(shim, "/home/u/.local/share/mise/shims/deno");
  let r = cli(shim, ...AS_DENO, "--force");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /warning: the replaced deno kernelspec started Deno through \/home\/u\/\.local\/share\/mise\/shims\/deno/);

  const script = dataDir(t);
  const launcher = join(script, "deno-launcher");
  writeFileSync(launcher, "#!/bin/sh\nexec deno \"$@\"\n");
  denoSpec(script, launcher);
  r = cli(script, ...AS_DENO, "--force");
  assert.equal(r.status, 0, r.stderr);
  assert.ok((r.stdout + r.stderr).includes(`started Deno through ${launcher}`));

  const plain = dataDir(t);
  denoSpec(plain);
  r = cli(plain, ...AS_DENO, "--force");
  assert.ok(!/warning: the replaced deno kernelspec/.test(r.stdout + r.stderr));
});

test("DENOC-022 --allow-untested-bun written into the kernelspec", (t) => {
  const dir = dataDir(t);
  assert.equal(cli(dir, ...AS_DENO, "--allow-untested-bun").status, 0);
  assert.ok(readSpec(dir).argv.includes("--allow-untested-bun"));
  const kernel = cli(dir, "kernel", "--runtime", "node", "--allow-untested-bun", "--conn", join(dir, "none.json"));
  assert.equal(kernel.status, 2, kernel.stderr);
});

test("DENOC-015 --as-deno with another runtime or --name is a usage error", (t) => {
  const dir = dataDir(t);
  for (const extra of [["--runtime", "node"], ["--name", "mine"]]) {
    const r = cli(dir, "install", ...(extra[0] === "--runtime" ? [] : ["--runtime", "bun"]), "--as-deno", ...extra);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--as-deno/);
  }
  assert.ok(!existsSync(join(dir, "kernels", "deno")));
});

// --- R4: any install named deno takes the --as-deno path ---------------------------------------------------

test("DENOC-015 install --name deno is refused when a deno spec exists", (t) => {
  const dir = dataDir(t);
  const existing = denoSpec(dir);
  for (const runtime of ["bun", "node"]) {
    const r = cli(dir, "install", "--runtime", runtime, "--name", "deno");
    assert.equal(r.status, 2, r.stderr);
    assert.ok(r.stderr.includes(`kernelspec "deno" already exists at ${existing}; pass --force to replace it`), r.stderr);
  }
  assert.equal(readSpec(dir).display_name, "Deno", "left alone");
  assert.ok(!existsSync(savedDir(dir)));
});

test("DENOC-015 install --name deno --force saves and restores like --as-deno", (t) => {
  const dir = dataDir(t);
  const existing = denoSpec(dir);
  const r = cli(dir, "install", "--runtime", "bun", "--name", "deno", "--force");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readSpec(dir).metadata.runtime, "bun");
  assert.equal(JSON.parse(readFileSync(join(savedDir(dir), "kernel.json"), "utf8")).display_name, "Deno");
  const back = cli(dir, "uninstall", "--as-deno");
  assert.equal(back.status, 0, back.stderr);
  assert.equal(JSON.parse(readFileSync(join(existing, "kernel.json"), "utf8")).display_name, "Deno");
  assert.ok(!existsSync(savedDir(dir)));
});

// --- R7: uninstall --as-deno restores before it removes ----------------------------------------------------

/**
 * Our spec in a fresh data dir replacing a Deno spec in an environment data dir ($VIRTUAL_ENV/share/jupyter, searched after
 * the user data dir). `origin` is the saved origin; `other` is the real directory behind it.
 */
function replacedElsewhere(t: Parameters<typeof dataDir>[0]) {
  const dir = dataDir(t);
  const other = dataDir(t);
  const realOrigin = denoSpec(other);
  const venvRoot = mkdtempSync(join(tmpdir(), "cdpk-venv-"));
  t.after(() => rmSync(venvRoot, { recursive: true, force: true }));
  mkdirSync(join(venvRoot, "share"), { recursive: true });
  symlinkSync(other, join(venvRoot, "share", "jupyter"));
  const env = { ...process.env, JUPYTER_DATA_DIR: dir, JUPYTER_PATH: "", VIRTUAL_ENV: venvRoot };
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [MAIN, ...args], { encoding: "utf8", env });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const forced = run(...AS_DENO, "--force");
  assert.equal(forced.status, 0, forced.stderr);
  const origin = join(venvRoot, "share", "jupyter", "kernels", "deno");
  assert.equal(JSON.parse(readFileSync(join(savedDir(dir), "origin.json"), "utf8")).path, origin);
  return { dir, other, origin, realOrigin, uninstall: () => run("uninstall", "--as-deno") };
}

test("DENOC-015 uninstall --as-deno keeps our spec when the saved copy cannot be restored", (t) => {
  // An origin.json that does not parse.
  const bad = replacedElsewhere(t);
  writeFileSync(join(savedDir(bad.dir), "origin.json"), "{ not json");
  let r = bad.uninstall();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /origin\.json/);
  assert.ok(existsSync(join(bad.dir, "kernels", "deno", "kernel.json")), "ours stays");
  assert.ok(existsSync(savedDir(bad.dir)), "the saved copy stays");

  // A saved kernel.json that does not parse.
  const broken = replacedElsewhere(t);
  writeFileSync(join(savedDir(broken.dir), "kernel.json"), "{ not json");
  r = broken.uninstall();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /kernel\.json/);
  assert.ok(existsSync(join(broken.dir, "kernels", "deno", "kernel.json")), "ours stays");

  // An origin directory that cannot be written.
  const locked = replacedElsewhere(t);
  rmSync(locked.realOrigin, { recursive: true, force: true });
  const kernels = join(locked.other, "kernels");
  chmodSync(kernels, 0o555);
  t.after(() => void (existsSync(kernels) && chmodSync(kernels, 0o755)));
  r = locked.uninstall();
  assert.notEqual(r.status, 0);
  assert.ok(r.stderr.includes(locked.origin), r.stderr);
  assert.ok(existsSync(join(locked.dir, "kernels", "deno", "kernel.json")), "ours stays");
  assert.ok(existsSync(savedDir(locked.dir)), "the saved copy stays");
});

test("DENOC-015 uninstall --as-deno restores before removing ours", (t) => {
  const r = replacedElsewhere(t);
  rmSync(r.realOrigin, { recursive: true, force: true });
  const done = r.uninstall();
  assert.equal(done.status, 0, done.stderr);
  assert.ok(done.stdout.indexOf("restored kernelspec deno") !== -1 && done.stdout.indexOf("restored kernelspec deno") < done.stdout.indexOf("removed kernelspec deno"), done.stdout);
  assert.equal(JSON.parse(readFileSync(join(r.origin, "kernel.json"), "utf8")).display_name, "Deno");
  assert.deepEqual(readdirSync(join(r.other, "kernels")), ["deno"], "no temporary sibling is left");
  assert.ok(!existsSync(join(r.dir, "kernels", "deno")));
  assert.ok(!existsSync(savedDir(r.dir)));
});

test("DENOC-015 uninstall --as-deno keeps the saved copy when the origin holds a different spec", (t) => {
  const r = replacedElsewhere(t);
  writeFileSync(join(r.origin, "kernel.json"), JSON.stringify({ argv: ["x"], display_name: "Someone else" }));
  const done = r.uninstall();
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /not restoring/);
  assert.ok(done.stdout.includes(savedDir(r.dir)), done.stdout);
  assert.ok(existsSync(join(savedDir(r.dir), "kernel.json")), "the saved copy stays");
  assert.ok(!existsSync(join(r.dir, "kernels", "deno")), "ours is removed");
  assert.equal(JSON.parse(readFileSync(join(r.origin, "kernel.json"), "utf8")).display_name, "Someone else");
});
