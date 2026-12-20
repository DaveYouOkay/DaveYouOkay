#!/usr/bin/env node
// Renders profile/stats-light.svg and profile/stats-dark.svg from the GitHub GraphQL API.
// No dependencies: needs Node 20+ (global fetch).
//
// Env:
//   GH_TOKEN        token for the GraphQL API (required)
//   LOGIN           GitHub username (default: DaveYouOkay)
//   EXCLUDE_LANGS   comma-separated languages to leave out of "Top languages", e.g. "HTML,ShaderLab"
//   OUT_DIR         where to write the SVGs (default: profile)
//   STATS_FIXTURE   path to a saved API response (JSON) to render without calling the API

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const LOGIN = process.env.LOGIN || 'DaveYouOkay';
const OUT_DIR = process.env.OUT_DIR || 'profile';
const EXCLUDE = new Set(
  (process.env.EXCLUDE_LANGS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);
const TOP_LANGS = 6;

const QUERY = `
query ($login: String!, $after: String) {
  user(login: $login) {
    name
    login
    contributionsCollection {
      totalCommitContributions
      restrictedContributionsCount
      totalPullRequestContributions
      totalIssueContributions
      contributionCalendar {
        totalContributions
        weeks { contributionDays { date contributionCount } }
      }
    }
    repositoriesContributedTo(contributionTypes: [COMMIT, PULL_REQUEST, ISSUE], includeUserRepositories: false) {
      totalCount
    }
    repositories(first: 100, after: $after, ownerAffiliations: OWNER, isFork: false) {
      pageInfo { hasNextPage endCursor }
      nodes {
        isPrivate
        stargazerCount
        languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
          edges { size node { name color } }
        }
      }
    }
  }
}`;

async function gql(variables) {
  const token = process.env.GH_TOKEN;
  if (!token) throw new Error('GH_TOKEN is not set');
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'profile-stats-script',
    },
    body: JSON.stringify({ query: QUERY, variables }),
  });
  const body = await res.json();
  if (!res.ok || body.errors) {
    throw new Error(
      `GraphQL request failed (${res.status}): ${JSON.stringify(body.errors ?? body)}`,
    );
  }
  return body.data.user;
}

/** Fetches the user and every owned, non-fork repository (100 per page). */
async function fetchUser() {
  let user;
  const repos = [];
  let after = null;
  do {
    const page = await gql({ login: LOGIN, after });
    if (!page) throw new Error(`User "${LOGIN}" not found`);
    user ??= page;
    repos.push(...page.repositories.nodes);
    after = page.repositories.pageInfo.hasNextPage ? page.repositories.pageInfo.endCursor : null;
  } while (after);
  user.repositories = { nodes: repos };
  return user;
}

/** Current and longest daily streaks over the calendar (the last year). Today doesn't break a streak yet. */
function streaks(days) {
  let longest = 0;
  let run = 0;
  for (const d of days) {
    run = d.contributionCount > 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  let current = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    if (days[i].contributionCount > 0) current++;
    else if (i === days.length - 1) continue;
    else break;
  }
  return { current, longest };
}

function summarize(user) {
  const c = user.contributionsCollection;
  const repos = user.repositories.nodes;
  const days = c.contributionCalendar.weeks.flatMap((w) => w.contributionDays);

  const bytes = new Map();
  for (const repo of repos) {
    for (const { size, node } of repo.languages.edges) {
      if (EXCLUDE.has(node.name.toLowerCase())) continue;
      const prev = bytes.get(node.name) ?? { size: 0, color: node.color };
      prev.size += size;
      bytes.set(node.name, prev);
    }
  }
  const total = [...bytes.values()].reduce((s, l) => s + l.size, 0) || 1;
  const languages = [...bytes.entries()]
    .sort((a, b) => b[1].size - a[1].size)
    .slice(0, TOP_LANGS)
    .map(([name, l]) => ({ name, color: l.color || '#8b949e', share: l.size / total }));

  return {
    name: user.name || user.login,
    stats: [
      ['Contributions (last year)', c.contributionCalendar.totalContributions],
      ['Commits (last year)', c.totalCommitContributions + c.restrictedContributionsCount],
      ['Pull requests (last year)', c.totalPullRequestContributions],
      [
        'Stars on my repos',
        repos.filter((r) => !r.isPrivate).reduce((s, r) => s + r.stargazerCount, 0),
      ],
      ['Contributed to (other repos)', user.repositoriesContributedTo.totalCount],
      ['Current / longest streak', streaks(days)],
    ],
    languages,
  };
}

