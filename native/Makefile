# SPDX-License-Identifier: AGPL-3.0-or-later
# Zero-pnpm build, verification, and parallel test orchestration for @modelscript/native.
.DEFAULT_GOAL := help

MSC ?= ./packages/compiler/bin/msc
NODE ?= node
JOBS ?=
JOB_FLAG := $(if $(JOBS),--jobs=$(JOBS),)
ARGS ?=

.PHONY: help build build-native build-grammar build-stage0 build-split regen-grammar opt-wasm \
        verify verify-native verify-x64-selfhost test test-native test-bootstrap test-gc test-c23 test-c23-release \
        test-mir test-mir-opt test-mir-backends test-certs test-gpu test-phase6 \
        test-phase7 test-track1 test-posix test-lsp test-dap test-mcp \
        test-cli-dx test-outline-api test-msc-test-json test-lint-fix test-x64 \
        test-inspect test-repl-persist \
        test-multi-target test-fuzz test-all bench-native bench-x64-vs-c23 bench-patho bench-incr clean-tmp

help:
	@echo "ModelScript Native (zero-pnpm Makefile)"
	@echo "  make build              Compile dist/msc.wasm"
	@echo "  make build-native       Verify & keep native dist/msc_native"
	@echo "  make build-grammar      Compile dist/ms_grammar.wasm"
	@echo "  make build-stage0       Compile dist/bootstrap.wasm"
	@echo "  make build-split        Split-module compiler build"
	@echo "  make regen-grammar      Regenerate packages/compiler/gen/*"
	@echo "  make opt-wasm           Run optional Binaryen wasm-opt pass (ARGS=\"in.wasm out.wasm\")"
	@echo "  make verify             regen-grammar -> gen1 -> gen2 == gen3 -> test"
	@echo "  make verify-native      C23 self-hosting fixed-point check"
	@echo "  make verify-x64-selfhost x86-64 ELF64 self-hosting fixed-point check"
	@echo "  make test               Parallel WASM test suite (JOBS=N)"
	@echo "  make test-native        Self-hosted native C23 test runner (zero Node, JOBS=N)"
	@echo "  make test-bootstrap     Stage-0 bootstrap tests"
	@echo "  make test-gc            Parallel --test-force-rung6 suite (Rung 6 GC, JOBS=N)"
	@echo "  make test-c23           Parallel C23 backend suite (JOBS=N)"
	@echo "  make test-c23-release   Parallel C23 release suite (JOBS=N)"
	@echo "  make test-mir           Parallel --verify-mir-roundtrip (JOBS=N)"
	@echo "  make test-mir-opt       Parallel --verify-mir-opt (JOBS=N)"
	@echo "  make test-mir-backends  Parallel WASM-MIR vs C23-MIR parity (JOBS=N)"
	@echo "  make test-certs         Proof certs & Lean 4 replay"
	@echo "  make test-gpu           WGSL & SPIR-V GPU backend tests"
	@echo "  make test-phase6        Phase 6 AD/reach/UQ/opt parity"
	@echo "  make test-phase7        Phase 7 relational & sync parity"
	@echo "  make test-track1        MIR flag parity tests"
	@echo "  make test-posix         Native POSIX + TCP/HTTP loopback E2E"
	@echo "  make test-lsp           Native JSON-RPC LSP integration tests"
	@echo "  make test-dap           Native JSON-RPC DAP integration tests"
	@echo "  make test-mcp           Native JSON-RPC MCP integration tests"
	@echo "  make test-cli-dx        Cargo-grade CLI DX E2E tests"
	@echo "  make test-outline-api   Zero-drift outline & API CLI E2E tests"
	@echo "  make test-msc-test-json msc test --format=json & assertion diff tests"
	@echo "  make test-lint-fix      Lint auto-fix & rule filter E2E tests"
	@echo "  make test-x64           Direct x86-64 ELF64 backend tests (JOBS=N)"
	@echo "  make test-multi-target  Multi-target backend emulation tests"
	@echo "  make test-fuzz          Soundness fuzzer"
	@echo "  make test-all           Run full test suite"
	@echo "  make bench-native       WASM-MIR vs C23-MIR benchmark parity"
	@echo "  make bench-x64-vs-c23   Direct x86-64 ELF64 vs C23 benchmark parity"
	@echo "  make bench-patho        7-kernel pathological x64/WASM/C23 benchmark"
	@echo "  make bench-incr         Incremental compilation cache benchmark"
	@echo "  make clean-tmp          Remove temporary scratch dirs under dist/"

