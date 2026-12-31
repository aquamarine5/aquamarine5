import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const vendorPresentation = require('./vendor/vendorPresentation.js');
const modelAliases = require('./vendor/modelAliases.js');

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
const VENDOR_OVERRIDES = JSON.parse(await readFile(
  new URL('./vendor-colors.json', import.meta.url),
  'utf8',
));

const WIDTH = 840;
const HEIGHT = 566;
const TOP_N_MODELS = 5;

const THEMES = {
  dark: {
    cardBg: '#262828',
    cardBorder: '#383b3b',
    divider: '#353838',
    label: '#c9d1d9',
    muted: '#8b949e',
    number: '#e6edf3',
    accent: '#79bdf2',
    glow: '#58a6ff',
    flow: '#d6ebff',
    track: '#323636',
    otherBar: '#6e7681',
  },
  light: {
    cardBg: '#ffffff',
    cardBorder: '#d1d9e0',
    divider: '#e5e8eb',
    label: '#1f2328',
    muted: '#6e7781',
    number: '#1f2328',
    accent: '#2b8ae6',
    glow: '#54aeff',
    flow: '#ffffff',
    track: '#eef1f4',
    otherBar: '#9aa3ad',
  },
};

// Mirrors Token Monitor's usageCharts.js modelColor(): vendor brand colour
// (with the user's vendorColors overrides) first, hashed fallback otherwise.
const MERGED_VENDOR_COLORS = {
  ...vendorPresentation.vendorColors(),
  ...VENDOR_OVERRIDES,
};
const FALLBACK_MODEL_COLORS = ['#6ab4f0', '#5fbf8a', '#a57df0', '#d97bc4', '#f0d66a', '#f06a7b'];
const DARK_BRAND_REPLACEMENTS = { '#000000': '#7f8c9b', '#16191e': '#8f9ba8' };

function modelColor(model, theme) {
  const vendor = vendorPresentation.modelVendorFor(model);
  const color = (vendor && MERGED_VENDOR_COLORS[vendor]) || null;
  if (color) {
    const key = String(color).toLowerCase();
    if (theme === 'dark' && DARK_BRAND_REPLACEMENTS[key]) return DARK_BRAND_REPLACEMENTS[key];
    return color;
  }
  const name = String(model || '').toLowerCase();
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) | 0;
  return FALLBACK_MODEL_COLORS[Math.abs(hash) % FALLBACK_MODEL_COLORS.length];
}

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
  if (v >= 1e6) return `${(v / 1e6).toFixed(2).replace(/\.?0+$/, '')}M`;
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

function shortModelLabel(id, max = 26) {
  if (id.length <= max) return id;
  const head = Math.ceil((max - 1) * 0.55);
  const tail = max - 1 - head;
  return `${id.slice(0, head)}…${id.slice(-tail)}`;
}

// Mirrors modelAliasPresentation.js: explicit aliases + automatic grouping
// (the user's modelAliasGrouping) are resolved over the observed model IDs,
// then model maps are folded so aliased variants merge into one bar.
function collectModelIds(stats) {
  const ids = new Set();
  const addMap = (m) => { for (const k of Object.keys(m || {})) ids.add(k); };
  const visitPeriod = (p) => {
    if (!p || typeof p !== 'object') return;
    addMap(p.models);
    addMap(p.modelCosts);
    for (const cm of Object.values(p.clientModels || {})) addMap(cm);
  };
  for (const p of Object.values(stats?.periods || {})) visitPeriod(p);
  for (const k of ['today', 'month', 'allTime']) visitPeriod(stats?.[k]);
  for (const d of Array.isArray(stats?.devices) ? stats.devices : []) {
    for (const p of Object.values(d?.periods || {})) visitPeriod(p);
  }
  return [...ids];
}

function createAliasResolver(stats, extraModels, aliasConfig) {
  const grouping = modelAliases.normalizeModelAliasGrouping(aliasConfig?.grouping);
  const ids = grouping === 'off'
    ? []
    : [...new Set([...collectModelIds(stats), ...Object.keys(extraModels || {})])];
  return modelAliases.createModelAliasResolver(aliasConfig?.aliases || {}, ids, grouping);
}

function foldModelMap(models, resolve) {
  const out = {};
  for (const [model, tokens] of Object.entries(models || {})) {
    const key = resolve(model);
    out[key] = (out[key] || 0) + (Number(tokens) || 0);
  }
  return out;
}

