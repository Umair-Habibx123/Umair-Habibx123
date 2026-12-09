#!/usr/bin/env node
// Keeps the profile README current: featured projects, recent projects, recent activity,
// and the stats, languages and contribution cards in assets/generated.
// Runs in GitHub Actions on a schedule. No dependencies: Node 20+ only.
//
//   node .github/scripts/update-profile.mjs                  live data (needs GITHUB_TOKEN)
//   node .github/scripts/update-profile.mjs --fixture f.json  offline test with saved data
//   node .github/scripts/update-profile.mjs --dump f.json     also save the fetched data

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const USER = process.env.PROFILE_USER || (process.env.GITHUB_REPOSITORY || '').split('/')[0] || 'Umair-Habibx123';
const TOKEN = process.env.GITHUB_TOKEN;

const CONFIG = {
  featuredCount: 6,       // pinned repos come first, then the best of the rest
  recentCount: 5,
  activityCount: 6,
  languageCount: 6,
  excludeRepos: [USER],   // repos never shown as projects
  ignoreLanguages: [],    // for example ['Jupyter Notebook']
};

/* ---------------- Fetching ---------------- */

async function gql(query, variables = {}) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${TOKEN}`, 'Content-Type': 'application/json', 'User-Agent': `${USER}-profile` },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(`GitHub GraphQL error: ${JSON.stringify(json.errors || json)}`);
  return json.data;
}

async function rest(pathname) {
  const res = await fetch(`https://api.github.com${pathname}`, {
    headers: { Authorization: `bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': `${USER}-profile` },
  });
  if (!res.ok) throw new Error(`GitHub REST error ${res.status} for ${pathname}`);
  return res.json();
}

async function fetchLive() {
  if (!TOKEN) throw new Error('Set GITHUB_TOKEN, or run with --fixture <file>.');

  const base = await gql(`query($login: String!) {
    user(login: $login) {
      login name createdAt bio company location websiteUrl email
      status { message }
      socialAccounts(first: 10) { nodes { provider displayName url } }
      followers { totalCount }
      pullRequests { totalCount }
      contributionsCollection { contributionYears }
      pinnedItems(first: 6, types: REPOSITORY) { nodes { ... on Repository { name } } }
    }
  }`, { login: USER });
  const u = base.user;

  const repos = [];
  let cursor = null;
  do {
    const page = await gql(`query($login: String!, $cursor: String) {
      user(login: $login) {
        repositories(first: 100, after: $cursor, ownerAffiliations: OWNER, privacy: PUBLIC, orderBy: {field: PUSHED_AT, direction: DESC}) {
          pageInfo { hasNextPage endCursor }
          nodes {
            name description url homepageUrl stargazerCount forkCount isFork isArchived pushedAt createdAt
            primaryLanguage { name color }
            repositoryTopics(first: 8) { nodes { topic { name } } }
            languages(first: 10, orderBy: {field: SIZE, direction: DESC}) { edges { size node { name color } } }
          }
        }
      }
    }`, { login: USER, cursor });
    const conn = page.user.repositories;
    repos.push(...conn.nodes);
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);

  // One request for every year's contributions.
  const years = u.contributionsCollection.contributionYears;
  const parts = years.map((y) => `y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") {
    totalCommitContributions
    contributionCalendar { totalContributions weeks { contributionDays { date contributionCount } } }
  }`);
  const yearly = years.length ? (await gql(`query($login: String!) { user(login: $login) { ${parts.join('\n')} } }`, { login: USER })).user : {};

  let events = [];
  try { events = await rest(`/users/${USER}/events/public?per_page=60`); } catch { events = []; }

  // The public events feed is often empty, so recent work also comes from contributions data.
  const since = new Date(Date.now() - 30 * 864e5).toISOString();
  const emptyRecent = { commitContributionsByRepository: [], repositoryContributions: { nodes: [] }, pullRequestContributions: { nodes: [] } };
  const recent = await gql(`query($login: String!, $from: DateTime!) {
    user(login: $login) {
      contributionsCollection(from: $from) {
        commitContributionsByRepository(maxRepositories: 8) {
          repository { nameWithOwner isPrivate }
          contributions(first: 1, orderBy: {field: OCCURRED_AT, direction: DESC}) { totalCount nodes { occurredAt } }
        }
        repositoryContributions(first: 5) { nodes { occurredAt repository { nameWithOwner isPrivate } } }
        pullRequestContributions(first: 5) { nodes { occurredAt pullRequest { number url repository { nameWithOwner isPrivate } } } }
      }
    }
  }`, { login: USER, from: since })
    .then((d) => d.user.contributionsCollection)
    .catch((err) => { console.warn(`Recent work unavailable: ${err.message}`); return emptyRecent; });

  return {
    user: {
      login: u.login, name: u.name || u.login, createdAt: u.createdAt, followers: u.followers.totalCount, pullRequests: u.pullRequests.totalCount,
      bio: u.bio || '', company: u.company || '', location: u.location || '', website: u.websiteUrl || '', email: u.email || '',
      status: u.status ? u.status.message || '' : '',
      socials: (u.socialAccounts ? u.socialAccounts.nodes : []).map((a) => ({ provider: a.provider, name: a.displayName, url: a.url })),
    },
    pinned: u.pinnedItems.nodes.map((n) => n.name),
    repos: repos.map((r) => ({
      name: r.name, description: r.description || '', url: r.url, homepage: r.homepageUrl || '',
      stars: r.stargazerCount, forks: r.forkCount, isFork: r.isFork, isArchived: r.isArchived,
      pushedAt: r.pushedAt, createdAt: r.createdAt,
      language: r.primaryLanguage ? r.primaryLanguage.name : '',
      topics: r.repositoryTopics.nodes.map((t) => t.topic.name),
      languages: r.languages.edges.map((e) => ({ name: e.node.name, color: e.node.color, size: e.size })),
    })),
    years: years.map((y) => ({
      year: y,
      total: yearly[`y${y}`].contributionCalendar.totalContributions,
      commits: yearly[`y${y}`].totalCommitContributions,
      days: yearly[`y${y}`].contributionCalendar.weeks.flatMap((w) => w.contributionDays).map((d) => ({ date: d.date, count: d.contributionCount })),
    })),
    events: events.map((e) => ({ type: e.type, repo: e.repo.name, date: e.created_at, payload: e.payload || {} })),
    recentWork: [
      ...recent.commitContributionsByRepository.filter((c) => !c.repository.isPrivate).map((c) => ({
        kind: 'commits', repo: c.repository.nameWithOwner, count: c.contributions.totalCount,
        date: c.contributions.nodes[0] ? c.contributions.nodes[0].occurredAt : since,
      })),
      ...recent.repositoryContributions.nodes.filter((n) => !n.repository.isPrivate).map((n) => ({ kind: 'created', repo: n.repository.nameWithOwner, date: n.occurredAt })),
      ...recent.pullRequestContributions.nodes.filter((n) => !n.pullRequest.repository.isPrivate).map((n) => ({
        kind: 'pr', repo: n.pullRequest.repository.nameWithOwner, number: n.pullRequest.number, url: n.pullRequest.url, date: n.occurredAt,
      })),
    ],
  };
}

/* ---------------- Numbers ---------------- */

function computeStats(data) {
  const today = new Date().toISOString().slice(0, 10);
  const byDate = new Map();
  for (const y of data.years) for (const d of y.days) if (d.date <= today) byDate.set(d.date, d.count);
  const days = [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, count]) => ({ date, count }));

  let longest = 0, run = 0;
  for (const d of days) { run = d.count > 0 ? run + 1 : 0; longest = Math.max(longest, run); }
  let current = 0;
  let i = days.length - 1;
  if (i >= 0 && days[i].count === 0) i -= 1;  // today may not have contributions yet
  for (; i >= 0 && days[i].count > 0; i -= 1) current += 1;

  const last365 = days.slice(-365);
  const own = data.repos.filter((r) => !r.isFork);
  const weeks = [];
  const recent = days.slice(-364);
  for (let w = 0; w < recent.length; w += 7) {
    const chunk = recent.slice(w, w + 7);
    weeks.push({ start: chunk[0].date, count: chunk.reduce((s, d) => s + d.count, 0) });
  }

  return {
    activeDays: last365.filter((d) => d.count > 0).length,
    allTime: data.years.reduce((s, y) => s + y.total, 0),
    lastYear: last365.reduce((s, d) => s + d.count, 0),
    commits: data.years.reduce((s, y) => s + (y.commits || 0), 0),
    current, longest,
    repos: own.length,
    stars: own.reduce((s, r) => s + r.stars, 0),
    pullRequests: data.user.pullRequests || 0,
    since: (data.user.createdAt || '').slice(0, 4),
    weeks,
    days: last365,
  };
}

function computeLanguages(data) {
  const totals = new Map();
  for (const r of data.repos) {
    if (r.isFork || r.isArchived || CONFIG.excludeRepos.includes(r.name)) continue;
    for (const l of r.languages) {
      if (CONFIG.ignoreLanguages.includes(l.name)) continue;
      const cur = totals.get(l.name) || { name: l.name, color: l.color || '#8B949E', size: 0 };
      cur.size += l.size;
      totals.set(l.name, cur);
    }
  }
  const list = [...totals.values()].sort((a, b) => b.size - a.size);
  const sum = list.reduce((s, l) => s + l.size, 0) || 1;
  const top = list.slice(0, CONFIG.languageCount);
  const rest = list.slice(CONFIG.languageCount).reduce((s, l) => s + l.size, 0);
  if (rest > 0) top.push({ name: 'Other', color: '#8B949E', size: rest });
  return top.map((l) => ({ ...l, pct: (l.size / sum) * 100 }));
}

/* ---------------- Cards (SVG) ---------------- */

// Same palette as the portfolio (umairhabib.vercel.app): night surfaces, and the
// violet -> pink -> amber gradient used only for the things that matter.
const THEMES = {
  dark: {
    bg: '#141414', panel: '#1b1b1d', border: '#2a2a2e', grid: '#232326',
    text: '#ededf0', muted: '#9999a1', faint: '#66666e',
    g1: '#8b5cf6', g2: '#ec4899', g3: '#f59e0b',
    heat: ['#1f1f22', '#3b2a5c', '#7c3aed', '#db2777', '#f59e0b'],
  },
  light: {
    bg: '#fbfbfc', panel: '#f4f4f6', border: '#e3e3e8', grid: '#ececf0',
    text: '#1f1f1f', muted: '#66666e', faint: '#9999a1',
    g1: '#7c3aed', g2: '#db2777', g3: '#d97706',
    heat: ['#ececf0', '#ddd6fe', '#a78bfa', '#ec4899', '#f59e0b'],
  },
};
const FONT = `'Segoe UI',-apple-system,BlinkMacSystemFont,Helvetica,Arial,sans-serif`;
const MONO = `ui-monospace,SFMono-Regular,'JetBrains Mono',Menlo,Consolas,monospace`;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = (n) => Number(n).toLocaleString('en-US');
const month = (d) => new Date(`${d}T00:00:00Z`).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });

/** The card shell: rounded panel, a 2px gradient rule along the top, a title and an optional note. */
function frame(w, h, t, id, title, note, body, label) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}">
<defs>
  <linearGradient id="${id}-g" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${t.g1}"/><stop offset=".55" stop-color="${t.g2}"/><stop offset="1" stop-color="${t.g3}"/></linearGradient>
  <clipPath id="${id}-c"><rect width="${w}" height="${h}" rx="14"/></clipPath>
</defs>
<style>
  text { font-family: ${FONT}; }
  .mono { font-family: ${MONO}; }
  /* No entrance animation: a browser does not run it for images below the fold, which left cards blank. */
</style>
<g clip-path="url(#${id}-c)">
  <rect width="${w}" height="${h}" fill="${t.bg}"/>
  <rect width="${w}" height="2" fill="url(#${id}-g)"/>
</g>
<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="14" fill="none" stroke="${t.border}"/>
${title ? `<text x="28" y="42" font-size="15" font-weight="600" fill="${t.text}">${esc(title)}</text>` : ''}
${note ? `<text x="${w - 28}" y="42" font-size="12" text-anchor="end" fill="${t.muted}" class="mono">${esc(note)}</text>` : ''}
${body}
</svg>
`;
}

