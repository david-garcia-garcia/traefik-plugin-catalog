// Pure scoring logic: no network, no clock. Everything takes `now` explicitly.
const DAY = 864e5;

export const THRESHOLDS = {
  activeDays: 180,
  slowDays: 365,
  abandonedDays: 730,
  responseWindowDays: 730, // only issues/PRs from the last 2 years count
  graceDays: 14, // too recent to be called "ignored"
};

export const WEIGHTS = {
  consistency: 20, // quarters with commits, out of the last 8
  recency: 20,
  responsiveness: 20,
  lifetime: 10,
  commits: 10,
  authority: 10,
  release: 5,
  stars: 5,
};

const MAINTAINER = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

const clamp = (n) => Math.max(0, Math.min(1, n));
const daysSince = (date, now) => (date ? Math.max(0, (now - Date.parse(date)) / DAY) : null);
/** 1 up to `full` days, falling linearly to 0 at `zero` days. */
const decay = (days, full, zero) => (days === null ? 0 : clamp((zero - days) / (zero - full)));

const QUARTERS = 8;

/** How many of the last 8 quarters (2 years) had commits. A burst counts once. */
export function activeQuarters(dates, now) {
  const quarters = dates.map((d) => Math.floor(daysSince(d, now) / (365 / 4)));
  return new Set(quarters.filter((q) => q < QUARTERS)).size;
}

/** The people behind a plugin: up to 3 accounts, each with at least 10% of its own commits. */
export function maintainers(commits) {
  const counts = new Map();
  for (const { author } of commits) if (author) counts.set(author, (counts.get(author) ?? 0) + 1);
  return [...counts]
    .filter(([, n]) => n >= commits.length * 0.1)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 3)
    .map(([login, count]) => ({ login, count }));
}

/**
 * Standing of the maintainers outside this plugin, weighted by their commits. Other projects
 * dominate because followers and account age alone say little. Null when nobody is known.
 */
export function authority(people, users, repo, now) {
  const log = (n, full) => clamp(Math.log10(n + 1) / Math.log10(full + 1));
  let sum = 0;
  let weight = 0;
  for (const { login, count } of people) {
    const user = users.get(login);
    if (!user) continue;
    const otherStars = user.repos.filter((r) => r.name !== repo).reduce((n, r) => n + r.stars, 0);
    const standing = user.githubStar ? 1
      : 0.6 * log(otherStars, 1000) + 0.2 * log(user.followers, 500)
        + 0.2 * clamp(daysSince(user.createdAt, now) / (5 * 365));
    sum += standing * count;
    weight += count;
  }
  return weight ? sum / weight : null;
}

/** Share of outside issues/PRs that a maintainer answered. Null when there is no evidence. */
export function responsiveness(threads, now) {
  const relevant = threads.filter((t) => {
    if (MAINTAINER.has(t.association)) return false;
    return daysSince(t.createdAt, now) <= THRESHOLDS.responseWindowDays;
  });
  const answered = relevant.filter((t) => t.merged || t.maintainerReplied);
  const ignored = relevant.filter(
    (t) => !answered.includes(t) && daysSince(t.createdAt, now) > THRESHOLDS.graceDays,
  );
  const total = answered.length + ignored.length;
  return { total, answered: answered.length, ratio: total ? answered.length / total : null };
}

export function assess(repo, now) {
  const lastCommit = repo.commits[0] ?? null;
  const commitDays = daysSince(lastCommit, now);
  const releaseDays = daysSince(repo.lastRelease, now);
  const quarters = activeQuarters(repo.commits, now);
  const response = responsiveness(repo.threads, now);

  // Time under maintenance in this repository, not the age of an inherited history.
  const lifetimeDays = lastCommit
    ? Math.max(0, (Date.parse(lastCommit) - Date.parse(repo.createdAt)) / DAY)
    : 0;

  let status;
  if (repo.archived) status = 'archived';
  else if (commitDays === null || commitDays > THRESHOLDS.abandonedDays) status = 'abandoned';
  else if (commitDays > THRESHOLDS.slowDays) status = 'dormant';
  else if (commitDays > THRESHOLDS.activeDays) status = 'slow';
  else status = 'active';

  const parts = {
    recency: decay(commitDays, 90, THRESHOLDS.abandonedDays),
    responsiveness: response.ratio ?? 0.5, // nobody asked: neither good nor bad
    lifetime: clamp(lifetimeDays / 1095),
    commits: clamp(Math.log10(repo.commits.length + 1) / 2),
    consistency: quarters / QUARTERS,
    authority: repo.authority ?? 0.5, // unknown accounts: neither good nor bad
    release: decay(releaseDays, 180, 1095),
    stars: clamp(Math.log10(repo.stars + 1) / 3),
  };
  let score = Object.entries(parts).reduce((sum, [k, v]) => sum + v * WEIGHTS[k], 0);
  if (status === 'dormant') score = Math.min(score, 50);
  if (status === 'abandoned') score = Math.min(score, 20);
  if (status === 'archived') score = Math.min(score, 5);

  const flags = [];
  if (response.total >= 3 && response.ratio < 0.34) flags.push('ignores-issues');
  if (!repo.lastRelease) flags.push('no-release');
  if (repo.catalogError) flags.push('catalog-error');
  if (repo.stars >= 50 && ['dormant', 'abandoned', 'archived'].includes(status)) {
    flags.push('popular-but-stale');
  }

  return {
    score: Math.round(score),
    status,
    flags,
    lastCommit,
    ownCommits: repo.commits.length,
    activeQuarters: quarters,
    response: { total: response.total, answered: response.answered },
    parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, Math.round(v * 100)])),
  };
}
