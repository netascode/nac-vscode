// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Runs `nac-vscode serve` on WebAssembly with Pyodide, for when neither uv
// nor a Python 3.11+ is installed. It needs nothing but the Node that runs
// the extension (VS Code's, with ELECTRON_RUN_AS_NODE), and is slower than
// CPython, so it comes last (see launch.ts).
//
//   node pyodide-host.js <pyodide directory> <Python path>...
//
// The JSON-RPC messages go through this process's stdin and stdout, as with
// CPython. Python reads stdin with blocking reads, so it runs in a worker
// thread: the main thread receives stdin as events and hands it over in
// shared memory, waking the worker at once, without polling. Host directories
// are mounted into Pyodide's file system at their own paths, or on Windows
// each drive at /<letter> (see paths.ts).

import * as fs from "node:fs";
import * as path from "node:path";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { toWasmPath, uncShare, windowsDrives } from "./paths";

// Pyodide's own directories; of these, the host's /tmp and /home replace Pyodide's
const PYODIDE_DIRS = new Set(["dev", "proc", "lib", "sys"]);
const REPLACED = new Set(["tmp", "home"]);

// The stdin buffer shared by the threads: control words, then the data
const AVAILABLE = 0; // bytes of data not read yet, the worker sets it to 0 once it has read all; ENDED at the end of stdin
const OFFSET = 1; // where they start
// In the word the worker waits on, so that it can't miss the end
const ENDED = -1;
const CONTROL_BYTES = 16;
const DATA_BYTES = 1 << 20;

interface Pyodide {
  FS: {
    readdir(path: string): string[];
    stat(path: string): { mode: number };
    isDir(mode: number): boolean;
    analyzePath(path: string): { exists: boolean };
    rmdir(path: string): void;
    unlink(path: string): void;
    chdir(path: string): void;
    symlink(target: string, path: string): void;
    mkdirTree(path: string): void;
  };
  mountNodeFS(wasmPath: string, hostPath: string): void;
  setStdin(options: { read(buffer: Uint8Array): number; isatty?: boolean }): void;
  setStdout(options: { write(buffer: Uint8Array): number; isatty?: boolean }): void;
  setStderr(options: { write(buffer: Uint8Array): number; isatty?: boolean }): void;
  runPython(code: string): unknown;
}

/** The main thread: passes stdin to the worker, and exits with it. */
function main(): void {
  const [index, ...pythonPaths] = process.argv.slice(2);
  if (!index || !pythonPaths.length) {
    process.stderr.write("usage: pyodide-host <pyodide directory> <Python path>...\n");
    process.exit(2);
  }
  const shared = new SharedArrayBuffer(CONTROL_BYTES + DATA_BYTES);
  const control = new Int32Array(shared, 0, CONTROL_BYTES / 4);
  const data = new Uint8Array(shared, CONTROL_BYTES);
  const worker = new Worker(__filename, { workerData: { index, pythonPaths, shared, cwd: process.cwd() } });
  worker.on("error", (error) => {
    process.stderr.write(`Cannot run nac-vscode on Pyodide: ${error.stack ?? error.message}\n`);
    process.exit(1);
  });
  worker.on("exit", (code) => process.exit(code));

  const queue: Buffer[] = [];
  let waiting = false;
  let ended = false;
  // Until the worker has read all it was given: it wakes this thread then
  const awaitRead = (): void => {
    const available = Atomics.load(control, AVAILABLE);
    if (available === 0) {
      waiting = false;
      pump();
      return;
    }
    const result = Atomics.waitAsync(control, AVAILABLE, available);
    if (result.async) {
      void result.value.then(awaitRead);
    } else {
      awaitRead();
    }
  };
  // Hands over what fits once the worker has read the last data
  const pump = (): void => {
    if (waiting || Atomics.load(control, AVAILABLE) !== 0) {
      return;
    }
    if (!queue.length) {
      if (ended) {
        Atomics.store(control, AVAILABLE, ENDED);
        Atomics.notify(control, AVAILABLE);
      }
      return;
    }
    let length = 0;
    while (queue.length && length < data.length) {
      const chunk = queue[0];
      const n = Math.min(chunk.length, data.length - length);
      data.set(chunk.subarray(0, n), length);
      length += n;
      if (n < chunk.length) {
        queue[0] = chunk.subarray(n);
      } else {
        queue.shift();
      }
    }
    Atomics.store(control, OFFSET, 0);
    Atomics.store(control, AVAILABLE, length);
    Atomics.notify(control, AVAILABLE);
    waiting = true;
    awaitRead();
  };
  process.stdin.on("data", (chunk: Buffer) => {
    queue.push(chunk);
    pump();
  });
  process.stdin.on("end", () => {
    ended = true;
    pump();
  });
}

