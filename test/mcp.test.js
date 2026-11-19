'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createApp } = require('../lib/app');
const { createMockYouTrack } = require('./mock-youtrack');
const D = require('../lib/dates');
const PKG = require('../package.json');

async function setup({ connect = true } = {}) {
  const mock = createMockYouTrack({ token: 'secret' });
  const ytUrl = await mock.start();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'finito-mcp-'));
  const app = createApp({ port: 0, dataDir });
  const port = await app.start();
  const base = `http://127.0.0.1:${port}`;
  const api = async (method, p, body) => {
    const res = await fetch(base + p, {
      method,
      headers: Object.assign({ 'x-finito': '1' }, body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  if (connect) await api('POST', '/api/setup', { url: ytUrl, token: 'secret' });
  const post = (payload, headers = {}) => fetch(base + '/mcp', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, headers),
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  let id = 0;
  const rpc = async (method, params) => {
    const res = await post({ jsonrpc: '2.0', id: ++id, method, params });
    return { status: res.status, body: await res.json() };
  };
  const tool = async (name, args = {}) => {
    const r = await rpc('tools/call', { name, arguments: args });
    assert.equal(r.status, 200);
    const text = r.body.result.content[0].text;
    const cut = text.indexOf('\n\n');
    return { isError: !!r.body.result.isError, text, sentence: cut < 0 ? text : text.slice(0, cut), data: cut < 0 ? null : JSON.parse(text.slice(cut + 2)) };
  };
  const state = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
  return { mock, ytUrl, app, port, base, api, post, rpc, tool, state, dataDir, async done() { await app.stop(); await mock.stop(); } };
}

test("mcp: initialize answers with the client's version when Finito knows it", async () => {
  const t = await setup({ connect: false });
  try {
    let r = await t.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.jsonrpc, '2.0');
    assert.equal(r.body.result.protocolVersion, '2025-06-18');
    assert.deepEqual(r.body.result.serverInfo, { name: 'finito', title: 'Finito', version: PKG.version });
    assert.deepEqual(r.body.result.capabilities, { tools: { listChanged: false } });
    assert.match(r.body.result.instructions, /presses Submit/);
    r = await t.rpc('initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(r.body.result.protocolVersion, '2025-11-25');
  } finally {
    await t.done();
  }
});

test('mcp: notifications get 202, ping answers, a batch gets a batch', async () => {
  const t = await setup({ connect: false });
  try {
    let res = await t.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(res.status, 202);
    assert.equal(await res.text(), '');
    assert.deepEqual((await t.rpc('ping')).body.result, {});
    res = await t.post([
      { jsonrpc: '2.0', id: 'a', method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'b', method: 'ping' },
    ]);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).map((x) => x.id), ['a', 'b']);
  } finally {
    await t.done();
  }
});

test('mcp: tools/list names the five tools, and none of them submits', async () => {
  const t = await setup({ connect: false });
  try {
    const tools = (await t.rpc('tools/list')).body.result.tools;
    assert.deepEqual(tools.map((x) => x.name), ['find_issues', 'show_week', 'add_time', 'fix_time', 'remove_time']);
    for (const x of tools) {
      assert.equal(x.inputSchema.type, 'object');
      assert.ok(x.title && x.description);
    }
    const by = Object.fromEntries(tools.map((x) => [x.name, x]));
    assert.equal(by.find_issues.annotations.readOnlyHint, true);
    assert.equal(by.show_week.annotations.readOnlyHint, true);
    assert.equal(by.fix_time.annotations.destructiveHint, true);
    assert.equal(by.remove_time.annotations.destructiveHint, true);
    assert.deepEqual(by.add_time.inputSchema.required, ['entries']);
    assert.deepEqual(by.fix_time.inputSchema.required, ['key']);
    assert.deepEqual(by.remove_time.inputSchema.required, ['keys']);
  } finally {
    await t.done();
  }
});

test('mcp: an unknown method or tool, or a body that is not JSON, is a protocol error', async () => {
  const t = await setup({ connect: false });
  try {
    assert.equal((await t.rpc('resources/list')).body.error.code, -32601);
    assert.equal((await t.rpc('tools/call', { name: 'submit', arguments: {} })).body.error.code, -32602);
    const res = await t.post('{not json');
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, -32700);
  } finally {
    await t.done();
  }
});

test('mcp: guards against browsers and other hosts', async () => {
  const t = await setup({ connect: false });
  try {
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    assert.equal((await fetch(t.base + '/mcp')).status, 405);
    assert.equal((await fetch(t.base + '/mcp', { method: 'DELETE' })).status, 405);
    assert.equal((await t.post(ping, { Origin: `http://localhost:${t.port}` })).status, 403);
    assert.equal((await t.post(ping, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await t.post(ping, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await t.post(ping, { 'MCP-Protocol-Version': '1999-01-01' })).status, 400);
    assert.equal((await t.post(ping, { 'MCP-Protocol-Version': '2025-06-18' })).status, 200);
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: t.port, path: '/mcp', method: 'POST', headers: { Host: 'evil.example', 'Content-Type': 'application/json' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end(JSON.stringify(ping));
    });
    assert.equal(status, 403);
  } finally {
    await t.done();
  }
});
