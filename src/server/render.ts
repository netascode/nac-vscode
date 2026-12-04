// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Errors of a template, found by rendering it with the utils provider's
// render_device_configs, the function the NAC modules call during plan.

import { type Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { stringify } from "yaml";

import { dynamic, json, typeOf } from "./provider/cty";
import { FunctionError, type Provider } from "./provider/plugin";

/** The arguments of render_device_configs for a template, from Python (render/inputs). */
export interface RenderInputs {
  yamlStrings: string[];
  defaultsYaml: string;
  /** Template texts by their path relative to the root, open editors included. */
  fileTemplates: Record<string, string>;
  /** The names of the template in `<arch>.templates`. */
  templates: string[];
  /** The file of each file template by its name, as in `fileTemplates`. */
  templateFiles?: Record<string, string>;
  /** The devices the template applies to. */
  devices: string[];
}

/** What a template that fails for a device is replaced with to render its other templates. */
const EMPTY_TEMPLATE = "{}\n";

export interface RenderError {
  /** 0-based, like LSP positions. */
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  message: string;
  devices: string[];
}

/** Why a device isn't rendered, if not for an error of the template: of the data, or of another template. */
export interface RenderFailure {
  message: string;
  devices: string[];
}

// "Error rendering device configs: device LEAF1: ", the same for each device
const DEVICE_PREFIX = /^Error rendering device configs: device .+?: /;

// "... rendering file template "underlay_ospf": evaluating template: template:20,7-11: Call to unknown function; ..."
const TEMPLATE_ERROR =
  /rendering file template "([^"]+)": (?:parsing|evaluating) template: template:(\d+),(\d+)(?:-(\d+)(?:,(\d+))?)?: ([\s\S]*)$/;

// "... decoding file template "underlay_ospf": YAML parse error: [2:3] unexpected key name\n   1 | ...\n>  2 | :: bad\n..."
const DECODE_ERROR = /decoding file template "([^"]+)": ([\s\S]*)$/;

/**
 * The position and message of an error of a template, if the provider names
 * one. Errors in the YAML a template rendered to have positions in that
 * YAML, not in the template: they are placed at the template's line with
 * the text of the line the provider marks (from `templateText`), else at its
 * first line.
 */
export function parseError(
  text: string,
  templateText?: string,
): { template: string; error: Omit<RenderError, "devices"> } | undefined {
  const decoding = DECODE_ERROR.exec(text.trim());
  if (decoding) {
    const [, template, rest] = decoding;
    const [first, ...snippet] = rest.split("\n");
    // "YAML parse error: [2:3] unexpected key name"
    const position = /\[(\d+):(\d+)\]\s*/.exec(first);
    const marked = snippet.map((l) => /^>\s*\d+\s*\|\s?(.*)$/.exec(l)?.[1]).find((l) => l !== undefined);
    const lines = templateText?.split("\n") ?? [];
    const line = marked?.trim() ? renderedLine(lines, marked) : -1;
    const column = line >= 0 && position ? Math.max(Number(position[2]) - 1, 0) : 0;
    return {
      template,
      error: {
        line: Math.max(line, 0),
        column,
        endLine: Math.max(line, 0),
        endColumn: line >= 0 ? Math.max(lines[line].length, column + 1) : 1,
        message: `${first.replace(position?.[0] ?? "", "").trim()} (in the YAML the template renders to)`,
      },
    };
  }
  const match = TEMPLATE_ERROR.exec(text.trim());
  if (!match) {
    return undefined;
  }
  const [, template, line, column, first, second, message] = match;
  // HCL ranges are 1-based: "20,7-11" on one line, "20,7-21,3" over two
  const startLine = Number(line) - 1;
  const startColumn = Number(column) - 1;
  const endLine = second !== undefined ? Number(first) - 1 : startLine;
  const endColumn =
    second !== undefined ? Number(second) - 1 : first !== undefined ? Number(first) - 1 : startColumn + 1;
  return {
    template,
    error: { line: startLine, column: startColumn, endLine, endColumn, message: message.trim() },
  };
}

