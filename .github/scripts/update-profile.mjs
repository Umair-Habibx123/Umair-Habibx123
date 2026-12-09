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
      login name createdAt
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
    user: { login: u.login, name: u.name || u.login, createdAt: u.createdAt, followers: u.followers.totalCount, pullRequests: u.pullRequests.totalCount },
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
  .in { opacity: 0; animation: in .6s cubic-bezier(.22,1,.36,1) forwards; }
  @keyframes in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
  @media (prefers-reduced-motion: reduce) { .in { animation: none; opacity: 1; } }
</style>
<g clip-path="url(#${id}-c)">
  <rect width="${w}" height="${h}" fill="${t.bg}"/>
  <rect width="${w}" height="2" fill="url(#${id}-g)"/>
</g>
<rect x="0.5" y="0.5" width="${w - 1}" height="${h - 1}" rx="14" fill="none" stroke="${t.border}"/>
<text x="28" y="42" font-size="15" font-weight="600" fill="${t.text}">${esc(title)}</text>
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
  <text x="28" y="168" font-size="12" fill="${t.faint}" class="mono">${esc(num(stats.allTime))} all time · ${esc(num(stats.activeDays))} active days this year</text>
</g>`;
  const tiles = [
    ['Current streak', `${num(stats.current)} ${stats.current === 1 ? 'day' : 'days'}`],
    ['Longest streak', `${num(stats.longest)} ${stats.longest === 1 ? 'day' : 'days'}`],
    ['Commits', num(stats.commits)],
    stats.pullRequests > 0 ? ['Pull requests', num(stats.pullRequests)] : ['Active days', num(stats.activeDays)],
    ['Public repos', num(stats.repos)],
    ['Stars earned', num(stats.stars)],
  ];
  const x0 = 330, colW = (w - 28 - x0) / 3;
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
<text x="${right}" y="${y - 6}" font-size="10.5" text-anchor="end" fill="${t.faint}" class="mono">${num(Math.round(max * f))}</text>`;
  }).join('\n');
  const peakI = weeks.reduce((b, wk, i) => (wk.count > weeks[b].count ? i : b), 0);
  const [px, py] = pts[peakI];
  const peak = weeks[peakI].count ? `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4" fill="${t.bg}" stroke="${t.g2}" stroke-width="2"/>
<text x="${Math.min(Math.max(px, left + 40), right - 40).toFixed(1)}" y="${Math.max(88, py - 12).toFixed(1)}" font-size="11" text-anchor="middle" fill="${t.text}" class="mono">${num(weeks[peakI].count)} · wk of ${esc(month(weeks[peakI].start))}</text>` : '';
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

