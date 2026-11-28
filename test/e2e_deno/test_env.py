"""DENOC-020: the compat kernel's runtime sees the host environment as `deno
jupyter` would, and nothing Bun adds on its own (.env, bunfig.toml, kernel
arguments)."""

import json

import pytest

from conftest import COMPAT_KERNEL, PLAIN_BUN_KERNEL, eval_json, single_kernel

DOTENV_NAME = "CDPK_E2E_DOTENV"
DOTENV_VALUE = "loaded"
SENTINEL = "bunfig-preload-ran"
PRELOAD_FILE = "pre.js"
LOCAL_MODULE = "envmod.ts"
NODE_ENV_MODULE = "export const nodeEnv = () => process.env.NODE_ENV ?? null;\n"


def notebook_dir(tmp_path, files):
    nb = tmp_path / "nb"
    nb.mkdir()
    for name, text in files.items():
        (nb / name).write_text(text)
    return nb


def test_DENOC_020_dotenv_beside_notebook_not_loaded(data_dir, tmp_path):
    nb = notebook_dir(tmp_path, {".env": f"{DOTENV_NAME}={DOTENV_VALUE}\n"})
    with single_kernel(data_dir, COMPAT_KERNEL, cwd=nb) as k:
        assert eval_json(k, f'[Deno.env.get("{DOTENV_NAME}") ?? null, process.env.{DOTENV_NAME} ?? null, Bun.env.{DOTENV_NAME} ?? null]') == [None, None, None]


def test_DENOC_020_bunfig_beside_notebook_has_no_effect(data_dir, tmp_path):
    nb = notebook_dir(tmp_path, {
        "bunfig.toml": f'preload = ["./{PRELOAD_FILE}"]\n',
        PRELOAD_FILE: f'require("node:fs").writeFileSync({json.dumps(SENTINEL)}, "ran");\n',
    })
    with single_kernel(data_dir, COMPAT_KERNEL, cwd=nb) as k:
        assert eval_json(k, "1 + 1") == 2
    assert not (nb / SENTINEL).exists(), "bunfig.toml preload ran in the compat kernel"


@pytest.mark.parametrize("name, value", [
    ("FORCE_COLOR", "1"),
    ("NO_COLOR", "1"),
    ("CDPK_E2E_SETTING", "abc def"),
    ("CDPK_E2E_OTHER", "x=y"),
])
def test_DENOC_020_host_env_reaches_deno_env_and_children(data_dir, name, value):
    drop = ("NO_COLOR",) if name == "FORCE_COLOR" else ("FORCE_COLOR",) if name == "NO_COLOR" else ()
    with single_kernel(data_dir, COMPAT_KERNEL, extra_env={name: value}, drop_env=drop) as k:
        assert eval_json(k, f'Deno.env.get("{name}") ?? null') == value
        child = eval_json(k, 'new TextDecoder().decode((await new Deno.Command("env").output()).stdout)')
        assert f"{name}={value}" in child.split("\n")


@pytest.mark.parametrize("name", ["FORCE_COLOR", "NO_COLOR", "CDPK_E2E_SETTING"])
def test_DENOC_020_unset_host_env_stays_unset(data_dir, name):
    with single_kernel(data_dir, COMPAT_KERNEL, drop_env=("FORCE_COLOR", "NO_COLOR", "CDPK_E2E_SETTING")) as k:
        assert eval_json(k, f'Deno.env.get("{name}") ?? null') is None
        child = eval_json(k, 'new TextDecoder().decode((await new Deno.Command("env").output()).stdout)')
        assert not any(line.startswith(f"{name}=") for line in child.split("\n"))


def test_DENOC_020_node_env_is_live_in_cell_and_module(data_dir, tmp_path):
    nb = notebook_dir(tmp_path, {LOCAL_MODULE: NODE_ENV_MODULE})
    with single_kernel(data_dir, COMPAT_KERNEL, extra_env={"NODE_ENV": "production"}, cwd=nb) as k:
        seen = f'[process.env.NODE_ENV ?? null, (await import("./{LOCAL_MODULE}")).nodeEnv()]'
        assert eval_json(k, seen) == ["production", "production"]
        k.run('process.env.NODE_ENV = "changed-in-cell"')
        assert eval_json(k, seen) == ["changed-in-cell", "changed-in-cell"]


def test_DENOC_020_node_env_unset_is_undefined_in_cell_and_module(data_dir, tmp_path):
    nb = notebook_dir(tmp_path, {LOCAL_MODULE: NODE_ENV_MODULE})
    with single_kernel(data_dir, COMPAT_KERNEL, cwd=nb, drop_env=("NODE_ENV",)) as k:
        assert eval_json(k, f'[process.env.NODE_ENV ?? null, (await import("./{LOCAL_MODULE}")).nodeEnv()]') == [None, None]


def test_DENOC_020_process_argv_and_deno_args_carry_no_kernel_args(data_dir):
    with single_kernel(data_dir, COMPAT_KERNEL) as k:
        argv, args = eval_json(k, "[process.argv, Deno.args]")
        assert args == []
        assert len(argv) == 2, f"process.argv should be [execPath, bootstrapPath], got {argv}"
        assert not any(a.startswith("--") for a in argv), argv


def test_DENOC_020_plain_bun_kernel_unchanged(data_dir, tmp_path):
    nb = notebook_dir(tmp_path, {".env": f"{DOTENV_NAME}={DOTENV_VALUE}\n"})
    with single_kernel(data_dir, PLAIN_BUN_KERNEL, cwd=nb) as k:
        assert eval_json(k, f"process.env.{DOTENV_NAME} ?? null") == DOTENV_VALUE
        assert eval_json(k, 'typeof Deno') == "undefined"
        failed = k.run('await import("https://fx.test/mod.ts")')
        assert failed.reply["status"] == "error"
        assert "https" in failed.reply["evalue"] or "fx.test" in failed.reply["evalue"], failed.reply


def test_DENOC_020_plain_bun_kernel_still_applies_bunfig(data_dir, tmp_path):
    # Control for the bunfig test above: the same notebook directory does run the preload outside compat mode.
    nb = notebook_dir(tmp_path, {
        "bunfig.toml": f'preload = ["./{PRELOAD_FILE}"]\n',
        PRELOAD_FILE: f'require("node:fs").writeFileSync({json.dumps(SENTINEL)}, "ran");\n',
    })
    with single_kernel(data_dir, PLAIN_BUN_KERNEL, cwd=nb) as k:
        assert eval_json(k, "1 + 1") == 2
    assert (nb / SENTINEL).exists()
