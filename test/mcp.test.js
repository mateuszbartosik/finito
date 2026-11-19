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

test('find_issues: by words, by ID, and the user’s own', async () => {
  const t = await setup();
  try {
    let r = await t.tool('find_issues', { query: 'billing' });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.sentence, 'Found 1 issue.');
    assert.deepEqual(r.data.issues, [{ id: 'APP-1215', summary: 'Billing: empty state for invoices', project: 'APP', resolved: false }]);
    assert.equal(r.data.projects.APP.name, 'Product');
    assert.ok(r.data.projects.APP.workTypes.includes('Review'));
    assert.equal(r.data.projects.APP.defaultType, null);
    r = await t.tool('find_issues', { query: 'app-1207' });
    assert.equal(r.data.issues[0].id, 'APP-1207');
    r = await t.tool('find_issues', {});
    assert.equal(r.sentence, "The user's unresolved issues, most recently updated first.");
    assert.ok(!r.data.issues.some((i) => i.id === 'APP-1188'));
    r = await t.tool('find_issues', { query: 'nothing like this' });
    assert.equal(r.sentence, 'No issues match “nothing like this”.');
    await t.api('PUT', '/api/settings', { typeDefaults: { APP: 'Research' } });
    r = await t.tool('find_issues', { query: 'billing' });
    assert.equal(r.data.projects.APP.defaultType, 'Research');
  } finally {
    await t.done();
  }
});

test('show_week: days, totals and statuses', async () => {
  const t = await setup();
  try {
    const today = D.localDate();
    const prev = D.addDays(D.mondayOf(today), -7);
    let r = await t.tool('show_week', { date: D.addDays(prev, 2) });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.sentence, `Week of ${prev} to ${D.addDays(prev, 6)}: 40h in total.`);
    assert.equal(r.data.monday, prev);
    assert.deepEqual(r.data.days.map((d) => d.weekday), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    assert.equal(r.data.days[0].minutes, 480);
    assert.equal(r.data.days[0].entries.length, 3);
    assert.ok(r.data.days[0].entries.every((e) => e.status === 'in YouTrack' && !('key' in e)));
    assert.equal(r.data.days[5].workDay, false);
    assert.equal(r.data.dailyTarget, 480);
    assert.deepEqual(r.data.workDays, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
    assert.equal(r.data.notSent, 0);
    await t.api('POST', '/api/entries', { issue: 'APP-1230', dates: [today], minutes: 45 });
    r = await t.tool('show_week', {});
    const typed = r.data.days.find((d) => d.date === today).entries.find((e) => e.issue === 'APP-1230');
    assert.equal(typed.status, 'not sent yet');
    assert.ok(!('key' in typed));
    assert.equal(r.data.notSent, 1);
    assert.match(r.sentence, /, 1 change not sent yet\.$/);
    assert.equal((await t.tool('show_week', { date: 'yesterday' })).text, '“yesterday” isn\'t a date. Use YYYY-MM-DD.');
  } finally {
    await t.done();
  }
});

test("tools say when Finito isn't connected to YouTrack", async () => {
  const t = await setup({ connect: false });
  try {
    const r = await t.tool('show_week', {});
    assert.equal(r.isError, true);
    assert.equal(r.text, "Finito isn't connected to YouTrack yet. Ask the user to connect it in Finito.");
  } finally {
    await t.done();
  }
});

test('a token YouTrack turns down is a tool error, never a 401', async () => {
  const t = await setup();
  let app2 = null;
  try {
    await t.app.stop();
    const file = path.join(t.dataDir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.token = 'expired';
    fs.writeFileSync(file, JSON.stringify(cfg));
    app2 = createApp({ port: 0, dataDir: t.dataDir });
    const port = await app2.start();
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'show_week', arguments: {} } }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.result.isError, true);
    assert.equal(body.result.content[0].text, "YouTrack turned Finito's token down. Ask the user to reconnect YouTrack in Finito's Settings.");
  } finally {
    if (app2) await app2.stop();
    await t.mock.stop();
  }
});

test('dates: impossible days are not dates', () => {
  assert.equal(D.isDate('2026-02-30'), false);
  assert.equal(D.isDate('2026-11-31'), false);
  assert.equal(D.isDate('2024-02-29'), true);
  assert.equal(D.isDate('2026-11-19'), true);
});