function buildModelRows(modelsDict, limit = TOP_N_MODELS) {
  const entries = Object.entries(modelsDict || {})
    .map(([id, tokens]) => ({ id, tokens: Math.max(0, Math.round(Number(tokens) || 0)) }))
    .filter((row) => row.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));
  const top = entries.slice(0, limit).map((row) => ({ ...row, label: row.id, isOther: false }));
  const rest = entries.slice(limit).reduce((sum, row) => sum + row.tokens, 0);
  if (rest > 0) top.push({ id: '__other__', label: '其他', tokens: rest, isOther: true });
  return top;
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

// Shared model aliases live in the Token Monitor Hub settings sync, so the
// card always follows whatever the app last synced instead of a committed copy.
async function fetchAliasConfig(auth) {
  try {
    const doc = await fetchJson(`${HUB_URL}/api/sync/settings/modelAliases`, auth);
    const value = doc?.value && typeof doc.value === 'object' ? doc.value : null;
    const aliases = value?.modelAliases;
    if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases)) {
      throw new Error('Invalid modelAliases payload from Hub');
    }
    const config = {
      aliases: modelAliases.normalizeModelAliases(aliases),
      grouping: modelAliases.normalizeModelAliasGrouping(value.modelAliasGrouping),
    };
    console.log(`Loaded ${Object.keys(config.aliases).length} model aliases from Hub (revision=${doc.revision ?? 'unknown'}, grouping=${config.grouping})`);
    return config;
  } catch (error) {
    console.warn(`Hub model aliases fetch failed (${error.message}); rendering without explicit aliases.`);
    return { aliases: {}, grouping: 'off' };
  }
}

