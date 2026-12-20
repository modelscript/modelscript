# SPDX-License-Identifier: AGPL-3.0-or-later
# Zero-pnpm build, verification, and parallel test orchestration for @modelscript/native.
.DEFAULT_GOAL := help

MSC ?= ./packages/compiler/bin/msc
NODE ?= node
JOBS ?=
JOB_FLAG := $(if $(JOBS),--jobs=$(JOBS),)

.PHONY: help build build-native build-grammar build-stage0 regen-grammar \
        verify verify-native test test-native test-bootstrap test-gc test-c23 test-c23-release \
        test-mir test-mir-opt test-mir-backends test-certs test-gpu test-phase6 \
        test-phase7 test-track1 test-posix test-lsp test-fuzz test-all \
        bench-native clean-tmp

help:
	@echo "ModelScript Native (zero-pnpm Makefile)"
	@echo "  make build              Compile dist/msc.wasm"
	@echo "  make build-native       Verify & keep native dist/msc_native"
	@echo "  make build-grammar      Compile dist/ms_grammar.wasm"
	@echo "  make build-stage0       Compile dist/bootstrap.wasm"
	@echo "  make regen-grammar      Regenerate packages/compiler/gen/*"
	@echo "  make verify             regen-grammar -> gen1 -> gen2 == gen3 -> test"
	@echo "  make verify-native      C23 self-hosting fixed-point check"
	@echo "  make test               Parallel WASM test suite (JOBS=N)"
	@echo "  make test-native        Self-hosted native C23 test runner (zero Node, JOBS=N)"
	@echo "  make test-bootstrap     Stage-0 bootstrap tests"
	@echo "  make test-gc            Parallel --memory=gc suite (JOBS=N)"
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
	@echo "  make test-fuzz          Soundness fuzzer"
	@echo "  make test-all           Run full test suite (all checks)"
	@echo "  make bench-native       WASM-MIR vs C23-MIR benchmark parity"
	@echo "  make clean-tmp          Remove temporary scratch dirs under dist/"

build:
	$(MSC) packages/compiler/src/main.ms -o dist/msc.wasm

build-native:
	$(NODE) tools/host/verify-native-msc.mjs --keep

build-grammar:
	$(MSC) packages/compiler/src/grammar/modelscript.ms -o dist/ms_grammar.wasm

build-stage0:
	$(MSC) tools/bootstrap/main.ms -o dist/bootstrap.wasm

regen-grammar:
	$(MSC) packages/compiler/src/grammar/regen.ms -o dist/regen.wasm
	$(NODE) tools/host/run-wasm.mjs dist/regen.wasm

verify: regen-grammar
	$(MSC) packages/compiler/src/main.ms -o dist/msc_gen1.wasm
	$(NODE) tools/host/run-wasm.mjs dist/msc_gen1.wasm packages/compiler/src/main.ms -o dist/msc_gen2.wasm
	$(NODE) tools/host/run-wasm.mjs dist/msc_gen2.wasm packages/compiler/src/main.ms -o dist/msc_gen3.wasm
	cmp dist/msc_gen2.wasm dist/msc_gen3.wasm
	cp dist/msc_gen3.wasm dist/msc.wasm
	$(NODE) tools/host/test-runner.mjs $(JOB_FLAG)

verify-native:
	$(NODE) tools/host/verify-native-msc.mjs

test:
	$(NODE) tools/host/test-runner.mjs $(JOB_FLAG)

test-native:
	$(MSC) test $(JOB_FLAG)

test-bootstrap:
	$(NODE) tools/host/test-runner.mjs --stage0 $(JOB_FLAG) tools/bootstrap/tests

test-gc:
	$(NODE) tools/host/test-runner.mjs $(JOB_FLAG) --msc-flag=--memory=gc testsuite/modelscript/contracts testsuite/modelscript/control-flow testsuite/modelscript/functions testsuite/modelscript/operators testsuite/modelscript/syntax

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

test-fuzz:
	$(NODE) tools/host/fuzz-soundness.mjs

test-all: test test-gc test-c23 test-mir-backends test-certs test-gpu test-phase6 test-phase7 test-track1 test-posix test-lsp

bench-native:
	$(NODE) tools/host/bench-wasm-vs-c23.mjs

clean-tmp:
	rm -rf dist/.c23-tmp-* dist/.gpu-tmp-* dist/.mir-backends-tmp-* dist/.track1-flags-* dist/.posix-e2e-tmp dist/.lsp-test-* dist/.msc-test-tmp*