build:
	$(MSC) packages/compiler/src/main.ms -o dist/msc.wasm

build-native:
	$(NODE) tools/host/verify-native-msc.mjs --keep

build-grammar:
	$(MSC) packages/compiler/src/grammar/modelscript.ms -o dist/ms_grammar.wasm

build-stage0:
	$(MSC) tools/bootstrap/main.ms -o dist/bootstrap.wasm

build-split:
	$(NODE) tools/host/msc-build.mjs

regen-grammar:
	$(MSC) packages/compiler/src/grammar/regen.ms -o dist/regen.wasm
	$(NODE) tools/host/run-wasm.mjs dist/regen.wasm --strict-conflicts
	$(MSC) packages/compiler/src/grammar/regen-mir.ms -o dist/regen-mir.wasm
	$(NODE) tools/host/run-wasm.mjs dist/regen-mir.wasm --strict-conflicts

opt-wasm:
	$(NODE) tools/host/wasm-opt-pass.mjs $(ARGS)

verify: regen-grammar
	$(MSC) --no-cache packages/compiler/src/main.ms -o dist/msc_gen1.wasm
	$(NODE) tools/host/run-wasm.mjs dist/msc_gen1.wasm --no-cache packages/compiler/src/main.ms -o dist/msc_gen2.wasm
	$(NODE) tools/host/run-wasm.mjs dist/msc_gen2.wasm --no-cache packages/compiler/src/main.ms -o dist/msc_gen3.wasm
	cmp dist/msc_gen2.wasm dist/msc_gen3.wasm
	cp dist/msc_gen3.wasm dist/msc.wasm
	$(NODE) tools/host/test-runner.mjs $(JOB_FLAG)

verify-native:
	$(NODE) tools/host/verify-native-msc.mjs

verify-x64-selfhost:
	$(NODE) tools/host/verify-x64-selfhost.mjs

test:
	$(NODE) tools/host/test-runner.mjs $(JOB_FLAG)

test-native:
	$(MSC) test $(JOB_FLAG)

test-bootstrap:
	$(NODE) tools/host/test-runner.mjs --stage0 $(JOB_FLAG) tools/bootstrap/tests

test-gc:
	$(NODE) tools/host/test-runner.mjs $(JOB_FLAG) --msc-flag=--test-force-rung6 testsuite/modelscript/contracts testsuite/modelscript/control-flow testsuite/modelscript/functions testsuite/modelscript/operators testsuite/modelscript/syntax

test-c23:
	$(NODE) tools/host/test-native-c23.mjs $(JOB_FLAG)

test-c23-release:
	$(NODE) tools/host/test-native-c23.mjs --release $(JOB_FLAG)

test-mir:
	$(NODE) tools/host/test-runner.mjs $(JOB_FLAG) --msc-flag=--verify-mir-roundtrip

test-mir-opt:
	$(NODE) tools/host/test-runner.mjs $(JOB_FLAG) --msc-flag=--verify-mir-opt

test-mir-backends:
	$(NODE) tools/host/test-mir-backends.mjs $(JOB_FLAG)

test-certs:
	$(NODE) tools/host/test-certs-and-lean.mjs

test-gpu:
	$(NODE) tools/host/test-gpu-backends.mjs

test-phase6:
	$(NODE) tools/host/test-phase6-sci.mjs
	$(NODE) tools/host/test-phase6-sci2.mjs

test-phase7:
	$(NODE) tools/host/test-phase7-rel.mjs
	$(NODE) tools/host/test-phase7-sync.mjs

test-track1:
	$(NODE) tools/host/test-track1-mir-flags.mjs

test-posix:
	$(NODE) tools/host/test-posix-e2e.mjs

test-lsp:
	$(NODE) tools/host/test-lsp.mjs

test-dap:
	$(NODE) tools/host/test-dap.mjs

test-mcp:
	$(NODE) tools/host/test-mcp.mjs

test-cli-dx:
	$(NODE) tools/host/test-cli-dx.mjs

test-outline-api:
	$(NODE) tools/host/test-outline-api.mjs

test-msc-test-json:
	$(NODE) tools/host/test-msc-test-json.mjs

test-x64:
	$(NODE) tools/host/test-x64-backend.mjs $(JOB_FLAG)

test-lint-fix:
	$(NODE) tools/host/test-lint-fix.mjs

test-fuzz:
	$(NODE) tools/host/fuzz-soundness.mjs

