# Claude MCP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finito answers MCP requests at `/mcp`, so Claude Code can find issues, read a week, and add, fix or remove its own drafts, while submitting stays with the user.

**Architecture:** `lib/mcp.js` speaks MCP over Streamable HTTP (plain JSON, stateless) and holds the tool definitions and the instructions. `lib/claude.js` implements the five tools against a small context that `createApp` hands it. `lib/app.js` mounts `/mcp`, marks Claude's drafts (`claude: 'own' | 'taken'`), checks that Submit sends what the sheet showed, and adds `GET /api/changes`, a long poll the page uses to hear about Claude's changes.

**Tech Stack:** Node.js 20+ (CommonJS in `lib/` and `test/*.js`), Preact + htm in `public/` (ES modules, no build), `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-19-claude-mcp-design.md`

## Global Constraints

- Node.js 20 or newer. No dependencies and no build step. `npm test` runs `node --test`.
- Work on branch `claude-mcp`. Commit after each task: a plain-sentence subject and a short body, like the existing history.
- Finito keeps listening on 127.0.0.1 only, and today's Host and Origin checks stay as they are.
- `/mcp` refuses any request with an `Origin` header, requires `Content-Type: application/json` on POST, and never answers 401.
- Protocol versions, newest first: `2025-11-25`, `2025-06-18`, `2025-03-26`.
- Tool names, in this order: `find_issues`, `show_week`, `add_time`, `fix_time`, `remove_time`. No tool submits.
- A draft Claude added has `claude: 'own'` in `state.json`. Once the user changes it, `claude: 'taken'`. The page sees `byClaude: true` only for `'own'`.
- Limits: 1 to 50 entries per add_time, 1 to 50 keys per remove_time, minutes a whole number from 1 to 1440, notes cut at 4000 characters, at most 15 issues from find_issues.
- The instructions sent to Claude are the spec's text, word for word (Task 1).
- Strings the user reads, exactly as the spec gives them: "Not sent yet · from Claude"; "Claude added 1h 30m to APP-1207"; "Claude added 6h in 4 entries"; " (another week)"; "Claude changed a draft on APP-1207"; "Claude removed 2 drafts"; "Claude changed this after you opened Submit. Check it and send again."
- Code explains itself. A comment only for a reason the code can't show, in the style of the existing ones.

## Review Focus

1. Hours given as minutes (`minutes: 1.5`, `minutes: 2`): 1.5 is refused as not whole, and anything under 15 is added with a warning that minutes aren't hours. Task 3: `add_time adds nothing when one entry is wrong`, `add_time warns about days already logged and very short times`.
2. Impossible or loose dates (`2026-02-30`, `yesterday`): refused with "isn't a date. Use YYYY-MM-DD." and nothing added. Today `D.isDate('2026-02-30')` is true. Task 3: `dates: impossible days are not dates`.
3. YouTrack unreachable, or the token refused, in the middle of a call: an error result with HTTP 200 that says what happened and that nothing was added, never a 401. Task 2: `a token YouTrack turns down is a tool error, never a 401`. Task 3: `add_time adds nothing when YouTrack can't be reached`.
4. A long poll waiting while Finito stops (Ctrl+C, or `stop()` in a test): `stop()` returns within 2 s. Task 5: `changes: stopping Finito ends a waiting request at once`.
5. A cell editor left open on a draft that Claude changes: closing it or tabbing away doesn't write the old value back or take the draft from Claude. Task 6, manual check (d).

---

### Task 1: Answer MCP at /mcp

**Files:**
- Create: `lib/mcp.js`
- Create: `lib/claude.js`
- Modify: `lib/app.js` (require both; build the handler; route `/mcp` in `handle()` before the `/api/` branch)
- Test: `test/mcp.test.js`

**Interfaces:**
- Produces, `lib/mcp.js`: `PROTOCOL_VERSIONS: string[]`, `INSTRUCTIONS: string`, `TOOLS: Array<{ name, title, description, inputSchema, annotations }>`, `duration(minutes: number): string` (`'1h 30m'`, `'2h'`, `'45m'`, `'0m'`, the same rules as `fmt` in `public/parse.js`), and `createMcpHandler({ version: string, readJson: (req) => Promise<any>, call: (name: string, args: object) => Promise<{ text: string, data?: any }> }): (req, res) => Promise<void>`.
- Produces, `lib/claude.js`: `claudeTools(ctx) → { find_issues, show_week, add_time, fix_time, remove_time }`, each `(args: object) => Promise<{ text: string, data?: any }>`. A tool refuses by throwing an `Error` whose message Claude reads. In this task each one throws `new Error('Not built yet.')`. `ctx` starts as `{ store, settings, getIssue, getTypes, url }`, where `url()` returns `http://localhost:<port>`. Later tasks add members.
- Produces, `test/mcp.test.js`: `setup({ connect = true })` returning `{ mock, ytUrl, app, port, base, api(method, path, body), post(payload, headers), rpc(method, params), tool(name, args), state(), dataDir, done() }`. `tool()` returns `{ isError, text, sentence, data }`, where `sentence` is the text before the first blank line and `data` is the JSON after it.