/** A year of days as a calendar grid, coloured on the violet -> pink -> amber ramp. */
function heatmapCard(stats, t) {
  const days = stats.days.slice(-364);
  const w = 860, id = 'hm', cell = 12, gap = 3, x0 = 52, y0 = 74;
  const first = days.length ? new Date(`${days[0].date}T00:00:00Z`).getUTCDay() : 0;
  const nonZero = days.map((d) => d.count).filter(Boolean).sort((a, b) => a - b);
  const q = (f) => nonZero.length ? nonZero[Math.min(nonZero.length - 1, Math.floor(f * nonZero.length))] : 1;
  const cuts = [q(0.25), q(0.5), q(0.8)];
  const level = (c) => (c === 0 ? 0 : c <= cuts[0] ? 1 : c <= cuts[1] ? 2 : c <= cuts[2] ? 3 : 4);
  let lastMonth = '';
  const labels = [];
  const rects = days.map((d, i) => {
    const k = i + first, col = Math.floor(k / 7), row = k % 7;
    const x = x0 + col * (cell + gap), y = y0 + row * (cell + gap);
    const m = month(d.date);
    if (row === 0 && m !== lastMonth) { labels.push(`<text x="${x}" y="${y0 - 10}" font-size="10.5" fill="${t.faint}" class="mono">${m}</text>`); lastMonth = m; }
    return `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" rx="3" fill="${t.heat[level(d.count)]}"><title>${d.date}: ${d.count}</title></rect>`;
  }).join('');
  const dayNames = [[1, 'Mon'], [3, 'Wed'], [5, 'Fri']].map(([r, n]) => `<text x="${x0 - 10}" y="${y0 + r * (cell + gap) + 10}" font-size="10" text-anchor="end" fill="${t.faint}" class="mono">${n}</text>`).join('');
  const h = y0 + 7 * (cell + gap) + 44;
  const legendY = h - 24;
  const legend = `<text x="${w - 150}" y="${legendY + 10}" font-size="10.5" text-anchor="end" fill="${t.faint}" class="mono">less</text>`
    + t.heat.map((c, i) => `<rect x="${w - 142 + i * (cell + gap)}" y="${legendY}" width="${cell}" height="${cell}" rx="3" fill="${c}"/>`).join('')
    + `<text x="${w - 142 + 5 * (cell + gap) + 4}" y="${legendY + 10}" font-size="10.5" fill="${t.faint}" class="mono">more</text>`;
  const streak = `<text x="${x0}" y="${legendY + 10}" font-size="11.5" fill="${t.muted}">Longest streak <tspan fill="${t.text}" font-weight="600">${num(stats.longest)} days</tspan> · current <tspan fill="${t.text}" font-weight="600">${num(stats.current)}</tspan></text>`;
  return frame(w, h, t, id, 'A year of contributions', `${num(stats.activeDays)} active days`, `<g class="in">${labels.join('')}${dayNames}${rects}</g>${streak}${legend}`,
    `Contribution calendar: ${num(stats.lastYear)} contributions on ${num(stats.activeDays)} days in the last year`);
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
  const cell = (r) => {
    const meta = [r.language ? `<code>${html(r.language)}</code>` : '', r.stars ? `${r.stars} ${r.stars === 1 ? 'star' : 'stars'}` : '', r.homepage ? `<a href="${html(r.homepage)}">Live demo</a>` : '']
      .filter(Boolean).join(' &nbsp;·&nbsp; ');
    const topics = r.topics.slice(0, 4).map((t) => `<code>#${html(t)}</code>`).join(' ');
    return `<td width="50%" valign="top">
<h3><a href="${html(r.url)}">${html(r.name)}</a></h3>
<p>${html(clip(r.description, 150)) || 'No description yet.'}</p>
<p>${meta}</p>
${topics ? `<p><sub>${topics}</sub></p>` : ''}
</td>`;
  };
  const rows = [];
  for (let i = 0; i < list.length; i += 2) rows.push(`<tr>\n${cell(list[i])}\n${list[i + 1] ? cell(list[i + 1]) : '<td width="50%"></td>'}\n</tr>`);
  return `<table>\n${rows.join('\n')}\n</table>`;
}

function recentSection(data) {
  const list = data.repos
    .filter((r) => !r.isFork && !CONFIG.excludeRepos.includes(r.name))
    .sort((a, b) => b.pushedAt.localeCompare(a.pushedAt))
    .slice(0, CONFIG.recentCount);
  if (!list.length) return '_Nothing yet._';
  return list.map((r) => `- **[${md(r.name)}](${r.url})**${r.description ? ` — ${md(clip(r.description, 90))}` : ''}${r.language ? ` · \`${r.language}\`` : ''} · <sub>updated ${shortDate(r.pushedAt)}</sub>`).join('\n');
}

function activitySection(data) {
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
  const top = lines.slice(0, CONFIG.activityCount);
  if (!top.length) return '_No public activity in the last 30 days._';
  return `<sub>Last 30 days</sub>\n\n${top.map((l) => `- ${l.text} <sub>· ${l.day}</sub>`).join('\n')}`;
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
  const changed = [];
  for (const [theme, t] of Object.entries(THEMES)) {
    if (await writeIfChanged(path.join(outDir, `overview-${theme}.svg`), overviewCard(stats, name, t))) changed.push(`overview-${theme}.svg`);
    if (await writeIfChanged(path.join(outDir, `languages-${theme}.svg`), languagesCard(langs, t))) changed.push(`languages-${theme}.svg`);
    if (await writeIfChanged(path.join(outDir, `activity-${theme}.svg`), activityCard(stats, t))) changed.push(`activity-${theme}.svg`);
    if (await writeIfChanged(path.join(outDir, `heatmap-${theme}.svg`), heatmapCard(stats, t))) changed.push(`heatmap-${theme}.svg`);
  }

  const readmePath = path.join(ROOT, 'README.md');
  const before = await readFile(readmePath, 'utf8');
  let after = before;
  after = replaceSection(after, 'featured', featuredSection(data));
  after = replaceSection(after, 'recent', recentSection(data));
  after = replaceSection(after, 'activity', activitySection(data));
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
