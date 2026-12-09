import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { listenOnFreePort } from "../server.mjs";

const close = (server) => new Promise((resolve) => server.close(resolve));

test("listenOnFreePort keeps a free preferred port", async () => {
  const server = http.createServer();
  const port = await listenOnFreePort(server, 0);
  assert.equal(server.address().port, port);
  assert.ok(port > 0);
  await close(server);
});

test("listenOnFreePort binds the next port when the preferred port is taken", async () => {
  const held = http.createServer();
  await new Promise((resolve) => held.listen(0, "127.0.0.1", resolve));
  const preferred = held.address().port;
  const server = http.createServer();
  const port = await listenOnFreePort(server, preferred);
  assert.notEqual(port, preferred);
  assert.equal(server.address().port, port);
  await close(server);
  await close(held);
});

test("listenOnFreePort rejects an invalid port", async () => {
  const server = http.createServer();
  await assert.rejects(listenOnFreePort(server, "nope"), /Invalid port: nope/);
});
