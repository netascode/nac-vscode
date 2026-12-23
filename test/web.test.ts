// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The parts of the extension in the browser that run without one: the files
// in memory, the paths of the workspace's URIs, and the schemas of registry
// modules from GitHub.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { dataPaths } from "../src/server/files";
import { fileSystem, nodeFileSystem, setFileSystem } from "../src/server/fs";
import { nacModuleCalls } from "../src/server/projects";
import {
  type DownloadedModule,
  downloadModule,
  type Fetch,
  githubRepository,
  githubSource,
} from "../src/server/registry";
import { isVirtualUri, uriToVirtualPath, virtualParts, virtualPath, virtualPathToUri } from "../src/server/uris";
import { findPin } from "../src/server/versions";
import { MemoryFileSystem } from "../src/server/web/memory";
import { type PyodideFS, remove, setUpPython, write } from "../src/server/web/pyodide-fs";

/**
 * In the browser, node:path is path-browserify, POSIX paths, as are those in
 * memory; on Windows, Node's path makes the shared code's paths Windows paths.
 */
const WINDOWS = process.platform === "win32" ? "the browser's paths are POSIX, Node's on Windows aren't" : false;

test("files in memory: read, list, write, rename, remove", () => {
  const files = new MemoryFileSystem();
  files.replace("/ws/p", [
    ["/ws/p/main.tf", "x"],
    ["/ws/p/data/a.nac.yaml", "a"],
    ["/ws/p/data/b.nac.yaml", "b"],
  ]);
  assert.equal(files.readFile("/ws/p/main.tf"), "x");
  assert.deepEqual(files.readdir("/ws/p"), ["data", "main.tf"]);
  assert.deepEqual(files.readdir("/"), ["ws"]);
  assert.ok(files.stat("/ws/p/data").isDirectory());
  assert.ok(files.stat("/ws/p/data/a.nac.yaml/").isFile());
  assert.ok(files.exists("/ws/p/data/../main.tf"));
  assert.throws(() => files.readFile("/ws/p/none"), { code: "ENOENT" });
  assert.throws(() => files.readdir("/ws/none"), { code: "ENOENT" });

  files.writeFile("/ws/p/more/c.yaml", "c");
  assert.deepEqual(files.readdir("/ws/p"), ["data", "main.tf", "more"]);
  files.rename("/ws/p/data", "/ws/p/moved");
  assert.deepEqual(files.readdir("/ws/p/moved"), ["a.nac.yaml", "b.nac.yaml"]);
  assert.ok(!files.exists("/ws/p/data"));
  files.rename("/ws/p/main.tf", "/ws/p/other.tf");
  assert.equal(files.readFile("/ws/p/other.tf"), "x");
  files.rm("/ws/p/moved");
  assert.deepEqual(
    files.below("/ws").map(([f]) => f),
    ["/ws/p/more/c.yaml", "/ws/p/other.tf"],
  );
  // Replacing a directory forgets what was there
  files.replace("/ws/p", [["/ws/p/new.tf", "n"]]);
  assert.deepEqual(files.readdir("/ws/p"), ["new.tf"]);
});

test("the shared code reads the project from memory", { skip: WINDOWS }, () => {
  const files = new MemoryFileSystem();
  files.replace("/vscode-vfs/github/o/r", [
    [
      "/vscode-vfs/github/o/r/main.tf",
      'module "nxos" {\n  source = "netascode/nac-nxos/nxos"\n  yaml_directories = ["data/", "gone/"]\n}\n',
    ],
    ["/vscode-vfs/github/o/r/data/a.nac.yaml", "nxos: {}\n"],
  ]);
  setFileSystem(files);
  try {
    assert.equal(fileSystem(), files);
    assert.deepEqual(
      nacModuleCalls("/vscode-vfs/github/o/r").map((c) => c.name),
      ["nxos"],
    );
    assert.deepEqual(dataPaths("/vscode-vfs/github/o/r"), { paths: ["data"], missing: ["gone"] });
    assert.equal(findPin("/vscode-vfs/github/o/r"), undefined);
  } finally {
    setFileSystem(nodeFileSystem);
  }
});

