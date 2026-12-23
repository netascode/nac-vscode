// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

// Values of the Terraform plugin protocol, which are cty values: arguments are
// sent as JSON, results come back as msgpack, and both carry their type.

import { decode, ExtData } from "@msgpack/msgpack";

/** A cty type in its JSON form: "string", "dynamic", ["list", "string"], ["object", {...}], ... */
export type CtyType = string | [string, unknown];

/** A JSON-encoded argument (a `DynamicValue` of tfplugin6). */
export interface DynamicValue {
  json?: Buffer;
  msgpack?: Buffer;
}

/** An argument of a parameter of a known type, e.g. `list(string)`. */
export function json(value: unknown): DynamicValue {
  return { json: Buffer.from(JSON.stringify(value)) };
}

/** An argument of a dynamic parameter: the value with its type. */
export function dynamic(type: CtyType, value: unknown): DynamicValue {
  return json({ type, value });
}

/**
 * The cty type of a plain value, to pass it back to a dynamic parameter:
 * objects as objects, arrays as tuples, so their elements keep their own
 * types. A null has no type of its own; it is sent as a null string.
 */
export function typeOf(value: unknown): CtyType {
  if (value === null || value === undefined) {
    return "string";
  }
  if (Array.isArray(value)) {
    return ["tuple", value.map(typeOf)];
  }
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "bool";
    case "object":
      return [
        "object",
        Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, typeOf(v)])),
      ];
    default:
      throw new TypeError(`no cty type for a ${typeof value}`);
  }
}

/** A value with no known type in the protocol: an unknown value (msgpack extension 0). */
export class UnknownValueError extends Error {}

/**
 * Decode a msgpack result of a type. A dynamic value is encoded as
 * `[type JSON, value]`, and dynamic values nest, e.g. an object whose
 * attributes are dynamic.
 */
export function decodeResult(type: CtyType, bytes: Uint8Array): unknown {
  return fromCty(type, decode(bytes));
}

export function fromCty(type: CtyType, value: unknown): unknown {
  if (value instanceof ExtData) {
    throw new UnknownValueError("the result is unknown");
  }
  if (value === null || value === undefined) {
    return null;
  }
  if (type === "dynamic") {
    const [encoded, inner] = value as [Uint8Array | string, unknown];
    const text = typeof encoded === "string" ? encoded : Buffer.from(encoded).toString("utf-8");
    return fromCty(JSON.parse(text) as CtyType, inner);
  }
  if (Array.isArray(type)) {
    const [kind, element] = type;
    if (kind === "object") {
      const attributes = element as Record<string, CtyType>;
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, fromCty(attributes[k] ?? "dynamic", v)]),
      );
    }
    if (kind === "map") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, fromCty(element as CtyType, v)]),
      );
    }
    if (kind === "list" || kind === "set") {
      return (value as unknown[]).map((v) => fromCty(element as CtyType, v));
    }
    if (kind === "tuple") {
      const elements = element as CtyType[];
      return (value as unknown[]).map((v, i) => fromCty(elements[i] ?? "dynamic", v));
    }
  }
  if (type === "number" && typeof value === "string") {
    // Numbers too large for msgpack's types are sent as their text
    return Number(value);
  }
  return value;
}

/** An error of the function, as the provider reports it. */
export class FunctionError extends Error {}