/** Headline figures: one big number in the gradient, the rest quiet. */
function overviewCard(stats, name, t) {
  const w = 860, h = 200, id = 'ov';
  const hero = `<g class="in">
  <text x="28" y="112" font-size="46" font-weight="700" fill="url(#${id}-g)" letter-spacing="-1">${esc(num(stats.lastYear))}</text>
  <text x="28" y="140" font-size="13" fill="${t.muted}">contributions in the last 12 months</text>
  <text x="28" y="168" font-size="11.5" fill="${t.faint}" class="mono">${esc(num(stats.allTime))} all time · ${esc(num(stats.activeDays))} active days</text>
</g>`;
  const tiles = [
    ['Current streak', `${num(stats.current)} ${stats.current === 1 ? 'day' : 'days'}`],
    ['Longest streak', `${num(stats.longest)} ${stats.longest === 1 ? 'day' : 'days'}`],
    ['Commits', num(stats.commits)],
    stats.pullRequests > 0 ? ['Pull requests', num(stats.pullRequests)] : ['Active days', num(stats.activeDays)],
    ['Public repos', num(stats.repos)],
    ['Stars earned', num(stats.stars)],
  ];
  const x0 = 350, colW = (w - 28 - x0) / 3;
  const cells = tiles.map(([label, value], i) => {
    const x = x0 + (i % 3) * colW, y = i < 3 ? 86 : 150;
    return `<g class="in" style="animation-delay:${80 + i * 50}ms">
  <text x="${x}" y="${y}" font-size="22" font-weight="600" fill="${t.text}">${esc(value)}</text>
  <text x="${x}" y="${y + 20}" font-size="12" fill="${t.muted}">${esc(label)}</text>
</g>`;
  }).join('\n');
  const divider = `<rect x="${x0 - 28}" y="70" width="1" height="104" fill="${t.border}"/>`;
  const since = stats.since ? `on GitHub since ${stats.since}` : '';
  return frame(w, h, t, id, `${name} on GitHub`, since, hero + divider + cells,
    `${name}: ${num(stats.lastYear)} contributions in the last year, ${num(stats.allTime)} all time, ${num(stats.repos)} public repositories, current streak ${stats.current} days`);
}

