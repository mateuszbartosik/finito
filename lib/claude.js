'use strict';

// The tools Claude gets through /mcp. Each returns { text, data } or throws an Error whose
// message Claude reads.

function claudeTools(ctx) {
  const notBuilt = async () => { throw new Error('Not built yet.'); };
  return { find_issues: notBuilt, show_week: notBuilt, add_time: notBuilt, fix_time: notBuilt, remove_time: notBuilt };
}

module.exports = { claudeTools };
