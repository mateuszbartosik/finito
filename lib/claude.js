'use strict';

// The tools Claude gets through /mcp. Each returns { text, data } or throws an Error whose
// message Claude reads.

const D = require('./dates');
const { duration } = require('./mcp');

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
const STATUS = { synced: 'in YouTrack', draft: 'not sent yet', edited: 'changed, not sent', deleted: 'will be removed' };

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function explain(e) {
  if (e.status === 401) return "YouTrack turned Finito's token down. Ask the user to reconnect YouTrack in Finito's Settings.";
  if (e.httpStatus === 409) return "Finito isn't connected to YouTrack yet. Ask the user to connect it in Finito.";
  return e.message || String(e);
}

function localStamp(ms) {
  const d = new Date(ms);
  return `${D.localDate(ms)} ${D.pad(d.getHours())}:${D.pad(d.getMinutes())}`;
}

// A problem with what Claude sent, as opposed to YouTrack failing.
function problem(message) {
  return Object.assign(new Error(message), { httpStatus: 400 });
}

function minutesOf(v) {
  if (!Number.isInteger(v) || v < 1 || v > 1440) throw problem('Minutes have to be a whole number from 1 to 1440 (90 for 1h 30m).');
  return v;
}

function dateOf(v) {
  if (v === undefined) return D.localDate();
  if (!D.isDate(v)) throw problem(`“${v}” isn't a date. Use YYYY-MM-DD.`);
  return v;
}

function noteOf(v) {
  if (v === undefined) return '';
  if (typeof v !== 'string') throw problem('The note has to be text.');
  return v.slice(0, 4000);
}

async function readEntry(raw, ctx) {
  if (!raw || typeof raw.issue !== 'string' || !raw.issue.trim()) throw problem('Give the issue ID, like APP-1207.');
  const issue = await ctx.getIssue(raw.issue);
  const minutes = minutesOf(raw.minutes);
  const date = dateOf(raw.date);
  const type = await ctx.typeFor(issue, raw.type);
  return { issue, date, minutes, type, text: noteOf(raw.note) };
}