/** Languages as a donut (GitHub's own language colours) with a ranked legend. */
function languagesCard(langs, t) {
  const w = 420, h = 260, id = 'lg';
  if (!langs.length) return frame(w, h, t, id, 'Most used languages', '', `<text x="28" y="110" font-size="13" fill="${t.muted}">No language data yet.</text>`, 'No language data yet');
  const cx = 110, cy = 152, r = 66, sw = 18, C = 2 * Math.PI * r;
  let acc = 0;
  const arcs = langs.map((l, i) => {
    const len = (l.pct / 100) * C;
    const gap = langs.length > 1 ? Math.min(2, len / 3) : 0;
    const seg = `<circle class="in" style="animation-delay:${i * 50}ms" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${l.color}" stroke-width="${sw}"
  stroke-dasharray="${Math.max(0.1, len - gap).toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${(-acc).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"><title>${esc(l.name)} ${l.pct.toFixed(1)}%</title></circle>`;
    acc += len;
    return seg;
  }).join('\n');
  const top = langs[0];
  const centre = `<text x="${cx}" y="${cy + 2}" font-size="22" font-weight="700" text-anchor="middle" fill="${t.text}">${top.pct.toFixed(0)}%</text>
<text x="${cx}" y="${cy + 20}" font-size="11.5" text-anchor="middle" fill="${t.muted}">${esc(top.name)}</text>`;
  const lx = 214, rowH = Math.min(26, 168 / langs.length);
  const legend = langs.map((l, i) => {
    const y = 92 + i * rowH;
    const bw = Math.max(2, (l.pct / 100) * 178);
    return `<g class="in" style="animation-delay:${120 + i * 50}ms">
  <circle cx="${lx + 4}" cy="${y - 4}" r="4" fill="${l.color}"/>
  <text x="${lx + 14}" y="${y}" font-size="12.5" fill="${t.text}">${esc(l.name)}</text>
  <text x="${w - 28}" y="${y}" font-size="12" text-anchor="end" fill="${t.muted}" class="mono">${l.pct.toFixed(1)}%</text>
  <rect x="${lx + 14}" y="${y + 5}" width="164" height="2" rx="1" fill="${t.grid}"/>
  <rect x="${lx + 14}" y="${y + 5}" width="${Math.min(164, bw).toFixed(1)}" height="2" rx="1" fill="${l.color}"/>
</g>`;
  }).join('\n');
  const ring = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${t.grid}" stroke-width="${sw}"/>`;
  return frame(w, h, t, id, 'Most used languages', 'by code size', ring + arcs + centre + legend,
    `Most used languages: ${langs.map((l) => `${l.name} ${l.pct.toFixed(0)}%`).join(', ')}`);
}

/** Weekly contributions over the last year as a smooth area chart, with the busiest week marked. */
function activityCard(stats, t) {
  const w = 420, h = 260, id = 'ac';
  const left = 28, right = w - 28, top = 104, bottom = 210;
  const weeks = stats.weeks;
  if (!weeks.length) return frame(w, h, t, id, 'Contribution activity', '', '', 'No activity yet');
  const max = Math.max(1, ...weeks.map((wk) => wk.count));
  const step = (right - left) / Math.max(1, weeks.length - 1);
  const pts = weeks.map((wk, i) => [left + i * step, bottom - ((bottom - top) * wk.count) / max]);
  // Catmull-Rom to cubic Bezier, clamped so the curve never dips below the baseline
  const d = pts.map((p, i) => {
    if (i === 0) return `M${p[0].toFixed(1)},${p[1].toFixed(1)}`;
    const p0 = pts[i - 2] || pts[i - 1], p1 = pts[i - 1], p3 = pts[i + 1] || p;
    const c1 = [p1[0] + (p[0] - p0[0]) / 6, Math.min(bottom, p1[1] + (p[1] - p0[1]) / 6)];
    const c2 = [p[0] - (p3[0] - p1[0]) / 6, Math.min(bottom, p[1] - (p3[1] - p1[1]) / 6)];
    return `C${c1[0].toFixed(1)},${c1[1].toFixed(1)} ${c2[0].toFixed(1)},${c2[1].toFixed(1)} ${p[0].toFixed(1)},${p[1].toFixed(1)}`;
  }).join(' ');
  const area = `${d} L${right},${bottom} L${left},${bottom} Z`;
  const grid = [0.5, 1].map((f) => {
    const y = bottom - (bottom - top) * f;
    return `<line x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="${t.grid}" stroke-dasharray="2 4"/>
<text x="${left}" y="${y - 6}" font-size="10.5" fill="${t.faint}" class="mono">${num(Math.round(max * f))}</text>`;
  }).join('\n');
  const peakI = weeks.reduce((b, wk, i) => (wk.count > weeks[b].count ? i : b), 0);
  const [px, py] = pts[peakI];
  const peak = weeks[peakI].count ? `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4" fill="${t.bg}" stroke="${t.g2}" stroke-width="2"/>
<text x="${Math.min(Math.max(px, left + 70), right - 56).toFixed(1)}" y="${Math.max(88, py - 12).toFixed(1)}" font-size="11" text-anchor="middle" fill="${t.text}" class="mono">${num(weeks[peakI].count)} · wk of ${esc(month(weeks[peakI].start))}</text>` : '';
  const quarter = Math.floor(weeks.length / 4);
  const ticks = [0, quarter, quarter * 2, quarter * 3].map((i) => `<text x="${(left + i * step).toFixed(1)}" y="${bottom + 20}" font-size="10.5" fill="${t.faint}" class="mono">${esc(month(weeks[i].start))}</text>`).join('')
    + `<text x="${right}" y="${bottom + 20}" font-size="10.5" text-anchor="end" fill="${t.faint}" class="mono">now</text>`;
  const body = `<defs>
  <linearGradient id="${id}-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${t.g2}" stop-opacity=".35"/><stop offset="1" stop-color="${t.g1}" stop-opacity="0"/></linearGradient>
</defs>
<text x="28" y="62" font-size="12" fill="${t.muted}">${num(stats.lastYear)} contributions in the last 12 months, by week</text>
${grid}
<line x1="${left}" x2="${right}" y1="${bottom}" y2="${bottom}" stroke="${t.border}"/>
<path class="in" d="${area}" fill="url(#${id}-fill)"/>
<path class="in" d="${d}" fill="none" stroke="url(#${id}-g)" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"/>
${peak}
${ticks}`;
  return frame(w, h, t, id, 'Contribution activity', '52 weeks', body, `Contribution activity: ${num(stats.lastYear)} contributions in the last 12 months, busiest week ${weeks[peakI].count}`);
}

