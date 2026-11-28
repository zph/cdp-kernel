# Common tasks. Each check writes its full output to $(LOG_DIR) and prints
# only a pass/fail summary, the failing lines and the log path.

.DEFAULT_GOAL := help
SHELL := /bin/bash
.SHELLFLAGS := -o pipefail -c

# Deno's update check must not hit the network from tests.
export DENO_NO_UPDATE_CHECK := 1

BUN_VERSION ?= 1.4.5
SPECS := docs/specs/bun-kernel-robustness-requirements.md docs/specs/deno-compat-requirements.md
LOG_DIR ?= .logs
CORPUS ?=
BUN_SAFE := bun --no-install --no-env-file --no-macros
RUNTIME ?= bun
ROBUST ?= test/e2e_robust
DENO_E2E ?= test/e2e_deno
NODE_TEST_TIMEOUT_MS ?= 300000
# Logs carry make's pid so concurrent runs do not overwrite each other.
RUN_ID := $(shell echo $$PPID)
E2E_PY_DEPS := --with nbclient --with nbformat --with jupyter_client

# Bun installed by mise but not activated in this shell is still found.
MISE_BUN_DIR := $(shell mise where bun@$(BUN_VERSION) 2>/dev/null)
ifneq ($(MISE_BUN_DIR),)
export PATH := $(MISE_BUN_DIR)/bin:$(PATH)
endif
# workerd (and wrangler) come from the npm dev dependencies.
export PATH := $(CURDIR)/node_modules/.bin:$(PATH)

# $(call quiet,<name>,<command>): run a check, log everything, print failures.
define quiet
@mkdir -p $(LOG_DIR)
@if $(2) > $(LOG_DIR)/$(1).$(RUN_ID).log 2>&1; then \
	echo "PASS $(1)  (log: $(LOG_DIR)/$(1).$(RUN_ID).log)"; \
else \
	status=$$?; \
	grep -E '^[[:space:]]*(not ok|FAIL|✖)|^(# |ℹ )(tests|pass|fail|skipped)|^(FAILED|ERROR) |^[0-9]+ (passed|failed|error)|^=+ .*(passed|failed|error)|-> MISSING|ids covered' $(LOG_DIR)/$(1).$(RUN_ID).log | head -60; \
	echo "FAIL $(1)  (exit $$status, log: $(LOG_DIR)/$(1).$(RUN_ID).log)"; \
	exit $$status; \
fi
endef

.PHONY: help
help: ## List targets
	@grep -E '^[a-zA-Z0-9_-]+:.*## ' $(MAKEFILE_LIST) | awk -F ':.*## ' '{printf "  %-14s %s\n", $$1, $$2}'

.PHONY: deps
deps: ## Install npm dependencies from the lockfile
	$(call quiet,deps,npm ci)

.PHONY: build
build: ## Build dist/ (tsc + browser bundle)
	$(call quiet,build,npm run build)

.PHONY: check
check: ## Type check src/ and test/
	$(call quiet,check,npm run check)

