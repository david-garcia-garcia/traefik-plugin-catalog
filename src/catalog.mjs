import { assess } from './score.mjs';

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
  };
}

/** Icons are declared relative to the repository root. Anything else is ignored. */
export function iconUrl(repo, path) {
  if (!path || /^[a-z][a-z\d+.-]*:|^\/\//i.test(path)) return null;
  const parts = path.split('/').filter((s) => s && s !== '.');
  if (!parts.length || parts.includes('..')) return null;
  return `https://raw.githubusercontent.com/${repo}/HEAD/${parts.map(encodeURIComponent).join('/')}`;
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

export function buildCatalog(repos, { official = new Set(), previous = {}, now }) {
  const today = new Date(now).toISOString().slice(0, 10);
  const plugins = [];
  const seen = new Set();
  for (const r of repos) {
    if (seen.has(r.repo) || r.fork || !r.manifest) continue;
    const manifest = parseManifest(r.manifest);
    if (!manifest.displayName || !manifest.type) continue;
    seen.add(r.repo);
    const result = assess(r, now);
    const before = previous[r.repo];
    plugins.push({
      repo: r.repo,
      url: r.url,
      name: manifest.displayName,
      icon: iconUrl(r.repo, manifest.iconPath),
      type: manifest.type.toLowerCase(),
      wasm: manifest.runtime === 'wasm',
      summary: manifest.summary ?? r.description ?? '',
      official: official.has(r.repo.toLowerCase()),
      stars: r.stars,
      license: r.license,
      version: r.version,
      lastRelease: r.lastRelease,
      openIssues: r.openIssues,
      openPulls: r.openPulls,
      ...result,
      statusSince: before?.status === result.status ? before.since : today,
      pulse: pulse(r.commits, now),
    });
  }
  plugins.sort((a, b) => b.score - a.score || b.stars - a.stars || a.repo.localeCompare(b.repo));
  return { generatedAt: new Date(now).toISOString(), plugins };
}