/**
 * A year of days as a calendar grid on the violet -> pink -> amber ramp, with a snake that
 * winds through every column and eats the coloured days, then the grid fills back in.
 * Pure SVG animation (SMIL), so it plays inside GitHub's <img>.
 */
function heatmapCard(stats, t) {
  const days = stats.days.slice(-364);
  const w = 860, id = 'hm', cell = 12, gap = 3, x0 = 52, y0 = 74, pitch = cell + gap;
  const first = days.length ? new Date(`${days[0].date}T00:00:00Z`).getUTCDay() : 0;
  const nonZero = days.map((d) => d.count).filter(Boolean).sort((a, b) => a - b);
  const q = (f) => nonZero.length ? nonZero[Math.min(nonZero.length - 1, Math.floor(f * nonZero.length))] : 1;
  const cuts = [q(0.25), q(0.5), q(0.8)];
  const level = (c) => (c === 0 ? 0 : c <= cuts[0] ? 1 : c <= cuts[1] ? 2 : c <= cuts[2] ? 3 : 4);
  const cols = Math.ceil((days.length + first) / 7);

  // The snake's route: down the first column, up the next, and so on (every step is one cell).
  const route = [];
  for (let c = 0; c < cols; c += 1) for (let k = 0; k < 7; k += 1) route.push([c, c % 2 === 0 ? k : 6 - k]);
  const stepOf = new Map(route.map(([c, r], i) => [`${c},${r}`, i]));
  const speed = 0.085;                       // seconds per cell
  const run = route.length * speed;
  const T = +(run + 3).toFixed(2);           // 3 s pause with the full grid before it starts again
  const at = (i) => +((i * speed) / T).toFixed(4);

  let lastMonth = '';
  const labels = [];
  const rects = days.map((d, i) => {
    const k = i + first, col = Math.floor(k / 7), row = k % 7;
    const x = x0 + col * pitch, y = y0 + row * pitch;
    const m = month(d.date);
    if (row === 0 && m !== lastMonth) { labels.push(`<text x="${x}" y="${y0 - 10}" font-size="10.5" fill="${t.faint}" class="mono">${m}</text>`); lastMonth = m; }
    const lv = level(d.count), fill = t.heat[lv];
    const eat = lv ? `<animate attributeName="fill" dur="${T}s" repeatCount="indefinite" calcMode="discrete" values="${fill};${t.heat[0]};${fill}" keyTimes="0;${at(stepOf.get(`${col},${row}`) + 1)};0.995"/>` : '';
    return `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="3" fill="${fill}"><title>${d.date}: ${d.count}</title>${eat}</rect>`;
  }).join('');

  const path = route.map(([c, r], i) => `${i ? 'L' : 'M'}${x0 + c * pitch},${y0 + r * pitch}`).join(' ');
  const body = [t.g2, t.g2, t.g1, t.g1, t.g1].map((c, k) => {
    const delay = +(k * speed).toFixed(3);
    return `<rect width="${cell}" height="${cell}" rx="${k ? 3 : 4}" fill="${c}" opacity="0">
  <set attributeName="opacity" to="${(1 - k * 0.14).toFixed(2)}" begin="${delay}s"/>
  <animateMotion path="${path}" dur="${T}s" begin="${delay}s" repeatCount="indefinite" keyPoints="0;1;1" keyTimes="0;${(run / T).toFixed(4)};1" calcMode="linear"/>
</rect>`;
  }).reverse().join('\n');

  const dayNames = [[1, 'Mon'], [3, 'Wed'], [5, 'Fri']].map(([r, n]) => `<text x="${x0 - 10}" y="${y0 + r * pitch + 10}" font-size="10" text-anchor="end" fill="${t.faint}" class="mono">${n}</text>`).join('');
  const h = y0 + 7 * pitch + 44;
  const legendY = h - 24;
  const legend = `<text x="${w - 150}" y="${legendY + 10}" font-size="10.5" text-anchor="end" fill="${t.faint}" class="mono">less</text>`
    + t.heat.map((c, i) => `<rect x="${w - 142 + i * pitch}" y="${legendY}" width="${cell}" height="${cell}" rx="3" fill="${c}"/>`).join('')
    + `<text x="${w - 142 + 5 * pitch + 4}" y="${legendY + 10}" font-size="10.5" fill="${t.faint}" class="mono">more</text>`;
  const streak = `<text x="${x0}" y="${legendY + 10}" font-size="11.5" fill="${t.muted}">Longest streak <tspan fill="${t.text}" font-weight="600">${num(stats.longest)} days</tspan> · current <tspan fill="${t.text}" font-weight="600">${num(stats.current)}</tspan></text>`;
  return frame(w, h, t, id, 'A year of contributions', `${num(stats.activeDays)} active days`, `${labels.join('')}${dayNames}${rects}${body}${streak}${legend}`,
    `Contribution calendar: ${num(stats.lastYear)} contributions on ${num(stats.activeDays)} days in the last year`);
}

/* ---------------- Header and project cards ---------------- */

/**
 * The facts for the header, about and tech cards, all taken from the GitHub data:
 * the profile fields (name, bio, company, location, website, status, social accounts)
 * and what the public repositories show (languages, topics, latest push).
 * To change what they say, edit your GitHub profile or your repositories' topics.
 */
function profileFacts(data, stats, langs) {
  const u = data.user;
  const own = data.repos.filter((r) => !r.isFork && !CONFIG.excludeRepos.includes(r.name));
  const topicCount = new Map();
  for (const r of own) for (const tp of r.topics) topicCount.set(tp, (topicCount.get(tp) || 0) + 1);
  const topics = [...topicCount.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k);
  const latest = own.slice().sort((a, b) => b.pushedAt.localeCompare(a.pushedAt))[0];
  return {
    login: u.login,
    name: u.name || u.login,
    bio: (u.bio || '').replace(/\s+/g, ' ').trim(),
    company: (u.company || '').trim(),
    location: (u.location || '').trim(),
    status: (u.status || '').trim(),
    since: stats.since,
    languages: langs.filter((l) => l.name !== 'Other').map((l) => l.name),
    topLanguage: langs[0],
    topics,
    latest,
    repos: own.length,
    stars: stats.stars,
    followers: u.followers || 0,
  };
}

/** Rough text width for the card fonts, so chips and wrapped lines fit without measuring. */
const textW = (s, size, mono = false) => [...String(s)].length * size * (mono ? 0.61 : 0.56);