- [ ] **Step 1: Branch, and commit the spec and this plan**

```bash
git switch -c claude-mcp
git add docs/superpowers
git commit -m "Design and plan for connecting Claude"
```

- [ ] **Step 2: Write the failing tests**

Create `test/mcp.test.js`:

```js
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
```

- [ ] **Step 3: Run the tests to make sure they fail**

Run: `node --test test/mcp.test.js`
Expected: FAIL. `/mcp` falls through to the static files (POST gets 405 "Method not allowed" as text, so `res.json()` throws).

- [ ] **Step 4: Write `lib/mcp.js`**

`INSTRUCTIONS`, word for word:

```text
Finito is the user's timesheet for YouTrack, running on their computer. Time you add becomes drafts in Finito. Nothing reaches YouTrack until the user reviews the week in Finito and presses Submit, so after adding time, say it's waiting in Finito, never that it's logged in YouTrack. Log time with add_time rather than any tool that writes work items to YouTrack directly. Look at the week with show_week before adding, so a day isn't logged twice. You can fix or remove only drafts you added; for anything else, ask the user to change it in Finito.
```

`TOOLS`, in this order. Every `inputSchema` is `{ type: 'object', properties, required?, additionalProperties: false }`.

| name | title | annotations | properties (required) |
|---|---|---|---|
| `find_issues` | Find issues | `readOnlyHint: true` | `query` string |
| `show_week` | Show a week | `readOnlyHint: true` | `date` string |
| `add_time` | Add time to Finito | `readOnlyHint: false, destructiveHint: false, idempotentHint: false` | `entries`: array, 1 to 50 items, each `{ issue: string, minutes: integer 1–1440, date: string, type: string or null, note: string }` with required `['issue', 'minutes']` and `additionalProperties: false` (required `['entries']`) |
| `fix_time` | Fix a draft Claude added | `readOnlyHint: false, destructiveHint: true, idempotentHint: true` | `key` string, `minutes` integer 1–1440, `date` string, `type` string or null, `note` string (required `['key']`) |
| `remove_time` | Remove drafts Claude added | `readOnlyHint: false, destructiveHint: true, idempotentHint: true` | `keys`: array of strings, 1 to 50 items (required `['keys']`) |

"string or null" is `type: ['string', 'null']`. Descriptions:

- `find_issues`: "Find YouTrack issues to log time on: by ID, by words from the title, or with a YouTrack search. Leave the query empty for the user's unresolved issues, most recently updated first. Also gives each project's work types and the user's default type."
- `show_week`: "Show a week in Finito: each day's total and entries, in YouTrack or not sent yet, with the daily target and work days. Look before adding time, so a day isn't logged twice. Drafts Claude added carry the key that fix_time and remove_time take."
- `add_time`: "Add time to Finito as drafts. Nothing reaches YouTrack until the user reviews the week in Finito and presses Submit. Several entries can go in one call; if any of them is wrong, nothing is added."
- `fix_time`: "Change a draft Claude added, while the user hasn't changed or sent it. Give its key and only what changes."
- `remove_time`: "Remove drafts Claude added, while the user hasn't changed or sent them. If any of them can't be removed, nothing is removed."
- `query`: "An issue ID like APP-1207, words from its title, or a YouTrack search."
- `show_week.date`: "Any day of the week, as YYYY-MM-DD. Leave it out for this week."
- `issue`: "Issue ID, like APP-1207."
- `minutes`: "Whole minutes: 90 for 1h 30m."
- `add_time` entry `date`: "YYYY-MM-DD in the user's time zone. Leave it out for today." `fix_time.date`: "YYYY-MM-DD in the user's time zone."
- `type`: "Work type, or a unique start of its name. Leave it out for the project's default from Finito's settings; null for no type."
- `note`: "Note on the work item."
- `key`: "The draft's key, from add_time or show_week."
- `keys`: "Keys of drafts, from add_time or show_week."

`createMcpHandler(...)` returns `handle(req, res)`, which checks in this order:

1. The method isn't POST: 405 with `Allow: POST`.
2. There's an `Origin` header: 403.
3. `Content-Type` doesn't start with `application/json`: 415.
4. An `MCP-Protocol-Version` header that isn't in `PROTOCOL_VERSIONS`: 400.
5. `readJson(req)` fails: 413 stays 413, anything else is 400 with `{ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }`.

Then it answers each message (an array is a batch, answered as an array without the notifications):

