// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { test } from "node:test";

import { detailsPage, escapeHtml } from "../src/client/page";

test("text as HTML", () => {
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), "&#60;a href=&#34;x&#34;&#62;&#39;&#38;&#39;&#60;/a&#62;");
});

test("the details page runs no scripts", () => {
  const page = detailsPage("<p>mtu</p>", "vscode-resource:");
  const csp = /content="([^"]*)"/.exec(page)?.[1] ?? "";
  assert.match(csp, /default-src 'none'/);
  assert.doesNotMatch(csp, /script-src/);
  assert.match(page, /<body>\n<p>mtu<\/p>\n<\/body>/);
});