function wrap(text, maxChars, maxLines) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ');
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > maxChars) { lines.push(cur); cur = w; } else cur = (cur + ' ' + w).trim();
    if (lines.length === maxLines) break;
  }
  if (lines.length < maxLines && cur) lines.push(cur);
  const used = lines.join(' ').length;
  if (used < String(text).replace(/\s+/g, ' ').trim().length && lines.length) lines[lines.length - 1] = lines[lines.length - 1].replace(/[\s,.;:-]*$/, '') + '…';
  return lines.filter(Boolean);
}

function chips(list, x, y, t, mono = true) {
  let cx = x;
  return list.map((c) => {
    const w = textW(c, 11.5, mono) + 20;
    const g = `<g><rect x="${cx.toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="24" rx="12" fill="${t.panel}" stroke="${t.border}"/>
<text x="${(cx + w / 2).toFixed(1)}" y="${y + 16}" font-size="11.5" text-anchor="middle" fill="${t.muted}"${mono ? ' class="mono"' : ''}>${esc(c)}</text></g>`;
    cx += w + 8;
    return g;
  }).join('\n');
}

function headerCard(F, stats, t) {
  const w = 860, h = 306, id = 'hd';
  const dots = [];
  for (let gx = 0; gx < 14; gx += 1) for (let gy = 0; gy < 10; gy += 1) dots.push(`<circle cx="${560 + gx * 22}" cy="${24 + gy * 22}" r="1" fill="${t.border}"/>`);
  const day = (iso) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const now = [
    F.status ? ['status', F.status] : null,
    F.latest ? ['latest push', `${F.latest.name} · ${day(F.latest.pushedAt)}`] : null,
    F.topLanguage ? ['most used', `${F.topLanguage.name} · ${F.topLanguage.pct.toFixed(0)}% of my code`] : null,
    ['on GitHub', `since ${F.since} · ${num(F.repos)} public repos`],
  ].filter(Boolean).slice(0, 3);
  const nowRows = now.map(([k, v], i) => `<g>
  <rect x="566" y="${112 + i * 52}" width="8" height="8" rx="2" fill="${[t.g1, t.g2, t.g3][i % 3]}"/>
  <text x="586" y="${121 + i * 52}" font-size="11" fill="${t.faint}" class="mono">${esc(k)}</text>
  <text x="586" y="${140 + i * 52}" font-size="13" fill="${t.text}">${esc(clip(v, 34))}</text>
</g>`).join('\n');
  const top = [F.location, `@${F.login}`].filter(Boolean).join(' · ');
  const bio = wrap(F.bio, 62, 3);
  const body = `<g opacity=".55">${dots.join('')}</g>
<rect x="544" y="88" width="288" height="176" rx="12" fill="${t.panel}" stroke="${t.border}"/>
<text x="566" y="80" font-size="11" fill="${t.faint}" class="mono">now</text>
${nowRows}
<text x="40" y="70" font-size="12.5" fill="${t.muted}" class="mono">${esc(top)}</text>
<text x="40" y="122" font-size="44" font-weight="700" fill="${t.text}" letter-spacing="-1.2">${esc(F.name)}</text>
${F.company ? `<text x="40" y="156" font-size="18" font-weight="600" fill="url(#${id}-g)">${esc(F.company)}</text>` : ''}
${bio.map((l, i) => `<text x="40" y="${(F.company ? 186 : 158) + i * 20}" font-size="13" fill="${t.muted}">${esc(l)}</text>`).join('\n')}
${chips(F.languages.slice(0, 6), 40, Math.max(222, (F.company ? 186 : 158) + bio.length * 20 + 18), t)}`;
  return frame(w, h, t, id, '', '', body, `${F.name}${F.company ? `, ${F.company}` : ''}. ${F.bio}`);
}

/** "About me" as a code block of real profile data, a sentence of real numbers, and the manga art still. */
function aboutCard(F, stats, t, portrait) {
  const w = 860, h = 378, id = 'ab';
  const list = (xs) => `[${xs.map((x) => `"${x}"`).join(', ')}]`;
  const fields = [
    ['name', `"${F.name}"`],
    F.company && ['company', `"${F.company}"`],
    F.location && ['location', `"${F.location}"`],
    ['onGitHub', `"since ${F.since}"`],
    ['languages', list(F.languages.slice(0, 4))],
    F.topics.length && ['topics', list(F.topics.slice(0, 4))],
    ['repos', `${F.repos}`],
    ['followers', `${F.followers}`],
  ].filter(Boolean);
  const value = (v) => esc(clip(v, 58)).replace(/(&quot;[^&]*?&quot;)/g, `<tspan fill="${t.g2}">$1</tspan>`).replace(/^(\d+)$/, `<tspan fill="${t.g3}">$1</tspan>`);
  const code = [`<tspan fill="${t.g1}">const</tspan> <tspan fill="${t.text}">${esc(F.login.toLowerCase().replace(/[^a-z0-9]/g, ''))}</tspan> <tspan fill="${t.faint}">= {</tspan>`,
    ...fields.map(([k, v]) => `  <tspan fill="${t.muted}">${k}:</tspan>${' '.repeat(Math.max(1, 11 - k.length))}${value(v)}<tspan fill="${t.faint}">,</tspan>`),
    `<tspan fill="${t.faint}">};</tspan>`];
  const lines = code.map((l, i) => `<text x="52" y="${92 + i * 20}" font-size="12" fill="${t.muted}" class="mono" xml:space="preserve">${l}</text>`).join('\n');
  const para = wrap(`${F.bio ? `${F.bio}. ` : ''}${num(stats.lastYear)} contributions in the last 12 months across ${num(F.repos)} public repositories, with ${num(stats.stars)} stars so far.`.replace(/\.\. /, '. '), 104, 3);
  const img = portrait ? `<clipPath id="${id}-pc"><rect x="604" y="64" width="228" height="228" rx="10"/></clipPath>
<image href="data:image/jpeg;base64,${portrait}" x="604" y="40" width="228" height="284" clip-path="url(#${id}-pc)" preserveAspectRatio="xMidYMid slice"/>
<rect x="604" y="64" width="228" height="228" rx="10" fill="none" stroke="${t.border}"/>` : '';
  const body = `<rect x="28" y="64" width="556" height="228" rx="10" fill="${t.panel}" stroke="${t.border}"/>
${lines}
${img}
${para.map((l, i) => `<text x="28" y="${318 + i * 18}" font-size="12.5" fill="${t.muted}">${esc(l)}</text>`).join('\n')}`;
  return frame(w, h, t, id, 'About me', `${F.login}.ts`, body, `About ${F.name}: ${F.bio}`);
}

