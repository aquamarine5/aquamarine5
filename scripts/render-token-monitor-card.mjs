import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const HUB_URL = (process.env.TOKEN_MONITOR_HUB_URL
  || 'https://token-monitor-hub.aquamarine5forever.workers.dev').replace(/\/+$/, '');
const HUB_SECRET = process.env.TOKEN_MONITOR_HUB_SECRET || '';
const FALLBACK_ENDPOINT = process.env.TOKEN_MONITOR_PROFILE_URL
  || 'https://leaderboard.javis-ai.com/v1/profiles/50990424';
const CARD_NAME = process.env.TOKEN_MONITOR_CARD_NAME || 'aquamarine5';
const OUTPUT_DIR = process.env.TOKEN_MONITOR_CARD_DIR
  || path.join(process.cwd(), 'assets');
const FONTS = JSON.parse(await readFile(
  process.env.TOKEN_MONITOR_CARD_FONTS || new URL('./fonts.json', import.meta.url),
  'utf8',
));

const WIDTH = 840;
const HEIGHT = 292;

const THEMES = {
  dark: {
    cardBg: '#262828',
    cardBorder: '#383b3b',
    label: '#c9d1d9',
    muted: '#8b949e',
    number: '#c9d1d9',
    accent: '#79bdf2',
    glow: '#58a6ff',
  },
  light: {
    cardBg: '#ffffff',
    cardBorder: '#d1d9e0',
    label: '#1f2328',
    muted: '#6e7781',
    number: '#3d444d',
    accent: '#2b8ae6',
    glow: '#54aeff',
  },
};

function escapeXml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function shanghaiToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

function formatCompact(value) {
  const v = Number(value) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(v));
}

function formatShortDate(iso) {
  const [, m, d] = iso.split('-');
  return `${Number(m)}/${Number(d)}`;
}

function exactNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n).toLocaleString('en-US');
}

async function fetchJson(url, headers = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': 'token-monitor-readme-card', ...headers },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchFromHub() {
  if (!HUB_SECRET) throw new Error('TOKEN_MONITOR_HUB_SECRET is not set');
  const auth = { authorization: `Bearer ${HUB_SECRET}` };
  const [stats, history] = await Promise.all([
    fetchJson(`${HUB_URL}/api/stats`, auth),
    fetchJson(`${HUB_URL}/api/history`, auth),
  ]);

  const totalTokens = stats?.periods?.allTime?.totalTokens;
  if (!Number.isSafeInteger(totalTokens) || totalTokens < 0) {
    throw new Error('Invalid allTime.totalTokens from Hub');
  }

  const today = shanghaiToday();
  const byDate = new Map((history?.dailyTotals || []).map((row) => [row.date, row.tokens]));
  byDate.set(today, stats?.periods?.today?.totalTokens ?? byDate.get(today) ?? 0);

  const end = Date.parse(today);
  const dates = Array.from({ length: 30 }, (_, i) =>
    new Date(end - (29 - i) * 86400000).toISOString().slice(0, 10));
  const daily = dates.map((date) => byDate.get(date) ?? 0);

  const completedDates = (history?.dailyTotals || []).map((row) => row.date).sort();
  const lastCompleted = completedDates[completedDates.length - 1];
  let streak = 0;
  if (lastCompleted) {
    for (let cursor = Date.parse(lastCompleted); ; cursor -= 86400000) {
      const date = new Date(cursor).toISOString().slice(0, 10);
      if ((byDate.get(date) ?? 0) <= 0) break;
      streak += 1;
    }
  }

  return { totalTokens, currentStreak: streak, daily, dates, peak: Math.max(...daily), source: 'hub' };
}

async function fetchFromLeaderboard() {
  const { totals, streak, today, days } = await fetchJson(FALLBACK_ENDPOINT);
  if (!Number.isSafeInteger(totals?.tokens) || totals.tokens < 0 ||
      !Number.isSafeInteger(streak?.current) || streak.current < 0 ||
      !Array.isArray(days) || !/^\d{4}-\d{2}-\d{2}$/.test(today)) {
    throw new Error('Invalid leaderboard profile');
  }
  const byDate = new Map(days.map((row) => [row[0], row[1]]));
  const end = Date.parse(today);
  const dates = Array.from({ length: 30 }, (_, i) =>
    new Date(end - (29 - i) * 86400000).toISOString().slice(0, 10));
  const daily = dates.map((date) => byDate.get(date) ?? 0);
  return {
    totalTokens: totals.tokens,
    currentStreak: streak.current,
    daily,
    dates,
    peak: Math.max(...daily),
    source: 'leaderboard',
  };
}

