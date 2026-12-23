// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The Python process (`nac-vscode serve`) that holds the schema and validates.

import { spawn } from "node:child_process";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node";

import { spawnable } from "./launch";
import { LaunchError, PythonConnection, type PythonTransport } from "./python-api";
import type { WindowsPaths } from "./wasm/paths";

export * from "./python-api";

/** `nac-vscode serve` as a process, with the JSON-RPC messages on its stdin and stdout. */
export class PythonServer extends PythonConnection {
  /** `paths` maps the paths of requests and results, for a server on WebAssembly on Windows. */
  constructor(
    command: string[],
    cwd: string | undefined,
    env: Record<string, string> | undefined,
    log: (message: string) => void,
    paths?: WindowsPaths,
  ) {
    super(processTransport(command, cwd, env, log), paths);
  }
}

/** Starts the process. */
export function processTransport(
  command: string[],
  cwd: string | undefined,
  env: Record<string, string> | undefined,
  log: (message: string) => void,
): PythonTransport {
  const { file, args, shell } = spawnable(command);
  const child = spawn(file, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    shell,
  });
  let closing = false;
  child.stderr?.on("data", (data: Buffer) => log(data.toString().trimEnd()));
  const stopped = new Promise<never>((_resolve, reject) => {
    child.on("error", (error) => reject(new LaunchError(`cannot start ${command[0]}: ${error.message}`)));
    child.on("exit", (code, signal) => {
      if (!closing) {
        log(`nac-vscode serve exited (${signal ?? `code ${code}`})`);
      }
      reject(new LaunchError(`${command.join(" ")} exited (${signal ?? `code ${code}`})`));
    });
  });
  stopped.catch(() => undefined);
  return {
    connection: createMessageConnection(new StreamMessageReader(child.stdout!), new StreamMessageWriter(child.stdin!)),
    stopped,
    closing: () => {
      closing = true;
    },
    kill: () => child.kill(),
  };
}