// skillicons.dev ids for GitHub language names and common repository topics. The card shows
// only what the data contains: your top languages, then the tools your repositories are tagged with.
const ICON_FOR = {
  JavaScript: 'js', TypeScript: 'ts', Python: 'py', Dart: 'dart', 'C++': 'cpp', C: 'c', 'C#': 'cs', Java: 'java', Kotlin: 'kotlin',
  Go: 'go', Rust: 'rust', PHP: 'php', Ruby: 'ruby', Swift: 'swift', HTML: 'html', CSS: 'css', SCSS: 'sass', Shell: 'bash',
  Vue: 'vue', Svelte: 'svelte', 'Jupyter Notebook': 'py', Dockerfile: 'docker', HCL: 'terraform',
  react: 'react', reactjs: 'react', nextjs: 'nextjs', 'next-js': 'nextjs', angular: 'angular', vue: 'vue', svelte: 'svelte',
  tailwindcss: 'tailwind', tailwind: 'tailwind', bootstrap: 'bootstrap', nodejs: 'nodejs', 'node-js': 'nodejs', express: 'express',
  expressjs: 'express', fastapi: 'fastapi', flask: 'flask', django: 'django', flutter: 'flutter', android: 'androidstudio',
  'android-app': 'androidstudio', firebase: 'firebase', mongodb: 'mongodb', postgresql: 'postgres', postgres: 'postgres',
  mysql: 'mysql', sqlite: 'sqlite', redis: 'redis', prisma: 'prisma', docker: 'docker', kubernetes: 'kubernetes', aws: 'aws',
  terraform: 'terraform', nginx: 'nginx', vercel: 'vercel', 'github-actions': 'githubactions', stripe: 'stripe', opencv: 'opencv',
  'socket-io': 'nodejs', graphql: 'graphql', vite: 'vite', electron: 'electron', unity: 'unity', 'mern-stack': 'mongodb',
};

function stackGroups(F) {
  const pick = (names) => [...new Set(names.map((n) => ICON_FOR[n] || ICON_FOR[String(n).toLowerCase()]).filter(Boolean))];
  const langs = pick(F.languages).slice(0, 8);
  const tools = pick(F.topics).filter((x) => !langs.includes(x)).slice(0, 8);
  return [['Languages', langs], ['Tagged in my repos', tools]].filter(([, ids]) => ids.length);
}

async function fetchIcons(groups, theme) {
  const out = {};
  for (const [, ids] of groups) {
    try {
      const res = await fetch(`https://skillicons.dev/icons?i=${ids.join(',')}&theme=${theme}`);
      if (res.ok) out[ids.join(',')] = Buffer.from(await res.text()).toString('base64');
    } catch { /* offline: the card falls back to names */ }
  }
  return out;
}

function techCard(groups, t, icons) {
  const w = 860, size = 40, id = 'tc';
  const h = 72 + groups.length * 70 + 8;
  const rows = groups.map(([name, ids], i) => {
    const y = 70 + i * 70;
    const svg = icons[ids.join(',')];
    const iw = (size * (ids.length * 300 - 44)) / 256;
    const art = svg ? `<image href="data:image/svg+xml;base64,${svg}" x="196" y="${y}" width="${iw.toFixed(1)}" height="${size}"/>`
      : `<text x="196" y="${y + 25}" font-size="12.5" fill="${t.muted}" class="mono">${esc(ids.join(' · '))}</text>`;
    return `<text x="28" y="${y + 25}" font-size="13" fill="${t.text}" font-weight="600">${esc(name)}</text>\n${art}`;
  }).join('\n');
  return frame(w, h, t, id, 'Tech stack', 'from my repositories', rows, `Tech stack: ${groups.map(([n, ids]) => `${n}: ${ids.join(', ')}`).join('; ')}`);
}

/** Links for the button row, from the profile: website, social accounts, public email. */
function profileLinks(data) {
  const u = data.user;
  const out = [];
  if (u.website) out.push({ label: 'Portfolio', url: /^https?:/.test(u.website) ? u.website : `https://${u.website}` });
  const names = { LINKEDIN: 'LinkedIn', TWITTER: 'X', MASTODON: 'Mastodon', YOUTUBE: 'YouTube', INSTAGRAM: 'Instagram', FACEBOOK: 'Facebook', BLUESKY: 'Bluesky', NPM: 'npm', REDDIT: 'Reddit', TWITCH: 'Twitch', HOMETOWN: 'Hometown' };
  for (const a of u.socials || []) out.push({ label: names[a.provider] || a.name || 'Link', url: a.url });
  if (u.email) out.push({ label: 'Email', url: `mailto:${u.email}` });
  return out.slice(0, 4);
}

function linksSection(links) {
  if (!links.length) return '';
  const btn = (l, i) => `  <a href="${html(l.url)}"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/generated/button-${slug(l.label)}-dark.svg" /><img src="./assets/generated/button-${slug(l.label)}-light.svg" width="200" alt="${html(l.label)}" /></picture></a>`;
  return `<p align="center">\n${links.map(btn).join('\n')}\n</p>`;
}