function claudeTools(ctx) {
  async function find_issues({ query }) {
    if (query !== undefined && typeof query !== 'string') throw new Error('The query has to be text.');
    const q = (query || '').trim();
    const issues = await ctx.searchIssues(q);
    const typeDefaults = ctx.settings().typeDefaults;
    const projects = {};
    for (const i of issues) {
      const p = i.project;
      if (!p || projects[p.shortName]) continue;
      let workTypes = [];
      try { workTypes = (await ctx.getTypes(p)).types.map((t) => t.name); } catch (_) { /* the issues still help */ }
      projects[p.shortName] = { name: p.name, workTypes, defaultType: typeDefaults[p.shortName] || null };
    }
    let text = `Found ${plural(issues.length, 'issue', 'issues')}.`;
    if (!q) text = "The user's unresolved issues, most recently updated first.";
    else if (!issues.length) text = `No issues match “${q}”.`;
    const list = issues.map((i) => ({ id: i.idReadable, summary: i.summary, project: i.project ? i.project.shortName : null, resolved: i.resolved }));
    return { text, data: { issues: list, projects } };
  }

  async function show_week({ date }) {
    if (date !== undefined && !D.isDate(date)) throw new Error(`“${date}” isn't a date. Use YYYY-MM-DD.`);
    const monday = D.mondayOf(date || D.localDate());
    const w = await ctx.weekView(monday);
    const summaryOf = (id) => (w.issues[id] && w.issues[id].summary) || '';
    const days = w.dates.map((d) => {
      const here = w.entries.filter((e) => e.date === d);
      return {
        date: d,
        weekday: DAY_NAMES[D.weekday(d)],
        workDay: w.settings.workDays.includes(D.weekday(d)),
        minutes: here.filter((e) => e.status !== 'deleted').reduce((a, e) => a + e.minutes, 0),
        entries: here.map((e) => Object.assign(
          e.byClaude ? { key: e.key } : {},
          { issue: e.issue, summary: summaryOf(e.issue), minutes: e.minutes, type: e.type || null, note: e.text || '', status: STATUS[e.status] },
          e.byClaude ? { byClaude: true } : {},
          e.error ? { sendError: e.error } : {},
        )),
      };
    });
    const total = days.reduce((a, d) => a + d.minutes, 0);
    let text = `Week of ${monday} to ${w.dates[6]}: ${duration(total)} in total`;
    text += w.pending ? `, ${plural(w.pending, 'change', 'changes')} not sent yet.` : '.';
    if (w.ytError) text += ` YouTrack couldn't be read (${w.ytError}), so only drafts are listed.`;
    const data = {
      monday,
      sunday: w.dates[6],
      today: w.today,
      dailyTarget: w.settings.dailyTargetMinutes,
      workDays: WEEK_ORDER.filter((n) => w.settings.workDays.includes(n)).map((n) => DAY_NAMES[n]),
      days,
      notSent: w.pending,
      timer: w.timer ? { issue: w.timer.issue, since: localStamp(w.timer.startedAt) } : null,
    };
    if (w.ytError) data.youtrackError = w.ytError;
    return { text, data };
  }

  async function add_time({ entries }) {
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > 50) throw new Error('Give 1 to 50 entries.');
    const checked = [];
    const problems = [];
    for (const [i, raw] of entries.entries()) {
      try {
        checked.push(await readEntry(raw, ctx));
      } catch (e) {
        if (e.httpStatus !== 400 && e.httpStatus !== 404) throw new Error(`Nothing was added. ${explain(e)}`);
        problems.push(`Entry ${i + 1}: ${e.message}`);
      }
    }
    if (problems.length) throw new Error(`Nothing was added. ${problems.join(' ')}`);
    const warnings = await warningsFor(checked);
    const added = [];
    ctx.store.update((st) => {
      for (const e of checked) {
        const key = String(st.seq++);
        const issue = e.issue.idReadable;
        st.drafts.push({ key, issue, date: e.date, minutes: e.minutes, type: e.type, text: e.text, createdAt: Date.now(), claude: 'own' });
        added.push({ key: 'd:' + key, issue, summary: e.issue.summary, date: e.date, minutes: e.minutes, type: e.type, note: e.text });
      }
    });
    const total = duration(checked.reduce((a, e) => a + e.minutes, 0));
    const text = added.length === 1
      ? `Added a draft (${total}) to Finito. It isn't in YouTrack until the user submits it in Finito at ${ctx.url()}.`
      : `Added ${added.length} drafts (${total}) to Finito. They aren't in YouTrack until the user submits them in Finito at ${ctx.url()}.`;
    return { text, data: warnings.length ? { added, warnings } : { added } };
  }

  async function warningsFor(checked) {
    const weeks = new Map();
    for (const e of checked) {
      const monday = D.mondayOf(e.date);
      if (weeks.has(monday)) continue;
      try { weeks.set(monday, await ctx.weekView(monday)); } catch (_) { weeks.set(monday, null); }
    }
    const warnings = [];
    for (const e of checked) {
      const id = e.issue.idReadable;
      const week = weeks.get(D.mondayOf(e.date));
      const had = week
        ? week.entries.filter((x) => x.issue === id && x.date === e.date && x.status !== 'deleted').reduce((a, x) => a + x.minutes, 0)
        : 0;
      if (had) warnings.push(`${id} already had ${duration(had)} on ${e.date}.`);
      if (e.minutes < 15) warnings.push(`${id} on ${e.date}: ${plural(e.minutes, 'minute', 'minutes')} is very short. Minutes are whole minutes, not hours.`);
    }
    return warnings;
  }

  const notBuilt = async () => { throw new Error('Not built yet.'); };
  const guarded = (fn) => async (args) => {
    try {
      return await fn(args || {});
    } catch (e) {
      throw new Error(explain(e));
    }
  };
  return {
    find_issues: guarded(find_issues),
    show_week: guarded(show_week),
    add_time: guarded(add_time),
    fix_time: notBuilt,
    remove_time: notBuilt,
  };
}

module.exports = { claudeTools, explain };