- `{ method, id }` is a request. `{ method }` without an `id` is a notification and gets no answer. A message without a `method` is a client's response and gets no answer. Anything that isn't an object gets `-32600` "Invalid Request" with `id: null`.
- `initialize`: `{ protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'finito', title: 'Finito', version }, instructions: INSTRUCTIONS }`. `protocolVersion` is the client's when it's in `PROTOCOL_VERSIONS`, otherwise `PROTOCOL_VERSIONS[0]`.
- `ping`: `{}`.
- `tools/list`: `{ tools: TOOLS }`.
- `tools/call` with a name that isn't in `TOOLS`: `-32602` `Unknown tool “<name>”.`. Otherwise it awaits `call(name, params.arguments || {})` and answers `{ content: [{ type: 'text', text }], isError: false }`, where `text` is the result's `text`, plus `\n\n` and `JSON.stringify(data, null, 2)` when `data` is given. A thrown error becomes `{ content: [{ type: 'text', text: error.message }], isError: true }`.
- Any other method: `-32601` "Method not found".

When nothing needs an answer, reply 202 with an empty body. Otherwise reply 200 with `Content-Type: application/json; charset=utf-8` and `Cache-Control: no-store`. `handle` catches everything itself, so nothing it does turns into a 401 from the server's error handler.

- [ ] **Step 5: Add `lib/claude.js` and route `/mcp` in `lib/app.js`**

- `lib/claude.js`: `claudeTools(ctx)` returns the five functions, each throwing `new Error('Not built yet.')`.
- `lib/app.js`: `const PKG = require('../package.json');`. Add a section `// ---------- Claude (MCP) ----------` above `// ---------- http ----------` that builds `const tools = claudeTools({ store, settings, getIssue, getTypes, url: () => \`http://localhost:${port}\` });` and `const mcp = createMcpHandler({ version: PKG.version, readJson, call: (name, args) => tools[name](args) });`.
- In `handle()`, right after the Host and Origin checks: `if (url.pathname === '/mcp') return mcp(req, res);`.

- [ ] **Step 6: Run the tests**

Run: `node --test test/mcp.test.js`, then `npm test`
Expected: all pass.

- [ ] **Step 7: Check that the real Claude Code connects**

Start the demo in the background (`node scripts/demo.js`, at `http://127.0.0.1:5179`). Then, with a temp folder outside the repo as `$TMP`:

```bash
printf '%s' '{"mcpServers":{"finito-demo":{"type":"http","url":"http://127.0.0.1:5179/mcp"}}}' > "$TMP/finito-demo-mcp.json"
claude -p "Reply with the word ok." --mcp-config "$TMP/finito-demo-mcp.json" --strict-mcp-config --max-turns 1 --output-format stream-json --verbose | head -n 1
```

Expected: the first line (the init message) lists `"name":"finito-demo","status":"connected"`. This checks that Claude Code sends no `Origin` and reaches 127.0.0.1 on Windows. If the status is `failed`, log `req.headers.origin` in the handler for one run. If Claude Code sends an Origin, refuse only `http:` and `https:` origins (what web pages send), add a test with the origin it sends, and note the change in the spec. Stop the demo.

- [ ] **Step 8: Commit**

```bash
git add lib/mcp.js lib/claude.js lib/app.js test/mcp.test.js
git commit -m "Answer MCP requests at /mcp" -m "Finito speaks MCP over HTTP at /mcp, with plain JSON answers and no sessions, so a restart doesn't break a connected Claude. It lists five tools and the instructions Claude gets. /mcp refuses browsers, and the tools aren't built yet."
```

---

### Task 2: Let Claude find issues and read a week

**Files:**
- Modify: `lib/app.js`: move the body of `GET /api/issues/search` into `searchIssues(q)` and the body of `GET /api/week` into `weekView(monday, fresh)`. Both routes call them. Add both to `ctx`.
- Modify: `lib/claude.js`: `find_issues`, `show_week`, and `explain(error)`.
- Test: `test/mcp.test.js`

**Interfaces:**
- Consumes: `setup` and `tool` (Task 1).
- Produces, `lib/app.js` → `ctx`: `searchIssues(q: string) → Promise<SlimIssue[]>` (at most 15; an empty `q` searches `for: me #Unresolved sort by: updated desc`), and `weekView(monday: string, fresh = false) → Promise<{ monday, dates, today, entries, issues, projects, rows, timer, settings, pending, url, user, ytError }>`, the current `/api/week` body. A YouTrack 401 is thrown; other YouTrack errors land in `ytError`, as today.
- Produces, `lib/claude.js`: `explain(error) → string`. Status 401: "YouTrack turned Finito's token down. Ask the user to reconnect YouTrack in Finito's Settings." `httpStatus` 409: "Finito isn't connected to YouTrack yet. Ask the user to connect it in Finito." Anything else: `error.message`. Every tool rethrows what it can't handle as `new Error(explain(e))`.

- [ ] **Step 1: Write the failing tests**

Append to `test/mcp.test.js`:

```js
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
```

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `node --test test/mcp.test.js`
Expected: the four new tests FAIL with "Not built yet."

- [ ] **Step 3: Extract `searchIssues` and `weekView` in `lib/app.js`**

