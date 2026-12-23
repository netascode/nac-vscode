// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// The task "nac-validate: validate <project>": the nac-validate command line
// as CI runs it (`cli.ts`), in a terminal, with problem matchers for the
// errors it names a file of.

import * as vscode from "vscode";
import type { BaseLanguageClient as LanguageClient } from "vscode-languageclient";

import { cliCommand } from "../server/cli";
import { findExecutable } from "../server/launch";
import type { ProjectInfo } from "../server/server";

export const TASK_TYPE = "nac";
const SOURCE = "nac-validate";
// Errors (•) and warnings (!), with a line, and of a whole file (package.json)
const PROBLEM_MATCHERS = [
  "$nac-validate-error",
  "$nac-validate-error-file",
  "$nac-validate-warning",
  "$nac-validate-warning-file",
];

interface NacTaskDefinition extends vscode.TaskDefinition {
  /** The project's name, as the Projects view shows it. */
  project: string;
}

/** A project's server, as the tasks need it. */
export interface TaskServer {
  readonly root: string;
  readonly label: string;
  readonly client: LanguageClient | undefined;
}

export class NacTasks implements vscode.TaskProvider {
  readonly type = TASK_TYPE;

  constructor(
    private readonly servers: () => TaskServer[],
    private readonly activePython: (root: string) => Promise<string | undefined>,
    private readonly log: (message: string) => void,
  ) {}

  async provideTasks(): Promise<vscode.Task[]> {
    const tasks = await Promise.all(this.servers().map((server) => this.task(server)));
    return tasks.filter((task): task is vscode.Task => task !== undefined);
  }

  async resolveTask(task: vscode.Task): Promise<vscode.Task | undefined> {
    const definition = task.definition as NacTaskDefinition;
    const server = this.servers().find((s) => s.label === definition.project);
    return server ? this.task(server, definition) : undefined;
  }

  /** The task of a project. */
  async task(server: TaskServer, definition?: NacTaskDefinition): Promise<vscode.Task | undefined> {
    const info = server.client?.isRunning()
      ? await Promise.resolve(server.client.sendRequest<ProjectInfo>("nac/project")).catch(() => undefined)
      : undefined;
    const config = vscode.workspace.getConfiguration("nac", vscode.Uri.file(server.root));
    const command = cliCommand({
      root: server.root,
      pin: info?.pin?.nacValidate,
      schemaPath: config.get<string>("schemaPath") || undefined,
      rulesPaths: config.get<string[]>("rulesPaths"),
      schema: info?.schema,
      files: info?.files?.map((f) => f.path),
      // Its programs only run in a trusted workspace, as tasks do
      activePython: vscode.workspace.isTrusted ? await this.activePython(server.root) : undefined,
      which: findExecutable,
    });
    if ("error" in command) {
      this.log(`No nac-validate task for ${server.label}: ${command.error}`);
      return undefined;
    }
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(server.root)) ?? vscode.TaskScope.Workspace;
    const task = new vscode.Task(
      definition ?? { type: TASK_TYPE, project: server.label },
      folder,
      `validate ${server.label}`,
      SOURCE,
      new vscode.ProcessExecution(command.command, command.args, { cwd: server.root }),
      PROBLEM_MATCHERS,
    );
    task.detail = `${command.label}: ${[command.command, ...command.args].join(" ")}`;
    task.group = vscode.TaskGroup.Test;
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, clear: true };
    return task;
  }
}
