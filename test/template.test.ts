// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { test } from "node:test";

import { callAt } from "../src/server/template";

test("the call and argument at the end of an expression", () => {
  assert.deepEqual(callAt("join("), { name: "join", argument: 0 });
  assert.deepEqual(callAt('join(", ", '), { name: "join", argument: 1 });
  // Commas in strings and in brackets of an argument don't separate arguments
  assert.deepEqual(callAt('join(",", [a, b], '), { name: "join", argument: 2 });
  assert.deepEqual(callAt("lookup({a = 1, b = 2}, "), { name: "lookup", argument: 1 });
  assert.deepEqual(callAt("concat([a, "), { name: "concat", argument: 0 });
  // The innermost call, and the outer one once it is closed
  assert.deepEqual(callAt("upper(trimspace(x"), { name: "trimspace", argument: 0 });
  assert.deepEqual(callAt("format(x, trimspace(y), "), { name: "format", argument: 2 });
  // Parentheses that group are no call: the call around them
  assert.deepEqual(callAt("max(1, (2 + "), { name: "max", argument: 1 });
  // In a string being typed
  assert.deepEqual(callAt('split(",'), { name: "split", argument: 0 });
  // Directives call functions too
  assert.deepEqual(callAt(" for i in range(1, "), { name: "range", argument: 1 });
  assert.equal(callAt("DEVICE.name"), undefined);
  assert.equal(callAt("upper(x) "), undefined);
  assert.equal(callAt("(x, "), undefined);
});
