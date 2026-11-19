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
    add_time: notBuilt,
    fix_time: notBuilt,
    remove_time: notBuilt,
  };
}

module.exports = { claudeTools, explain };