/** A small link button (the README wraps it in a link). */
function buttonCard(label, t, primary) {
  const w = 200, h = 48, id = `b${slug(label)}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label)}">
<defs><linearGradient id="${id}-g" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${t.g1}"/><stop offset=".55" stop-color="${t.g2}"/><stop offset="1" stop-color="${t.g3}"/></linearGradient></defs>
<style>text { font-family: ${FONT}; }</style>
<rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="12" fill="${primary ? `url(#${id}-g)` : t.bg}" stroke="${primary ? 'none' : t.border}"/>
<text x="${w / 2 - 8}" y="${h / 2 + 5}" font-size="14" font-weight="600" text-anchor="middle" fill="${primary ? '#ffffff' : t.text}">${esc(label)}</text>
<text x="${w / 2 + textW(label, 14) / 2 + 4}" y="${h / 2 + 5}" font-size="14" fill="${primary ? '#ffffff' : t.muted}">→</text>
</svg>
`;
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function projectCard(r, t, langColor) {
  const w = 420, h = 196, id = `p${slug(r.name).slice(0, 12)}`;
  const desc = wrap(r.description || 'No description yet.', 54, 3);
  const meta = [];
  let mx = 28;
  if (r.language) {
    meta.push(`<circle cx="${mx + 5}" cy="${h - 31}" r="5" fill="${langColor || t.muted}"/><text x="${mx + 16}" y="${h - 27}" font-size="12" fill="${t.muted}">${esc(r.language)}</text>`);
    mx += 16 + textW(r.language, 12) + 18;
  }
  if (r.stars) {
    meta.push(`<text x="${mx}" y="${h - 27}" font-size="12" fill="${t.muted}" class="mono">${r.stars} ${r.stars === 1 ? 'star' : 'stars'}</text>`);
    mx += textW(`${r.stars} stars`, 12, true) + 18;
  }
  const live = r.homepage ? `<g><rect x="${w - 28 - 78}" y="${h - 44}" width="78" height="24" rx="12" fill="none" stroke="url(#${id}-g)"/>
<text x="${w - 28 - 39}" y="${h - 28}" font-size="11.5" text-anchor="middle" fill="${t.text}">Live demo</text></g>` : '';
  const topics = r.topics.slice(0, 3).map((x) => `#${x}`).join('  ');
  const body = `<text x="28" y="44" font-size="16.5" font-weight="600" fill="${t.text}">${esc(r.name)}</text>
${topics ? `<text x="28" y="66" font-size="11" fill="${t.faint}" class="mono">${esc(topics)}</text>` : ''}
${desc.map((l, i) => `<text x="28" y="${96 + i * 20}" font-size="13" fill="${t.muted}">${esc(l)}</text>`).join('\n')}
${meta.join('\n')}
${live}`;
  return frame(w, h, t, id, '', '', `<g class="in">${body}</g>`, `${r.name}: ${r.description || ''}`);
}

/** Recently updated repositories and the last 30 days of activity, side by side in one card. */
function recentCard(data, t, colours) {
  const w = 860, id = 'rw';
  const repos = data.repos
    .filter((r) => !r.isFork && !CONFIG.excludeRepos.includes(r.name))
    .sort((a, b) => b.pushedAt.localeCompare(a.pushedAt))
    .slice(0, CONFIG.recentCount);
  const acts = activityLines(data).slice(0, CONFIG.activityCount);
  const rows = Math.max(repos.length, acts.length, 1);
  const h = 92 + rows * 46 + 12;
  const day = (iso) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const left = repos.map((r, i) => {
    const y = 96 + i * 46;
    return `<g class="in" style="animation-delay:${i * 50}ms">
  <circle cx="33" cy="${y - 4}" r="4.5" fill="${colours.get(r.language) || t.faint}"/>
  <text x="46" y="${y}" font-size="13.5" font-weight="600" fill="${t.text}">${esc(clip(r.name, 30))}</text>
  <text x="412" y="${y}" font-size="11" text-anchor="end" fill="${t.faint}" class="mono">${esc(day(r.pushedAt))}</text>
  <text x="46" y="${y + 19}" font-size="12" fill="${t.muted}">${esc(clip(r.description || r.language || '', 56))}</text>
</g>`;
  }).join('\n');
  const right = acts.length ? acts.map((a, i) => {
    const y = 96 + i * 46;
    return `<g class="in" style="animation-delay:${120 + i * 50}ms">
  <rect x="456" y="${y - 9}" width="6" height="6" rx="1.5" fill="${[t.g1, t.g2, t.g3][i % 3]}"/>
  <text x="474" y="${y}" font-size="13" fill="${t.text}">${esc(clip(a.text.replace('pull request', 'PR'), 52))}</text>
  <text x="474" y="${y + 19}" font-size="11" fill="${t.faint}" class="mono">${esc(a.day)}</text>
</g>`;
  }).join('\n') : `<text x="456" y="96" font-size="13" fill="${t.muted}">No public activity in the last 30 days.</text>`;
  const heads = `<text x="28" y="66" font-size="11.5" fill="${t.faint}" class="mono">recently updated</text>
<text x="456" y="66" font-size="11.5" fill="${t.faint}" class="mono">last 30 days</text>
<rect x="432" y="58" width="1" height="${h - 78}" fill="${t.border}"/>`;
  return frame(w, h, t, id, 'Recent work', '', heads + left + right, `Recently updated: ${repos.map((r) => r.name).join(', ')}`);
}

/* ---------------- README sections ---------------- */

const html = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const md = (s) => html(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const clip = (s, max) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 20)).replace(/[\s,.;:-]+$/, '')}…`;
};
const shortDate = (iso) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

function chooseFeatured(data) {
  const usable = data.repos.filter((r) => !r.isFork && !r.isArchived && !CONFIG.excludeRepos.includes(r.name));
  const byName = new Map(usable.map((r) => [r.name, r]));
  const picked = data.pinned.map((n) => byName.get(n)).filter(Boolean);
  const score = (r) => r.stars * 10 + r.forks * 5 + (r.description ? 3 : 0) + Math.min(r.topics.length, 5) + (r.homepage ? 2 : 0)
    + Math.max(0, 6 - (Date.now() - new Date(r.pushedAt)) / (30 * 864e5));
  const rest = usable.filter((r) => !picked.includes(r) && r.description).sort((a, b) => score(b) - score(a));
  return [...picked, ...rest].slice(0, CONFIG.featuredCount);
}

function featuredSection(data) {
  const list = chooseFeatured(data);
  if (!list.length) return '_Projects will appear here soon._';
  const card = (r) => `<a href="${html(r.url)}"><picture><source media="(prefers-color-scheme: dark)" srcset="./assets/generated/projects/${slug(r.name)}-dark.svg" /><img src="./assets/generated/projects/${slug(r.name)}-light.svg" width="49%" alt="${html(r.name)}: ${html(clip(r.description, 120))}" /></picture></a>`;
  const rows = [];
  for (let i = 0; i < list.length; i += 2) rows.push(`<p align="center">\n  ${card(list[i])}\n  ${list[i + 1] ? card(list[i + 1]) : ''}\n</p>`);
  return rows.join('\n');
}

function recentSection(data) {
  const list = data.repos
    .filter((r) => !r.isFork && !CONFIG.excludeRepos.includes(r.name))
    .sort((a, b) => b.pushedAt.localeCompare(a.pushedAt))
    .slice(0, CONFIG.recentCount);
  if (!list.length) return '_Nothing yet._';
  return list.map((r) => `- **[${md(r.name)}](${r.url})**${r.description ? ` — ${md(clip(r.description, 90))}` : ''}${r.language ? ` · \`${r.language}\`` : ''} · <sub>updated ${shortDate(r.pushedAt)}</sub>`).join('\n');
}

function activityLines(data) {
  return activityItems(data).map((l) => ({ text: l.text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/`/g, ''), day: l.day }));
}

function activitySection(data) {
  const top = activityItems(data).slice(0, CONFIG.activityCount);
  if (!top.length) return '_No public activity in the last 30 days._';
  return `<sub>Last 30 days</sub>\n\n${top.map((l) => `- ${l.text} <sub>· ${l.day}</sub>`).join('\n')}`;
}