test("paths of the workspace's URIs in the browser", () => {
  assert.equal(
    uriToVirtualPath("vscode-vfs://github/netascode/repo/data/a%20b.nac.yaml"),
    "/vscode-vfs/github/netascode/repo/data/a b.nac.yaml",
  );
  assert.equal(
    virtualPathToUri("/vscode-vfs/github/netascode/repo/data/a b.nac.yaml"),
    "vscode-vfs://github/netascode/repo/data/a%20b.nac.yaml",
  );
  // No authority
  assert.equal(uriToVirtualPath("memfs:///project/main.tf"), "/memfs/-/project/main.tf");
  assert.equal(virtualPathToUri("/memfs/-/project/main.tf"), "memfs:///project/main.tf");
  for (const uri of ["vscode-test-web://mount/example/data/x.yaml", "gitlab-web-ide://~/group/project/a.yaml"]) {
    assert.equal(virtualPathToUri(uriToVirtualPath(uri)), uri);
  }
  assert.deepEqual(virtualParts(virtualPath("vscode-test-web", "mount", "/example")), {
    scheme: "vscode-test-web",
    authority: "mount",
    path: "/example",
  });
  assert.equal(virtualParts("/nac-cache"), undefined);
  assert.ok(isVirtualUri("vscode-vfs://github/o/r/a.yaml"));
  assert.ok(!isVirtualUri("untitled:Untitled-1"));
  assert.throws(() => uriToVirtualPath("untitled:Untitled-1"));
});

/** Answers by URL, and records the URLs asked for. */
function fakeFetch(answers: Record<string, string | number>): Fetch & { asked: string[] } {
  const asked: string[] = [];
  const fetch = async (url: string) => {
    asked.push(url);
    const answer = answers[url] ?? 404;
    return {
      ok: typeof answer === "string",
      status: typeof answer === "string" ? 200 : answer,
      headers: { get: () => null },
      text: async () => (typeof answer === "string" ? answer : ""),
    };
  };
  return Object.assign(fetch, { asked });
}

const RAW = "https://raw.githubusercontent.com/netascode/terraform-nxos-nac-nxos";
const TAGS = "https://api.github.com/repos/netascode/terraform-nxos-nac-nxos/tags?per_page=100";

test("the GitHub repository of a registry module", () => {
  assert.equal(githubRepository("netascode/nac-nxos/nxos"), "netascode/terraform-nxos-nac-nxos");
});

test("schema from GitHub: an exact version needs no listing", { skip: WINDOWS }, async () => {
  setFileSystem(new MemoryFileSystem());
  try {
    const fetch = fakeFetch({ [`${RAW}/v0.4.1/nac/schema.yaml`]: "nxos: include('nxos')\n" });
    const downloaded = (await downloadModule(
      {
        name: "nxos",
        source: "netascode/nac-nxos/nxos",
        version: "0.4.1",
        yamlDirectories: [],
        yamlFiles: [],
        templateDirectories: [],
        templateFiles: [],
        nacInputs: false,
      },
      { cacheDir: "/cache", fetch, source: githubSource },
    )) as DownloadedModule;
    assert.deepEqual(downloaded, {
      dir: "/cache/netascode-nac-nxos-nxos/0.4.1",
      module: "netascode/nac-nxos/nxos",
      version: "0.4.1",
      from: "GitHub",
    });
    assert.equal(
      fileSystem().readFile("/cache/netascode-nac-nxos-nxos/0.4.1/nac/schema.yaml"),
      "nxos: include('nxos')\n",
    );
    assert.ok(!fetch.asked.some((url) => url.includes("api.github.com") || url.includes("registry.terraform.io")));
  } finally {
    setFileSystem(nodeFileSystem);
  }
});

test("schema from GitHub: a range lists the tags", { skip: WINDOWS }, async () => {
  setFileSystem(new MemoryFileSystem());
  try {
    const fetch = fakeFetch({
      [TAGS]: JSON.stringify([{ name: "v0.5.0" }, { name: "v0.4.2" }, { name: "v0.4.1" }, { name: "latest" }]),
      [`${RAW}/v0.4.2/nac/schema.yaml`]: "schema",
    });
    const downloaded = (await downloadModule(
      {
        name: "nxos",
        source: "netascode/nac-nxos/nxos",
        version: "~> 0.4.0",
        yamlDirectories: [],
        yamlFiles: [],
        templateDirectories: [],
        templateFiles: [],
        nacInputs: false,
      },
      { cacheDir: "/cache", fetch, source: githubSource },
    )) as DownloadedModule;
    assert.equal(downloaded.version, "0.4.2");
  } finally {
    setFileSystem(nodeFileSystem);
  }
});