const THEMES = {
  light: {
    bg: '#ffffff',
    border: '#d0d7de',
    title: '#1f2328',
    text: '#424a53',
    muted: '#656d76',
    track: '#eaeef2',
  },
  dark: {
    bg: '#0d1117',
    border: '#30363d',
    title: '#f0f6fc',
    text: '#c9d1d9',
    muted: '#8b949e',
    track: '#21262d',
  },
};

const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  );
const fmt = (n) => new Intl.NumberFormat('en-US').format(n);
const value = (v) => (typeof v === 'object' ? `${v.current} / ${v.longest} days` : fmt(v));

function render(data, t) {
  const W = 760;
  const H = 220;
  const font = `font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"`;
  const colX = 400;
  const barW = W - colX - 30;

  const statRows = data.stats
    .map(
      ([label, v], i) => `
    <text x="30" y="${80 + i * 24}" fill="${t.text}" font-size="14">${esc(label)}</text>
    <text x="360" y="${80 + i * 24}" fill="${t.title}" font-size="14" font-weight="600" text-anchor="end">${esc(value(v))}</text>`,
    )
    .join('');

  // One stacked bar, then a two-column legend.
  let x = colX;
  const segments = data.languages
    .map((l) => {
      const w = Math.max(l.share * barW, 2);
      const seg = `<rect x="${x.toFixed(1)}" y="70" width="${w.toFixed(1)}" height="10" fill="${esc(l.color)}"/>`;
      x += w;
      return seg;
    })
    .join('');
  const legend = data.languages
    .map((l, i) => {
      const lx = colX + (i % 2) * (barW / 2);
      const ly = 110 + Math.floor(i / 2) * 26;
      return `
    <circle cx="${lx + 5}" cy="${ly - 4}" r="5" fill="${esc(l.color)}"/>
    <text x="${lx + 16}" y="${ly}" fill="${t.text}" font-size="13">${esc(l.name)} <tspan fill="${t.muted}">${(l.share * 100).toFixed(1)}%</tspan></text>`;
    })
    .join('');

  const desc = [
    ...data.stats.map(([label, v]) => `${label}: ${value(v)}`),
    `Top languages: ${data.languages.map((l) => `${l.name} ${(l.share * 100).toFixed(1)}%`).join(', ')}`,
  ].join('. ');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="title desc">
  <title id="title">GitHub stats for ${esc(data.name)}</title>
  <desc id="desc">${esc(desc)}</desc>
  <g ${font}>
    <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="8" fill="${t.bg}" stroke="${t.border}"/>
    <text x="30" y="40" fill="${t.title}" font-size="18" font-weight="600">GitHub stats</text>
    <text x="${colX}" y="40" fill="${t.title}" font-size="18" font-weight="600">Top languages</text>${statRows}
    <clipPath id="bar"><rect x="${colX}" y="70" width="${barW}" height="10" rx="5"/></clipPath>
    <rect x="${colX}" y="70" width="${barW}" height="10" rx="5" fill="${t.track}"/>
    <g clip-path="url(#bar)">${segments}</g>${legend}
  </g>
</svg>
`;
}

const user = process.env.STATS_FIXTURE
  ? JSON.parse(await readFile(process.env.STATS_FIXTURE, 'utf8'))
  : await fetchUser();
const data = summarize(user);

await mkdir(OUT_DIR, { recursive: true });
for (const [name, theme] of Object.entries(THEMES)) {
  const file = join(OUT_DIR, `stats-${name}.svg`);
  await writeFile(file, render(data, theme));
  console.log(`wrote ${file}`);
}
