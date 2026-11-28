"""Output integrity on the Bun kernel: BUNK-024, BUNK-025, BUNK-027, BUNK-028."""

import json

BIG = 70_000  # each writer's payload passes the 64 KiB pipe buffer
LINES = 10_000
SINGLE_BYTES = 3 * 2**19  # 1.5 MiB
INTERLEAVED = 1_000


def js(s):
    return json.dumps(s)


def test_all_writers_published_before_reply(kernel):
    """BUNK-024: console, process.std*.write, Bun.write(Bun.stdout), Bun.$ and an inheriting child are all
    published, complete, under the cell's parent, before the cell goes idle."""
    child = f"process.stdout.write('F' + 'f'.repeat({BIG}) + '\\n')"
    shell = f"process.stdout.write('E' + 'e'.repeat({BIG}) + '\\n')"
    run = kernel.run(f"""
console.log("A" + "a".repeat({BIG}));
process.stdout.write("B" + "b".repeat({BIG}) + "\\n");
process.stderr.write("C" + "c".repeat({BIG}) + "\\n");
await Bun.write(Bun.stdout, "D" + "d".repeat({BIG}) + "\\n");
await Bun.$`${{process.execPath}} -e ${{{js(shell)}}}`;
await Bun.spawn([process.execPath, "-e", {js(child)}], {{ stdout: "inherit" }}).exited;
""")
    assert run.reply["status"] == "ok", run.reply
    out = run.stream_text("stdout")
    err = run.stream_text("stderr")
    for letter in "ABDEF":
        assert f"{letter}{letter.lower() * BIG}\n" in out, f"{letter} missing or incomplete"
    assert f"C{'c' * BIG}\n" in err


def test_stdout_stderr_interleaving(kernel):
    """BUNK-025: writes through console.* and process.std*.write keep their order across both streams."""
    run = kernel.run(f"""
for (let i = 0; i < {INTERLEAVED}; i++) {{
  if (i % 4 === 0) console.log("o" + i);
  else if (i % 4 === 1) console.error("e" + i);
  else if (i % 4 === 2) process.stdout.write("o" + i + "\\n");
  else process.stderr.write("e" + i + "\\n");
}}
""")
    assert run.reply["status"] == "ok", run.reply
    seen = []
    for m in run.of_type("stream"):
        for line in m.content["text"].splitlines():
            if line:
                seen.append((m.content["name"], line))
    expected = [("stdout" if i % 2 == 0 else "stderr", ("o" if i % 2 == 0 else "e") + str(i)) for i in range(INTERLEAVED)]
    assert seen == expected


def test_marker_lookalikes_do_not_stall(kernel):
    """BUNK-027: text shaped like the kernel's markers, written through the pipes (Bun.write, a child) and
    through console, is published as text; nothing stalls, and the next cell runs."""
    run = kernel.run(r"""
await Bun.write(Bun.stdout, "x\x1b[cdpk:999999m]\x1by\n");
await Bun.$`printf 'p\033[cdpk:5m]\033q\n'`;
console.log("c\x1b[cdpk:7m]\x1bd");
await Bun.write(Bun.stdout, "tail\x1b[cdpk:");
await new Promise((r) => setImmediate(r));
console.log("after");
""")
    assert run.reply["status"] == "ok", run.reply
    out = run.stream_text("stdout")
    for piece in ("x", "y", "p", "q", "c", "d", "after"):
        assert piece in out, (piece, out)
    assert kernel.run("1 + 1").of_type("execute_result")[0].plain() == "2"


def test_large_and_many_writes_exact(kernel):
    """BUNK-028: a 1.5 MiB single write and 10,000 separate writes arrive byte-identical and in order."""
    unit = "0123456789abcdé\n"
    single = (unit * (SINGLE_BYTES // len(unit.encode())))
    run = kernel.run(f"""
process.stdout.write({js(unit)}.repeat({SINGLE_BYTES // len(unit.encode())}));
for (let i = 0; i < {LINES}; i++) console.log("line " + i);
""")
    assert run.reply["status"] == "ok", run.reply
    expected = single + "".join(f"line {i}\n" for i in range(LINES))
    assert run.stream_text("stdout") == expected