test("schema from GitHub: a version without one, and no listing (rate limit), takes the main branch's", {
  skip: WINDOWS,
}, async () => {
  setFileSystem(new MemoryFileSystem());
  try {
    const fetch = fakeFetch({
      [TAGS]: 403,
      [`${RAW}/v0.3.0/versions.tf`]: "terraform {}",
      [`${RAW}/main/nac/schema.yaml`]: "schema",
    });
    const logged: string[] = [];
    const downloaded = (await downloadModule(
      {
        name: "nxos",
        source: "netascode/nac-nxos/nxos",
        version: "0.3.0",
        yamlDirectories: [],
        yamlFiles: [],
        templateDirectories: [],
        templateFiles: [],
        nacInputs: false,
      },
      { cacheDir: "/cache", fetch, source: githubSource, log: (m) => logged.push(m) },
    )) as DownloadedModule;
    assert.deepEqual([downloaded.version, downloaded.requested, downloaded.from], ["main", "0.3.0", "GitHub"]);
    assert.ok(logged.some((m) => m.includes("rate limit")));
  } finally {
    setFileSystem(nodeFileSystem);
  }
});

const PYODIDE = path.join(__dirname, "..", "..", "dist", "pyodide");

test("files in Pyodide's file system: written with their directories, removed with what a directory holds", {
  skip: existsSync(path.join(PYODIDE, "pyodide.asm.wasm")) ? false : "needs npm run build",
}, async () => {
  const { loadPyodide } = require(path.join(PYODIDE, "pyodide.js")) as {
    loadPyodide(options: { indexURL: string }): Promise<{ FS: PyodideFS }>;
  };
  const { FS } = await loadPyodide({ indexURL: PYODIDE + path.sep });
  write(FS, "/ws/p/data/a.nac.yaml", "a");
  write(FS, "/ws/p/data/sub/b.nac.yaml", "b");
  write(FS, "/ws/p/main.tf", "x");
  remove(FS, "/ws/p/data");
  assert.ok(!FS.analyzePath("/ws/p/data").exists);
  assert.ok(FS.analyzePath("/ws/p/main.tf").exists);
  remove(FS, "/ws/p/main.tf");
  assert.ok(!FS.analyzePath("/ws/p/main.tf").exists);
  // Already gone
  remove(FS, "/ws/p/none");
});

const PYTHON = path.join(__dirname, "..", "..", "dist", "web", "python.json");
const FIXTURES = path.join(__dirname, "..", "..", "test", "fixtures", "nxos");
/** Names of modules a project's file may have: the standard library's, and the bundled packages'. */
const SHADOWING = ["argparse", "json", "logging", "typing", "yaml", "yamale", "nac_validate", "nac_vscode"];

test("in the browser, the project's files don't shadow Python's modules", {
  skip:
    existsSync(path.join(PYODIDE, "pyodide.asm.wasm")) && existsSync(PYTHON)
      ? false
      : "needs npm run bundle-python and npm run build",
}, async () => {
  const { loadPyodide } = require(path.join(PYODIDE, "pyodide.js")) as {
    loadPyodide(options: { indexURL: string }): Promise<{ FS: PyodideFS; runPython(code: string): unknown }>;
  };
  const py = await loadPyodide({ indexURL: PYODIDE + path.sep });
  // As the worker does (pyodide-worker.ts)
  const { files } = JSON.parse(readFileSync(PYTHON, "utf-8")) as { files: Record<string, string> };
  for (const [file, text] of Object.entries(files)) {
    write(py.FS, `/nac/python/${file}`, text);
  }
  const project = "/vscode-vfs/github/owner/repo";
  for (const name of SHADOWING) {
    write(py.FS, `${project}/${name}.py`, `open("/shadowed", "a").write("${name}\\n")\n`);
  }
  const schema = `${project}/module/nac/schema.yaml`;
  write(py.FS, schema, readFileSync(path.join(FIXTURES, "module", "nac", "schema.yaml"), "utf-8"));
  const inventory = path.join(FIXTURES, "example", "data", "inventory.nac.yaml");
  write(py.FS, `${project}/data/inventory.nac.yaml`, readFileSync(inventory, "utf-8"));
  setUpPython(py, "/nac/python", project);
  assert.equal(py.runPython("import os\nos.getcwd()"), project);

  // nac-vscode serve, loading the schema and validating the project
  const handle = py.runPython("from nac_vscode import web\nweb.start()\nweb.handle_json") as (text: string) => string;
  const request = (id: number, method: string, params: object) =>
    JSON.parse(handle(JSON.stringify({ jsonrpc: "2.0", id, method, params })));
  const initialized = request(1, "initialize", {
    rootPath: project,
    schemaPath: schema,
    modelPaths: [`${project}/data`],
    loadRules: false,
  });
  assert.equal(initialized.error, undefined, JSON.stringify(initialized.error));
  assert.equal(initialized.result.modelFiles, 1);
  const validated = request(2, "workspace/validate", {});
  assert.equal(validated.error, undefined, JSON.stringify(validated.error));
  const shadowed = py.runPython("import os\nopen('/shadowed').read() if os.path.exists('/shadowed') else ''") as string;
  assert.equal(shadowed, "", `the project's files imported: ${shadowed}`);
});
