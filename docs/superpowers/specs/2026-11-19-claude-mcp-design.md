# Claude adds drafts to Finito (MCP)

Design · 2026-11-19

## Why

Logging time means leaving the conversation you're in and typing it again in Finito. With an MCP endpoint, Claude can put time into Finito from a sentence ("log 1h30 on APP-1207 for yesterday's review") or from what it already knows, such as the issue a coding session was about. Finito stays the only way time reaches YouTrack: the user reviews the week and presses Submit.

## Goals

- Claude adds time to Finito as ordinary drafts: one entry, or a whole week in one call.
- Claude can fix or remove drafts it added, until the user changes or submits them.
- Claude can find issues and read a week, so it picks the right issue and doesn't log a day twice.
- An open Finito page shows Claude's drafts as they arrive, marked as Claude's.

## Non-goals

- Submitting, or writing anything else to YouTrack.
- Changing or removing time the user typed, or anything already in YouTrack.
- Timers, settings, suggestions, calendar and GitHub, Add issue rows, connecting YouTrack.
- Working while Finito is closed.
- Claude Desktop's chat and Cowork tabs. They'd need a bridge program to reach a local address.

## Anti-goals

It has failed, even if it works, when:

- anything Claude does reaches YouTrack without the user pressing Submit;
- Claude overwrites or removes time the user typed;
- Claude says time is logged when it's only a draft;
- a web page in the browser can drive the endpoint;
- the week gets noisier for someone who never connects Claude.

## Constraints

- No dependencies and no build step, like the rest of Finito, so the MCP protocol is written by hand. Node 20+, tests with `node --test`.
- The same guards as the API: 127.0.0.1 only, Host and Origin checks.
- Tokens and the calendar address never appear in a tool result.
- Text the user reads is in Finito's voice: plain and short.

## Approaches

