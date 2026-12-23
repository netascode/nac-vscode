// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The server on WebAssembly (Pyodide), as the extension starts it: needs
// npm run build and npm run bundle-python, else skipped. Where a Python 3.11+
// is found, its results are compared with CPython's.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { comparablePath } from "../src/server/files";
import { candidates, type LaunchCandidate } from "../src/server/launch";
import { type InitializeOptions, PythonServer } from "../src/server/python";
import { mountHost, type Pyodide } from "../src/server/wasm/mount";
import { toWasmPath, WindowsPaths, windowsDrives } from "../src/server/wasm/paths";

const ROOT = path.join(__dirname, "..", "..");
const FIXTURES = path.join(ROOT, "test", "fixtures", "nxos");
const built =
  existsSync(path.join(ROOT, "dist", "pyodide", "pyodide.asm.wasm")) &&
  existsSync(path.join(ROOT, "dist", "pyodide-host.js")) &&
  existsSync(path.join(ROOT, "bundled", "python"));
const skip = built ? false : "needs npm run build and npm run bundle-python";

const [wasm] = built ? candidates({ extensionPath: ROOT, webAssembly: "always" }) : [];
// The bundle on CPython, if there's a Python 3.11+
const cpython = built
  ? candidates({ extensionPath: ROOT, webAssembly: "never" }).find((c) => c.label === "bundled nac-validate")
  : undefined;

// A project in a directory with a space and non-ASCII letters, under the
// temporary directory (on macOS /var/folders, where /var is a link)
let project = "";
const servers: PythonServer[] = [];

function start(candidate: LaunchCandidate, root = project, log: string[] = []): PythonServer {
  const paths = candidate.webAssembly && process.platform === "win32" ? new WindowsPaths(windowsDrives()) : undefined;
  // The log of the host and of Python, e.g. a drive it can't mount, for failures in CI
  const server = new PythonServer(
    candidate.command,
    root,
    candidate.env,
    (m) => {
      log.push(m);
      console.error(`  [${candidate.webAssembly ? "pyodide" : "cpython"}] ${m}`);
    },
    paths,
  );
  servers.push(server);
  return server;
}

function options(root = project): InitializeOptions {
  return {
    rootPath: root,
    schemaPath: path.join(root, "module", "nac", "schema.yaml"),
    rulesPaths: [path.join(root, "module", "nac", "rules")],
    loadRules: true,
    modelPaths: [path.join(root, "example", "data")],
    filterByRootKey: false,
    templatePaths: [],
    dataTemplatePaths: [path.join(root, "example", "data")],
  };
}

/** A data file of 2 MiB, more than the stdin buffer the threads share (1 MiB), with an error on each of 2,000 devices. */
function bigFile(): string {
  const devices = Array.from({ length: 2000 }, (_, i) => `    - name: DEV${i}\n      url: 5\n`).join("");
  return `# ${"x".repeat(2 * 1024 * 1024)}\nnxos:\n  devices:\n${devices}`;
}

const SHADOWING = ["argparse", "json", "logging"];

/**
 * Copies a directory's files into another, recursively. Not with fs.cpSync:
 * on the Windows runner (Node 22), the files it copied into this path with a
 * non-ASCII letter weren't there afterwards.
 */
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copyTree(source, target);
    } else {
      copyFileSync(source, target);
    }
  }
}

/**
 * Results without their timings, and the files of workspace/validate by
 * their comparable paths: on Windows, CPython gives them in lower case
 * (os.path.normcase), Pyodide, POSIX, as they are; the language server
 * compares them without case there.
 */
function untimed<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (key, v) =>
      key === "ms"
        ? undefined
        : key === "files" && v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).map(([file, d]) => [comparablePath(file), d]))
          : v,
    ),
  );
}

before(() => {
  if (!built) {
    return;
  }
  project = mkdtempSync(path.join(os.tmpdir(), "nac wasm é "));
  copyTree(FIXTURES, project);
  assert.ok(
    existsSync(path.join(project, "module", "nac", "schema.yaml")),
    `the fixtures weren't copied to ${project}`,
  );
  // Modules of the standard library the server imports, in the project, the
  // servers' working directory: the workspace's code, which must not run
  for (const name of SHADOWING) {
    writeFileSync(
      path.join(project, `${name}.py`),
      `open(${JSON.stringify(path.join(project, "shadowed"))}, "a").write("${name}\\n")\nraise ImportError("${name} of the workspace")\n`,
    );
  }
});