/** The worker: Pyodide, running the server until stdin ends. */
async function serve(): Promise<number> {
  const { index, pythonPaths, shared, cwd } = workerData as {
    index: string;
    pythonPaths: string[];
    shared: SharedArrayBuffer;
    cwd: string;
  };
  const control = new Int32Array(shared, 0, CONTROL_BYTES / 4);
  const data = new Uint8Array(shared, CONTROL_BYTES);
  // stdout carries the JSON-RPC messages: nothing else may write to it
  console.log = console.error;
  console.info = console.error;
  const start = performance.now();
  // A runtime require: the file is Pyodide's own, next to its wasm, not bundled
  const { loadPyodide } = require(path.join(index, "pyodide.js")) as {
    loadPyodide(options: { indexURL: string }): Promise<Pyodide>;
  };
  const pyodide = await loadPyodide({ indexURL: index.endsWith(path.sep) ? index : index + path.sep });
  pyodide.setStdin({
    // A blocking read, as Python expects; 0 at the end of stdin
    read(buffer) {
      let available = Atomics.load(control, AVAILABLE);
      while (available === 0) {
        // Returns at once if the main thread has stored data or the end since
        Atomics.wait(control, AVAILABLE, 0);
        available = Atomics.load(control, AVAILABLE);
      }
      if (available === ENDED) {
        return 0;
      }
      const offset = Atomics.load(control, OFFSET);
      const n = Math.min(available, buffer.length);
      buffer.set(data.subarray(offset, offset + n));
      Atomics.store(control, OFFSET, offset + n);
      Atomics.store(control, AVAILABLE, available - n);
      if (available === n) {
        Atomics.notify(control, AVAILABLE);
      }
      return n;
    },
    isatty: false,
  });
  pyodide.setStdout({ write: (buffer) => writeAll(1, buffer), isatty: false });
  pyodide.setStderr({ write: (buffer) => writeAll(2, buffer), isatty: false });
  mountHost(pyodide, [cwd, ...pythonPaths]);
  const wasmCwd = toWasmPath(cwd);
  if (pyodide.FS.analyzePath(wasmCwd).exists) {
    pyodide.FS.chdir(wasmCwd);
  }
  writeAll(2, Buffer.from(`Pyodide loaded in ${Math.round(performance.now() - start)} ms\n`));
  // Pyodide doesn't write bytecode by default; the cache next to the bundle
  // (cpython-314 files, apart from CPython's) makes later starts faster.
  // sys.path starts with the current directory, the project: a file there
  // such as argparse.py would be imported in place of the standard
  // library's, running the workspace's code, trusted or not
  pyodide.runPython(
    [
      "import sys",
      "sys.dont_write_bytecode = False",
      `sys.path[:] = ${JSON.stringify(pythonPaths.map(toWasmPath))} + [p for p in sys.path if p not in ("", ".")]`,
    ].join("\n"),
  );
  try {
    pyodide.runPython("from nac_vscode.cli import main\nmain(['serve'])");
  } catch (error) {
    writeAll(2, Buffer.from(`${(error as Error).message}\n`));
    return 1;
  }
  return 0;
}

/**
 * Mounts the host's file system: its top-level directories at their own
 * paths, or on Windows each drive, and the shares of `paths` that are on one
 * (\\server\share at /unc/server/share).
 */
function mountHost(pyodide: Pyodide, paths: string[]): void {
  const { FS } = pyodide;
  const mount = (wasm: string, host: string): void => {
    try {
      pyodide.mountNodeFS(wasm, host);
    } catch (error) {
      // E.g. a locked drive: the others still work
      writeAll(2, Buffer.from(`Cannot mount ${host}: ${(error as Error).message}\n`));
    }
  };
  if (process.platform === "win32") {
    for (const letter of windowsDrives()) {
      mount(`/${letter}`, `${letter.toUpperCase()}:\\`);
    }
    for (const path of paths) {
      const share = uncShare(path);
      if (share && !FS.analyzePath(share.wasm).exists) {
        FS.mkdirTree(share.wasm.slice(0, share.wasm.lastIndexOf("/")));
        mount(share.wasm, share.host);
      }
    }
    return;
  }
  FS.chdir("/");
  for (const name of fs.readdirSync("/")) {
    const host = `/${name}`;
    const kind = entryKind(host);
    if (PYODIDE_DIRS.has(name) || !kind) {
      continue;
    }
    if (FS.analyzePath(host).exists) {
      if (!REPLACED.has(name)) {
        continue;
      }
      removeTree(pyodide, host);
    }
    if (kind === "directory") {
      mount(host, host);
      continue;
    }
    try {
      // As on the host, e.g. /var to private/var on macOS, so paths resolve the same
      FS.symlink(fs.readlinkSync(host), host);
    } catch (error) {
      writeAll(2, Buffer.from(`Cannot link ${host}: ${(error as Error).message}\n`));
    }
  }
}

/** A directory, or a link to one; else undefined. */
function entryKind(file: string): "directory" | "link" | undefined {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      return "directory";
    }
    return stat.isSymbolicLink() && fs.statSync(file).isDirectory() ? "link" : undefined;
  } catch {
    return undefined;
  }
}

/** Removes a directory of Pyodide's in-memory file system, with what it holds. */
function removeTree(pyodide: Pyodide, dir: string): void {
  const { FS } = pyodide;
  for (const name of FS.readdir(dir)) {
    if (name === "." || name === "..") {
      continue;
    }
    const entry = `${dir}/${name}`;
    if (FS.isDir(FS.stat(entry).mode)) {
      removeTree(pyodide, entry);
    } else {
      FS.unlink(entry);
    }
  }
  FS.rmdir(dir);
}

const pause = new Int32Array(new SharedArrayBuffer(4));

/** Writes all of a buffer, waiting while the pipe is full (EAGAIN). */
function writeAll(fd: number, buffer: Uint8Array): number {
  let written = 0;
  while (written < buffer.length) {
    try {
      written += fs.writeSync(fd, buffer, written, buffer.length - written);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") {
        throw error;
      }
      Atomics.wait(pause, 0, 0, 1);
    }
  }
  return written;
}

if (isMainThread) {
  main();
} else {
  // In a worker, process.exit ends the thread, with the code for the main thread
  serve().then(
    (code) => process.exit(code),
    (error: Error) => {
      writeAll(2, Buffer.from(`Cannot run nac-vscode on Pyodide: ${error.stack ?? error.message}\n`));
      process.exit(1);
    },
  );
}
