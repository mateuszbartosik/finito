'use strict';

// MCP over Streamable HTTP, answered with plain JSON. No sessions: a restart of Finito
// doesn't break a connected client.

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const INSTRUCTIONS = "Finito is the user's timesheet for YouTrack, running on their computer. Time you add becomes drafts in Finito. Nothing reaches YouTrack until the user reviews the week in Finito and presses Submit, so after adding time, say it's waiting in Finito, never that it's logged in YouTrack. Log time with add_time rather than any tool that writes work items to YouTrack directly. Look at the week with show_week before adding, so a day isn't logged twice. You can fix or remove only drafts you added; for anything else, ask the user to change it in Finito.";

const issueField = { type: 'string', description: 'Issue ID, like APP-1207.' };
const minutesField = { type: 'integer', minimum: 1, maximum: 1440, description: 'Whole minutes: 90 for 1h 30m.' };
const typeField = { type: ['string', 'null'], description: "Work type, or a unique start of its name. Leave it out for the project's default from Finito's settings; null for no type." };
const noteField = { type: 'string', description: 'Note on the work item.' };

const TOOLS = [
  {
    name: 'find_issues',
    title: 'Find issues',
    description: "Find YouTrack issues to log time on: by ID, by words from the title, or with a YouTrack search. Leave the query empty for the user's unresolved issues, most recently updated first. Also gives each project's work types and the user's default type.",
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'An issue ID like APP-1207, words from its title, or a YouTrack search.' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'show_week',
    title: 'Show a week',
    description: "Show a week in Finito: each day's total and entries, in YouTrack or not sent yet, with the daily target and work days. Look before adding time, so a day isn't logged twice. Drafts Claude added carry the key that fix_time and remove_time take.",
    inputSchema: {
      type: 'object',
      properties: { date: { type: 'string', description: 'Any day of the week, as YYYY-MM-DD. Leave it out for this week.' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'add_time',
    title: 'Add time to Finito',
    description: 'Add time to Finito as drafts. Nothing reaches YouTrack until the user reviews the week in Finito and presses Submit. Several entries can go in one call; if any of them is wrong, nothing is added.',
    inputSchema: {
      type: 'object',
      properties: {
        entries: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              issue: issueField,
              minutes: minutesField,
              date: { type: 'string', description: "YYYY-MM-DD in the user's time zone. Leave it out for today." },
              type: typeField,
              note: noteField,
            },
            required: ['issue', 'minutes'],
            additionalProperties: false,
          },
        },
      },
      required: ['entries'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'fix_time',
    title: 'Fix a draft Claude added',
    description: "Change a draft Claude added, while the user hasn't changed or sent it. Give its key and only what changes.",
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: "The draft's key, from add_time or show_week." },
        minutes: minutesField,
        date: { type: 'string', description: "YYYY-MM-DD in the user's time zone." },
        type: typeField,
        note: noteField,
      },
      required: ['key'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  {
    name: 'remove_time',
    title: 'Remove drafts Claude added',
    description: "Remove drafts Claude added, while the user hasn't changed or sent them. If any of them can't be removed, nothing is removed.",
    inputSchema: {
      type: 'object',
      properties: {
        keys: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string' }, description: 'Keys of drafts, from add_time or show_week.' },
      },
      required: ['keys'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
];

function duration(minutes) {
  const v = Math.round(minutes);
  if (!v) return '0m';
  const h = Math.floor(v / 60);
  const m = v % 60;
  if (h && m) return `${h}h ${m}m`;
  return h ? `${h}h` : `${m}m`;
}

function createMcpHandler({ version, readJson, call }) {
  const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  function sendJson(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  function sendText(res, status, text, headers = {}) {
    res.writeHead(status, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, headers));
    res.end(text);
  }

  async function callTool(id, params) {
    if (!TOOLS.some((t) => t.name === params.name)) return failure(id, -32602, `Unknown tool “${params.name}”.`);
    let content;
    let isError = false;
    try {
      const r = await call(params.name, params.arguments || {});
      content = r.data === undefined ? r.text : `${r.text}\n\n${JSON.stringify(r.data, null, 2)}`;
    } catch (e) {
      content = e.message || String(e);
      isError = true;
    }
    return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: content }], isError } };
  }

  async function answer(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return failure(null, -32600, 'Invalid Request');
    if (typeof msg.method !== 'string' || msg.id === undefined) return null;
    const params = msg.params || {};
    const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    switch (msg.method) {
      case 'initialize':
        return ok({
          protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'finito', title: 'Finito', version },
          instructions: INSTRUCTIONS,
        });
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: TOOLS });
      case 'tools/call':
        return callTool(msg.id, params);
      default:
        return failure(msg.id, -32601, 'Method not found');
    }
  }

  return async function handle(req, res) {
    try {
      if (req.method !== 'POST') return sendText(res, 405, 'Finito answers MCP with POST.', { Allow: 'POST' });
      // Browsers always send Origin on a POST; MCP clients don't. No web page may drive this.
      if (req.headers.origin) return sendText(res, 403, "Finito's MCP endpoint doesn't answer browsers.");
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return sendText(res, 415, 'Send JSON.');
      const asked = req.headers['mcp-protocol-version'];
      if (asked && !PROTOCOL_VERSIONS.includes(asked)) return sendText(res, 400, `Finito doesn't speak MCP ${asked}.`);
      let body;
      try {
        body = await readJson(req);
      } catch (e) {
        if (e.httpStatus === 413) return sendText(res, 413, e.message);
        return sendJson(res, 400, failure(null, -32700, 'Parse error'));
      }
      const batch = Array.isArray(body);
      const answers = [];
      for (const msg of batch ? body : [body]) {
        const a = await answer(msg);
        if (a) answers.push(a);
      }
      if (!answers.length) {
        res.writeHead(202, { 'Cache-Control': 'no-store' });
        return res.end();
      }
      return sendJson(res, 200, batch ? answers : answers[0]);
    } catch (e) {
      console.error(e);
      if (!res.headersSent) sendJson(res, 500, failure(null, -32603, 'Internal error'));
      else res.end();
    }
  };
}

module.exports = { PROTOCOL_VERSIONS, INSTRUCTIONS, TOOLS, duration, createMcpHandler };