test("add_time adds drafts marked as Claude's", async () => {
  const t = await setup();
  try {
    const today = D.localDate();
    const r = await t.tool('add_time', { entries: [
      { issue: 'app-1221', minutes: 90, date: today, type: 'rev', note: 'QA notes' },
      { issue: 'DS-41', minutes: 30 },
    ] });
    assert.equal(r.isError, false, r.text);
    assert.match(r.sentence, /^Added 2 drafts \(2h\) to Finito\. They aren't in YouTrack until the user submits them in Finito at http:\/\/localhost:\d+\.$/);
    const [a, b] = r.data.added;
    const { key, ...rest } = a;
    assert.match(key, /^d:\d+$/);
    assert.deepEqual(rest, { issue: 'APP-1221', summary: 'Design QA for the 3.2 release', date: today, minutes: 90, type: 'Review', note: 'QA notes' });
    assert.equal(b.date, today);
    assert.equal(b.type, null);
    assert.ok(t.state().drafts.every((d) => d.claude === 'own'));
    await t.api('POST', '/api/entries', { issue: 'APP-1230', dates: [today], minutes: 15 });
    const week = (await t.api('GET', '/api/week')).body;
    assert.equal(week.entries.find((e) => e.key === key).byClaude, true);
    assert.equal(week.entries.find((e) => e.issue === 'APP-1230' && e.status === 'draft').byClaude, false);
    const pending = (await t.api('GET', '/api/pending')).body.items;
    assert.equal(pending.find((i) => i.key === key).byClaude, true);
    assert.equal(pending.find((i) => i.issue === 'APP-1230').byClaude, false);
    const shown = (await t.tool('show_week', {})).data.days.find((d) => d.date === today).entries.find((e) => e.key === key);
    assert.equal(shown.byClaude, true);
  } finally {
    await t.done();
  }
});

test('add_time adds nothing when one entry is wrong', async () => {
  const t = await setup();
  try {
    const r = await t.tool('add_time', { entries: [
      { issue: 'APP-1221', minutes: 60 },
      { issue: 'NOPE-1', minutes: 30 },
      { issue: 'APP-1221', minutes: 30, type: 'Design' },
      { issue: 'APP-1221', minutes: 1.5 },
      { issue: 'APP-1221', minutes: 30, date: '2026-02-30' },
      { issue: 'APP-1221', minutes: 30, date: 'yesterday' },
    ] });
    assert.equal(r.isError, true);
    assert.match(r.text, /^Nothing was added\. Entry 2: /);
    assert.match(r.text, /Entry 2: NOPE-1 isn't in your YouTrack, or you can't see it\./);
    assert.match(r.text, /Entry 3: APP has no “Design” work type\./);
    assert.match(r.text, /Entry 4: Minutes have to be a whole number from 1 to 1440 \(90 for 1h 30m\)\./);
    assert.match(r.text, /Entry 5: “2026-02-30” isn't a date\. Use YYYY-MM-DD\./);
    assert.match(r.text, /Entry 6: “yesterday” isn't a date\. Use YYYY-MM-DD\./);
    assert.doesNotMatch(r.text, /Entry 1/);
    assert.equal(t.state().drafts.length, 0);
    assert.equal((await t.tool('add_time', { entries: [] })).text, 'Give 1 to 50 entries.');
  } finally {
    await t.done();
  }
});

test('add_time warns about days already logged and very short times', async () => {
  const t = await setup();
  try {
    const prev = D.addDays(D.mondayOf(D.localDate()), -7);
    const r = await t.tool('add_time', { entries: [
      { issue: 'APP-1207', minutes: 60, date: prev },
      { issue: 'APP-1221', minutes: 2, date: prev },
    ] });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.data.warnings, [
      `APP-1207 already had 4h on ${prev}.`,
      `APP-1221 on ${prev}: 2 minutes is very short. Minutes are whole minutes, not hours.`,
    ]);
  } finally {
    await t.done();
  }
});

test("add_time adds nothing when YouTrack can't be reached", async () => {
  const t = await setup();
  try {
    await t.mock.stop();
    const r = await t.tool('add_time', { entries: [{ issue: 'APP-1230', minutes: 30 }] });
    assert.equal(r.isError, true);
    assert.match(r.text, /^Nothing was added\. Couldn't reach YouTrack/);
    assert.equal(t.state().drafts.length, 0);
  } finally {
    await t.done();
  }
});

test("fix_time changes Claude's own drafts and nothing else", async () => {
  const t = await setup();
  try {
    const today = D.localDate();
    const prev = D.addDays(D.mondayOf(today), -7);
    const key = (await t.tool('add_time', { entries: [{ issue: 'APP-1221', minutes: 60 }] })).data.added[0].key;
    let r = await t.tool('fix_time', { key, minutes: 45, note: 'Shorter' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.sentence, new RegExp(`^Changed the draft ${key}: APP-1221 on ${today}, 45m\\. It isn't in YouTrack until the user submits it in Finito at http://localhost:\\d+\\.$`));
    assert.equal(r.data.draft.minutes, 45);
    assert.equal(r.data.draft.note, 'Shorter');
    r = await t.tool('fix_time', { key, date: prev, type: 'rev' });
    assert.equal(r.data.draft.date, prev);
    assert.equal(r.data.draft.type, 'Review');
    r = await t.tool('fix_time', { key, type: null });
    assert.equal(r.data.draft.type, null);
    assert.equal(t.state().drafts[0].claude, 'own');

    r = await t.tool('fix_time', { key, type: 'Design' });
    assert.equal(r.isError, true);
    assert.match(r.text, /APP has no “Design” work type/);
    assert.equal((await t.tool('fix_time', { key })).text, 'Say what to change: minutes, date, type or note.');
    assert.equal((await t.tool('fix_time', { key: 'd:999', minutes: 30 })).text, 'That draft is gone: it was removed or sent.');
    const typed = 'd:' + (await t.api('POST', '/api/entries', { issue: 'APP-1230', dates: [today], minutes: 15 })).body.keys[0];
    assert.equal((await t.tool('fix_time', { key: typed, minutes: 30 })).text, "That isn't a draft Claude added.");
    const synced = (await t.api('GET', '/api/week?start=' + prev)).body.entries.find((e) => e.status === 'synced');
    assert.equal((await t.tool('fix_time', { key: synced.key, minutes: 30 })).text, "That isn't a draft Claude added.");
  } finally {
    await t.done();
  }
});

test('a draft the user changes becomes theirs', async () => {
  const t = await setup();
  try {
    const key = (await t.tool('add_time', { entries: [{ issue: 'APP-1221', minutes: 60 }] })).data.added[0].key;
    await t.api('PUT', '/api/settings', { typeDefaults: { APP: 'Research' } });
    assert.deepEqual([t.state().drafts[0].type, t.state().drafts[0].claude], ['Research', 'own']);
    await t.api('PATCH', '/api/entries/' + encodeURIComponent(key), { minutes: 60 });
    assert.equal(t.state().drafts[0].claude, 'own');
    await t.api('PATCH', '/api/entries/' + encodeURIComponent(key), { minutes: 75 });
    assert.equal(t.state().drafts[0].claude, 'taken');
    assert.equal((await t.api('GET', '/api/week')).body.entries.find((e) => e.key === key).byClaude, false);
    const why = "The user changed this draft in Finito, so it's theirs now. Ask them to change it there.";
    assert.equal((await t.tool('fix_time', { key, minutes: 30 })).text, why);
    assert.equal((await t.tool('remove_time', { keys: [key] })).text, `Nothing was removed. ${key}: ${why}`);
  } finally {
    await t.done();
  }
});

test('remove_time removes all or nothing', async () => {
  const t = await setup();
  try {
    const today = D.localDate();
    const added = (await t.tool('add_time', { entries: [{ issue: 'APP-1221', minutes: 60 }, { issue: 'APP-1230', minutes: 30 }] })).data.added;
    const [a, b] = added.map((x) => x.key);
    const typed = 'd:' + (await t.api('POST', '/api/entries', { issue: 'APP-1215', dates: [today], minutes: 15 })).body.keys[0];
    let r = await t.tool('remove_time', { keys: [a, typed] });
    assert.equal(r.isError, true);
    assert.equal(r.text, `Nothing was removed. ${typed}: That isn't a draft Claude added.`);
    assert.equal(t.state().drafts.length, 3);
    r = await t.tool('remove_time', { keys: [a, b] });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.sentence, 'Removed 2 drafts from Finito.');
    assert.deepEqual(t.state().drafts.map((d) => 'd:' + d.key), [typed]);
    assert.equal((await t.tool('remove_time', { keys: [a] })).text, `Nothing was removed. ${a}: That draft is gone: it was removed or sent.`);
    assert.equal((await t.tool('remove_time', { keys: [] })).text, 'Give 1 to 50 keys.');
  } finally {
    await t.done();
  }
});

test('Submit sends what the sheet showed', async () => {
  const t = await setup();
  try {
    const today = D.localDate();
    const key = (await t.tool('add_time', { entries: [{ issue: 'APP-1221', minutes: 60 }] })).data.added[0].key;
    const shown = (await t.api('GET', '/api/pending')).body.items.find((i) => i.key === key);
    const expect = { issue: shown.issue, date: shown.date, minutes: shown.minutes, type: shown.type, text: shown.text };
    await t.tool('fix_time', { key, minutes: 30 });
    const before = t.mock.state.items.length;
    let r = await t.api('POST', '/api/submit/' + encodeURIComponent(key), { expect });
    assert.deepEqual(r.body, { ok: false, changed: true, error: 'Claude changed this after you opened Submit. Check it and send again.' });
    assert.equal(t.mock.state.items.length, before);
    assert.equal((await t.api('GET', '/api/pending')).body.items.find((i) => i.key === key).error, null);
    r = await t.api('POST', '/api/submit/' + encodeURIComponent(key), { expect: { ...expect, minutes: 30 } });
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.equal(t.mock.state.items.at(-1).minutes, 30);

    const typed = 'd:' + (await t.api('POST', '/api/entries', { issue: 'APP-1230', dates: [today], minutes: 15 })).body.keys[0];
    await t.api('PATCH', '/api/entries/' + encodeURIComponent(typed), { minutes: 20 });
    r = await t.api('POST', '/api/submit/' + encodeURIComponent(typed), { expect: { issue: 'APP-1230', date: today, minutes: 15, type: null, text: '' } });
    assert.equal(r.body.error, 'This changed after you opened Submit. Check it and send again.');
  } finally {
    await t.done();
  }
});

test('a draft removed while the sheet is open is skipped, not sent', async () => {
  const t = await setup();
  try {
    const key = (await t.tool('add_time', { entries: [{ issue: 'APP-1221', minutes: 60 }] })).data.added[0].key;
    await t.tool('remove_time', { keys: [key] });
    const r = await t.api('POST', '/api/submit/' + encodeURIComponent(key), { expect: { issue: 'APP-1221', date: D.localDate(), minutes: 60, type: null, text: '' } });
    assert.deepEqual(r.body, { ok: true, skipped: true });
  } finally {
    await t.done();
  }
});

test("Claude can't change a draft while Finito is sending it", async () => {
  const t = await setup();
  try {
    const key = (await t.tool('add_time', { entries: [{ issue: 'APP-1221', minutes: 60 }] })).data.added[0].key;
    t.mock.state.createDelayMs = 400;
    const sending = t.api('POST', '/api/submit/' + encodeURIComponent(key), {});
    await new Promise((ok) => setTimeout(ok, 100));
    const why = 'Finito is sending this draft to YouTrack right now.';
    assert.equal((await t.tool('fix_time', { key, minutes: 30 })).text, why);
    assert.equal((await t.tool('remove_time', { keys: [key] })).text, `Nothing was removed. ${key}: ${why}`);
    assert.equal((await sending).body.ok, true);
    assert.equal(t.mock.state.items.at(-1).minutes, 60);
  } finally {
    await t.done();
  }
});

test('changes: the page hears about what Claude does', async () => {
  const t = await setup();
  try {
    let r = await t.api('GET', '/api/changes');
    assert.deepEqual(r.body, { rev: 0, events: [] });
    const waiting = t.api('GET', '/api/changes?after=0');
    const key = (await t.tool('add_time', { entries: [{ issue: 'APP-1221', minutes: 60 }] })).data.added[0].key;
    const bare = key.slice(2);
    r = await waiting;
    assert.deepEqual(r.body, { rev: 1, events: [{ rev: 1, kind: 'added', by: 'claude', drafts: [{ key: bare, issue: 'APP-1221', date: D.localDate(), minutes: 60 }] }] });
    await t.tool('fix_time', { key, minutes: 30 });
    await t.tool('remove_time', { keys: [key] });
    r = await t.api('GET', '/api/changes?after=1');
    assert.deepEqual(r.body.events.map((e) => [e.rev, e.kind, e.drafts[0].minutes]), [[2, 'changed', 30], [3, 'removed', 30]]);
    assert.deepEqual((await t.api('GET', '/api/changes?after=99')).body, { rev: 3, events: [] });
    await t.api('POST', '/api/entries', { issue: 'APP-1230', dates: [D.localDate()], minutes: 15 });
    assert.equal((await t.api('GET', '/api/changes')).body.rev, 3);
  } finally {
    await t.done();
  }
});

test('changes: stopping Finito ends a waiting request at once', async () => {
  const t = await setup();
  try {
    const waiting = t.api('GET', '/api/changes?after=0').catch(() => null);
    await new Promise((ok) => setTimeout(ok, 100));
    const started = Date.now();
    await t.app.stop();
    assert.ok(Date.now() - started < 2000, `stop() took ${Date.now() - started} ms`);
    await waiting;
  } finally {
    await t.mock.stop();
  }
});