test-inspect:
	$(NODE) tools/host/test-inspect.mjs

test-repl-persist:
	$(NODE) tools/host/test-repl-persist.mjs

test-multi-target:
	$(NODE) tools/host/test-multi-target.mjs

test-all: test test-gc test-c23 test-mir-backends test-certs test-gpu test-phase6 test-phase7 test-track1 test-posix test-lsp test-dap test-mcp test-cli-dx test-outline-api test-msc-test-json test-lint-fix test-x64 test-inspect test-repl-persist test-multi-target

bench-native:
	$(NODE) tools/host/bench-wasm-vs-c23.mjs

bench-x64-vs-c23:
	$(NODE) tools/host/bench-x64-vs-c23.mjs

bench-patho:
	$(NODE) tools/host/bench-x64-pathological.mjs

bench-incr:
	@set -eu; \
	TMPDIR_INCR="dist/.bench-incr-tmp"; \
	rm -rf "$$TMPDIR_INCR"; \
	mkdir -p "$$TMPDIR_INCR/tools"; \
	trap 'rm -rf "$$TMPDIR_INCR"' EXIT; \
	cp -r tools/bootstrap "$$TMPDIR_INCR/tools/bootstrap"; \
	ln -s "$$PWD/packages" "$$TMPDIR_INCR/packages"; \
	SRC="$$TMPDIR_INCR/tools/bootstrap/main.ms"; \
	CACHE="$$TMPDIR_INCR/cache"; \
	t0=$$(date +%s%3N); $(MSC) --no-cache tools/bootstrap/main.ms -o "$$TMPDIR_INCR/nocache.wasm"; t1=$$(date +%s%3N); \
	t2=$$(date +%s%3N); $(MSC) --cache-dir="$$CACHE" tools/bootstrap/main.ms -o "$$TMPDIR_INCR/cold.wasm"; t3=$$(date +%s%3N); \
	t4=$$(date +%s%3N); $(MSC) --cache-dir="$$CACHE" tools/bootstrap/main.ms -o "$$TMPDIR_INCR/warm.wasm"; t5=$$(date +%s%3N); \
	cmp "$$TMPDIR_INCR/nocache.wasm" "$$TMPDIR_INCR/cold.wasm"; \
	cmp "$$TMPDIR_INCR/nocache.wasm" "$$TMPDIR_INCR/warm.wasm"; \
	$(MSC) --cache-dir="$$CACHE" "$$SRC" -o "$$TMPDIR_INCR/edit_base.wasm"; \
	printf '\n// 1-line body edit comment\n' >> "$$SRC"; \
	t6=$$(date +%s%3N); $(MSC) --cache-dir="$$CACHE" "$$SRC" -o "$$TMPDIR_INCR/edit_comment.wasm"; t7=$$(date +%s%3N); \
	$(MSC) --no-cache "$$SRC" -o "$$TMPDIR_INCR/edit_comment_nocache.wasm"; \
	cmp "$$TMPDIR_INCR/edit_comment_nocache.wasm" "$$TMPDIR_INCR/edit_comment.wasm"; \
	printf '\nfunction _bench_body_edit(): i32 { return 1; }\n' >> "$$SRC"; \
	t8=$$(date +%s%3N); $(MSC) --cache-dir="$$CACHE" "$$SRC" -o "$$TMPDIR_INCR/edit_body.wasm"; t9=$$(date +%s%3N); \
	$(MSC) --no-cache "$$SRC" -o "$$TMPDIR_INCR/edit_body_nocache.wasm"; \
	cmp "$$TMPDIR_INCR/edit_body_nocache.wasm" "$$TMPDIR_INCR/edit_body.wasm"; \
	echo "bench-incr: no-cache=$$((t1-t0))ms cold=$$((t3-t2))ms warm=$$((t5-t4))ms edit-comment=$$((t7-t6))ms edit-body=$$((t9-t8))ms (bit-for-bit identical)"

clean-tmp:
	rm -rf dist/.c23-tmp-* dist/.gpu-tmp-* dist/.mir-backends-tmp-* dist/.track1-flags-* dist/.posix-e2e-tmp* dist/.lsp-test-* dist/.msc-test-tmp* dist/.cli-dx-test-* dist/.outline-api-test-* dist/.lint-fix-test-* dist/.w12d-json-assert-* dist/.tmp-cli-dx-test dist/.tmp-outline-api-test dist/.tmp-lint-fix-test dist/.w* dist/.bench-incr-tmp dist/.bench-x64-tmp-*