function activityItems(data) {
  const link = (repo) => `[${md(repo.split('/')[1] || repo)}](https://github.com/${repo})`;
  const lines = [];
  for (const e of data.events) {
    const p = e.payload, day = shortDate(e.date);
    let text = null, key = null;
    switch (e.type) {
      case 'PushEvent': {
        const n = p.size || p.distinct_size || (p.commits ? p.commits.length : 0) || 1;
        key = `push:${e.repo}:${day}`;
        const prev = lines.find((l) => l.key === key);
        if (prev) { prev.n += n; prev.text = `Pushed ${prev.n} commits to ${link(e.repo)}`; continue; }
        text = `Pushed ${n} ${n === 1 ? 'commit' : 'commits'} to ${link(e.repo)}`;
        lines.push({ key, n, text, day });
        continue;
      }
      case 'CreateEvent':
        if (p.ref_type === 'repository') text = `Created ${link(e.repo)}`;
        else if (p.ref_type === 'tag') text = `Tagged \`${md(p.ref)}\` in ${link(e.repo)}`;
        break;
      case 'ReleaseEvent': text = `Released \`${md(p.release ? p.release.tag_name : '')}\` of ${link(e.repo)}`; break;
      case 'PullRequestEvent': if (p.pull_request) text = `${p.action === 'closed' && p.pull_request.merged ? 'Merged' : p.action === 'opened' ? 'Opened' : null} pull request [#${p.pull_request.number}](${p.pull_request.html_url}) in ${link(e.repo)}`; if (text && text.includes('null')) text = null; break;
      case 'IssuesEvent': if (p.issue && p.action === 'opened') text = `Opened issue [#${p.issue.number}](${p.issue.html_url}) in ${link(e.repo)}`; break;
      case 'PublicEvent': text = `Open-sourced ${link(e.repo)}`; break;
      case 'WatchEvent': text = `Starred ${link(e.repo)}`; break;
      case 'ForkEvent': text = `Forked ${link(e.repo)}`; break;
      default: break;
    }
    if (text) lines.push({ text, day });
  }
  // Contributions data covers what the events feed misses: commits per repo, new repos and pull requests.
  const seen = new Set(lines.map((l) => l.text));
  const work = (data.recentWork || []).slice().sort((a, b) => b.date.localeCompare(a.date));
  for (const w of work) {
    let text = null;
    if (w.kind === 'commits') text = `${w.count} ${w.count === 1 ? 'commit' : 'commits'} to ${link(w.repo)}`;
    else if (w.kind === 'created') text = `Created ${link(w.repo)}`;
    else if (w.kind === 'pr') text = `Opened pull request [#${w.number}](${w.url}) in ${link(w.repo)}`;
    if (text && !seen.has(text)) { seen.add(text); lines.push({ text, day: shortDate(w.date), sortKey: w.date }); }
  }
  return lines;
}

/* ---------------- Writing ---------------- */

function replaceSection(text, name, content) {
  const re = new RegExp(`(<!--START_SECTION:${name}-->)[\\s\\S]*?(<!--END_SECTION:${name}-->)`);
  if (!re.test(text)) { console.warn(`README has no ${name} section markers, skipping it.`); return text; }
  return text.replace(re, `$1\n${content}\n$2`);
}

async function writeIfChanged(file, content) {
  let old = null;
  try { old = await readFile(file, 'utf8'); } catch { /* new file */ }
  if (old === content) return false;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
  return true;
}

async function main() {
  const fixture = flag('--fixture');
  const data = fixture ? JSON.parse(await readFile(path.resolve(fixture), 'utf8')) : await fetchLive();
  const dump = flag('--dump');
  if (dump) await writeFile(path.resolve(dump), JSON.stringify(data, null, 2));

  const stats = computeStats(data);
  const langs = computeLanguages(data);
  const name = (data.user.name || USER).split(' ')[0];
  const outDir = path.join(ROOT, 'assets', 'generated');
  const facts = profileFacts(data, stats, langs);
  const groups = stackGroups(facts);
  const links = profileLinks(data);
  let portrait = '';
  try { portrait = (await readFile(path.join(ROOT, 'assets', 'img', 'about-portrait.jpg'))).toString('base64'); } catch { /* no art: the card leaves the space empty */ }
  const changed = [];
  for (const [theme, t] of Object.entries(THEMES)) {
    if (await writeIfChanged(path.join(outDir, `overview-${theme}.svg`), overviewCard(stats, name, t))) changed.push(`overview-${theme}.svg`);
    if (await writeIfChanged(path.join(outDir, `languages-${theme}.svg`), languagesCard(langs, t))) changed.push(`languages-${theme}.svg`);
    if (await writeIfChanged(path.join(outDir, `activity-${theme}.svg`), activityCard(stats, t))) changed.push(`activity-${theme}.svg`);
    if (await writeIfChanged(path.join(outDir, `heatmap-${theme}.svg`), heatmapCard(stats, t))) changed.push(`heatmap-${theme}.svg`);
    if (await writeIfChanged(path.join(outDir, `header-${theme}.svg`), headerCard(facts, stats, t))) changed.push(`header-${theme}.svg`);
    if (await writeIfChanged(path.join(outDir, `about-${theme}.svg`), aboutCard(facts, stats, t, portrait))) changed.push(`about-${theme}.svg`);
    const icons = await fetchIcons(groups, theme);
    // Keep the last good card if the icon service is down; write the name-only fallback only when there is none yet.
    const techFile = path.join(outDir, `tech-${theme}.svg`);
    const haveTech = await readFile(techFile).then(() => true, () => false);
    if ((Object.keys(icons).length === groups.length || !haveTech) && await writeIfChanged(techFile, techCard(groups, t, icons))) changed.push(`tech-${theme}.svg`);
    for (const [i, l] of links.entries()) {
      if (await writeIfChanged(path.join(outDir, `button-${slug(l.label)}-${theme}.svg`), buttonCard(l.label, t, i === 0))) changed.push(`button-${slug(l.label)}-${theme}.svg`);
    }
    const colours = new Map(data.repos.flatMap((r) => r.languages.map((l) => [l.name, l.color])));
    if (await writeIfChanged(path.join(outDir, `recent-${theme}.svg`), recentCard(data, t, colours))) changed.push(`recent-${theme}.svg`);
    for (const r of chooseFeatured(data)) {
      const file = path.join(outDir, 'projects', `${slug(r.name)}-${theme}.svg`);
      if (await writeIfChanged(file, projectCard(r, t, colours.get(r.language)))) changed.push(`projects/${slug(r.name)}-${theme}.svg`);
    }
  }

  const readmePath = path.join(ROOT, 'README.md');
  const before = await readFile(readmePath, 'utf8');
  let after = before;
  after = replaceSection(after, 'featured', featuredSection(data));
  after = replaceSection(after, 'links', linksSection(links));
  // Recent repositories and activity are drawn in recent-*.svg now; the markdown lists stay
  // available (recentSection, activitySection) for a README that still has those markers.
  if (before.includes('START_SECTION:recent')) after = replaceSection(after, 'recent', recentSection(data));
  if (before.includes('START_SECTION:activity')) after = replaceSection(after, 'activity', activitySection(data));
  const strip = (s) => s.replace(/<!--START_SECTION:updated-->[\s\S]*?<!--END_SECTION:updated-->/, '');
  if (strip(after) !== strip(before) || changed.length) {
    const stamp = new Date().toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
    after = replaceSection(after, 'updated', `<sub>Updated automatically from live GitHub data · ${stamp} UTC</sub>`);
  }
  if (await writeIfChanged(readmePath, after)) changed.push('README.md');

  console.log(changed.length ? `Updated: ${changed.join(', ')}` : 'Everything is already up to date.');
  console.log(`Stats: ${stats.allTime} contributions, ${stats.repos} repos, ${stats.stars} stars, streak ${stats.current}/${stats.longest}. Languages: ${langs.map((l) => l.name).join(', ')}`);
}

main().catch((err) => { console.error(err.message || err); process.exit(1); });
