import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { assess, authority, consistency, maintainers, responsiveness, WEIGHTS } from '../src/score.mjs';
import { attributeCommits, buildCatalog, iconUrl, moduleName, parseManifest, pulse } from '../src/catalog.mjs';
import { completeHistory, createClient, fetchRepos, fetchUsers, normalize } from '../src/github.mjs';

const NOW = Date.parse('2026-12-23T00:00:00Z');
const ago = (days) => new Date(NOW - days * 864e5).toISOString();
const at = (...days) => days.map(ago);
const repo = (extra) => ({
  createdAt: ago(1000), repo: 'a/b', url: 'https://github.com/a/b', stars: 10, forks: 2, archived: false, fork: false,
  commits: at(10, 40, 70), threads: [], lastRelease: ago(30),
  manifest: 'displayName: B\ntype: middleware\n', ...extra,
});
const withIds = (r) => ({ ...r, commits: r.commits.map((date) => ({ oid: `${r.repo}${date}`, date })) });
let person = 0;
const issue = (days, extra) => ({
  author: `user${person++}`,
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

test('responsiveness ignores own, old and very recent requests', () => {
  const threads = [
    issue(30, { maintainerReplied: true }), issue(40), issue(2), issue(900), issue(50, { association: 'OWNER' }),
  ];
  const { total, answered, ratio } = responsiveness(threads, NOW);
  assert.deepEqual([total, answered], [2, 1]);
  assert.ok(ratio > 0.2 && ratio < 0.3);
  assert.equal(responsiveness([], NOW).ratio, 0);
});

test('answers count more when they are many and recent', () => {
  const answered = (days, n) => responsiveness(Array.from({ length: n }, () => issue(days, { maintainerReplied: true })), NOW).ratio;
  assert.ok(answered(30, 15) > 0.85 && answered(30, 1) < 0.4);
  assert.ok(answered(30, 5) > answered(700, 5));
});

test('nobody asking earns no points, being ignored is flagged', () => {
  const none = assess(repo(), NOW);
  const ignoring = assess(repo({ threads: [issue(30), issue(40), issue(50)] }), NOW);
  const helping = assess(repo({ threads: [30, 40, 50].map((d) => issue(d, { maintainerReplied: true })) }), NOW);
  assert.equal(none.parts.responsiveness, 0);
  assert.ok(helping.score > none.score && ignoring.score <= none.score);
  assert.deepEqual([none.flags, ignoring.flags], [[], ['ignores-issues']]);
});

test('old commits fade', () => {
  const at20 = (from) => assess(repo({ commits: [ago(1), ...Array.from({ length: 20 }, (_, i) => ago(from + i))] }), NOW).parts.commits;
  assert.ok(at20(10) > at20(700) + 20);
});

test('a one-person project without users ranks below an adopted one', () => {
  const commits = Array.from({ length: 49 }, (_, i) => ago(5 + i * 7));
  const solo = assess(repo({ createdAt: ago(530), stars: 0, forks: 0, commits }), NOW);
  const adopted = assess(repo({ createdAt: ago(530), stars: 60, forks: 12, commits, threads: Array.from({ length: 8 }, () => issue(60, { maintainerReplied: true })) }), NOW);
  assert.ok(solo.score < 55 && adopted.score - solo.score > 20);
});

test('manifest parsing', () => {
  assert.deepEqual(parseManifest('displayName: "My: Plugin" # x\r\ntype: middleware # y\nsummary: >-\n  text\n'), {
    displayName: 'My: Plugin', type: 'middleware', summary: null, runtime: null, iconPath: null, import: null, useUnsafe: false,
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
    [repo(), repo(), repo({ repo: 'a/fork', fork: true }), repo({ repo: 'a/none', manifest: null })].map(withIds),
    { now: NOW, official: new Map([['a/b', { displayName: 'B', type: 'middleware' }]]), previous: { 'a/b': { status: 'active', since: '2026-01-01' } } },
  );
  assert.equal(c.plugins.length, 1);
  assert.equal(c.plugins[0].official, true);
  assert.equal(c.plugins[0].statusSince, '2026-01-01');
});

test('the whole history is read, without Dependabot', async () => {
  const page = (days, name, more) => ({ repository: { defaultBranchRef: { target: { history: {
    pageInfo: { hasNextPage: more, endCursor: 'y' }, nodes: [{ oid: `${days}`, committedDate: ago(days), author: { name } }],
  } } } } });
  const pages = [page(200, 'Ana', true), page(400, 'dependabot[bot]', true), page(900, 'Ana', false)];
  const r = repo({ commits: [], historyCursor: 'x' });
  await completeHistory(async () => pages.shift(), r);
  assert.deepEqual(r.commits.map((c) => c.date), at(200, 900));
});

test('an undeclared copy gets no credit for the original history', () => {
  const history = Array.from({ length: 80 }, (_, i) => ({ oid: `o${i}`, date: ago(20 + i * 8) }));
  const original = repo({ repo: 'a/original', stars: 60, commits: history });
  const copy = repo({ repo: 'z/copy', stars: 0, createdAt: ago(2), commits: [{ oid: 'new', date: ago(1) }, ...history] });
  const { plugins } = buildCatalog([copy, original], { now: NOW });
  assert.deepEqual(plugins.map((p) => p.repo), ['a/original', 'z/copy']);
  assert.equal(plugins[1].basedOn, 'a/original');
  assert.equal(plugins[1].ownCommits, 1);
  assert.equal(plugins[0].basedOn, null);
  assert.ok(plugins[0].score - plugins[1].score > 25);
});

test('a copy that is developed further keeps its own commits', () => {
  const shared = [{ oid: 's', date: ago(800) }];
  const own = [1, 2, 3].map((n) => ({ oid: `n${n}`, date: ago(n) }));
  const result = attributeCommits([
    repo({ repo: 'a/old', commits: shared }), repo({ repo: 'b/new', createdAt: ago(700), commits: [...own, ...shared] }),
  ]);
  assert.deepEqual(result.get('b/new'), { own, basedOn: null });
});

test('a long track record beats a brand new repository', () => {
  const veteran = assess(repo({ commits: Array.from({ length: 90 }, (_, i) => ago(5 + i * 10)) }), NOW);
  const newcomer = assess(repo({ createdAt: ago(20), commits: at(1, 5, 10) }), NOW);
  assert.ok(veteran.score - newcomer.score >= 20);
});

test('official plugins with the manifest in a subfolder are kept', () => {
  const official = new Map([['a/b', { displayName: 'Sub', type: 'middleware', summary: 'x' }]]);
  const { plugins } = buildCatalog([withIds(repo({ manifest: null }))], { now: NOW, official });
  assert.equal(plugins[0].name, 'Sub');
});

test('Dependabot commits and pull requests are ignored', () => {
  const pr = (login, type = 'User') => ({ author: { login, __typename: type }, authorAssociation: 'NONE', createdAt: ago(50), mergedAt: null, comments: { nodes: [] } });
  const r = normalize({
    nameWithOwner: 'a/b', releases: { nodes: [] }, refs: { nodes: [] },
    openIssues: { totalCount: 0 }, openPulls: { totalCount: 2 }, issues: { nodes: [] },
    pullRequests: { nodes: [pr('dependabot', 'Bot'), pr('renovate', 'Bot'), pr('traefiker'), pr('ana')] },
    defaultBranchRef: { target: { history: { pageInfo: { hasNextPage: false }, nodes: [
      { committedDate: ago(1), author: { name: 'dependabot[bot]', user: null } },
      { committedDate: ago(500), author: { name: 'Ana', user: { login: 'ana' } } },
    ] } } },
  });
  assert.deepEqual(r.commits.map((c) => c.date), at(500));
  assert.equal(r.threads.length, 1);
});

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('client keeps going when a repository was deleted, and stops on bad credentials', async () => {
  const gone = createClient({ token: 't', fetchImpl: async () => json({ data: { r0: null }, errors: [{ type: 'NOT_FOUND' }] }) });
  assert.deepEqual(await fetchRepos(gone, ['a/b']), []);
  let calls = 0;
  const denied = createClient({ token: 't', fetchImpl: async () => (calls++, json({}, 401)) });
  await assert.rejects(fetchRepos(denied, ['a/b', 'c/d'], { concurrency: 1 }), /token/);
  assert.equal(calls, 1);
});

test('client retries transient failures', async () => {
  let calls = 0;
  const flaky = createClient({ token: 't', retryMs: 1, fetchImpl: async () => (++calls < 3 ? json({}, 502) : json({ data: { ok: 1 } })) });
  assert.deepEqual(await flaky('{ ok }'), { ok: 1 });
});

test('client waits out the secondary rate limit, but not forever', async () => {
  let calls = 0;
  const busy = createClient({ token: 't', limitMs: 1, fetchImpl: async () => (++calls < 5 ? json({}, 403) : json({ data: { ok: 1 } })) });
  assert.deepEqual(await busy('{ ok }'), { ok: 1 });
  calls = 0;
  const blocked = createClient({ token: 't', limitMs: 1, fetchImpl: async () => (calls++, json({}, 403)) });
  await assert.rejects(blocked('{ ok }'), /HTTP 403/);
  assert.equal(calls, 5);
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

test('steady maintenance beats a burst of the same size', () => {
  const steady = Array.from({ length: 40 }, (_, i) => ago(5 + i * 27));
  const burst = Array.from({ length: 40 }, (_, i) => ago(5 + i * 0.5));
  assert.equal(consistency(steady, NOW).quarters, 12);
  assert.equal(consistency(burst, NOW).quarters, 1);
  assert.ok(assess(repo({ commits: steady }), NOW).score - assess(repo({ commits: burst }), NOW).score >= 15);
});

test('maintainers are the main authors, not passers-by', () => {
  const by = (author, n) => Array.from({ length: n }, () => ({ author }));
  assert.deepEqual(maintainers([...by('ana', 30), ...by('leo', 8), ...by('star', 1), ...by(null, 5)]), [
    { login: 'ana', count: 30 }, { login: 'leo', count: 8 },
  ]);
});

test('authority counts other projects, not the plugin itself', () => {
  const user = (extra) => ({ createdAt: ago(4000), followers: 10, githubStar: false, repos: [], ...extra });
  const value = (u) => authority([{ login: 'ana', count: 5 }], new Map([['ana', u]]), 'a/b', NOW);
  const known = value(user({ repos: [{ name: 'a/other', stars: 900 }] }));
  const onlyThis = value(user({ repos: [{ name: 'a/b', stars: 900 }] }));
  assert.ok(known > 0.8 && onlyThis < 0.4);
  assert.equal(value(user({ githubStar: true })), 1);
  assert.equal(authority([{ login: 'gone', count: 1 }], new Map(), 'a/b', NOW), null);
});

test('user accounts are read, and missing ones are left out', async () => {
  const graphql = async () => ({ u1: null, u0: {
    login: 'ana', createdAt: ago(10), isGitHubStar: false, followers: { totalCount: 3 },
    repositories: { nodes: [{ nameWithOwner: 'ana/x', stargazerCount: 7 }] },
  } });
  const users = await fetchUsers(graphql, ['ana', 'gone']);
  assert.deepEqual([...users.keys()], ['ana']);
  assert.deepEqual(users.get('ana').repos, [{ name: 'ana/x', stars: 7 }]);
});

test('history from before the repository existed does not count', () => {
  const at30 = (days) => ({ oid: `x${days}`, date: ago(days) });
  const own = (commits, created) => attributeCommits([repo({ createdAt: ago(created), commits })]).get('a/b').own.map((c) => c.date);
  assert.deepEqual(own([at30(5), at30(120), at30(400), at30(900)], 100), at(5, 120));
  assert.deepEqual(own([at30(400), at30(900)], 100), at(400));
});

test('the page explains the weights that are really used', async () => {
  const html = await readFile(new URL('../site/index.html', import.meta.url), 'utf8');
  const shown = Object.fromEntries([...html.matchAll(/data-weight="(\w+)">(\d+)</g)].map(([, k, v]) => [k, Number(v)]));
  assert.deepEqual(shown, WEIGHTS);
  assert.equal(Object.values(WEIGHTS).reduce((a, b) => a + b), 100);
});

test('the module to install belongs to the repository', () => {
  assert.equal(moduleName('Ana/Plug', 'github.com/ana/plug', 'v1.2.0'), 'github.com/Ana/Plug');
  assert.equal(moduleName('a/b', 'github.com/a/b/v2/sub', 'v2.1.0'), 'github.com/a/b/v2');
  assert.equal(moduleName('a/b', 'github.com/a/b/plugins/traefik', 'v1.0.0'), 'github.com/a/b');
  for (const other of [null, 'github.com/x/b', 'github.com/a/bc']) assert.equal(moduleName('a/b', other, 'v1.0.0'), null);
  assert.equal(moduleName('a/b', 'github.com/a/b', 'v2.0.0'), null);
});

test('more people count more, and so do more requests per person', () => {
  const ratio = (...authors) => responsiveness(authors.map((author) => issue(30, { author, maintainerReplied: true })), NOW).ratio;
  const many = (n) => Array.from({ length: n }, () => 'ana');
  assert.ok(ratio('ana', 'leo') > ratio('ana', 'ana'));
  assert.ok(ratio('ana', 'ana') > ratio('ana'));
  assert.ok(ratio(...many(50)) > ratio('ana', 'leo'));
  assert.ok(ratio(...many(14).map((a, i) => a + i)) > ratio(...many(50)));
});

test('plugins that need useUnsafe are marked', () => {
  const unsafe = (extra) => buildCatalog([withIds(repo({ manifest: `displayName: B\ntype: middleware\n${extra}` }))], { now: NOW }).plugins[0].unsafe;
  assert.equal(unsafe('useUnsafe: true\n'), true);
  assert.equal(unsafe('useUnsafe: false\n'), false);
  assert.equal(unsafe('testData:\n  useUnsafe: true\n'), false);
});

test('every page has the same menu and its internal links exist', async () => {
  const site = new URL('../site/', import.meta.url);
  const files = await readdir(site);
  const menus = new Set();
  for (const file of files.filter((f) => f.endsWith('.html') && !f.startsWith('google'))) {
    const html = await readFile(new URL(file, site), 'utf8');
    menus.add(html.match(/<nav[\s\S]*?<\/nav>/)[0].replace(' aria-current="page"', ''));
    for (const [, target] of html.matchAll(/(?:href|src)="(?!https?:|data:|#)([^"#]*)[^"]*"/g)) {
      const name = target === './' ? 'index.html' : target;
      assert.ok(name === 'catalog.json' || files.includes(name), `${file} links to ${target}`);
    }
  }
  assert.equal(menus.size, 1);
});
