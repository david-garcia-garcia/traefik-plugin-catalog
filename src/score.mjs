// Pure scoring logic: no network, no clock. Everything takes `now` explicitly.
const DAY = 864e5;

export const THRESHOLDS = {
  activeDays: 180,
  slowDays: 365,
  abandonedDays: 730,
  responseWindowDays: 730, // only issues/PRs from the last 2 years count
  graceDays: 14, // too recent to be called "ignored"
};

export const WEIGHTS = { recency: 40, responsiveness: 25, continuity: 15, release: 15, stars: 5 };

const MAINTAINER = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

const clamp = (n) => Math.max(0, Math.min(1, n));
const daysSince = (date, now) => (date ? Math.max(0, (now - Date.parse(date)) / DAY) : null);
/** 1 up to `full` days, falling linearly to 0 at `zero` days. */
const decay = (days, full, zero) => (days === null ? 0 : clamp((zero - days) / (zero - full)));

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
  const activeMonths = new Set(
    repo.commits.filter((d) => daysSince(d, now) <= 365).map((d) => d.slice(0, 7)),
  ).size;
  const response = responsiveness(repo.threads, now);

  let status;
  if (repo.archived) status = 'archived';
  else if (commitDays === null || commitDays > THRESHOLDS.abandonedDays) status = 'abandoned';
  else if (commitDays > THRESHOLDS.slowDays) status = 'dormant';
  else if (commitDays > THRESHOLDS.activeDays) status = 'slow';
  else status = 'active';

  const parts = {
    recency: decay(commitDays, 90, THRESHOLDS.abandonedDays),
    responsiveness: response.ratio,
    continuity: clamp(activeMonths / 6),
    release: decay(releaseDays, 180, 1095),
    stars: clamp(Math.log10(repo.stars + 1) / 3),
  };
  // Signals without evidence are left out and the rest re-weighted, not scored as zero.
  const known = Object.entries(parts).filter(([, v]) => v !== null);
  const weight = known.reduce((sum, [k]) => sum + WEIGHTS[k], 0);
  let score = (100 * known.reduce((sum, [k, v]) => sum + v * WEIGHTS[k], 0)) / weight;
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
    activeMonths,
    response: { total: response.total, answered: response.answered },
    parts: Object.fromEntries(
      Object.entries(parts).map(([k, v]) => [k, v === null ? null : Math.round(v * 100)]),
    ),
  };
}