async function fetchFromHub() {
  if (!HUB_SECRET) throw new Error('TOKEN_MONITOR_HUB_SECRET is not set');
  const auth = { authorization: `Bearer ${HUB_SECRET}` };
  const [stats, history, aliasConfig] = await Promise.all([
    fetchJson(`${HUB_URL}/api/stats`, auth),
    fetchJson(`${HUB_URL}/api/history`, auth),
    fetchAliasConfig(auth),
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

  const periods = stats.periods;
  // Last-30-days model breakdown over the exact same rolling window as the
  // trend curve (`dates`): completed days come from daily perModel buckets and
  // today uses live real-time models, mirroring byDate.set(today, ...) above.
  const dailyByDate = new Map((history?.daily || []).map((row) => [row.date, row]));
  const yesterday = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
  const yesterdayModelsRaw = {};
  for (const [model, bucket] of Object.entries(dailyByDate.get(yesterday)?.perModel || {})) {
    const value = typeof bucket === 'number' ? bucket : bucket?.tokens;
    yesterdayModelsRaw[model] = (yesterdayModelsRaw[model] || 0) + (Number(value) || 0);
  }
  const rollingModelsRaw = {};
  for (const date of dates) {
    if (date === today) continue;
    for (const [model, bucket] of Object.entries(dailyByDate.get(date)?.perModel || {})) {
      const value = typeof bucket === 'number' ? bucket : bucket?.tokens;
      rollingModelsRaw[model] = (rollingModelsRaw[model] || 0) + (Number(value) || 0);
    }
  }
  for (const [model, tokens] of Object.entries(periods.today?.models || {})) {
    rollingModelsRaw[model] = (rollingModelsRaw[model] || 0) + (Number(tokens) || 0);
  }
  const rolling30Total = daily.reduce((sum, value) => sum + (Number(value) || 0), 0);
  const resolveModel = createAliasResolver(stats, rollingModelsRaw, aliasConfig);

  return {
    totalTokens,
    currentStreak: streak,
    daily,
    dates,
    peak: Math.max(...daily),
    source: 'hub',
    columns: [
      { title: '昨天 Token', total: byDate.get(yesterday) ?? 0, rows: buildModelRows(foldModelMap(yesterdayModelsRaw, resolveModel)) },
      { title: '近30天 Token', total: rolling30Total, rows: buildModelRows(foldModelMap(rollingModelsRaw, resolveModel)) },
      { title: '总计 Token', total: totalTokens, rows: buildModelRows(foldModelMap(periods.allTime?.models, resolveModel)) },
    ],
  };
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
    columns: [
      { title: '今日 Token', total: 0, rows: [] },
      { title: '本月 Token', total: 0, rows: [] },
      { title: '总计 Token', total: totals.tokens, rows: [] },
    ],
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
  const xStart = 24;
  const xEnd = WIDTH - 24;
  const baseline = 188;
  const top = 64;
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
  return { path, areaPath, points, endX: end[0], endY: end[1], baseline, xStart, xEnd };
}

// Pure-CSS hover tooltips (no JS): GitHub README embeds SVG via <img> through
// Camo, which blocks scripts but allows inline CSS :hover. Each day gets a
// transparent vertical band; hovering reveals a guide line, point highlight,
// and a tooltip card clamped inside the card bounds.
function renderHoverLayer(stats, curve, t) {
  const dates = stats.dates || [];
  const values = stats.daily || [];
  const points = curve.points || [];
  const tipW = 176;
  const tipH = 52;
  const minLeft = 12;
  const maxRight = WIDTH - 12;
  const parts = [];

  points.forEach(([x, y], i) => {
    const left = i === 0 ? curve.xStart - 4 : (points[i - 1][0] + x) / 2;
    const right = i === points.length - 1 ? curve.xEnd + 4 : (x + points[i + 1][0]) / 2;
    let tipX = Math.max(minLeft, Math.min(maxRight - tipW, x - tipW / 2));
    let tipY = y - tipH - 12;
    if (tipY < 46) tipY = y + 14;
    tipY = Math.max(46, Math.min(curve.baseline - tipH, tipY));

    const dateLabel = dates[i] || '';
    const exact = Math.round(Number(values[i]) || 0).toLocaleString('en-US');
    parts.push(`  <g class="day-hover">
    <rect x="${left.toFixed(2)}" y="44" width="${(right - left).toFixed(2)}" height="180" fill="#ffffff" fill-opacity="0"/>
    <g class="day-detail">
      <line x1="${x.toFixed(2)}" y1="46" x2="${x.toFixed(2)}" y2="${curve.baseline}" stroke="${t.accent}" stroke-opacity=".45" stroke-dasharray="3 3"/>
      <circle cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="5" fill="${t.accent}" stroke="${t.cardBg}" stroke-width="2"/>
      <rect x="${tipX.toFixed(2)}" y="${tipY.toFixed(2)}" width="${tipW}" height="${tipH}" rx="8" fill="${t.cardBg}" stroke="${t.accent}" stroke-opacity=".6" stroke-width="1"/>
      <text class="mono" x="${(tipX + 13).toFixed(2)}" y="${(tipY + 20).toFixed(2)}" font-size="11.5" fill="${t.muted}">${escapeXml(dateLabel)}</text>
      <text class="mono" x="${(tipX + 13).toFixed(2)}" y="${(tipY + 39).toFixed(2)}" font-size="13" font-weight="600" fill="${t.number}">${escapeXml(exact)}<tspan font-weight="400" font-size="10.5" fill="${t.muted}"> tokens</tspan></text>
    </g>
  </g>`);
  });
  return parts.join('\n');
}

function renderColumns(stats, t, theme) {
  const cols = Array.isArray(stats.columns) ? stats.columns : [];
  const marginX = 24;
  const gap = 24;
  const colW = (WIDTH - marginX * 2 - gap * 2) / 3;
  const headerY = 260;
  const rowsStartY = 284;
  const rowStep = 38;
  const parts = [];

  // Vertical column separators
  for (let c = 1; c < 3; c += 1) {
    const sepX = marginX + c * colW + (c - 0.5) * gap;
    parts.push(`  <line x1="${sepX}" y1="246" x2="${sepX}" y2="506" stroke="${t.divider}"/>`);
  }

  cols.slice(0, 3).forEach((col, c) => {
    const x = marginX + c * (colW + gap);
    const right = x + colW;
    parts.push(`  <text class="cjk meta" x="${x}" y="${headerY}" fill="${t.label}" font-size="13.5" font-weight="600">${escapeXml(col.title)}</text>`);
    parts.push(`  <text class="mono meta" x="${right}" y="${headerY}" text-anchor="end" fill="${t.muted}" font-size="12">${escapeXml(formatCompact(col.total))}</text>`);

    const rows = Array.isArray(col.rows) ? col.rows.slice(0, 6) : [];
    if (!rows.length) {
      parts.push(`  <text class="cjk meta" x="${x}" y="${rowsStartY + 18}" fill="${t.muted}" font-size="12">暂无模型明细</text>`);
      return;
    }
    const maxTokens = Math.max(...rows.map((r) => r.tokens), 1);
    rows.forEach((row, r) => {
      const rowTop = rowsStartY + r * rowStep;
      const barW = row.tokens > 0 ? Math.max(5, (row.tokens / maxTokens) * colW) : 0;
      const color = row.isOther ? t.otherBar : modelColor(row.id, theme);
      const label = shortModelLabel(row.label);
      const delay = (0.35 + c * 0.12 + r * 0.07).toFixed(2);
      parts.push(`  <g>`);
      parts.push(`    <title>${escapeXml(row.label)}: ${row.tokens.toLocaleString('en-US')} tokens</title>`);
      parts.push(`    <text class="${row.isOther ? 'cjk' : 'mono'} meta" x="${x}" y="${rowTop + 11}" fill="${row.isOther ? t.muted : t.label}" font-size="11">${escapeXml(label)}</text>`);
      parts.push(`    <text class="mono meta" x="${right}" y="${rowTop + 11}" text-anchor="end" fill="${t.muted}" font-size="11">${escapeXml(formatCompact(row.tokens))}</text>`);
      parts.push(`    <rect x="${x}" y="${rowTop + 17}" width="${colW}" height="7" rx="3.5" fill="${t.track}"/>`);
      parts.push(`    <rect class="bar" style="animation-delay: ${delay}s" x="${x}" y="${rowTop + 17}" width="${barW.toFixed(2)}" height="7" rx="3.5" fill="${escapeXml(color)}"/>`);
      parts.push(`  </g>`);
    });
  });
  return parts.join('\n');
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
  const hoverLayerSvg = renderHoverLayer(stats, curve, t);
  const peakText = stats.peak > 0 ? formatCompact(stats.peak) : '—';
  const dates = stats.dates || [];
  const startDate = dates.length ? formatShortDate(dates[0]) : '';
  const midDate = dates.length ? formatShortDate(dates[Math.floor(dates.length / 2)]) : '';
  const endDate = dates.length ? formatShortDate(dates[dates.length - 1]) : '';
  const name = escapeXml(CARD_NAME);
  const alt = `Trend of the last 30 days and model breakdowns for ${CARD_NAME}, peak ${peakText}, ${totalText}${streakText}.`;
  const columnsSvg = renderColumns(stats, t, theme);

  return `<svg width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="title desc">
  <title id="title">${name} Token Usage</title>
  <desc id="desc">${escapeXml(alt)}</desc>
  <defs>
    <linearGradient id="areaGrad" x1="0" y1="${curve.baseline - 130}" x2="0" y2="${curve.baseline}" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="${t.accent}" stop-opacity=".32"/>
      <stop offset=".65" stop-color="${t.accent}" stop-opacity=".09"/>
      <stop offset="1" stop-color="${t.accent}" stop-opacity="0"/>
    </linearGradient>
    <filter id="glow" x="-5%" y="-30%" width="110%" height="160%">
      <feGaussianBlur stdDeviation="3"/>
    </filter>
  </defs>
  <style>
${FONTS.faces.map((f) => `    @font-face { font-family: '${f.family}'; font-style: ${f.style}; font-weight: ${f.weight}; src: url(data:font/woff2;base64,${f.b64}) format('woff2'); }`).join('\n')}
    .sans { font-family: ${FONTS.headline.family}; }
    .mono { font-family: ${FONTS.mono.family}; font-variant-numeric: tabular-nums; }
    .cjk { font-family: ${FONTS.headline.family}, 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif; }
    .line { stroke-dasharray: 1; stroke-dashoffset: 0; animation: draw 1.8s cubic-bezier(.4,0,.2,1) .1s both; }
    .area { animation: fade 1.4s ease-out .9s both; }
    .now { animation: fade .4s ease-out 1.8s both; }
    .pulse { transform-box: fill-box; transform-origin: center; animation: pulseRing 2.6s ease-out 2s infinite; }
    .flow-glow { stroke-dasharray: .12 .88; stroke-dashoffset: 1; animation: flowMove 4.6s linear 1.9s infinite; }
    .flow { stroke-dasharray: .1 .9; stroke-dashoffset: 1; animation: flowMove 4.6s linear 1.9s infinite; }
    .bar { transform-box: fill-box; transform-origin: left center; animation: growBar .9s cubic-bezier(.2,.8,.2,1) both; }
    .meta { animation: fade .8s ease-out both; }
    .day-detail { opacity: 0; transition: opacity .12s ease-out; pointer-events: none; }
    .day-hover:hover .day-detail { opacity: 1; }
    @keyframes draw { from { stroke-dashoffset: 1; } to { stroke-dashoffset: 0; } }
    @keyframes fade { from { opacity: 0; } to { opacity: 1; } }
    @keyframes flowMove { from { stroke-dashoffset: 1; } to { stroke-dashoffset: 0; } }
    @keyframes pulseRing { 0% { transform: scale(1); opacity: .55; } 100% { transform: scale(3.8); opacity: 0; } }
    @keyframes growBar { from { transform: scaleX(0); } to { transform: scaleX(1); } }
    @media (prefers-reduced-motion: reduce) {
      .line, .area, .now, .bar, .meta { animation: none; }
      .day-detail { transition: none; }
      .flow, .flow-glow, .pulse { display: none; }
    }
  </style>
  <rect x="0.5" y="0.5" width="${WIDTH - 1}" height="${HEIGHT - 1}" rx="14" fill="${t.cardBg}" stroke="${t.cardBorder}"/>
  <text class="cjk meta" x="24" y="38" fill="${t.label}" font-size="16" font-weight="600">TOKEN 趋势<tspan fill="${t.muted}" font-size="12" font-weight="400" dx="8">最近 30 天</tspan></text>
  <text class="mono meta" x="${WIDTH - 24}" y="38" text-anchor="end" font-size="12.5" fill="${t.muted}" letter-spacing=".2">峰值 <tspan fill="${t.number}">${escapeXml(peakText)}</tspan></text>
  <path class="area" d="${curve.areaPath}" fill="url(#areaGrad)"/>
  <path class="line" pathLength="1" d="${curve.path}" stroke="${t.glow}" stroke-opacity=".32" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" filter="url(#glow)"/>
  <path class="line" pathLength="1" d="${curve.path}" stroke="${t.accent}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
  <path class="flow-glow" pathLength="1" d="${curve.path}" stroke="${t.glow}" stroke-opacity=".38" stroke-width="7" stroke-linecap="round"/>
  <path class="flow" pathLength="1" d="${curve.path}" stroke="${t.flow}" stroke-width="2.8" stroke-linecap="round"/>
  <circle class="pulse" cx="${curve.endX}" cy="${curve.endY}" r="4.5" fill="${t.accent}"/>
  <circle class="now" cx="${curve.endX}" cy="${curve.endY}" r="3.2" fill="${t.accent}" stroke="${t.cardBg}" stroke-width="1.2"/>
${hoverLayerSvg}
  <text class="mono meta" x="${curve.xStart}" y="214" text-anchor="start" font-size="12" fill="${t.muted}">${escapeXml(startDate)}</text>
  <text class="mono meta" x="${WIDTH / 2}" y="214" text-anchor="middle" font-size="12" fill="${t.muted}">${escapeXml(midDate)}</text>
  <text class="mono meta" x="${curve.xEnd}" y="214" text-anchor="end" font-size="12" fill="${t.muted}">${escapeXml(endDate)}</text>
  <line x1="24" y1="230" x2="${WIDTH - 24}" y2="230" stroke="${t.divider}"/>
${columnsSvg}
  <text class="mono meta" x="${WIDTH / 2}" y="540" text-anchor="middle" font-size="13" letter-spacing=".2"><tspan fill="${t.number}">${escapeXml(totalText)}</tspan><tspan fill="${t.muted}">${escapeXml(streakText)}</tspan></text>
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
    stats = { totalTokens: null, currentStreak: null, daily: [0, 0], dates: [], peak: 0, columns: [] };
  }
  for (const theme of ['dark', 'light']) {
    const file = path.join(OUTPUT_DIR, `token-monitor-${theme}.svg`);
    await writeFile(file, renderSvg(stats, theme), 'utf8');
    console.log(`Rendered ${file} (source=${stats.source || 'fallback'}, total=${stats.totalTokens}, peak=${stats.peak}, streak=${stats.currentStreak})`);
  }
}

await main();