async function fetchStats() {
  try {
    return await fetchFromHub();
  } catch (hubError) {
    console.warn(`Hub fetch failed (${hubError.message}); falling back to public leaderboard.`);
    return fetchFromLeaderboard();
  }
}

// Monotone cubic (Fritsch–Carlson) on the raw series: no overshoot below the baseline,
// and peaks/valleys follow actual daily values.
function monotonePath(points) {
  const n = points.length;
  if (n === 0) return '';
  if (n === 1) return `M${points[0][0]} ${points[0][1]}`;
  const dx = [];
  const slope = [];
  for (let i = 0; i < n - 1; i += 1) {
    dx.push(points[i + 1][0] - points[i][0]);
    slope.push((points[i + 1][1] - points[i][1]) / dx[i]);
  }
  const m = [slope[0]];
  for (let i = 1; i < n - 1; i += 1) {
    if (slope[i - 1] * slope[i] <= 0) {
      m.push(0);
    } else {
      const w1 = 2 * dx[i] + dx[i - 1];
      const w2 = dx[i] + 2 * dx[i - 1];
      m.push((w1 + w2) / (w1 / slope[i - 1] + w2 / slope[i]));
    }
  }
  m.push(slope[n - 2]);
  const fmt = (v) => Number(v.toFixed(2));
  let d = `M${fmt(points[0][0])} ${fmt(points[0][1])}`;
  for (let i = 0; i < n - 1; i += 1) {
    const x0 = points[i][0];
    const y0 = points[i][1];
    const x1 = points[i + 1][0];
    const y1 = points[i + 1][1];
    const h = dx[i] / 3;
    d += `C${fmt(x0 + h)} ${fmt(y0 + m[i] * h)} ${fmt(x1 - h)} ${fmt(y1 - m[i + 1] * h)} ${fmt(x1)} ${fmt(y1)}`;
  }
  return d;
}

function buildTrendCurve(stats) {
  const xStart = 26;
  const xEnd = WIDTH - 26;
  const baseline = 206;
  const top = 72;
  const values = stats.daily.length >= 2 ? stats.daily : [0, 0];
  const max = Math.max(...values, 1);
  const span = xEnd - xStart;
  const points = values.map((tokens, i) => [
    xStart + (span * i) / (values.length - 1),
    baseline - (tokens / max) * (baseline - top),
  ]);
  const path = monotonePath(points);
  const areaPath = `${path}L${xEnd} ${baseline}L${xStart} ${baseline}Z`;
  const end = points[points.length - 1];
  return { path, areaPath, endX: end[0], endY: end[1], baseline, xStart, xEnd };
}