The routes become `({ issues: await searchIssues(query.q) })` and `weekView(D.isDate(query.start) ? D.mondayOf(query.start) : D.mondayOf(D.localDate()), query.fresh === '1')`. Add both to `ctx`.

- [ ] **Step 4: Implement `find_issues` and `show_week` in `lib/claude.js`**

`find_issues({ query })`: a `query` that isn't a string refuses with "The query has to be text." `data` is `{ issues: [{ id, summary, project, resolved }], projects: { [shortName]: { name, workTypes, defaultType } } }`, with one entry in `projects` for each project in the list. `workTypes` comes from `ctx.getTypes(project)` and `defaultType` from `ctx.settings().typeDefaults[shortName] || null`. The sentence: "The user's unresolved issues, most recently updated first." for an empty query; `No issues match “<query>”.` when there are none; otherwise `Found <n> issue.` or `Found <n> issues.`.

`show_week({ date })`: a `date` that isn't valid refuses with `“<date>” isn't a date. Use YYYY-MM-DD.`. The week is `D.mondayOf(date || D.localDate())`, read through `ctx.weekView(monday)`. `data` is:

```text
{ monday, sunday, today, dailyTarget, workDays: ['Mon', …],
  days: [{ date, weekday, workDay, minutes,
           entries: [{ key?, issue, summary, minutes, type, note, status, byClaude?, sendError? }] }],
  notSent, timer: { issue, since: 'YYYY-MM-DD HH:MM' } | null, youtrackError? }
```

- `status` is `'in YouTrack'` (synced), `'not sent yet'` (draft), `'changed, not sent'` (edited) or `'will be removed'` (deleted).
- Only an entry with `byClaude` true gets a `key` (its `d:` key) and `byClaude: true`. Leave both out otherwise.
- A day's `minutes` leave out entries that will be removed.
- `workDays` maps `settings.workDays` (0 is Sunday) to day names in week order.
- `since` is the timer's start in local time.

The sentence is `Week of <monday> to <sunday>: <duration(total)> in total.`, with `, <n> change not sent yet.` or `, <n> changes not sent yet.` in place of the final period when there are unsent changes. When `ytError` is set, add ` YouTrack couldn't be read (<ytError>), so only drafts are listed.`.

- [ ] **Step 5: Run the tests**

Run: `node --test test/mcp.test.js`, then `npm test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add lib/app.js lib/claude.js test/mcp.test.js
git commit -m "Let Claude find issues and read a week" -m "find_issues searches like Add issue does and gives each project's work types and your default. show_week gives each day's total and entries, in YouTrack or not sent yet. When YouTrack refuses the token, or Finito isn't connected yet, Claude gets a sentence it can pass on."
```

---

### Task 3: Let Claude add time

**Files:**
- Modify: `lib/dates.js`: `isDate` also requires the date to come back unchanged from `new Date(s + 'T00:00:00Z').toISOString().slice(0, 10)`.
- Modify: `lib/app.js`: move the type choice in `POST /api/entries` into `typeFor(issue, type, hints)` and have the route use it. `draftEntry` and the draft items of `GET /api/pending` gain `byClaude: d.claude === 'own'`. Add `typeFor` to `ctx`.
- Modify: `lib/claude.js`: `add_time` and the field checks.
- Test: `test/mcp.test.js`

**Interfaces:**
- Consumes: `ctx.getIssue`, `ctx.weekView`, `ctx.settings`, `ctx.url` (Tasks 1 and 2); `duration` (Task 1); `explain` (Task 2).
- Produces, `lib/app.js` → `ctx`: `typeFor(issue: SlimIssue, type: string | null | undefined, hints?: string[]) → Promise<string | null>`. Undefined or `''` gives the first of `hints` the project has, else the project's default, else null. `null` gives null. Text gives `resolveType(issue, type).name`, which throws a 400 with the "has no … work type" message.
- Produces, `lib/claude.js`: `minutesOf(v)`, `dateOf(v)` (undefined is today) and `noteOf(v)` (undefined is `''`, cut at 4000). Each returns the value or throws an `Error` with `httpStatus: 400` and the wording below. `readEntry(raw, ctx) → Promise<{ issue: SlimIssue, date, minutes, type, text }>` checks the issue first, then minutes, date, type and note.
- Produces, `state.json`: add_time's drafts are `{ key, issue, date, minutes, type, text, createdAt, claude: 'own' }`.
- Produces, `data`: `{ added: [{ key: 'd:<n>', issue, summary, date, minutes, type, note }], warnings? }`.

Wording: a missing issue is "Give the issue ID, like APP-1207."; minutes "Minutes have to be a whole number from 1 to 1440 (90 for 1h 30m)."; a date `“<value>” isn't a date. Use YYYY-MM-DD.`; a note "The note has to be text."; `entries` that isn't an array of 1 to 50 "Give 1 to 50 entries."

- [ ] **Step 1: Write the failing tests**