/**
 * The template line a rendered line comes from: the same text, else the
 * first line that matches with each interpolation standing for any text.
 */
function renderedLine(lines: string[], rendered: string): number {
  const exact = lines.findIndex((l) => l.trimEnd() === rendered.trimEnd());
  if (exact >= 0) {
    return exact;
  }
  return lines.findIndex((l) => {
    if (!l.includes("${") || /^\s*%\{/.test(l)) {
      return false;
    }
    const pattern = l
      .trimEnd()
      .split(/\$\{[^}]*\}/)
      .map((part) => part.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&"))
      .join(".*?");
    return new RegExp(`^${pattern}$`).test(rendered.trimEnd());
  });
}

/**
 * Render each device a template applies to, and collect the errors of the
 * template. A call reports the first error only, so each device is rendered
 * on its own; the same error of several devices is reported once.
 */
export async function renderErrors(
  provider: Provider,
  inputs: RenderInputs,
  maxDevices = 20,
  templateText?: string,
): Promise<RenderError[]> {
  return (await renderForTemplate(provider, inputs, maxDevices, templateText)).errors;
}

/** The configuration of a device as rendered, to check against the schema. */
export interface RenderedConfiguration {
  device: string;
  configuration: unknown;
}

/**
 * Render each device a template applies to: the errors of the template, the
 * rendered configurations of the devices without errors, and why the others
 * aren't rendered if not for an error of the template (`failures`), e.g. an
 * error of the data, or a template file the provider isn't given.
 */
export async function renderForTemplate(
  provider: Provider,
  inputs: RenderInputs,
  maxDevices = 20,
  templateText?: string,
): Promise<{ errors: RenderError[]; rendered: RenderedConfiguration[]; failures: RenderFailure[] }> {
  const errors = new Map<string, RenderError>();
  const rendered: RenderedConfiguration[] = [];
  const failures = new Map<string, RenderFailure>();
  for (const device of inputs.devices.slice(0, maxDevices)) {
    // A call stops at the first error. An error of another template the
    // device uses is shown in that template; for this one, the device is
    // rendered again with that template left empty, so this template's errors
    // and values are still found
    let templates = inputs.fileTemplates;
    for (let attempt = 0; attempt <= Object.keys(inputs.fileTemplates).length; attempt++) {
      try {
        const result = await provider.call("render_device_configs", [
          json(inputs.yamlStrings),
          dynamic(["object", {}], {}),
          json(inputs.defaultsYaml),
          dynamic(["map", "string"], templates),
          json([device]),
          json([]),
        ]);
        const entry = deviceEntry(result, device);
        if (entry?.configuration !== undefined) {
          rendered.push({ device, configuration: entry.configuration });
        }
        break;
      } catch (error) {
        if (!(error instanceof FunctionError)) {
          throw error;
        }
        const parsed = parseError(error.message, templateText);
        if (parsed && inputs.templates.includes(parsed.template)) {
          const key = `${parsed.error.line}:${parsed.error.column}:${parsed.error.message}`;
          const known = errors.get(key);
          if (known) {
            known.devices.push(device);
          } else {
            errors.set(key, { ...parsed.error, devices: [device] });
          }
          break;
        }
        // An error of the data, or of a template whose file isn't known
        const other = parsed && inputs.templateFiles?.[parsed.template];
        if (!other || templates[other] === undefined || templates[other] === EMPTY_TEMPLATE) {
          const message = error.message.trim().replace(DEVICE_PREFIX, "");
          const known = failures.get(message);
          if (known) {
            known.devices.push(device);
          } else {
            failures.set(message, { message, devices: [device] });
          }
          break;
        }
        templates = { ...templates, [other]: EMPTY_TEMPLATE };
      }
    }
  }
  return { errors: [...errors.values()], rendered, failures: [...failures.values()] };
}

/** The entry of a device in `<arch>.devices` of the resolved model, with its architecture. */
function deviceEntry(result: unknown, device: string): ({ configuration?: unknown } & { arch: string }) | undefined {
  const resolved = (
    result as { resolved?: Record<string, { devices?: { name?: unknown; configuration?: unknown }[] }> }
  ).resolved;
  for (const [arch, section] of Object.entries(resolved ?? {})) {
    const entry = section?.devices?.find((d) => d.name === device);
    if (entry) {
      return { ...entry, arch };
    }
  }
  return undefined;
}

function deviceList(devices: string[], total: number): string {
  return devices.length === total && total > 1
    ? `all ${total} devices`
    : devices.length > 3
      ? `${devices.slice(0, 3).join(", ")} and ${devices.length - 3} more`
      : devices.join(", ");
}

export function renderDiagnostic(error: RenderError, total: number): Diagnostic {
  const devices = deviceList(error.devices, total);
  return {
    range: {
      start: { line: error.line, character: error.column },
      end: {
        line: error.endLine,
        character: Math.max(error.endColumn, error.line === error.endLine ? error.column + 1 : 0),
      },
    },
    severity: DiagnosticSeverity.Error,
    code: "render",
    source: "terraform-provider-utils",
    message: `${error.message} (rendering for ${devices})`,
  };
}

/**
 * A warning at the first line of a template (of `firstLineLength`) that it
 * isn't rendered for some devices, not for an error of its own: so what its
 * interpolations render to isn't checked for them.
 */
export function failureDiagnostic(failure: RenderFailure, total: number, firstLineLength: number): Diagnostic {
  return {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: Math.max(firstLineLength, 1) } },
    severity: DiagnosticSeverity.Warning,
    code: "render",
    source: "terraform-provider-utils",
    message: `Not rendered for ${deviceList(failure.devices, total)}, so what its interpolations render to is not checked: ${failure.message}`,
  };
}

