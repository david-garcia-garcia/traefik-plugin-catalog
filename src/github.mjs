const MAINTAINER = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
// Routine dependency bumps say nothing about whether anyone maintains the plugin.
const DEPENDABOT = /^dependabot(-preview)?(\[bot\])?$/i;
const byDependabot = (c) => DEPENDABOT.test(c.author?.name ?? '') || DEPENDABOT.test(c.author?.user?.login ?? '');
const commitDates = (nodes) => nodes.filter((c) => !byDependabot(c)).map((c) => c.committedDate);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createClient({ token, fetchImpl = fetch, retryMs = 5000 }) {
  return async function graphql(query, variables = {}) {
    for (let attempt = 1; ; attempt++) {
      let failure;
      try {
        const res = await fetchImpl('https://api.github.com/graphql', {
          method: 'POST',
          headers: {
            authorization: `bearer ${token}`,
            'content-type': 'application/json',
            'user-agent': 'traefik-plugin-catalog',
          },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(60_000),
        });
        if (res.status === 401) throw Object.assign(new Error('GitHub rejected the token'), { fatal: true });
        const body = res.ok ? await res.json() : null;
        // NOT_FOUND is expected for deleted repos: GitHub returns null for that alias only.
        const errors = (body?.errors ?? []).filter((e) => e.type !== 'NOT_FOUND');
        if (body?.data && errors.length === 0) return body.data;
        if (errors.some((e) => e.type === 'RATE_LIMITED')) {
          throw Object.assign(new Error('GitHub rate limit exhausted'), { fatal: true });
        }
        failure = new Error(res.ok ? errors[0]?.message ?? 'empty response' : `HTTP ${res.status}`);
      } catch (error) {
        if (error.fatal) throw error;
        failure = error;
      }
      if (attempt === 3) throw failure;
      await sleep(retryMs * attempt);
    }
  };
}

/** GitHub search returns at most 1000 results, so the topic is queried year by year. */
export async function discover(graphql, now) {
  const years = [];
  for (let y = 2019; y <= new Date(now).getUTCFullYear(); y++) years.push(y);
  const perYear = await Promise.all(
    years.map(async (year) => {
      const names = [];
      let after = null;
      do {
        const { search } = await graphql(
          `query($q: String!, $after: String) {
            search(type: REPOSITORY, query: $q, first: 100, after: $after) {
              repositoryCount
              pageInfo { hasNextPage endCursor }
              nodes { ... on Repository { nameWithOwner } }
            }
          }`,
          { q: `topic:traefik-plugin created:${year}-01-01..${year}-12-31`, after },
        );
        if (search.repositoryCount > 1000) {
          throw new Error(`${year} has over 1000 repositories: split the search into smaller ranges`);
        }
        names.push(...search.nodes.map((n) => n.nameWithOwner));
        after = search.pageInfo.hasNextPage ? search.pageInfo.endCursor : null;
      } while (after);
      return names;
    }),
  );
  return perYear.flat();
}

const THREAD = `author { login } authorAssociation createdAt
  comments(first: 10) { nodes { authorAssociation } }`;

const FIELDS = `
  nameWithOwner url description isArchived isFork stargazerCount createdAt
  licenseInfo { spdxId }
  manifest: object(expression: "HEAD:.traefik.yml") { ... on Blob { text } }
  defaultBranchRef { target { ... on Commit { history(first: 100) {
    pageInfo { hasNextPage endCursor } nodes { committedDate author { name user { login } } }
  } } } }
  releases(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { tagName publishedAt createdAt } }
  refs(refPrefix: "refs/tags/", first: 100, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
    nodes { name target { ... on Commit { committedDate } ... on Tag { target { ... on Commit { committedDate } } } } }
  }
  openIssues: issues(states: OPEN) { totalCount }
  openPulls: pullRequests(states: OPEN) { totalCount }
  issues(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { state ${THREAD} } }
  pullRequests(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { mergedAt ${THREAD} } }`;

const thread = (t) => ({
  association: t.authorAssociation,
  createdAt: t.createdAt,
  merged: Boolean(t.mergedAt),
  maintainerReplied: t.comments.nodes.some((c) => MAINTAINER.has(c.authorAssociation)),
});

