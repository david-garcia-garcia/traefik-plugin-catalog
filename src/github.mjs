const MAINTAINER = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
// Routine dependency bumps say nothing about whether anyone maintains the plugin.
const DEPENDABOT = /^dependabot(-preview)?(\[bot\])?$/i;
const byDependabot = (c) => DEPENDABOT.test(c.author?.name ?? '') || DEPENDABOT.test(c.author?.user?.login ?? '');
const relevantCommits = (nodes) =>
  nodes.filter((c) => !byDependabot(c)).map((c) => ({
    oid: c.oid, date: c.committedDate, author: c.author?.user?.login ?? null,
  }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createClient({ token, fetchImpl = fetch, retryMs = 5000, limitMs = 60_000 }) {
  // Shared by all requests: GitHub extends the block if others keep calling during it.
  let pausedUntil = 0;
  return async function graphql(query, variables = {}) {
    let limited = 0;
    for (let attempt = 1; ; attempt++) {
      while (pausedUntil > Date.now()) await sleep(pausedUntil - Date.now());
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
        // Secondary rate limit (too many requests in a short time): it clears within minutes.
        if (res.status === 403 || res.status === 429) {
          const reason = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
          if (res.headers.get('x-ratelimit-remaining') === '0' || ++limited === 5) {
            throw Object.assign(new Error(reason), { fatal: true });
          }
          const wait = Number(res.headers.get('retry-after')) * 1000 || limitMs * limited;
          console.warn(`GitHub asked to slow down, waiting ${Math.round(wait / 1000)} s (${reason})`);
          pausedUntil = Math.max(pausedUntil, Date.now() + wait);
          attempt--;
          continue;
        }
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

const THREAD = `author { __typename login } authorAssociation createdAt
  comments(first: 10) { nodes { authorAssociation } }`;

const FIELDS = `
  nameWithOwner url description isArchived isFork stargazerCount forkCount createdAt
  licenseInfo { spdxId }
  manifest: object(expression: "HEAD:.traefik.yml") { ... on Blob { text } }
  defaultBranchRef { target { ... on Commit { history(first: 100) {
    pageInfo { hasNextPage endCursor } nodes { oid committedDate author { name user { login } } }
  } } } }
  releases(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { tagName publishedAt createdAt } }
  refs(refPrefix: "refs/tags/", first: 100, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
    nodes { name target { ... on Commit { committedDate } ... on Tag { target { ... on Commit { committedDate } } } } }
  }
  openIssues: issues(states: OPEN) { totalCount }
  openPulls: pullRequests(states: OPEN) { totalCount }
  issues(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${THREAD} } }
  pullRequests(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { mergedAt ${THREAD} } }`;

const thread = (t) => ({
  author: t.author?.login ?? null,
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
    forks: r.forkCount,
    createdAt: r.createdAt,
    license: r.licenseInfo?.spdxId ?? null,
    manifest: r.manifest?.text ?? null,
    commits: relevantCommits(r.defaultBranchRef?.target?.history?.nodes ?? []),
    historyCursor: r.defaultBranchRef?.target?.history?.pageInfo.hasNextPage
      ? r.defaultBranchRef.target.history.pageInfo.endCursor
      : null,
    lastRelease: useTag ? tagDate : releaseDate,
    version: useTag ? tag.name : release?.tagName ?? null,
    openIssues: r.openIssues.totalCount,
    openPulls: r.openPulls.totalCount,
    threads: [...r.issues.nodes, ...r.pullRequests.nodes]
      // Requests opened by GitHub Apps (Renovate, github-actions...) or by the official catalog's
      // account are not users asking for help. Agents using a personal account do count.
      .filter((t) => t.author?.__typename !== 'Bot' && t.author?.login !== 'traefiker')
      .map(thread),
  };
}

/** Reads the rest of the history (up to 1100 commits), needed to tell own commits from copied ones. */
export async function completeHistory(graphql, repo, maxPages = 10) {
  const [owner, name] = repo.repo.split('/');
  for (let page = 0; repo.historyCursor && page < maxPages; page++) {
    const data = await graphql(
      `query($owner: String!, $name: String!, $after: String) {
        repository(owner: $owner, name: $name) { defaultBranchRef { target { ... on Commit {
          history(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes { oid committedDate author { name user { login } } }
          }
        } } } }
      }`,
      { owner, name, after: repo.historyCursor },
    );
    const history = data.repository.defaultBranchRef.target.history;
    repo.commits.push(...relevantCommits(history.nodes));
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

export async function fetchRepos(graphql, names, { isPlugin = (r) => Boolean(r.manifest), batchSize = 10, concurrency = 4 } = {}) {
  const batches = [];
  for (let i = 0; i < names.length; i += batchSize) batches.push(names.slice(i, i + batchSize));
  const out = [];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (batches.length) {
        for (const repo of await fetchBatch(graphql, batches.shift())) {
          out.push(isPlugin(repo) ? await completeHistory(graphql, repo) : repo);
        }
      }
    }),
  );
  return out;
}

/** Public standing of the maintainers. Accounts that fail to load are simply left unknown. */
export async function fetchUsers(graphql, logins, { batchSize = 20, concurrency = 4 } = {}) {
  const users = new Map();
  const batches = [];
  for (let i = 0; i < logins.length; i += batchSize) batches.push(logins.slice(i, i + batchSize));
  const load = async (batch) => {
    const query = `{ ${batch.map((login, i) => `u${i}: user(login: ${JSON.stringify(login)}) {
      login createdAt isGitHubStar followers { totalCount }
      repositories(first: 20, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC,
        orderBy: { field: STARGAZERS, direction: DESC }) { nodes { nameWithOwner stargazerCount } }
    }`).join('\n')} }`;
    try {
      for (const u of Object.values(await graphql(query)).filter(Boolean)) {
        users.set(u.login, {
          createdAt: u.createdAt,
          githubStar: u.isGitHubStar,
          followers: u.followers.totalCount,
          repos: u.repositories.nodes.map((r) => ({ name: r.nameWithOwner, stars: r.stargazerCount })),
        });
      }
    } catch (error) {
      if (error.fatal) throw error;
      if (batch.length === 1) return console.warn(`Skipping user: ${error.message}`);
      await load(batch.slice(0, batch.length >> 1));
      await load(batch.slice(batch.length >> 1));
    }
  };
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (batches.length) await load(batches.shift());
  }));
  return users;
}
