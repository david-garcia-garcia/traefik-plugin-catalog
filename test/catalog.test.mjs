import test from 'node:test';
import assert from 'node:assert/strict';
import { assess, responsiveness } from '../src/score.mjs';
import { buildCatalog, iconUrl, parseManifest, pulse } from '../src/catalog.mjs';
import { completeHistory, createClient, fetchRepos, normalize } from '../src/github.mjs';

const NOW = Date.parse('2026-12-23T00:00:00Z');
const ago = (days) => new Date(NOW - days * 864e5).toISOString();
const at = (...days) => days.map(ago);
const repo = (extra) => ({
  repo: 'a/b', url: 'https://github.com/a/b', stars: 10, archived: false, fork: false,
  commits: at(10, 40, 70), threads: [], lastRelease: ago(30), catalogError: false,
  manifest: 'displayName: B\ntype: middleware\n', ...extra,
});
const issue = (days, extra) => ({
  association: 'NONE', createdAt: ago(days), merged: false, maintainerReplied: false, ...extra,
});

test('stars do not rescue an abandoned repository', () => {
  const stale = assess(repo({ stars: 5000, commits: at(900), lastRelease: ago(900) }), NOW);
  const fresh = assess(repo({ stars: 2 }), NOW);
  assert.equal(stale.status, 'abandoned');
  assert.ok(stale.flags.includes('popular-but-stale'));
  assert.ok(stale.score <= 20 && fresh.score > stale.score);
});

test('status thresholds', () => {
  const status = (d) => assess(repo({ commits: at(d) }), NOW).status;
  assert.deepEqual([10, 200, 400, 731].map(status), ['active', 'slow', 'dormant', 'abandoned']);
  assert.equal(assess(repo({ archived: true }), NOW).status, 'archived');
  assert.equal(assess(repo({ commits: [] }), NOW).status, 'abandoned');
});

test('responsiveness ignores own, old and very recent issues', () => {
  const threads = [
    issue(30, { maintainerReplied: true }), issue(40), issue(2),
    issue(900), issue(50, { association: 'OWNER' }),
  ];
  assert.deepEqual(responsiveness(threads, NOW), { total: 2, answered: 1, ratio: 0.5 });
  assert.equal(responsiveness([], NOW).ratio, null);
});

test('ignoring issues lowers the score, having none does not', () => {
  const none = assess(repo(), NOW);
  const ignoring = assess(repo({ threads: [issue(30), issue(40), issue(50)] }), NOW);
  assert.ok(ignoring.score < none.score);
  assert.ok(ignoring.flags.includes('ignores-issues'));
});

test('manifest parsing', () => {
  assert.deepEqual(parseManifest('displayName: "My: Plugin" # x\r\ntype: middleware # y\nsummary: >-\n  text\n'), {
    displayName: 'My: Plugin', type: 'middleware', summary: null, runtime: null, iconPath: null,
  });
  assert.equal(parseManifest('displayName:\ntype: x').displayName, null);
});

test('icon paths stay inside the repository', () => {
  assert.equal(iconUrl('a/b', './.assets/my icon.png'), 'https://raw.githubusercontent.com/a/b/HEAD/.assets/my%20icon.png');
  for (const bad of [null, '', '.', '../x.png', 'https://evil.test/x.png', '//evil.test/x.png', 'data:image/png,x']) {
    assert.equal(iconUrl('a/b', bad), null, String(bad));
  }
});

test('pulse counts commits per month', () => {
  const months = pulse(at(1, 2, 35, 400), NOW);
  assert.equal(months[11], 2);
  assert.equal(months[10], 1);
  assert.equal(months.reduce((a, b) => a + b), 3);
});