```js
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
```

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `node --test test/mcp.test.js`
Expected: the new tests FAIL ("Not built yet.", and `isDate('2026-02-30')` is true).

- [ ] **Step 3: Fix `isDate`, extract `typeFor`, expose `byClaude`**

As described under **Files**. `POST /api/entries` keeps its behavior (the existing tests in `test/api.test.js` cover it).

- [ ] **Step 4: Implement `add_time`**

1. Check every entry with `readEntry`. A problem with `httpStatus` 400 or 404 is collected as `Entry <n>: <message>`. Any other error stops at once: `Nothing was added. <explain(e)>`.
2. With problems, refuse with `Nothing was added. ` and the problems joined by a space.
3. Collect warnings in entry order. `<ISSUE> already had <duration> on <date>.` when that issue had time that day before this call: read each week involved through `ctx.weekView`, leave out entries that will be removed, and skip this warning if `weekView` fails. `<ISSUE> on <date>: <m> minute is very short. Minutes are whole minutes, not hours.` (`minutes` when m isn't 1) when m is under 15.
4. Write all the drafts in one `store.update`, with keys from `st.seq++` and `claude: 'own'`.
5. The sentence: `Added a draft (<duration>) to Finito. It isn't in YouTrack until the user submits it in Finito at <url>.`, or `Added <n> drafts (<duration of all>) to Finito. They aren't in YouTrack until the user submits them in Finito at <url>.`. `data` is `{ added }`, plus `warnings` when there are any.

- [ ] **Step 5: Run the tests**

Run: `node --test test/mcp.test.js`, then `npm test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add lib/dates.js lib/app.js lib/claude.js test/mcp.test.js
git commit -m "Let Claude add time as drafts" -m "add_time checks every entry first and adds nothing if one is wrong. Its drafts are marked as Claude's, and it warns when a day already has time on that issue, or when a time looks like hours given as minutes. A date like 2026-02-30 is no longer a date anywhere in Finito."
```

---

### Task 4: Let Claude fix and remove its own drafts, and send only what the user saw

**Files:**
- Modify: `lib/app.js`:
  - `const sending = new Set()` (bare draft keys) next to the caches, added to `ctx`.
  - `PATCH /api/entries/:key` sets `claude: 'taken'` on a draft that was `'own'` when the patch actually changes its date, minutes, type or note.
  - `submitOne(c, key, expect)`: `POST /api/submit/:key` passes `body.expect`. The draft's key goes into `sending` right after the `expect` check, before the first `await`, and leaves it in a `finally`.
- Modify: `lib/claude.js`: `fix_time`, `remove_time`, `ownDraft`.
- Modify: `test/mock-youtrack.js`: `state.createDelayMs` (default 0), awaited after reading the body of a work item create.
- Test: `test/mcp.test.js`

**Interfaces:**
- Consumes: `minutesOf`, `dateOf`, `noteOf`, `ctx.typeFor`, `ctx.getIssue`, `explain`, `duration` (Tasks 1 to 3).
- Produces, `POST /api/submit/:key` with body `{ expect?: { issue, date, minutes, type, text } }`. A draft that no longer matches `expect` answers `{ ok: false, changed: true, error }`, and the error isn't stored on the draft. `error` is "Claude changed this after you opened Submit. Check it and send again." while the draft is Claude's, and "This changed after you opened Submit. Check it and send again." otherwise. A draft that's gone answers `{ ok: true, skipped: true }`, as today. Matching compares issue, date, minutes, `type || null` and `text || ''`.
- Produces, `lib/claude.js`: `ownDraft(state, key) → draft`, or it throws. A `y:` key, or a draft without `claude`: "That isn't a draft Claude added." No such draft: "That draft is gone: it was removed or sent." `claude: 'taken'`: "The user changed this draft in Finito, so it's theirs now. Ask them to change it there." In `ctx.sending`: "Finito is sending this draft to YouTrack right now." Keys may come as `d:31` or `31`.

- [ ] **Step 1: Write the failing tests**

```js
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
```

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `node --test test/mcp.test.js`
Expected: the new tests FAIL ("Not built yet.", and `expect` is ignored).

- [ ] **Step 3: Ownership, `expect` and the send lock in `lib/app.js`, and the delay in the mock**

As described under **Files** and **Interfaces**.

- [ ] **Step 4: Implement `fix_time` and `remove_time`**

`fix_time(args)`:

1. `ownDraft`.
2. At least one of `minutes`, `date`, `type`, `note` must be given, or refuse with "Say what to change: minutes, date, type or note."
3. Check the given fields. `type` goes through `ctx.typeFor(await ctx.getIssue(d.issue), args.type)`.
4. Call `ownDraft` again right before writing, because the awaits may have let a send or a user change in.
5. Apply the changes, clear `error`, save.

The sentence is `Changed the draft <key>: <ISSUE> on <date>, <duration>[, <type>]. It isn't in YouTrack until the user submits it in Finito at <url>.`, and `data` is `{ draft: { key, issue, summary, date, minutes, type, note } }`.

`remove_time(args)`: `keys` must be 1 to 50 strings, or refuse with "Give 1 to 50 keys." Run `ownDraft` for each key. If any refuses, refuse with `Nothing was removed. ` followed by `<key>: <reason>` for each, joined by a space. Otherwise remove them all in one `store.update`. The sentence is `Removed a draft from Finito.` or `Removed <n> drafts from Finito.`, and `data` is `{ removed: [{ key, issue, date, minutes }] }`.

- [ ] **Step 5: Run the tests**

Run: `node --test test/mcp.test.js`, then `npm test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add lib/app.js lib/claude.js test/mock-youtrack.js test/mcp.test.js
git commit -m "Let Claude fix and remove its own drafts" -m "fix_time and remove_time work only on drafts Claude added. A draft you change in Finito becomes yours, and Claude can't touch a draft while it's being sent. Submit now sends what the sheet showed: a draft that changed after you opened it is held back with the reason."
```

---

### Task 5: Tell the page what Claude did

**Files:**
- Modify: `lib/app.js`: the feed, `changed(kind, drafts)`, `GET /api/changes`, and `stop()`. Add `changed` to `ctx`.
- Modify: `lib/claude.js`: add_time, fix_time and remove_time call `ctx.changed` after writing.
- Test: `test/mcp.test.js`

**Interfaces:**
- Produces, `lib/app.js`: `changed(kind: 'added' | 'changed' | 'removed', drafts: Array<{ key: string, issue, date, minutes }>)`, with bare keys like `'31'` as `undoDrafts` takes them. It appends `{ rev, kind, by: 'claude', drafts }` (rev counts from 1, and the last 100 events are kept) and wakes waiting requests.
- Produces, `GET /api/changes?after=<rev>` → `{ rev, events }`:
  - with events newer than `after`, it answers at once with them;
  - when `after` is missing, isn't a whole number, or is above `rev`, it answers `{ rev, events: [] }` at once;
  - otherwise it waits for the next change, 25 s, the client leaving (`req` `close`), or `stop()`, then answers with what's newer.
- Produces, `stop()`: wakes waiting requests, closes the server, and 100 ms later calls `server.closeAllConnections()` (an unref'd timer).

- [ ] **Step 1: Write the failing tests**

```js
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
```

- [ ] **Step 2: Run the tests to make sure they fail**

Run: `node --test test/mcp.test.js`
Expected: FAIL with 404 "No such endpoint." for `/api/changes`.

- [ ] **Step 3: Implement the feed, the route and `stop()`, and call `ctx.changed` from the tools**

As described under **Interfaces**. `added` events carry the new drafts. `changed` and `removed` events carry the draft's values after the change, or at removal.

- [ ] **Step 4: Run the tests**

Run: `node --test test/mcp.test.js`, then `npm test`
Expected: all pass, and `npm test` doesn't hang at the end.

- [ ] **Step 5: Commit**

```bash
git add lib/app.js lib/claude.js test/mcp.test.js
git commit -m "Tell the page when Claude changes drafts" -m "GET /api/changes waits until Claude adds, fixes or removes a draft, and answers with what happened. Stopping Finito ends a waiting request at once."
```

---

### Task 6: Show Claude's drafts in the page

**Files:**
- Modify: `public/parse.js`: `claudeToast`.
- Modify: `public/app.js`: Main (listen and announce), CellEditor, ItemRow, SubmitSheet.
- Modify: `public/app.css`: `.change.s-gone`.
- Test: `test/parse.test.mjs`

**Interfaces:**
- Consumes: `GET /api/changes` (Task 5); `byClaude` on `/api/week` entries and `/api/pending` items (Task 3); `expect`, `changed` and `skipped` from `POST /api/submit/:key` (Task 4).
- Produces, `public/parse.js`: `claudeToast(events, shownDates: string[]) → { msg: string, undo: string[] } | null`. It walks the events in order, keyed by draft key. An add records the draft. A later change of a key added in this batch updates its values, and a later removal drops it. Changes and removals of other keys are recorded as such. Any adds give the add message, with `undo` as their keys. Otherwise any removals give the removal message, otherwise any changes give the change message, otherwise null. An add message ends in ` (another week)` when any of its drafts is outside `shownDates`.

- [ ] **Step 1: Write the failing test**

In `test/parse.test.mjs`, import `claudeToast` and add:

```js
test('what Claude did, in one toast', () => {
  const ev = (rev, kind, ...drafts) => ({ rev, kind, by: 'claude', drafts: drafts.map(([key, issue, date, minutes]) => ({ key, issue, date, minutes })) });
  const a = ['31', 'APP-1207', '2026-10-28', 90];
  const b = ['32', 'DS-41', '2026-10-29', 30];
  assert.deepEqual(claudeToast([ev(1, 'added', a)], dates), { msg: 'Claude added 1h 30m to APP-1207', undo: ['31'] });
  assert.deepEqual(claudeToast([ev(1, 'added', a, b)], dates), { msg: 'Claude added 2h in 2 entries', undo: ['31', '32'] });
  assert.deepEqual(claudeToast([ev(1, 'added', ['33', 'APP-1207', '2026-11-04', 60])], dates), { msg: 'Claude added 1h to APP-1207 (another week)', undo: ['33'] });
  assert.deepEqual(claudeToast([ev(1, 'added', a), ev(2, 'changed', ['31', 'APP-1207', '2026-10-28', 60])], dates), { msg: 'Claude added 1h to APP-1207', undo: ['31'] });
  assert.equal(claudeToast([ev(1, 'added', a), ev(2, 'removed', a)], dates), null);
  assert.deepEqual(claudeToast([ev(1, 'changed', a)], dates), { msg: 'Claude changed a draft on APP-1207', undo: [] });
  assert.deepEqual(claudeToast([ev(1, 'changed', a, b)], dates), { msg: 'Claude changed 2 drafts', undo: [] });
  assert.deepEqual(claudeToast([ev(1, 'removed', a)], dates), { msg: 'Claude removed a draft on APP-1207', undo: [] });
  assert.deepEqual(claudeToast([ev(1, 'changed', a), ev(2, 'removed', b)], dates), { msg: 'Claude removed a draft on DS-41', undo: [] });
  assert.deepEqual(claudeToast([ev(1, 'removed', a, b)], dates), { msg: 'Claude removed 2 drafts', undo: [] });
  assert.equal(claudeToast([], dates), null);
});
```

- [ ] **Step 2: Run it to make sure it fails**

Run: `node --test test/parse.test.mjs`
Expected: FAIL, because `claudeToast` isn't exported.

- [ ] **Step 3: Implement `claudeToast` in `public/parse.js`, using `fmt`**

- [ ] **Step 4: Run it**

Run: `node --test test/parse.test.mjs`
Expected: PASS.

- [ ] **Step 5: Listen for Claude's changes in Main**

Next to the other hooks, above the early return:

- `heard = useRef([])` and `announceRef = useRef(null)`.
- An effect that keeps asking `/changes`: first without `after` (that answer only sets `rev`), then `?after=<rev>`. New events go into `heard`, and `announceRef.current()` runs when `document.visibilityState === 'visible'`. On an error it waits 5 s and asks again. It stops when the component unmounts.
- The visibility effect calls `announceRef.current()` in place of `load(w.monday)` when `heard` holds events.

In the render body, after `undoDrafts`:

```js
announceRef.current = async () => {
  const events = heard.current.splice(0);
  const w = await load(weekRef.current.monday);
  const t = claudeToast(events, (w || weekRef.current).dates);
  if (t) flash(t.msg, 'info', t.undo.length ? { label: 'Undo', fn: undoDrafts(t.undo) } : null);
};
```

- [ ] **Step 6: "from Claude", and an editor that writes only what you changed**

- Next to `STATUS_TEXT`: `const statusText = (e) => STATUS_TEXT[e.status] + (e.byClaude ? ' · from Claude' : '');`. Use it in the CellEditor foot and in ItemRow's dot `title`.
- In CellEditor: `const unchanged = () => !!item && !hasInitial && textRef.current === start;`. `commit()` returns `true` without calling `onCommit` when `unchanged()`, after `flushNote()` and the removed check. Tab and the arrows pass `unchanged() ? null : value()` to `onMove`, and Main's `onMove` returns `true` without `commitCell` when the text is `null`.

- [ ] **Step 7: The Submit sheet**

- `write()` sends `{ expect: { issue, date, minutes, type, text } }` for items with `change === 'new'`.
- A row's state is `gone` when the result has `skipped`. Its aria label is "Not sent", and under the issue line it says, muted and small, "Removed meanwhile" for a new item and "Nothing to send anymore" otherwise.
- An item with `byClaude` shows a muted, small "From Claude" line under the issue line, unless it's gone or failed.
- `okCount` leaves out skipped results. When anything failed or is gone, the done subtitle is `<okCount> of <n> in YouTrack`; otherwise it stays as today.
- `public/app.css`: `.change.s-gone { color: var(--ink-3); }`, next to `.change.s-failed`.

- [ ] **Step 8: Run the tests**

Run: `npm test`
Expected: all pass.

- [ ] **Step 9: Check it in the demo, in Chrome**

Start `node scripts/demo.js` in the background and open `http://localhost:5179` in Chrome (Claude in Chrome). Send tool calls with:

```bash
mcp() { curl -s -X POST http://127.0.0.1:5179/mcp -H 'Content-Type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}"; }
mcp add_time '{"entries":[{"issue":"APP-1221","minutes":90,"type":"Review","note":"QA notes"}]}'
```

Expected:

- (a) Within 2 s, today's APP-1221 cell shows 1h 30m as a draft, and a toast says "Claude added 1h 30m to APP-1221" with Undo. Undo removes it.
- (b) After adding it again, its editor's foot reads "Not sent yet · from Claude".
- (c) With the tab hidden, two adds (`APP-1221` 60, `DS-41` 30) give one toast when you come back: "Claude added 1h 30m in 2 entries".
- (d) With the editor open on a Claude draft, `fix_time` it to 30 and click outside the editor. `curl -s -H 'X-Finito: 1' http://127.0.0.1:5179/api/week` still shows 30 for it, with `byClaude: true`.
- (e) In Submit, Claude's items say "From Claude". `fix_time` one while the sheet is open, then Send: that row fails with "Claude changed this after you opened Submit. Check it and send again.", and the rest are sent. Add another, open Submit, `remove_time` it, then Send: its row says "Removed meanwhile".
- (f) Toast, editor foot and Submit rows also look right in the dark theme.

Stop the demo.

- [ ] **Step 10: Commit**

```bash
git add public/parse.js public/app.js public/app.css test/parse.test.mjs
git commit -m "Show Claude's drafts in the week and the Submit sheet" -m "An open Finito hears when Claude adds, fixes or removes drafts, reloads the week and says so in a toast, with Undo for what Claude added. Changes made while the tab was hidden are announced when you come back. Claude's drafts say \"from Claude\" in the editor and in Submit. An editor left open no longer writes its old value back over a draft that changed meanwhile."
```

---

### Task 7: README, and the real thing

**Files:**
- Modify: `README.md`

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Write the README**

Add after "Calendar and GitHub (optional)":

````markdown
## Connect Claude

Claude can put time into Finito for you: "log 1h30 on APP-1207 for yesterday's review", or "add what we just worked on". It lands as drafts, like time you type, and nothing reaches YouTrack until you press Submit.

While Finito is running, it answers Claude Code at `http://127.0.0.1:5178/mcp`. Connect it once:

```sh
claude mcp add --scope user --transport http finito http://127.0.0.1:5178/mcp
```

Claude can find issues and read a week, so it picks the right issue and doesn't log a day twice. It can add time, one entry or a week at a time, and fix or remove drafts it added. It can't submit, or touch time you typed or anything already in YouTrack. Change one of Claude's drafts and it's yours. Its drafts say "from Claude" in the editor and in Submit, and an open Finito tells you what Claude added, with Undo.

- Start Finito before you ask. If Claude can't reach it, start Finito and reconnect from `/mcp` in Claude Code.
- With `FINITO_PORT` set, use that port in the address.
- If YouTrack's own MCP server is connected too, deny its `log_work` tool, so time only goes through Finito: add `"mcp__youtrack__log_work"` to `permissions.deny` in `~/.claude/settings.json`, with your name for that server in place of `youtrack`.
- To try it without touching YouTrack, run `npm run demo` and connect `http://127.0.0.1:5179/mcp`.
````

Also:

- **Safety**: "Claude reaches Finito at `/mcp`, which refuses browsers, can't submit, and changes only drafts Claude added."
- **Where your data lives**: `data/state.json` holds "drafts (and which ones Claude added)".
- **Development**: name `lib/mcp.js` (the MCP endpoint), `lib/claude.js` (Claude's tools) and `test/mcp.test.js`.

- [ ] **Step 2: Run the tests**

Run: `npm test`
Expected: all pass.

- [ ] **Step 3: End to end with Claude Code, against the demo**

Start `node scripts/demo.js` in the background and open `http://localhost:5179` in Chrome. Then, with the config file from Task 1, Step 7:

```bash
claude -p "Use the finito-demo tools. Log 1h 30m on APP-1221 for today as Review, with the note 'QA notes'. Then tell me what today adds up to." --mcp-config "$TMP/finito-demo-mcp.json" --strict-mcp-config --allowedTools "mcp__finito-demo__find_issues,mcp__finito-demo__show_week,mcp__finito-demo__add_time" --output-format json
```

Expected:

- `result` says the time is waiting in Finito for the user to submit, not that it's logged in YouTrack.
- `data-demo/state.json` has a draft with `issue: 'APP-1221'`, `minutes: 90`, `type: 'Review'`, `text: 'QA notes'`, `claude: 'own'`.
- The open page shows the toast.

Stop the demo.

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "Explain how to connect Claude" -m "How to connect Claude Code, what Claude can and can't do in Finito, and how to keep YouTrack's own MCP server from logging time around it."
```

- [ ] **Step 5: Hand over**

Ask the user before each of these, since both change their own Claude settings:

- Connect Finito: `claude mcp add --scope user --transport http finito http://127.0.0.1:5178/mcp`.
- Add `mcp__youtrack__log_work` to `permissions.deny` in `~/.claude/settings.json`.

Once it's connected, check in a new session in the desktop app's Code tab that `finito` connects. That covers the desktop app side of the Origin check from Task 1, Step 7, and the same fallback applies.
