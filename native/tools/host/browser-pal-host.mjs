// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal JS/Browser host adapter for `--target=browser` WASM modules.

export function createBrowserPalImports(getMemory, options = {}) {
  const decoder = new TextDecoder("utf-8");
  const stdoutChunks = [];
  const stderrChunks = [];
  const onStdout = options.onStdout ?? ((text) => stdoutChunks.push(text));
  const onStderr = options.onStderr ?? ((text) => stderrChunks.push(text));
  const onExit =
    options.onExit ??
    ((code) => {
      throw new BrowserExit(code);
    });

  const imports = {
    ms_browser: {
      write(fd, ptr, len) {
        const mem = getMemory();
        const bytes = new Uint8Array(mem.buffer, Number(ptr), Number(len));
        const text = decoder.decode(bytes);
        if (fd === 1) {
          onStdout(text);
        } else if (fd === 2) {
          onStderr(text);
        } else {
          return -38;
        }
        return Number(len);
      },
      monotonic_ns() {
        return BigInt(Math.trunc(performance.now() * 1_000_000));
      },
      realtime_ns() {
        return BigInt(Date.now()) * 1_000_000n;
      },
      random_bytes(ptr, len) {
        const mem = getMemory();
        const view = new Uint8Array(mem.buffer, Number(ptr), Number(len));
        globalThis.crypto.getRandomValues(view);
        return 0;
      },
      exit(code) {
        onExit(Number(code));
      },
    },
  };

  return {
    imports,
    getStdout: () => stdoutChunks.join(""),
    getStderr: () => stderrChunks.join(""),
  };
}

export class BrowserExit extends Error {
  constructor(code) {
    super(`BrowserExit(${code})`);
    this.code = code;
  }
}