/** The rendered configuration of a device, as YAML of the data model, or why there is none. */
export interface RenderedDevice {
  yaml?: string;
  error?: string;
}

/**
 * Render one device, for a preview: its entry of `<arch>.devices` of the
 * resolved model, as a YAML document of the data model.
 */
export async function renderDevice(provider: Provider, inputs: RenderInputs, device: string): Promise<RenderedDevice> {
  let result: unknown;
  try {
    result = await provider.call("render_device_configs", [
      json(inputs.yamlStrings),
      dynamic(["object", {}], {}),
      json(inputs.defaultsYaml),
      dynamic(["map", "string"], inputs.fileTemplates),
      json([device]),
      json([]),
    ]);
  } catch (error) {
    if (error instanceof FunctionError) {
      return { error: error.message };
    }
    throw error;
  }
  const found = deviceEntry(result, device);
  if (!found) {
    return { error: `The rendered model has no device ${device}` };
  }
  const { arch, ...entry } = found;
  return { yaml: await encodeYaml(provider, { [arch]: { devices: [entry] } }) };
}

/**
 * A value as YAML, written by the provider's yaml_encode like the modules
 * write it: results come back with the keys of objects sorted, and
 * yaml_encode orders them as the data model does (devices start with
 * `name`, list items with their key, from provider 2.5.0). Without the
 * function, or if it fails, the keys stay in the order they came.
 */
export async function encodeYaml(provider: Provider, value: unknown): Promise<string> {
  if (provider.signature("yaml_encode")) {
    try {
      const yaml = await provider.call("yaml_encode", [dynamic(typeOf(value), value)]);
      if (typeof yaml === "string") {
        return yaml;
      }
    } catch (error) {
      if (!(error instanceof FunctionError)) {
        throw error;
      }
    }
  }
  return stringify(value, { lineWidth: 0 });
}
