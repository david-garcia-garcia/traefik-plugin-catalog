import { assess, authority, maintainers } from './score.mjs';

/** Reads the few top-level scalars we need; .traefik.yml never requires a full YAML parser here. */
export function parseManifest(text) {
  const read = (key) => {
    const value = text.match(new RegExp(`^${key}:[ \\t]*(.*)$`, 'm'))?.[1].trim() ?? '';
    const quoted = value.match(/^(["'])(.*?)\1/);
    if (quoted) return quoted[2] || null;
    const plain = value.replace(/\s+#.*$/, '');
    return plain && !/^[>|]/.test(plain) ? plain : null;
  };
  return {
    displayName: read('displayName'),
    type: read('type'),
    summary: read('summary'),
    runtime: read('runtime'),
    iconPath: read('iconPath'),
    import: read('import'),
    useUnsafe: read('useUnsafe') === 'true',
  };
}

/** Icons are declared relative to the repository root. Anything else is ignored. */
export function iconUrl(repo, path) {
  if (!path || /^[a-z][a-z\d+.-]*:|^\/\//i.test(path)) return null;
  const parts = path.split('/').filter((s) => s && s !== '.');
  if (!parts.length || parts.includes('..')) return null;
  return `https://raw.githubusercontent.com/${repo}/HEAD/${parts.map(encodeURIComponent).join('/')}`;
}

/**
 * Go module to declare in Traefik. Null when the manifest names another repository, because
 * Traefik would then install a different plugin or none at all. Go also requires the major
 * version in the module path from v2 on: without it the download fails.
 */
export function moduleName(repo, importPath, version) {
  const base = `github.com/${repo}`;
  const path = importPath?.toLowerCase() ?? '';
  if (path !== base.toLowerCase() && !path.startsWith(`${base.toLowerCase()}/`)) return null;
  const suffix = path.slice(base.length).match(/^\/v\d+(?=\/|$)/)?.[0] ?? '';
  const major = Number(version?.match(/^v(\d+)/)?.[1] ?? 0);
  return suffix === (major >= 2 ? `/v${major}` : '') ? base + suffix : null;
}

/** Commits per month for the last 12 months, oldest first. */
export function pulse(commits, now) {
  const index = (d) => d.getUTCFullYear() * 12 + d.getUTCMonth();
  const months = Array(12).fill(0);
  for (const date of commits) {
    const slot = 11 - (index(new Date(now)) - index(new Date(date)));
    if (slot >= 0 && slot < 12) months[slot]++;
  }
  return months;
}

/**
 * Copies pushed as a new repository are not marked as forks on GitHub, but they keep the
 * original commit ids. A commit found in several repositories belongs to the oldest one.
 * The original may not be listed here, so commits from well before the repository existed do
 * not count either. If nothing else is left, the latest one stays to date the last activity.
 */
export function attributeCommits(repos) {
  const owner = new Map();
  for (const r of repos.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    for (const c of r.commits) if (!owner.has(c.oid)) owner.set(c.oid, r.repo);
  }
  return new Map(repos.map((r) => {
    const unique = r.commits.filter((c) => owner.get(c.oid) === r.repo);
    const start = Date.parse(r.createdAt) - 30 * 864e5;
    const sinceCreation = unique.filter((c) => Date.parse(c.date) >= start);
    const own = sinceCreation.length ? sinceCreation : unique.slice(0, 1);
    const sources = Object.entries(Object.groupBy(
      r.commits.filter((c) => owner.get(c.oid) !== r.repo), (c) => owner.get(c.oid),
    )).sort(([, a], [, b]) => b.length - a.length);
    const copied = r.commits.length - unique.length;
    return [r.repo, { own, basedOn: copied > unique.length ? sources[0][0] : null }];
  }));
}

export function buildCatalog(repos, { official = new Map(), users = new Map(), previous = {}, now }) {
  const today = new Date(now).toISOString().slice(0, 10);
  const plugins = [];
  const seen = new Set();
  const commits = attributeCommits([...new Map(repos.map((r) => [r.repo, r])).values()]);
  for (const r of repos) {
    if (seen.has(r.repo) || r.fork) continue;
    // Some official plugins keep the manifest in a subfolder: use what the catalog says.
    const listed = official.get(r.repo.toLowerCase());
    const manifest = r.manifest ? parseManifest(r.manifest) : listed;
    if (!manifest?.displayName || !manifest.type) continue;
    seen.add(r.repo);
    const { own, basedOn } = commits.get(r.repo);
    const dates = own.map((c) => c.date);
    const standing = authority(maintainers(own), users, r.repo, now);
    const result = assess({ ...r, commits: dates, authority: standing }, now);
    const before = previous[r.repo];
    plugins.push({
      repo: r.repo,
      url: r.url,
      name: manifest.displayName,
      icon: iconUrl(r.repo, manifest.iconPath),
      type: manifest.type.toLowerCase(),
      wasm: manifest.runtime === 'wasm',
      unsafe: Boolean(manifest.useUnsafe),
      summary: manifest.summary ?? r.description ?? '',
      official: Boolean(listed),
      basedOn,
      stars: r.stars,
      forks: r.forks,
      license: r.license,
      version: r.version,
      module: r.manifest ? moduleName(r.repo, manifest.import, r.version) : `github.com/${r.repo}`,
      lastRelease: r.lastRelease,
      openIssues: r.openIssues,
      openPulls: r.openPulls,
      ...result,
      statusSince: before?.status === result.status ? before.since : today,
      pulse: pulse(dates, now),
    });
  }
  plugins.sort((a, b) => b.score - a.score || b.stars - a.stars || a.repo.localeCompare(b.repo));
  return { generatedAt: new Date(now).toISOString(), plugins };
}