test('catalog drops forks and non-plugins and keeps the status date', () => {
  const c = buildCatalog(
    [repo(), repo(), repo({ repo: 'a/fork', fork: true }), repo({ repo: 'a/none', manifest: null })],
    { now: NOW, official: new Set(['a/b']), previous: { 'a/b': { status: 'active', since: '2026-01-01' } } },
  );
  assert.equal(c.plugins.length, 1);
  assert.equal(c.plugins[0].official, true);
  assert.equal(c.plugins[0].statusSince, '2026-01-01');
});

test('history is paged past Dependabot until the last year is covered', async () => {
  const page = (days, name) => ({ repository: { defaultBranchRef: { target: { history: {
    pageInfo: { hasNextPage: true, endCursor: 'y' }, nodes: [{ committedDate: ago(days), author: { name } }],
  } } } } });
  const pages = [page(200, 'Ana'), page(400, 'dependabot[bot]'), page(900, 'Ana')];
  const busy = repo({ commits: at(1), historyStart: ago(1), historyCursor: 'x' });
  await completeHistory(async () => pages[busy.commits.length > 1 ? 1 : 0], busy, NOW);
  assert.deepEqual(busy.commits, at(1, 200));
  // Only Dependabot in the last year: keep looking for the last real commit.
  const quiet = repo({ commits: [], historyStart: ago(1), historyCursor: 'x' });
  const rest = pages.slice(1);
  await completeHistory(async () => rest.shift(), quiet, NOW);
  assert.deepEqual(quiet.commits, at(900));
});

test('Dependabot commits and pull requests are ignored', () => {
  const pr = (login) => ({ author: { login }, authorAssociation: 'NONE', createdAt: ago(50), mergedAt: null, comments: { nodes: [] } });
  const r = normalize({
    nameWithOwner: 'a/b', releases: { nodes: [] }, refs: { nodes: [] },
    openIssues: { totalCount: 0 }, openPulls: { totalCount: 2 }, issues: { nodes: [] },
    pullRequests: { nodes: [pr('dependabot'), pr('ana')] },
    defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: false }, nodes: [
      { committedDate: ago(1), author: { name: 'dependabot[bot]', user: null } },
      { committedDate: ago(500), author: { name: 'Ana', user: { login: 'ana' } } },
    ] } } },
  });
  assert.deepEqual(r.commits, at(500));
  assert.equal(r.threads.length, 1);
});

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('client keeps going when a repository was deleted, and stops on bad credentials', async () => {
  const gone = createClient({ token: 't', fetchImpl: async () => json({ data: { r0: null }, errors: [{ type: 'NOT_FOUND' }] }) });
  assert.deepEqual(await fetchRepos(gone, ['a/b'], NOW), []);
  let calls = 0;
  const denied = createClient({ token: 't', fetchImpl: async () => (calls++, json({}, 401)) });
  await assert.rejects(fetchRepos(denied, ['a/b', 'c/d'], NOW, { concurrency: 1 }), /token/);
  assert.equal(calls, 1);
});

test('client retries transient failures', async () => {
  let calls = 0;
  const flaky = createClient({ token: 't', retryMs: 1, fetchImpl: async () => (++calls < 3 ? json({}, 502) : json({ data: { ok: 1 } })) });
  assert.deepEqual(await flaky('{ ok }'), { ok: 1 });
});

test('only root version tags count as releases', () => {
  const tag = (name, days) => ({ name, target: { committedDate: ago(days) } });
  const raw = (tags) => ({
    nameWithOwner: 'a/b', releases: { nodes: [] }, refs: { nodes: tags },
    openIssues: { totalCount: 0 }, openPulls: { totalCount: 0 }, issues: { nodes: [] }, pullRequests: { nodes: [] },
  });
  const r = normalize(raw([tag('plugins/x/v2.0.0', 1), tag('dependabot/v1', 2), tag('v1.7.8', 90)]));
  assert.equal(r.version, 'v1.7.8');
  assert.equal(r.lastRelease, ago(90));
  assert.equal(normalize(raw([tag('latest', 1)])).lastRelease, null);
});
