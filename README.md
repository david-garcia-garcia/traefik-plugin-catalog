# Traefik plugin catalog

A static catalog of Traefik plugins ranked by how well they are maintained, not by stars.
GitHub Actions rebuilds it daily and publishes it to GitHub Pages. No server, no dependencies.

## How it works

1. `src/github.mjs` finds repositories with the `traefik-plugin` topic, adds those in the
   official catalog, and reads their state through the GitHub GraphQL API.
2. `src/catalog.mjs` keeps non-fork repositories with a valid `.traefik.yml` in the root.
3. `src/score.mjs` assigns status and score. Weights and thresholds are at the top of the file.
4. `src/build.mjs` writes `dist/` (the site and `catalog.json`) and `data/status.json`, which
   records when each plugin changed status.

Copies pushed as new repositories are not marked as forks, but they keep the original commit ids.
A commit found in several plugins counts only for the oldest repository, and commits dated more than
30 days before the repository was created do not count, in case the original is not listed.

Maintainers' standing is published only as part of the plugin score, never per person.

`pushed_at` is deliberately unused: a push to any branch updates it, even in repositories whose
default branch has not changed in years. Only commits on the default branch count.
Dependabot commits and pull requests are ignored; other automation counts like any other activity.

If a build finds under 80% of the previous number of plugins, it fails and the published
site stays as it was.

## Setup

In **Settings → Pages**, set **Source** to **GitHub Actions**. Then run the *Catalog* workflow.

## Local use

Requires Node 24 and a GitHub token; no scopes are needed.

```sh
npm test
GITHUB_TOKEN=... npm run build
npx serve dist
```