.PHONY: test
test: ## Unit and target-level tests (node:test)
	$(call quiet,test,node --test --test-timeout=$(NODE_TEST_TIMEOUT_MS) test/*.test.ts)

.PHONY: test-one
test-one: ## One test file: make test-one FILE=test/bun-target.test.ts
	@test -n "$(FILE)" || { echo "FILE is required"; exit 2; }
	$(call quiet,test-one-$(subst /,_,$(FILE)),node --test --test-timeout=$(NODE_TEST_TIMEOUT_MS) $(FILE))

.PHONY: e2e
e2e: ## Black-box Jupyter conformance on one runtime: make e2e RUNTIME=bun
	$(call quiet,e2e-$(RUNTIME),uv run $(E2E_PY_DEPS) python test/e2e.py $(RUNTIME))

.PHONY: e2e-all
e2e-all: ## Black-box Jupyter conformance on every runtime variant
	$(call quiet,e2e-all,npm run e2e)

.PHONY: e2e-robust
e2e-robust: ## Bun kernel robustness e2e; narrow with ROBUST=test/e2e_robust/test_interrupt.py
	$(call quiet,e2e-robust,uv run --with pytest==8.3.4 --with jupyter_client==8.6.3 pytest -p no:cacheprovider -q $(ROBUST))

.PHONY: spec-coverage
spec-coverage: ## Every requirement id of every spec in SPECS must be named by a test
	$(call quiet,spec-coverage,( rc=0; for s in $(SPECS); do node scripts/spec-coverage.mjs --spec $$s || rc=1; done; exit $$rc ))

.PHONY: deno-oracle
deno-oracle: ## Print the oracle Deno (path and version) the differential tests use
	@node scripts/deno-oracle.mjs

.PHONY: deno-corpus-scan
deno-corpus-scan: ## DENOC-016: read-only scan of a runbook corpus: make deno-corpus-scan CORPUS=path/to/notebooks
	@test -n "$(CORPUS)" || { echo "CORPUS is required"; exit 2; }
	$(call quiet,deno-corpus-scan,$(BUN_SAFE) scripts/deno-corpus-scan.mjs $(CORPUS) --json $(LOG_DIR)/deno-corpus-scan.json)

.PHONY: deno-diff
deno-diff: ## DENOC-018 narrow loop: the bun-compat Deno shim vs the oracle Deno, case by case
	$(call quiet,deno-diff,node --test test/deno-diff.test.ts)

.PHONY: deno-members
deno-members: ## Regenerate runtime/deno-members.mjs from the oracle Deno
	$(call quiet,deno-members,node scripts/deno-members.mjs)

.PHONY: deno-corpus-check
deno-corpus-check: ## DENOC-017: resolve and transpile every corpus notebook's imports without evaluating them
	@test -n "$(CORPUS)" || { echo "CORPUS is required"; exit 2; }
	$(call quiet,deno-corpus-check,$(BUN_SAFE) scripts/deno-corpus-check.mjs $(CORPUS))

.PHONY: deno-prefetch
deno-prefetch: ## DENOC-021: fill the module cache for a corpus, then prove every graph loads offline
	@test -n "$(CORPUS)" || { echo "CORPUS is required"; exit 2; }
	$(call quiet,deno-prefetch,$(BUN_SAFE) scripts/deno-corpus-check.mjs --prefetch $(CORPUS))

.PHONY: e2e-deno
e2e-deno: ## Deno-compat e2e: the Bun compat kernel vs the oracle deno jupyter kernel; narrow with DENO_E2E=test/e2e_deno/test_env.py
	$(call quiet,e2e-deno,uv run --with pytest==8.3.4 --with jupyter_client==8.6.3 --with nbclient --with nbformat pytest -p no:cacheprovider -q $(DENO_E2E))

.PHONY: deno-online-dax
deno-online-dax: ## Opt-in, network: DENOC-014 dax members on the real packages, compat kernel vs oracle kernel
	$(call quiet,deno-online-dax,uv run --with pytest==8.3.4 --with jupyter_client==8.6.3 pytest -p no:cacheprovider -q test/e2e_deno_online)

.PHONY: soak
soak: ## Soak test (large outputs, long sessions)
	$(call quiet,soak,npm run soak)

.PHONY: verify
verify: check test spec-coverage e2e e2e-robust e2e-deno ## Full gate for the Bun target: check, test, spec coverage, e2e, robustness e2e, Deno-compat e2e

.PHONY: install-kernel
install-kernel: ## Install the cdp-$(RUNTIME) kernelspec from this checkout
	$(call quiet,install-kernel,node src/main.ts install --runtime $(RUNTIME))

.PHONY: run
run: install-kernel ## Open a Jupyter console on the cdp-$(RUNTIME) kernel
	jupyter console --kernel cdp-$(RUNTIME)

.PHONY: clean
clean: ## Remove build output and logs
	rm -rf dist $(LOG_DIR)