1. **Inside Finito.** Finito answers MCP at `http://localhost:5178/mcp`, the way WebStorm offers its MCP server. One process, and every check the bar already does. Works only while Finito is running, and only from Claude Code (the desktop app's Code tab and the terminal).
2. **A program Claude starts.** `node mcp.js` for each Claude session, driving Finito's API and running Finito itself when it's closed. Works with Finito closed and in Claude Desktop's chat, but needs hosting and a hand-over between processes, and a Finito that Claude started stops with the session.
3. **A drop folder** that Finito reads when it next opens. Works with Finito closed, but Claude can't see or fix its drafts until then, and issue checks would happen in two places. Dropped.

Picked: 1.

## Decided by the user

- Claude's time lands as drafts, the same blue "not sent yet" entries as typed ones. There is no submit tool.
- Claude adds drafts, and fixes or removes only drafts it added.
- The endpoint lives inside Finito.

## Design

### The endpoint

- `POST /mcp` speaks MCP over Streamable HTTP and answers with plain JSON, never an event stream. It's stateless (no session IDs), so restarting Finito doesn't break a connected Claude.
  - A message with only notifications or responses gets `202 Accepted` and no body.
  - `GET` and `DELETE` get `405`.
- Methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`. Any other method gets JSON-RPC error `-32601`; an unknown tool gets `-32602`.
- `initialize` echoes the client's protocol version when Finito knows it (2025-11-25, 2025-06-18, 2025-03-26), and otherwise answers with the newest. It returns `capabilities: { tools: {} }`, `serverInfo` (`finito` and the version in package.json) and the instructions below. A request whose `MCP-Protocol-Version` header names a version Finito doesn't know gets `400`.
- Guards, on top of today's Host and Origin checks:
  - refuse any request that carries an `Origin` header, since no browser page should talk to `/mcp`;
  - require `Content-Type: application/json` on POST.

  `/mcp` doesn't need the `X-Finito` header. That header exists to stop browsers, and MCP clients don't send it.
- Never answer `401`. Claude Code reads a 401 as "this server wants an OAuth sign-in". When YouTrack turns the token down, the tool returns an error result that says so.
- Tool failures (unknown issue or type, YouTrack not connected or unreachable, not Claude's draft) come back as tool results with `isError: true` and a sentence Claude can act on, not as protocol errors.

### Instructions sent to Claude

> Finito is the user's timesheet for YouTrack, running on their computer. Time you add becomes drafts in Finito. Nothing reaches YouTrack until the user reviews the week in Finito and presses Submit, so after adding time, say it's waiting in Finito, never that it's logged in YouTrack. Log time with add_time rather than any tool that writes work items to YouTrack directly. Look at the week with show_week before adding, so a day isn't logged twice. You can fix or remove only drafts you added; for anything else, ask the user to change it in Finito.

### Tools

Every result starts with a sentence Claude can pass on, then the data as JSON. Dates are `YYYY-MM-DD` in this computer's time zone, and durations are whole minutes. Results that add or change time end with where to review and submit (`http://localhost:<port>`).

**find_issues** (read-only)

- `query` (optional): an issue ID, words from a title, or a YouTrack search. Empty: the user's unresolved issues, most recently updated first, as Add issue shows them.
- Returns up to 15 issues (ID, summary, project, resolved), and for each of their projects the work types and the user's default type from Settings.

**show_week** (read-only)

- `date` (optional, default today): any day of the week.
- Returns each day with its total and its entries: issue, summary, minutes, type, note, and status (in YouTrack, not sent yet, changed and not sent, will be removed). Claude's own drafts carry their key; other entries don't. Also: the daily target, work days, how many changes aren't sent, a running timer, and YouTrack's error when the week couldn't be read (drafts are still listed).

**add_time**

- `entries`: 1 to 50 of `{ issue, minutes, date?, type?, note? }`. `date` defaults to today. `type` takes a work type's name or a unique start of it; left out, it's the project's default from Settings; `null` means no type.
- All or nothing: every entry is checked first (the issue exists, the type exists in its project, minutes are 1 to 1440, the date is valid). If any fails, nothing is added and the error lists each problem with its entry number.
- Adds drafts marked as Claude's.
- Warns, without refusing, when an issue already had time on that day (in YouTrack or as a draft) before this call.
- Returns the new drafts with their keys.

**fix_time**

- `key`, plus any of `minutes`, `date`, `type`, `note`, with the same checks as add_time.
- Only Claude's drafts (see Ownership). Returns the draft as it is now.

**remove_time**

- `keys`: 1 to 50. All or nothing, and only Claude's drafts.

Annotations: find_issues and show_week are read-only; fix_time and remove_time are destructive; remove_time is idempotent.

### Ownership

- add_time marks each draft as Claude's.
- Any change the user makes to it in Finito (time, type, note, day) makes it theirs: the mark goes, and fix_time and remove_time refuse it. A default type that Settings fills in doesn't count as the user's change.
- Claude loses a draft once YouTrack accepts it. While Finito is sending it, fix_time and remove_time refuse it.
- A refusal says why, for example: "The user changed this draft in Finito, so it's theirs now. Ask them to change it there." / "That isn't a draft Claude added." / "That draft is gone: it was removed or sent." / "Finito is sending this draft right now."

### Submitting

What gets sent is what the user reviewed:

- Each send from the Submit sheet carries the values the sheet showed. If the draft changed since (Claude fixed it), it isn't sent, and the sheet flags it: "Claude changed this after you opened Submit. Check it and send again."
- A draft Claude removed while the sheet was open shows as removed meanwhile, not as sent.
- Drafts Claude adds while the sheet is open aren't part of this send. They wait for the next one.

### In Finito

- Claude's drafts look like any draft in the week: blue, with the dot.
- The cell editor's status reads "Not sent yet · from Claude".
- The Submit sheet marks Claude's new items as from Claude.
- An open page picks up Claude's changes within a second or two, without a reload and without disturbing an open editor, and says so in a toast:
  - added: "Claude added 1h 30m to APP-1207" or "Claude added 6h in 4 entries", with Undo, which removes those drafts; "(another week)" when they're outside the week on screen, as the bar does;
  - fixed or removed: "Claude changed a draft on APP-1207" or "Claude removed 2 drafts", without Undo.
- Changes Claude made while the tab was hidden are announced once, when the user comes back.
- Today the page reloads the week only when you come back to its tab, so this needs a way for the page to hear about changes.

### README

A "Connect Claude" section:

```sh
claude mcp add --scope user --transport http finito http://127.0.0.1:5178/mcp
```

The address is 127.0.0.1 rather than localhost because Finito listens on IPv4 only, and a client may try IPv6 first for localhost.

Then: an example of what to say, what Claude can and can't do, that Finito has to be running (start it, then reconnect from `/mcp`), the other port when `FINITO_PORT` is set, and a suggestion: if YouTrack's own MCP server is connected too, deny its `log_work` tool so time only goes through Finito. Also a line under Safety about `/mcp`, and how to try it against `npm run demo` at `http://localhost:5179/mcp`.

### Tests

A new `test/mcp.test.js` against the mock YouTrack:

- initialize and version negotiation, notifications answered with 202, tools/list, an unknown method and tool, GET and DELETE answered with 405;
- guards: an Origin header, another Host, a content type that isn't JSON;
- each tool's normal use and refusals: all-or-nothing adds, an unknown issue or type, the already-logged warning, fixing or removing a typed draft or a YouTrack item refused, a Claude draft refused once the user has changed it through the API;
- a token YouTrack turns down comes back as a tool error with HTTP 200;
- nothing under `/mcp` can submit;
- a send whose draft changed since the sheet showed it is held back, and fix_time and remove_time are refused while a draft is being sent.

### Check first

The design assumes these; check them before building on them:

- Claude Code, in the terminal and in the desktop app's Code tab, sends no `Origin` header to `/mcp`.
- Claude Code reaches `http://127.0.0.1:5178/mcp` on Windows.

## Left to the builder

- Module layout, for example the protocol and tool definitions in `lib/mcp.js`, and the tool code inside `createApp` next to the routes it shares code with.
- How a draft is marked as Claude's (for example `by: 'claude'`), and how `/api/week` and `/api/pending` expose it to the page.
- The exact JSON in tool results, the key format, and each tool's schema descriptions.
- How the page hears about changes: a long poll, polling while visible, or a stream read with `fetch` so the `X-Finito` header still applies.
- Copy beyond the strings above, in Finito's voice.

## Calls made without asking

1. Submit sends exactly what the sheet showed. A draft Claude changed after the user opened Submit is held back and flagged, and Claude can't change a draft while it's being sent.
2. Claude's drafts arrive live in an open page, with a toast and Undo.
3. Claude's drafts are marked only in the editor and the Submit sheet; in the week they look like any draft.
4. Any change the user makes to a Claude draft makes it theirs.
5. add_time and remove_time are all or nothing; add_time warns about days already logged instead of refusing.
6. Tool names: find_issues, show_week, add_time, fix_time, remove_time.
7. `/mcp` refuses browsers instead of asking for the `X-Finito` header.
8. The connect command uses 127.0.0.1, not localhost.