// Go module versions. Monorepos also carry tags such as plugins/x/v1.2.3, which Traefik cannot install.
const VERSION = /^v\d+\.\d+\.\d+/;

export function normalize(r) {
  const tag = r.refs?.nodes.find((t) => VERSION.test(t.name));
  const tagDate = tag?.target?.committedDate ?? tag?.target?.target?.committedDate ?? null;
  const release = r.releases.nodes.find((x) => VERSION.test(x.tagName));
  const releaseDate = release?.publishedAt ?? release?.createdAt ?? null;
  // Traefik installs plugins from git tags, so a tag counts even without a GitHub release.
  const useTag = tagDate && (!releaseDate || tagDate > releaseDate);
  return {
    repo: r.nameWithOwner,
    url: r.url,
    description: r.description,
    archived: r.isArchived,
    fork: r.isFork,
    stars: r.stargazerCount,
    createdAt: r.createdAt,
    license: r.licenseInfo?.spdxId ?? null,
    manifest: r.manifest?.text ?? null,
    commits: commitDates(r.defaultBranchRef?.target?.history?.nodes ?? []),
    historyStart: r.defaultBranchRef?.target?.history?.nodes.at(-1)?.committedDate ?? null,
    historyCursor: r.defaultBranchRef?.target?.history?.pageInfo.hasNextPage
      ? r.defaultBranchRef.target.history.pageInfo.endCursor
      : null,
    lastRelease: useTag ? tagDate : releaseDate,
    version: useTag ? tag.name : release?.tagName ?? null,
    openIssues: r.openIssues.totalCount,
    openPulls: r.openPulls.totalCount,
    threads: [...r.issues.nodes, ...r.pullRequests.nodes]
      .filter((t) => !DEPENDABOT.test(t.author?.login ?? ''))
      .map(thread),
    // traefiker opens an issue when the official catalog fails to load a plugin.
    catalogError: r.issues.nodes.some((i) => i.state === 'OPEN' && i.author?.login === 'traefiker'),
  };
}

/** Keep paging until the last year is covered and at least one relevant commit is found. */
export async function completeHistory(graphql, repo, now, maxPages = 10) {
  const [owner, name] = repo.repo.split('/');
  for (let page = 0; repo.historyCursor && page < maxPages; page++) {
    if (repo.commits.length && now - Date.parse(repo.historyStart) > 366 * 864e5) break;
    const data = await graphql(
      `query($owner: String!, $name: String!, $after: String) {
        repository(owner: $owner, name: $name) { defaultBranchRef { target { ... on Commit {
          history(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes { committedDate author { name user { login } } }
          }
        } } } }
      }`,
      { owner, name, after: repo.historyCursor },
    );
    const history = data.repository.defaultBranchRef.target.history;
    repo.commits.push(...commitDates(history.nodes));
    repo.historyStart = history.nodes.at(-1)?.committedDate ?? repo.historyStart;
    repo.historyCursor = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
  }
  return repo;
}

/** Fetches a batch; if GitHub chokes on it, splits it so one heavy repo cannot sink the rest. */
async function fetchBatch(graphql, names) {
  const query = `{ ${names
    .map((full, i) => {
      const [owner, name] = full.split('/').map((s) => JSON.stringify(s));
      return `r${i}: repository(owner: ${owner}, name: ${name}) { ${FIELDS} }`;
    })
    .join('\n')} }`;
  try {
    return Object.values(await graphql(query)).filter(Boolean).map(normalize);
  } catch (error) {
    if (error.fatal) throw error;
    if (names.length === 1) {
      console.warn(`Skipping ${names[0]}: ${error.message}`);
      return [];
    }
    const half = names.length >> 1;
    return [
      ...(await fetchBatch(graphql, names.slice(0, half))),
      ...(await fetchBatch(graphql, names.slice(half))),
    ];
  }
}

export async function fetchRepos(graphql, names, now, { batchSize = 10, concurrency = 4 } = {}) {
  const batches = [];
  for (let i = 0; i < names.length; i += batchSize) batches.push(names.slice(i, i + batchSize));
  const out = [];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (batches.length) {
        for (const repo of await fetchBatch(graphql, batches.shift())) {
          // Without a manifest it is not a plugin: no point in reading its whole history.
          out.push(repo.manifest ? await completeHistory(graphql, repo, now) : repo);
        }
      }
    }),
  );
  return out;
}
