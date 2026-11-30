// SPDX-License-Identifier: MPL-2.0
// Copyright (c) 2026 Daniel Schmidt

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { Docs, type DocsIndex, fetchDocsIndex, isDocsIndex } from "../src/server/docs";

const URL = "https://netascode.cisco.com/docs/data_models/index.json";
const BASE = "https://netascode.cisco.com/docs/data_models/";

const INDEX: DocsIndex = {
  version: 1,
  systems: {
    nxos: [
      {
        page: "nxos/inventory/device",
        title: "Device",
        documents: [{ paths: ["nxos.devices.name", "nxos.devices.url"] }],
      },
      {
        page: "nxos/interface/loopback",
        title: "Loopback",
        documents: [
          {
            paths: ["nxos.devices.configuration.interfaces.loopbacks"],
            exclude: ["nxos.*.configuration.interfaces.*.ospf"],
          },
        ],
      },
      {
        page: "nxos/routing/ospf",
        title: "OSPF",
        documents: [
          {
            paths: [
              "nxos.devices.configuration.routing.ospf",
              "nxos.devices.configuration.interfaces.loopbacks.ospf.area",
            ],
          },
        ],
      },
      // Documented in an older version only
      { page: "nxos/system/clock", documents: [{ paths: [] }, { paths: ["nxos.devices.configuration.system.clock"] }] },
    ],
  },
};

const docs = new Docs({ index: INDEX, url: URL });

test("the page whose path leads to a data path, list positions ignored", () => {
  assert.deepEqual(docs.page(["nxos", "devices", 0, "name"]), {
    url: `${BASE}nxos/inventory/device/`,
    title: "Device",
  });
  assert.equal(
    docs.url(["nxos", "devices", 3, "configuration", "interfaces", "loopbacks", 1, "description"]),
    `${BASE}nxos/interface/loopback/`,
  );
  assert.equal(
    docs.url(["nxos", "devices", 0, "configuration", "interfaces", "loopbacks"]),
    `${BASE}nxos/interface/loopback/`,
  );
  assert.equal(
    docs.url(["nxos", "devices", 0, "configuration", "system", "clock", "timezone"]),
    `${BASE}nxos/system/clock/`,
  );
});

test("the most specific page, and none for an excluded path", () => {
  const ospf = ["nxos", "devices", 0, "configuration", "interfaces", "loopbacks", 0, "ospf"];
  assert.equal(docs.url([...ospf, "area"]), `${BASE}nxos/routing/ospf/`);
  assert.equal(docs.url([...ospf, "cost"]), undefined);
});

test("no page for a path that no page leads to", () => {
  assert.equal(docs.url(["nxos", "devices", 0, "configuration"]), undefined);
  assert.equal(docs.url(["nxos"]), undefined);
});

test("pages relative to where the index is", () => {
  const internal = new Docs({ index: INDEX, url: "https://internal.example.com/docs/data_models/index.json" });
  assert.equal(
    internal.url(["nxos", "devices", 0, "url"]),
    "https://internal.example.com/docs/data_models/nxos/inventory/device/",
  );
});

test("only indexes of format version 1", () => {
  assert.ok(isDocsIndex(INDEX));
  assert.ok(!isDocsIndex({ ...INDEX, version: 2 }));
  assert.ok(!isDocsIndex({ version: 1, systems: { nxos: [{ page: 1 }] } }));
  assert.ok(!isDocsIndex(null));
});

function response(body: string, status = 200): Response {
  return new Response(body, { status });
}

test("the index is downloaded, kept, and used offline", async () => {
  const cacheDir = path.join(mkdtempSync(path.join(tmpdir(), "nac-docs-")), "docs");
  let calls = 0;
  const online = async () => {
    calls++;
    return response(JSON.stringify(INDEX));
  };
  const downloaded = await fetchDocsIndex({ url: URL, cacheDir, fetch: online });
  assert.deepEqual(downloaded, { index: INDEX, url: URL });
  assert.equal(readdirSync(cacheDir).length, 1);
  // Recent: not downloaded again
  await fetchDocsIndex({ url: URL, cacheDir, fetch: online });
  assert.equal(calls, 1);
  // Old, and offline: the copy kept
  const kept = path.join(cacheDir, readdirSync(cacheDir)[0]);
  const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
  utimesSync(kept, old, old);
  const messages: string[] = [];
  const offline = await fetchDocsIndex({
    url: URL,
    cacheDir,
    fetch: async () => {
      throw new Error("getaddrinfo ENOTFOUND");
    },
    log: (m) => messages.push(m),
  });
  assert.deepEqual(offline, { index: INDEX, url: URL });
  assert.match(messages[0], /ENOTFOUND; using the copy kept/);
});

test("no index from a failed download, a wrong format, or plain HTTP", async () => {
  const cacheDir = path.join(mkdtempSync(path.join(tmpdir(), "nac-docs-")), "docs");
  const messages: string[] = [];
  const log = (m: string) => messages.push(m);
  assert.equal(
    await fetchDocsIndex({ url: URL, cacheDir, fetch: async () => response("not found", 404), log }),
    undefined,
  );
  assert.equal(
    await fetchDocsIndex({
      url: URL,
      cacheDir,
      fetch: async () => response(JSON.stringify({ version: 2, systems: {} })),
      log,
    }),
    undefined,
  );
  assert.equal(
    await fetchDocsIndex({
      url: "http://netascode.cisco.com/index.json",
      cacheDir,
      fetch: async () => response("{}"),
      log,
    }),
    undefined,
  );
  assert.deepEqual(
    messages.map((m) => m.replace(/.*: /, "")),
    ["HTTP 404", "not an index of format version 1", "only HTTPS URLs are read"],
  );
});