function renderSvg(stats, theme) {
  const t = THEMES[theme];
  const total = exactNumber(stats.totalTokens);
  const streak = Number(stats.currentStreak);
  const totalText = total ? `${total} tokens` : 'tokens — warming up';
  const streakText = Number.isFinite(streak) && streak > 0
    ? ` · ${Math.round(streak)}-day streak`
    : '';
  const curve = buildTrendCurve(stats);
  const peakText = stats.peak > 0 ? formatCompact(stats.peak) : '—';
  const dates = stats.dates || [];
  const startDate = dates.length ? formatShortDate(dates[0]) : '';
  const midDate = dates.length ? formatShortDate(dates[Math.floor(dates.length / 2)]) : '';
  const endDate = dates.length ? formatShortDate(dates[dates.length - 1]) : '';
  const name = escapeXml(CARD_NAME);
  const alt = `Trend of the last 30 days for ${CARD_NAME}, peak ${peakText}, ${totalText}${streakText}.`;

  return `<svg width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="title desc">
  <title id="title">${name} Token Usage Trend</title>
  <desc id="desc">${escapeXml(alt)}</desc>
  <defs>
    <linearGradient id="areaGrad" x1="0" y1="${curve.baseline - 140}" x2="0" y2="${curve.baseline}" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="${t.accent}" stop-opacity=".34"/>
      <stop offset=".65" stop-color="${t.accent}" stop-opacity=".1"/>
      <stop offset="1" stop-color="${t.accent}" stop-opacity="0"/>
    </linearGradient>
    <filter id="glow" x="-5%" y="-30%" width="110%" height="160%">
      <feGaussianBlur stdDeviation="3.2"/>
    </filter>
  </defs>
  <style>
${FONTS.faces.map((f) => `    @font-face { font-family: '${f.family}'; font-style: ${f.style}; font-weight: ${f.weight}; src: url(data:font/woff2;base64,${f.b64}) format('woff2'); }`).join('\n')}
    .sans { font-family: ${FONTS.headline.family}; }
    .mono { font-family: ${FONTS.mono.family}; font-variant-numeric: tabular-nums; }
    .cjk { font-family: ${FONTS.headline.family}, 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif; }
    .line { stroke-dasharray: 1; stroke-dashoffset: 0; animation: draw 2.2s cubic-bezier(.4,0,.2,1) .2s both; }
    .area { animation: fade 1.6s ease-out 1.1s both; }
    .now { transform-box: fill-box; transform-origin: center; animation: fade .5s ease-out 2.2s both; }
    .meta { animation: fade .8s ease-out both; }
    @keyframes draw { from { stroke-dashoffset: 1; } to { stroke-dashoffset: 0; } }
    @keyframes fade { from { opacity: 0; } to { opacity: 1; } }
    @media (prefers-reduced-motion: reduce) {
      .line, .area, .now, .meta { animation: none; }
    }
  </style>
  <rect x="0.5" y="0.5" width="${WIDTH - 1}" height="${HEIGHT - 1}" rx="14" fill="${t.cardBg}" stroke="${t.cardBorder}"/>
  <text class="cjk meta" x="26" y="40" fill="${t.label}" font-size="16" font-weight="600">TOKEN 趋势</text>
  <text class="mono meta" x="${WIDTH - 26}" y="40" text-anchor="end" font-size="13.5" fill="${t.muted}" letter-spacing=".2">峰值 <tspan fill="${t.number}">${escapeXml(peakText)}</tspan></text>
  <path class="area" d="${curve.areaPath}" fill="url(#areaGrad)"/>
  <path class="line" pathLength="1" d="${curve.path}" stroke="${t.glow}" stroke-opacity=".35" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" filter="url(#glow)"/>
  <path class="line" pathLength="1" d="${curve.path}" stroke="${t.accent}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
  <circle class="now" cx="${curve.endX}" cy="${curve.endY}" r="3" fill="${t.accent}"/>
  <text class="mono meta" x="${curve.xStart}" y="234" text-anchor="start" font-size="12.5" fill="${t.muted}">${escapeXml(startDate)}</text>
  <text class="mono meta" x="${WIDTH / 2}" y="234" text-anchor="middle" font-size="12.5" fill="${t.muted}">${escapeXml(midDate)}</text>
  <text class="mono meta" x="${curve.xEnd}" y="234" text-anchor="end" font-size="12.5" fill="${t.muted}">${escapeXml(endDate)}</text>
  <text class="mono meta" x="${WIDTH / 2}" y="271" text-anchor="middle" font-size="13.5" letter-spacing=".2"><tspan fill="${t.number}">${escapeXml(totalText)}</tspan><tspan fill="${t.muted}">${escapeXml(streakText)}</tspan></text>
</svg>
`;
}

async function main() {
  await mkdir(OUTPUT_DIR, { recursive: true });
  let stats;
  try {
    stats = await fetchStats();
  } catch (error) {
    const existing = ['dark', 'light']
      .map((theme) => path.join(OUTPUT_DIR, `token-monitor-${theme}.svg`))
      .filter((file) => existsSync(file));
    if (existing.length === 2) {
      console.warn(`Keeping existing cards because stats fetch failed: ${error.message}`);
      return;
    }
    console.warn(`Rendering fallback cards because stats fetch failed: ${error.message}`);
    stats = { totalTokens: null, currentStreak: null, daily: [0, 0], dates: [], peak: 0 };
  }
  for (const theme of ['dark', 'light']) {
    const file = path.join(OUTPUT_DIR, `token-monitor-${theme}.svg`);
    await writeFile(file, renderSvg(stats, theme), 'utf8');
    console.log(`Rendered ${file} (source=${stats.source || 'fallback'}, total=${stats.totalTokens}, peak=${stats.peak}, streak=${stats.currentStreak})`);
  }
}

await main();
