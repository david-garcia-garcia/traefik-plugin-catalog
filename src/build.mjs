import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createClient, discover, fetchRepos } from './github.mjs';
import { buildCatalog } from './catalog.mjs';

const root = new URL('../', import.meta.url);
const STATUS = new URL('data/status.json', root);
const OFFICIAL = 'https://plugins.traefik.io/api/services/plugins';

/** The official API is undocumented, so losing it only costs the "official" badge. */
async function officialRepos() {
  try {
    const res = await fetch(OFFICIAL, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json())
      .map((p) => p.name)
      .filter((name) => /^github\.com\/[\w.-]+\/[\w.-]+/.test(name))
      .map((name) => name.split('/').slice(1, 3).join('/'));
  } catch (error) {
    console.warn(`::warning::Official catalog unavailable: ${error.message}`);
    return [];
  }
}

const token = process.env.GITHUB_TOKEN;
if (!token) {
  console.error('GITHUB_TOKEN is required (a token without any scope is enough).');
  process.exit(1);
}

const now = Date.now();
const graphql = createClient({ token });
const previous = JSON.parse(await readFile(STATUS, 'utf8').catch(() => '{}'));
const [found, official] = await Promise.all([discover(graphql, now), officialRepos()]);
const names = [...new Map([...found, ...official].map((n) => [n.toLowerCase(), n])).values()];
console.log(`${found.length} repositories by topic, ${official.length} in the official catalog`);

const repos = await fetchRepos(graphql, names, now);
const catalog = buildCatalog(repos, {
  official: new Set(official.map((n) => n.toLowerCase())),
  previous,
  now,
});

// A partial API outage must not replace a good catalog with a half-empty one.
const before = Object.keys(previous).length;
if (catalog.plugins.length === 0 || catalog.plugins.length < before * 0.8) {
  console.error(`Only ${catalog.plugins.length} plugins (previously ${before}): not publishing.`);
  process.exit(1);
}

const dist = new URL('dist/', root);
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await cp(new URL('site/', root), dist, { recursive: true });
await writeFile(new URL('catalog.json', dist), JSON.stringify(catalog));

const status = Object.fromEntries(
  catalog.plugins
    .map((p) => [p.repo, { status: p.status, since: p.statusSince }])
    .sort(([a], [b]) => (a < b ? -1 : 1)),
);
await mkdir(new URL('data/', root), { recursive: true });
await writeFile(STATUS, `${JSON.stringify(status, null, 1)}\n`);

const totals = Object.groupBy(catalog.plugins, (p) => p.status);
console.log(`${catalog.plugins.length} plugins published`);
for (const [name, list] of Object.entries(totals)) console.log(`  ${name}: ${list.length}`);
