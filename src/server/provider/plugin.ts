// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// A Terraform provider, started and called like Terraform calls providers:
// the go-plugin handshake, then the tfplugin6 protocol over gRPC.
//
// The provider prints `<core>|<protocol>|<network>|<address>|grpc|` on stdout
// once it listens. Without a client certificate (PLUGIN_CLIENT_CERT) it serves
// plain gRPC, which is fine on a local socket. It logs at debug level on
// stderr: unread, the pipe fills and the provider blocks, so stderr is read
// and only its tail kept.

import { type ChildProcess, spawn } from "node:child_process";
import * as path from "node:path";
import * as grpc from "@grpc/grpc-js";
import * as loader from "@grpc/proto-loader";

import { extensionRoot } from "../root";
import { type CtyType, type DynamicValue, decodeResult } from "./cty";

/** Terraform's go-plugin handshake, the same for OpenTofu. */
const MAGIC_COOKIE = { TF_PLUGIN_MAGIC_COOKIE: "d602bf8f470bc67ca7faa0386276bbdd4330efaf76d1a219cb4d6991ca9872b2" };

export interface FunctionSignature {
  parameters: { name: string; type: CtyType }[];
  returnType: CtyType;
  summary: string;
}

/** An error of the function, as the provider reports it. */
export class FunctionError extends Error {}

/** The provider could not be started, or stopped. */
export class ProviderError extends Error {}

interface Client extends grpc.Client {
  GetFunctions(
    request: object,
    callback: (error: grpc.ServiceError | null, response: GetFunctionsResponse) => void,
  ): void;
  CallFunction(
    request: object,
    options: grpc.CallOptions,
    callback: (error: grpc.ServiceError | null, response: CallFunctionResponse) => void,
  ): void;
  StopProvider(request: object, callback: (error: grpc.ServiceError | null) => void): void;
}

interface GetFunctionsResponse {
  functions: Record<
    string,
    { parameters: { name: string; type: Buffer }[]; return: { type: Buffer }; summary: string }
  >;
}

interface CallFunctionResponse {
  result?: { msgpack?: Buffer; json?: Buffer };
  error?: { text: string } | null;
}

let definition: grpc.GrpcObject | undefined;

function protocol(): grpc.GrpcObject {
  definition ??= grpc.loadPackageDefinition(
    loader.loadSync(path.join(extensionRoot(), "proto", "tfplugin6.proto"), {
      keepCase: true,
      longs: Number,
      defaults: true,
    }),
  );
  return definition;
}

export class Provider {
  private readonly process: ChildProcess;
  private client: Client | undefined;
  private functions: Record<string, FunctionSignature> = {};
  private stderr = "";
  private exited = false;

  private constructor(binary: string) {
    this.process = spawn(binary, [], {
      env: { ...process.env, ...MAGIC_COOKIE, PLUGIN_PROTOCOL_VERSIONS: "6" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.process.stderr?.on("data", (data: Buffer) => {
      this.stderr = (this.stderr + data.toString()).slice(-4000);
    });
    this.process.on("exit", () => {
      this.exited = true;
      this.client?.close();
    });
  }

  /** Start a provider binary and connect to it. */
  static async start(binary: string, timeoutMs = 15_000): Promise<Provider> {
    const provider = new Provider(binary);
    try {
      const address = await provider.handshake(timeoutMs);
      const { tfplugin6 } = protocol() as unknown as { tfplugin6: { Provider: grpc.ServiceClientConstructor } };
      provider.client = new tfplugin6.Provider(address, grpc.credentials.createInsecure()) as unknown as Client;
      await provider.loadFunctions();
      return provider;
    } catch (error) {
      provider.kill();
      throw error instanceof ProviderError ? error : new ProviderError(`${binary}: ${(error as Error).message}`);
    }
  }

  get running(): boolean {
    return !this.exited;
  }

  /** The functions of the provider (not those of the templates it renders). */
  signature(name: string): FunctionSignature | undefined {
    return this.functions[name];
  }

  /** Call a function of the provider, returning its decoded result; a call that hangs fails after `timeoutMs`. */
  async call(name: string, args: DynamicValue[], timeoutMs = 60_000): Promise<unknown> {
    const signature = this.functions[name];
    if (!signature) {
      throw new ProviderError(`the provider has no function ${name}`);
    }
    const response = await new Promise<CallFunctionResponse>((resolve, reject) =>
      this.requireClient().CallFunction(
        { name, arguments: args },
        { deadline: Date.now() + timeoutMs },
        (error, result) => (error ? reject(new ProviderError(error.message)) : resolve(result)),
      ),
    );
    if (response.error?.text) {
      throw new FunctionError(response.error.text);
    }
    if (response.result?.msgpack?.length) {
      return decodeResult(signature.returnType, response.result.msgpack);
    }
    return response.result?.json?.length ? JSON.parse(response.result.json.toString()) : null;
  }

  /** Stop the provider, and wait (up to 2 s) until it exited. */
  async stop(): Promise<void> {
    if (this.client && !this.exited) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        this.client!.StopProvider({}, () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (!this.exited) {
      const exited = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000);
        this.process.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      this.kill();
      await exited;
    }
  }

  private kill(): void {
    this.client?.close();
    if (!this.exited) {
      this.process.kill();
    }
  }

  private requireClient(): Client {
    if (!this.client || this.exited) {
      throw new ProviderError("the provider is not running");
    }
    return this.client;
  }

  private handshake(timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      let stdout = "";
      let done = false;
      const timer = setTimeout(() => reject(new ProviderError(`no handshake within ${timeoutMs / 1000} s`)), timeoutMs);
      const fail = (message: string) => {
        clearTimeout(timer);
        reject(new ProviderError(message));
      };
      this.process.on("error", (error) => fail(`cannot start: ${error.message}`));
      this.process.on("exit", (code) => fail(`exited with code ${code}: ${this.stderr.trim().slice(-500)}`));
      // Read on after the handshake, but not kept
      this.process.stdout?.on("data", (data: Buffer) => {
        if (done) {
          return;
        }
        stdout += data.toString();
        const end = stdout.indexOf("\n");
        if (end < 0) {
          return;
        }
        clearTimeout(timer);
        done = true;
        const [core, version, network, address, kind] = stdout.slice(0, end).trim().split("|");
        if (core !== "1" || version !== "6" || kind !== "grpc") {
          reject(new ProviderError(`unsupported plugin handshake: ${stdout.slice(0, end)}`));
        } else if (network === "unix") {
          resolve(`unix://${address}`);
        } else if (network === "tcp") {
          resolve(address);
        } else {
          reject(new ProviderError(`unsupported network ${network}`));
        }
      });
    });
  }

  private async loadFunctions(): Promise<void> {
    const response = await new Promise<GetFunctionsResponse>((resolve, reject) =>
      this.requireClient().GetFunctions({}, (error, result) => (error ? reject(error) : resolve(result))),
    );
    const type = (bytes: Buffer): CtyType => JSON.parse(bytes.toString("utf-8")) as CtyType;
    this.functions = Object.fromEntries(
      Object.entries(response.functions).map(([name, f]) => [
        name,
        {
          parameters: f.parameters.map((p) => ({ name: p.name, type: type(p.type) })),
          returnType: type(f.return.type),
          summary: f.summary,
        },
      ]),
    );
  }
}