after(async () => {
  await Promise.all(servers.map((s) => s.dispose()));
  if (project) {
    // On Windows, a process that has just ended may still hold its working
    // directory: a temporary directory left behind doesn't fail the tests
    try {
      rmSync(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (error) {
      console.error(`Cannot remove ${project}: ${(error as Error).message}`);
    }
  }
});

test("Pyodide sees the project as the host does", { skip }, async () => {
  // In this process, mounted as the host mounts it
  const { loadPyodide } = require(path.join(ROOT, "dist", "pyodide", "pyodide.js")) as {
    loadPyodide(options: { indexURL: string }): Promise<Pyodide>;
  };
  const pyodide = await loadPyodide({ indexURL: path.join(ROOT, "dist", "pyodide") + path.sep });
  const log: string[] = [];
  mountHost(pyodide, [project], (m) => log.push(m));
  // Each directory from the root to the project, and a file of it
  const dirs: string[] = [];
  for (let dir = project; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    dirs.unshift(dir);
  }
  const schema = path.join(project, "module", "nac", "schema.yaml");
  const seen = JSON.parse(
    pyodide.runPython(
      `import json, os\njson.dumps([os.path.exists(p) for p in ${JSON.stringify([...dirs, schema].map(toWasmPath))}])`,
    ) as string,
  ) as boolean[];
  const missing = [...dirs, schema].findIndex((_, i) => !seen[i]);
  if (missing >= 0) {
    const host = [...dirs, schema][missing];
    const stat = lstatSync(host);
    assert.fail(
      `Pyodide can't see ${host} (${toWasmPath(host)}): ${
        stat.isSymbolicLink() ? `a link to ${readlinkSync(host)}` : stat.isDirectory() ? "a directory" : "a file"
      }${log.length ? `\n${log.join("\n")}` : ""}`,
    );
  }
});

test("Pyodide answers as CPython does", { skip }, async () => {
  const server = start(wasm);
  const result = await server.initialize(options(), 120_000);
  assert.equal(result.schema.path, path.join(project, "module", "nac", "schema.yaml"));
  assert.ok(result.rulesLoaded);
  assert.ok(result.rules > 0);
  assert.equal(result.modelFiles, 7);
  const file = path.join(project, "example", "data", "big.nac.yaml");
  const big = await server.validate(file, bigFile(), true);
  assert.equal(big.diagnostics.length, 2000);
  const workspace = await server.workspaceValidate(true);
  // Paths of the results are the host's
  assert.ok(
    Object.keys(workspace.files).every((f) => f.startsWith(project)),
    Object.keys(workspace.files).join(),
  );
  if (!cpython) {
    return;
  }
  const reference = start(cpython);
  assert.deepEqual(
    untimed({ ...result, nacVscode: undefined }),
    untimed({ ...(await reference.initialize(options(), 120_000)), nacVscode: undefined }),
  );
  assert.deepEqual(untimed(big), untimed(await reference.validate(file, bigFile(), true)));
  assert.deepEqual(untimed(workspace), untimed(await reference.workspaceValidate(true)));
});

test("requests at once, and errors that don't stop the server", { skip }, async () => {
  const server = start(wasm);
  await server.initialize(options(), 120_000);
  const inventory = path.join(project, "example", "data", "inventory.nac.yaml");
  const answers = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      i % 2 ? server.schemaAt(["nxos", "devices", i, "url"]) : server.workspaceDefaultHints(inventory),
    ),
  );
  assert.equal(answers.length, 20);
  assert.ok(answers.every((a) => a !== undefined));
  await assert.rejects(server.request("no/such/method", {}), /no\/such\/method|not found/i);
  await assert.rejects(server.request("workspace/update", {}), /path/);
  // Still answers
  assert.ok(await server.schemaAt(["nxos", "devices", 0, "name"]));
});

test("the host exits when stdin ends", { skip }, async () => {
  const [node, ...args] = wasm.command;
  const child = spawn(node, args, { env: { ...process.env, ...wasm.env }, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end();
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  assert.equal(code, 0);
});

test("a host that can't start the server exits with an error", { skip }, async () => {
  const [node, host, pyodide] = wasm.command;
  const child = spawn(node, [host, pyodide, path.join(project, "example")], {
    env: { ...process.env, ...wasm.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => {
    stderr += d.toString();
  });
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  assert.equal(code, 1);
  assert.match(stderr, /No module named 'nac_vscode'/);
});

test("disposing the server ends its process", { skip }, async () => {
  const log: string[] = [];
  const server = start(wasm, project, log);
  await server.initialize(options(), 120_000);
  await server.dispose();
  await assert.rejects(server.exited, /exited/);
});

test("the project's files don't shadow the standard library", { skip }, async () => {
  // Every server of these tests runs in the project, with the modules there
  for (const candidate of [wasm, ...(cpython ? [cpython] : [])]) {
    const server = start(candidate);
    assert.ok((await server.initialize(options(), 120_000)).rulesLoaded, candidate.label);
  }
  const shadowed = path.join(project, "shadowed");
  assert.ok(!existsSync(shadowed), existsSync(shadowed) ? readFileSync(shadowed, "utf-8") : "");
});

test("a project on a share (Windows)", {
  skip: skip || (process.platform !== "win32" && "Windows only"),
}, async (t) => {
  // The administrative share of the project's drive, e.g. \\localhost\D$\a\_temp\...
  const share = `\\\\localhost\\${project[0]}$${project.slice(2)}`;
  if (!existsSync(share)) {
    t.skip(`no administrative share: ${share}`);
    return;
  }
  const server = start(wasm, share);
  const result = await server.initialize(options(share), 120_000);
  assert.equal(result.schema.path, path.join(share, "module", "nac", "schema.yaml"));
  assert.equal(result.modelFiles, 7);
  const workspace = await server.workspaceValidate(true);
  assert.ok(
    Object.keys(workspace.files).every((f) => f.startsWith(share)),
    Object.keys(workspace.files).join(),
  );
});
