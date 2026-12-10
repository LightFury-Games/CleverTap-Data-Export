import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { stdin, stdout } from 'node:process';
import { pathToFileURL } from 'node:url';
import { exportPdf } from './export-report-pdf.mjs';

const DASHBOARD = 41;
const CCU_QUESTION = 157;
const DEFAULT_REPORT_TITLE = 'Realtime performance report';
const STYLE_REFERENCE = new URL('./ecricket-realtime-report-2026-11-19-to-26.html', import.meta.url);
const DAY = 86400000;
const COLORS = ['completed', 'left', 'unfinished', 'forfeited', 'opp-forfeited', 'could-not-start'];
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ESCAPES[character]);
const key = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const number = value => value == null || value === '' ? null : Number(String(value).replace(/[,%]/g, ''));
const fmt = value => Number.isFinite(number(value)) && number(value) !== null
  ? number(value).toLocaleString('en-US', { maximumFractionDigits: 2 }) : '—';
const pct = value => Number.isFinite(value) ? value.toFixed(2) + '%' : '—';
const ratio = (a, b) => b > 0 && Number.isFinite(a) ? 100 * a / b : null;
const iso = value => new Date(value).toISOString().slice(0, 10);
const daysBetween = (start, end) => Math.round((Date.parse(end) - Date.parse(start)) / DAY);
const datesBetween = (start, end) => Array.from({ length: daysBetween(start, end) + 1 },
  (_, index) => iso(Date.parse(start) + index * DAY));
const exact = (row, ...aliases) => {
  const found = Object.keys(row || {}).find(field => aliases.some(alias => key(field) === key(alias)));
  return found === undefined ? null : row[found];
};
const total = (rows, field) => rows.reduce((sum, row) => sum + (number(exact(row, field)) || 0), 0);
const by = (rows, field, value) => rows.find(row => key(exact(row, field)) === key(value));
const displayDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const monthDay = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const monthName = new Intl.DateTimeFormat('en-US', { month: 'long', timeZone: 'UTC' });
const fixed = (value, digits = 2) => Number.isFinite(value)
  ? value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : '—';
const packName = value => String(value).replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('_', ' ');
const shareLabel = value => value > 0 && value < .005 ? '<0.01%' : pct(value);
const istToday = () => iso(Date.now() + 330 * 60000);

function appVersions(input) {
  const entries = (Array.isArray(input) ? input : [input]).flatMap(value => String(value ?? '').split(',').map(item => item.trim()));
  if (entries.some(value => !/^[a-z0-9][a-z0-9.-]{0,40}$/i.test(value)) || !entries.length) {
    throw new Error('Enter valid app versions as a comma-separated list or repeat --version.');
  }
  return [...new Set(entries)];
}

function inputsAreValid(start, end) {
  for (const value of [start, end]) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || iso(value) !== value) {
      throw new Error('Dates must be valid YYYY-MM-DD values.');
    }
  }
  if (start > end) throw new Error('The start date is later than the end date.');
}

function client(base, token) {
  return async (path, parameters) => {
    const response = await fetch(new URL(path, base), {
      method: parameters ? 'POST' : 'GET',
      headers: { 'X-API-Key': token, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: parameters ? JSON.stringify({ parameters }) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(180000),
    });
    if (!response.ok && !response.headers.get('content-type')?.includes('application/json')) {
      throw new Error(path + ' returned HTTP ' + response.status);
    }
    const result = await response.json();
    if (!response.ok || result.status === 'failed' || result.error) {
      const detail = [result.error_type, result.status, result.error, result.message]
        .filter(value => typeof value === 'string').join(' ');
      const timedOut = /timed?[\s_-]*out|timeout|took too long/i.test(detail) || response.status === 504;
      const status = response.ok ? '' : ' (HTTP ' + response.status + ')';
      throw new Error(path + (timedOut ? ' timed out in Metabase' : ' failed in Metabase') + status);
    }
    return result;
  };
}

function decode(result) {
  if (!Array.isArray(result.data?.rows) || !Array.isArray(result.data?.cols)) {
    throw new Error('Unexpected Metabase query response.');
  }
  if (result.data.rows_truncated) throw new Error('Metabase truncated the result.');
  const fields = result.data.cols.map(column => column.name ?? column.display_name);
  return result.data.rows.map(row => Object.fromEntries(fields.map((field, index) => [field, row[index]])));
}

function dailyMultiplayerPeak(rows, date) {
  if (!rows.length) throw new Error('Question 157 returned no CCU buckets for ' + date + '.');
  let peak = null;
  for (const row of rows) {
    const eventDate = exact(row, 'event_date');
    const time = exact(row, 'bucket_10min_ist');
    const count = number(exact(row, 'mp_ccu'));
    if (typeof eventDate !== 'string' || eventDate.split('T')[0] !== date ||
        typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]0$/.test(time) ||
        !Number.isSafeInteger(count) || count < 0) {
      throw new Error('Question 157 returned an invalid CCU bucket for ' + date + '.');
    }
    if (!peak || count > peak.count || (count === peak.count && time > peak.time)) {
      peak = { count, time };
    }
  }
  return peak;
}

function mappedParameters(dashboard, dashcard, values) {
  return dashcard.parameter_mappings.flatMap(mapping => {
    if (mapping.card_id !== dashcard.card_id) return [];
    const definition = dashboard.parameters.find(parameter => parameter.id === mapping.parameter_id);
    if (!definition || values[definition.slug] == null) return [];
    const value = values[definition.slug];
    return [{ id: definition.id, type: definition.type, target: mapping.target,
      value: definition.type.startsWith('date/') ? value : [value].flat() }];
  });
}

function cardTitle(dashcard) {
  return dashcard.visualization_settings?.visualization?.settings?.['card.title'] ??
    dashcard.visualization_settings?.['card.title'] ?? dashcard.card?.name;
}

async function collect(api, start, end, version) {
  const versions = appVersions(version);
  const dashboard = await api('/api/dashboard/' + DASHBOARD);
  const versionFilter = dashboard.parameters.find(parameter => parameter.slug === 'app_version');
  const versionOptions = versionFilter?.values_source_config?.values?.map(([value]) => String(value));
  if (versionOptions?.length && versions.some(value => !versionOptions.includes(value))) {
    throw new Error('Requested app version is not available in Dashboard 41. Available values: ' + versionOptions.join(', '));
  }
  if (versions.length > 1 && versionFilter?.isMultiSelect === false) {
    throw new Error('The Dashboard 41 app-version filter must accept multiple selections to generate a combined report.');
  }
  const defaults = { start_date: start, end_date: end, start_time: '00:00:00', end_time: '23:59:59',
    app_version: versions, retention_curve_install_date: start };
  const rules = dashboard.parameters.find(parameter => parameter.slug === 'ruleset_id')
    ?.values_source_config?.values || [];
  const errors = [];
  const jobs = [];
  const result = { errors, rules };

  function add(name, callback) { jobs.push({ name, callback }); }
  function addDashboard(name, title, tabId, overrides = {}) {
    add(name, async () => {
      const match = dashboard.dashcards.find(card => card.card_id && card.dashboard_tab_id === tabId &&
        key(cardTitle(card)) === key(title));
      if (!match) throw new Error('Dashboard card missing: ' + title);
      const parameters = mappedParameters(dashboard, match, { ...defaults, ...overrides });
      return decode(await api('/api/dashboard/' + DASHBOARD + '/dashcard/' + match.id +
        '/card/' + match.card_id + '/query', parameters));
    });
  }
  function addSaved(name, id) {
    add(name, async () => {
      const saved = await api('/api/card/' + id);
      const parameters = (saved.parameters || []).flatMap(parameter => {
        const value = defaults[parameter.slug];
        return value == null ? [] : [{ id: parameter.id, type: parameter.type, target: parameter.target,
          value: parameter.type.startsWith('date/') ? value : [value].flat() }];
      });
      return decode(await api('/api/card/' + id + '/query', parameters));
    });
  }

  addDashboard('funnel', 'User Funnel Data', 28);
  if (start !== end) {
    addDashboard('retention', 'Realtime Retention', 27);
    addDashboard('curve', 'Realtime Retention Curve', 27, { start_date: null });
  }
  addDashboard('match', 'Realtime Match Start and Complete Stats', 26);
  addDashboard('session', 'Daily Trends - Session Time per User', 37);
  addDashboard('opens', 'Realtime Card Pack Opens', 26);
  addDashboard('spend', 'Realtime Card Pack Purchases', 26);
  addDashboard('matchmaking', 'Realtime Matchmaking End Type Distribution', 41);
  addDashboard('network', 'Realtime Network Error Distribution', 41);
  const completionCard = 'Realtime Match Completion Health by Game Mode';
  addDashboard('completion', completionCard, 41);
  for (const [value] of rules) {
    addDashboard('completion:' + value, completionCard, 41, { ruleset_id: value });
  }
  const ccuPath = '/api/card/' + CCU_QUESTION;
  let ccuQuestion;
  for (const date of datesBetween(start, end)) {
    add('ccu:' + date, async () => {
      ccuQuestion ??= api(ccuPath);
      const question = await ccuQuestion;
      const parameter = question.parameters?.find(item => item.slug === 'ccu_date' && item.type === 'date/single');
      if (!parameter?.target) throw new Error('Question 157 is missing its CCU Date filter.');
      const rows = decode(await api(ccuPath + '/query', [
        { id: parameter.id, type: parameter.type, target: parameter.target, value: date },
      ]));
      return dailyMultiplayerPeak(rows, date);
    });
  }
  addSaved('levelSurvival', 177);
  addSaved('highlights', 188);
  addSaved('welcome', 291);

  let next = 0;
  await Promise.all(Array.from({ length: 2 }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      try { result[job.name] = await job.callback(); }
      catch (error) {
        result[job.name] = null;
        errors.push([job.name, error.message]);
      }
    }
  }));
  // Both daily trend charts are views of the same saved question and filters.
  result.gameplay = result.session;
  // The dashboard's combined card counts the same player sessions by game mode.
  const modeRows = (rows, mode) => rows?.filter(row => key(exact(row, 'game_mode')) === mode) ?? null;
  result.mp = modeRows(result.completion, 'multiplayer');
  for (const [value] of rules) {
    const rows = result['completion:' + value];
    result['sp:' + value] = modeRows(rows, 'singleplayer');
    result['mp:' + value] = modeRows(rows, 'multiplayer');
  }
  if (!jobs.some(job => {
    const value = result[job.name];
    return Array.isArray(value) ? value.length > 0 : value != null;
  })) {
    throw new Error('No report data returned.' + (errors.length ? '\n' + errors.map(([name, message]) => name + ': ' + message).join('\n') : ' The saved cards returned no rows.'));
  }
  return result;
}

function weightedRetention(rows, start, end, today = istToday()) {
  // Late cohorts do not enter a checkpoint until that full IST day has ended.
  const cutoff = end < today ? end : iso(Date.parse(today) - DAY);
  const cohorts = new Map();
  for (const row of rows || []) {
    const date = String(exact(row, 'export_date', 'install_date')).slice(0, 10);
    if (date >= start && date <= end) cohorts.set(date, row);
  }
  return Array.from({ length: 7 }, (_, index) => {
    const day = index + 1;
    const through = iso(Date.parse(cutoff) - day * DAY);
    let users = 0;
    let retained = 0;
    for (const [date, row] of cohorts) {
      if (date > through) continue;
      const base = number(exact(row, 'user_base'));
      const rate = number(exact(row, 'd' + day + '_retention'));
      if (!(base > 0) || !Number.isFinite(rate)) continue;
      retained += base * rate / 100;
      users += base;
    }
    return { day, through, users, rate: ratio(retained, users) };
  });
}

function table(label, headers, rows, wide = false) {
  if (!rows.length) return '<p class="footnote">No results for these filters.</p>';
  return '<div class="table-wrap"><table class="score' + (wide ? ' weighted-data' : '') + '" aria-label="' + esc(label) + '">' +
    '<thead><tr>' + headers.map(text => '<th scope="col">' + esc(text) + '</th>').join('') +
    '</tr></thead><tbody>' + rows.map(([first, ...rest]) => '<tr><th scope="row">' + esc(first) +
      '</th>' + rest.map(value => '<td>' + esc(value) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
}

function card(id, label, title, content, extra = '') {
  return '<section class="card ' + extra + '" aria-labelledby="' + id + '"><p class="section-label">' +
    esc(label) + '</p><h2 id="' + id + '">' + esc(title) + '</h2>' + content + '</section>';
}

function bars(items, maximum = Math.max(0, ...items.map(item => item.count))) {
  if (!items.length) return '<p class="footnote">No results for these filters.</p>';
  return items.map(item => {
    const share = ratio(item.count, maximum) ?? 0;
    return '<div class="bar-row"><div class="bar-label"><span>' + esc(item.label) + '</span><b>' +
      fmt(item.count) + (item.note ? ' ' + esc(item.note) : '') + '</b></div><div class="rail" aria-hidden="true">' +
      '<span class="fill primary" style="--share:' + Math.max(0, Math.min(share, 100)).toFixed(4) +
      '%"></span></div></div>';
  }).join('');
}

function stack(rows, labelField, countField, { figureClass = '', legendClass = '', labelFor = String, colorFor } = {}) {
  if (rows == null) return '<p class="footnote">Data unavailable for these filters.</p>';
  const items = (rows || []).map(row => ({ label: exact(row, labelField), count: number(exact(row, countField)) }))
    .filter(item => item.label != null && Number.isFinite(item.count)).sort((a, b) => b.count - a.count);
  const count = items.reduce((sum, item) => sum + item.count, 0);
  if (!count) return '<p class="footnote">No results for these filters.</p>';
  const color = (item, index) => colorFor?.(item.label) ?? COLORS[index % COLORS.length];
  return '<figure class="' + figureClass + '"><div class="stack" aria-hidden="true">' +
    items.map((item, i) => '<span class="segment ' + color(item, i) +
      '" style="--share:' + ratio(item.count, count).toFixed(6) + '%"></span>').join('') +
    '</div><figcaption class="legend ' + legendClass + '">' + items.map((item, i) => {
      const share = ratio(item.count, count);
      return '<div class="legend-item"><i class="swatch ' + color(item, i) +
        '" aria-hidden="true"></i><span>' + esc(labelFor(item.label)) +
        '</span><strong>' + fmt(item.count) + ' (' + esc(shareLabel(share)) + ')</strong></div>';
    }).join('') + '</figcaption></figure>';
}

function distributionBars(rows, labelField, countField) {
  if (rows == null) return '<p class="footnote">Data unavailable for these filters.</p>';
  const items = rows.map(row => ({ label: exact(row, labelField), count: number(exact(row, countField)) }))
    .filter(item => item.label != null && Number.isFinite(item.count)).sort((a, b) => b.count - a.count);
  const count = items.reduce((sum, item) => sum + item.count, 0);
  if (!count) return '<p class="footnote">No results for these filters.</p>';
  return '<p class="pack-total">' + fmt(count) + '</p>' + bars(items.map(item => {
    const share = ratio(item.count, count);
    return { ...item, note: '(' + (share > 0 && share < .005 ? '<0.01%' : pct(share)) + ')' };
  }), count);
}

function lineChart(label, entries, max, { percent = false, compact = false, alt = false, area = false } = {}) {
  if (!entries.some(entry => Number.isFinite(entry.value))) return '<p class="footnote">No eligible values.</p>';
  const width = compact ? 450 : 720;
  const left = compact ? 34 : 49;
  const right = width - (compact ? 14 : 28);
  const base = 149;
  const range = percent ? 115 : 125;
  const style = alt ? ' alt' : '';
  const point = (entry, index) => [entries.length === 1 ? (left + right) / 2 : left + 12 + index * (right - left - 24) / (entries.length - 1), base - entry.value * range / max];
  let move = true;
  const path = entries.map((entry, index) => {
    if (!Number.isFinite(entry.value)) { move = true; return ''; }
    const [x, y] = point(entry, index);
    const letter = move ? 'M' : 'L';
    move = false;
    return letter + x.toFixed(2) + ' ' + y.toFixed(2);
  }).join(' ');
  const tick = Math.max(1, Math.ceil((entries.length - 1) / 7));
  const divisions = percent ? max / 20 : Math.min(max / 20, 4);
  const areaPath = area && entries.every(entry => Number.isFinite(entry.value))
    ? '<defs><linearGradient id="retention-fill" x1="0" x2="0" y1="0" y2="1"><stop stop-color="#a8e7dc" stop-opacity=".8"/><stop offset="1" stop-color="#effaf8" stop-opacity=".6"/></linearGradient></defs>' +
      '<path d="' + path + ' V' + base + ' H' + point(entries[0], 0)[0] + 'Z" fill="url(#retention-fill)"/>' : '';
  return '<svg class="plot ' + (compact ? 'compact-chart' : 'range-chart') + '" viewBox="0 0 ' + width + ' 182" role="img" aria-label="' + esc(label) + '">' +
    Array.from({ length: divisions + 1 }, (_, index) => {
      const y = base - index * range / divisions;
      return '<path class="plot-grid" d="M' + left + ' ' + y + 'H' + right + '"/><text class="plot-axis" x="' + (left - 6) + '" y="' +
        (y + 4) + '" text-anchor="end">' + fmt(max * index / divisions) + (percent ? '%' : '') + '</text>';
    }).join('') + areaPath + '<path class="plot-line' + style + '" d="' + path + '"/>' +
    entries.map((entry, index) => {
      const [x, y] = point(entry, index);
      const dot = Number.isFinite(entry.value) ? '<circle class="dots' + style + '" cx="' + x + '" cy="' + y +
        '" r="3.5"><title>' + esc(entry.label + ': ' + (percent ? pct(entry.value) : fixed(entry.value))) + '</title></circle>' +
        (percent && entries.length <= 8 ? '<text class="plot-value" x="' + (index === 0 ? x + 10 : x) + '" y="' + (y - 11) + '" text-anchor="middle">' + pct(entry.value) + '</text>' : '') : '';
      const tickLabel = index === entries.length - 1 || (index % tick === 0 && entries.length - 1 - index >= tick) ? '<text class="plot-axis" x="' +
        x + '" y="173" text-anchor="middle">' + esc(entry.label) + '</text>' : '';
      return dot + tickLabel;
    }).join('') + '</svg>';
}

function timeSeries(rows, type) {
  const aliases = type === 'session'
    ? ['total_session_time_per_user_mins', 'session_time_per_user', 'session_time_per_user_mins']
    : ['average_playtime_per_user_minutes', 'avg_playtime_per_user', 'gameplay_time_per_user'];
  const result = new Map();
  for (const row of rows || []) {
    const date = String(exact(row, 'date', 'event_date', 'export_date', 'event_date_ist', 'day', 'start_date', 'session_date', 'match_date')).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const metric = exact(row, 'metric');
    if (metric && !aliases.some(alias => key(alias) === key(metric)) &&
      !(type === 'session' ? /session.*per.*user/i : /(?:gameplay|playtime).*per.*user/i).test(metric)) continue;
    const value = exact(row, ...aliases, 'overall', 'value', 'metric_value');
    if (Number.isFinite(number(value))) result.set(date, number(value));
  }
  return result;
}

function packSummary(rows, metric, countMetric) {
  const overall = by(rows || [], 'pack_name', 'overall');
  const items = (rows || []).filter(row => key(exact(row, 'pack_name')) !== 'overall')
    .map(row => ({ label: exact(row, 'pack_name'), count: number(exact(row, metric)) }))
    .filter(row => row.label != null && Number.isFinite(row.count)).sort((a, b) => b.count - a.count);
  const count = number(exact(overall, metric)) ?? items.reduce((sum, item) => sum + item.count, 0);
  const top = items.slice(0, 3);
  const remaining = count - top.reduce((sum, row) => sum + row.count, 0);
  if (items.length > top.length && remaining > 0) top.push({ label: 'All remaining packs', count: remaining });
  return { top: top.map(row => ({ ...row, label: packName(row.label) })),
    count, extra: number(exact(overall, countMetric)) };
}

function packShareBars(summary) {
  if (!summary.top.length || !(summary.count > 0)) return '<p class="footnote">No results for these filters.</p>';
  return summary.top.map((item, index) => {
    const share = ratio(item.count, summary.count);
    return '<div class="bar-row"><div class="bar-label"><span>' + esc(item.label) + '</span><b title="' + fmt(item.count) + '">' +
      esc(shareLabel(share)) + '</b></div><div class="rail" aria-hidden="true"><span class="fill' +
      (index === 0 ? ' primary' : '') + '" style="--share:' + Math.min(share, 100).toFixed(4) + '%"></span></div></div>';
  }).join('');
}

function unfinished(rows) {
  if (rows == null) return ['Unavailable', '—'];
  const count = total(rows, 'events');
  if (!count) return ['0', '—'];
  const missing = rows.filter(row => /unfinished/i.test(String(exact(row, 'match_end_type'))));
  return [fmt(count), pct(ratio(total(missing, 'events'), count))];
}

function levelSurvivalCard(rows, source) {
  const levels = (rows || []).map(row => ({ level: number(exact(row, 'current_level')), users: number(exact(row, 'users')) }))
    .filter(row => Number.isSafeInteger(row.level) && row.level >= 1 && Number.isSafeInteger(row.users) && row.users >= 0)
    .sort((a, b) => a.level - b.level);
  const sourceLink = '<a href="' + esc(source.href) + '">Level Survival Curve (Question 177)</a>';
  const baseline = levels[0]?.users;
  if (!baseline) {
    const text = rows == null ? 'Level data unavailable for these filters.' : levels.length || rows.length === 0
      ? 'No eligible Level 1 users for these filters.' : 'Question 177 returned an unrecognized result format.';
    return card('level-survival-title', 'Progression', 'Level survival curve', '<p class="footnote">' + text + ' ' + sourceLink + '</p>');
  }
  const checkpoints = [1];
  const lastLevel = Math.max(30, levels.at(-1).level);
  for (let level = 5; level <= lastLevel; level += 5) checkpoints.push(level);
  // The saved query returns cumulative counts only at observed maximum levels.
  // Between those levels, the next higher row is the same "at least this level" count.
  let index = 0;
  const points = checkpoints.map(level => {
    while (index < levels.length && levels[index].level < level) index++;
    const users = levels[index]?.users ?? 0;
    return { label: 'Level ' + level, users, value: ratio(users, baseline) };
  });
  return card('level-survival-title', 'Progression', 'Level survival curve',
    '<p class="lede">' + fmt(baseline) + ' users reached Level 1. Checkpoint percentages use that total as the denominator.</p>' +
    lineChart('Share of Level 1 users reaching each checkpoint', points, 100, { percent: true }) +
    table('Level survival checkpoints', ['Checkpoint', 'Users who reached it', '% of Level 1 users'],
      points.map(point => [point.label, fmt(point.users), shareLabel(point.value)])) +
    '<p class="footnote">Counts use each active user’s highest level-up observed within the selected dates and app versions. Active users without an observed level-up are included at Level 1. ' + sourceLink + '</p>');
}

function render(data, { start, end, version, base, title }) {
  const reportTitle = title?.trim() || DEFAULT_REPORT_TITLE;
  const versions = appVersions(version);
  const versionLabel = (versions.length === 1 ? 'App version ' : 'App versions ') + versions.join(', ');
  const reference = readFileSync(STYLE_REFERENCE, 'utf8');
  const css = reference.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  if (!css) throw new Error('The report design HTML is missing its stylesheet.');
  const icons = new Map([...reference.matchAll(/<svg class="metric-icon" data-highlight="([a-z_]+)"[\s\S]*?<\/svg>/g)]
    .map(([svg, field]) => [field, svg]));
  const dateLabel = displayDate.formatRange(new Date(start), new Date(end));
  const dates = datesBetween(start, end);
  const singleDay = dates.length === 1;
  const weighted = weightedRetention(data.retention, start, end);
  const mpTotal = total(data.mp || [], 'events');
  const completed = (data.mp || []).filter(row => key(exact(row, 'match_end_type')) === 'ematchendtypecompleted');
  const openSummary = packSummary(data.opens, 'pack_open_events', 'pack_open_users');
  const spendSummary = packSummary(data.spend, 'ecoins_spent', 'transactions');
  const funnelValue = name => number(exact(by(data.funnel || [], 'metric', name), 'users'));
  const launched = funnelValue('App Launched');
  const kpis = [
    singleDay ? ['App launchers', fmt(launched), 'Unique users on selected versions'] :
      ['Weighted Day 1 retention', pct(weighted[0].rate), data.retention == null ? 'Data unavailable' : fmt(weighted[0].users) + ' eligible cohort users'],
    ['Multiplayer completion', pct(ratio(total(completed, 'events'), mpTotal)), data.mp == null ? 'Data unavailable' : fmt(mpTotal) + ' reported player sessions' + (data.healthScope ? ' · date-only' : '')],
    ['Card pack opens', data.opens == null ? '—' : fmt(openSummary.count), data.opens == null ? 'Data unavailable' : fmt(openSummary.extra) + ' unique openers across app versions'],
  ];
  const hero = '<header class="hero"><p class="eyebrow">eCricket · Product performance</p><h1>' + esc(reportTitle) + '</h1>' +
    '<p class="meta">' + esc(dateLabel) + ' · ' + esc(versionLabel) + '</p><div class="kpis">' +
    kpis.map(([label, value, detail]) => '<div class="kpi"><span class="kpi-label">' + esc(label) + '</span><strong>' +
      esc(value) + '</strong><small>' + esc(detail) + '</small></div>').join('') +
    '</div><a class="priority-link" href="#multiplayer-title">Priority · Gameplay Health</a></header>';

  const started = funnelValue('Match Started');
  const funnelRows = ['App Launched', 'Login Successful', 'FTUE', 'Pack Open Completed', 'Match Started']
    .map(label => ({ label, count: funnelValue(label) })).filter(row => Number.isFinite(row.count))
    .map(row => ({ ...row, note: '(' + pct(ratio(row.count, launched)) + ')' }));
  const branch = (label, prefix) => {
    const begins = funnelValue(prefix + ' Match Start');
    const ends = funnelValue(prefix + ' Match End');
    return '<section class="pack-panel"><h3>' + label + '</h3><p class="branch-metric"><span>Started</span><b>' +
      fmt(begins) + ' (' + pct(ratio(begins, started)) + ')</b></p><p class="branch-metric"><span>Recorded an end</span><b>' +
      fmt(ends) + ' (' + pct(ratio(ends, begins)) + ')</b></p></section>';
  };
  const funnel = card('funnel-title', 'Onboarding', 'User funnel', '<div class="funnel-flow">' +
    (data.funnel == null ? '<p class="footnote">Data unavailable for these filters.</p>' : bars(funnelRows, launched)) +
    (funnelRows.length ? '<svg class="fork" viewBox="0 0 760 34" preserveAspectRatio="none" aria-hidden="true"><path d="M380 0V15 M186 34V15H574V34" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>' +
      '<div class="funnel-branches">' + branch('Single Player', 'SP') + branch('Multiplayer', 'MP') +
      '</div><p class="footnote">Main stage shares use app launchers. The source includes match events across app versions. Branch start rates use all match starters. End rates use starters in that mode. Players can appear in both modes.</p>' : '') + '</div>');

  const curveRow = (data.curve || []).find(row => String(exact(row, 'time_ist')) === '24:00');
  const checkpoints = weighted.map(row => ({ label: 'D' + row.day, value: row.rate }));
  const curvePoints = weighted.map(row => ({ label: 'D' + row.day,
    value: row.through >= start ? number(exact(curveRow, 'd' + row.day + '_retention')) : null }));
  const retentionMax = Math.max(80, Math.ceil(Math.max(0, ...[...checkpoints, ...curvePoints].map(point => point.value ?? 0)) / 20) * 20);
  const cutoff = iso(Date.parse(weighted[0].through) + DAY);
  const month = monthName.format(new Date(start));
  const singleMonth = start.slice(0, 7) === end.slice(0, 7);
  const cohortRange = through => through < start ? '—' : singleMonth
    ? Number(start.slice(-2)) + (through === start ? '' : '–' + Number(through.slice(-2)))
    : monthDay.formatRange(new Date(start), new Date(through));
  const laterCohorts = (data.retention || []).map(row => ({
    date: String(exact(row, 'export_date', 'install_date')).slice(0, 10),
    rate: number(exact(row, 'd1_retention')),
  })).filter(row => row.date > start && row.date <= weighted[0].through && Number.isFinite(row.rate))
    .sort((a, b) => a.date.localeCompare(b.date));
  const laterRates = laterCohorts.map(row => row.rate);
  const cohortNote = laterCohorts.length ? '<figcaption class="callout">The ' +
    esc(monthDay.formatRange(new Date(laterCohorts[0].date), new Date(laterCohorts.at(-1).date))) +
    ' cohorts recorded <strong>' + pct(Math.min(...laterRates)) + (laterRates.length > 1 ? '–' + pct(Math.max(...laterRates)) : '') +
    '</strong> Day 1 retention.</figcaption>' : '';
  const retentionTitle = weighted[0].rate == null ? 'Weighted D1–D7 retention' : pct(weighted[0].rate) + ' weighted Day 1 retention';
  const retention = card('retention-title', 'Retention', singleDay ? 'Day 1–7 checkpoints' : retentionTitle, singleDay ?
    '<p class="lede">The first retention checkpoint falls on ' + esc(monthDay.format(new Date(Date.parse(start) + DAY))) +
      ' IST, outside this one-day report.</p>' : data.retention == null ?
    '<p class="footnote">The daily cohort card was unavailable for these filters.</p>' :
    '<p class="lede">Cohorts that reached each checkpoint by the end of ' + esc(monthDay.format(new Date(cutoff))) + ' IST</p>' +
    lineChart('Weighted retention (%)', checkpoints, retentionMax, { percent: true }) +
    table('Eligible cohorts and users by retention checkpoint', ['Checkpoint', ...checkpoints.map(point => point.label)], [
      [singleMonth ? month + ' cohorts' : 'Eligible cohorts', ...weighted.map(row => cohortRange(row.through))],
      ['Eligible users', ...weighted.map(row => fmt(row.users))],
    ], true) +
    '<p class="footnote">Estimated by weighting the dashboard’s rounded cohort rates by user count. The cohort mix changes at each checkpoint.</p>' +
    '<details><summary>' + esc(monthDay.format(new Date(start))) + ' cohort · Original Day 1–7 curve</summary>' +
    (curveRow ? '<figure class="' + (cohortNote ? 'retention-layout' : '') + '">' +
      lineChart('Start-date cohort retention (%)', curvePoints, retentionMax, { percent: true, area: true, compact: true }) + cohortNote + '</figure>' :
      '<p class="footnote">The end-of-day curve is unavailable for this cohort.</p>') + '</details>');

  const ccuPeaks = dates.map(date => ({ date, ...data['ccu:' + date] }));
  const maxCcu = Math.max(1, ...ccuPeaks.map(item => item.count ?? 0));
  const ccuSource = new URL('/question/' + CCU_QUESTION, base);
  if (singleDay) ccuSource.searchParams.set('ccu_date', start);
  const ccu = card('ccu-title', 'Concurrency', 'Daily peak multiplayer CCU',
    (singleDay ? (ccuPeaks[0].count == null ? '<p class="lede">CCU unavailable for this date.</p>' :
      '<p class="pack-total">' + fmt(ccuPeaks[0].count) + ' players at ' + esc(ccuPeaks[0].time) + ' IST</p>') :
    '<ol class="ccu" aria-label="Daily peak multiplayer CCU and time in IST">' + ccuPeaks.map(item =>
      '<li><div class="column" style="--bar:' + ((item.count ?? 0) * 96 / maxCcu).toFixed(2) + 'px"><b>' +
      fmt(item.count) + '</b></div><span class="day">' + esc(displayDate.format(new Date(item.date)).replace(/ \d{4}$/, '')) +
      '</span><time>' + esc(item.time ?? '—') + '</time></li>').join('') + '</ol>') +
    '<p class="footnote">Most distinct multiplayer players observed in any 10-minute IST bucket each day. Includes all app versions. ' +
    '<a href="' + esc(ccuSource.href) + '">Metabase Question 157</a></p>');

  const matchRows = (data.match || []).filter(row => exact(row, 'metric') != null);
  const matchMetrics = [
    ['Match Sessions Started', 'Match sessions started', fmt],
    ['Match Sessions Completed', 'Match sessions completed', fmt],
    ['Match Completion Rate (%)', 'Match session completion rate', value => pct(number(value))],
    ['Unique Matches Started', 'Unique matches started', fmt],
    ['Unique Matches Completed', 'Unique matches completed', fmt],
    ['Match Start Users', 'Users who started a match', fmt],
    ['Match Complete Users', 'Users who completed a match', fmt],
  ];
  const modes = ['Overall', 'Multiplayer', 'SinglePlayer'];
  const matchMetric = (metric, mode) => exact(by(matchRows, 'metric', metric), mode);
  const matchTable = matchMetrics.map(([metric, label, format]) =>
    [label, ...modes.map(mode => format(matchMetric(metric, mode)))]);
  const matchSummary = matchTable.slice(0, 3).map(([label, overall]) => [label, overall]);
  const gameplayHours = number(matchMetric('Total Gameplay Time (Hours)', 'Overall')) ??
    number(matchMetric('Total Playtime (Hours)', 'Overall'));
  const timeCallouts = [
    ['Total Gameplay Time (Hours)', fixed(gameplayHours, 0)],
    ['Total Session Time (hours)', fixed(number(matchMetric('Total Session Time (Hours)', 'Overall')), 0)],
    ['Multiplayer completion rate', pct(number(matchMetric('Match Completion Rate (%)', 'Multiplayer')))],
  ];
  const matchStatGrid = (stats, extraClass = '') => '<div class="stat-grid' + extraClass + '">' +
    stats.map(([label, value]) => '<div><b>' + esc(value) + '</b><span>' + esc(label) + '</span></div>').join('') + '</div>';
  const match = card('activity-title', 'Match activity', 'Realtime match starts and completions',
    data.match == null ? '<p class="footnote">Data unavailable for these filters.</p>' :
    matchStatGrid(matchSummary) + matchStatGrid(timeCallouts, ' match-callouts') +
    table('Match activity by game mode', ['Metric', ...modes], matchTable) +
    '<p class="footnote">Match activity and total gameplay time include all app versions in the selected dates. Total session time uses the selected app ' + (versions.length === 1 ? 'version' : 'versions') + '. Overall user counts are deduplicated across modes. Gameplay Health uses its own session denominator.</p>');
  const labels = [['Total runs scored', 'total_runs_scored'], ['Sixes', 'sixes'], ['Fours', 'fours'],
    ['Doubles', 'doubles'], ['Singles', 'singles'], ['Wide balls', 'wide_balls'], ['No balls', 'no_balls'],
    ['Catches', 'catches'], ['Bowled', 'bowled'], ['Run-outs', 'runouts']];
  const highlightRows = (data.highlights || []).filter(row =>
    key(exact(row, 'game_mode')) === 'singleplayer' ||
    (key(exact(row, 'game_mode')) === 'multiplayer' && key(exact(row, 'player_innings')) === 'bowling'));
  const highlights = '<section class="highlights"><h3>Match Highlights</h3>' +
    (highlightRows.length ? '<dl class="highlight-grid">' + labels.map(([label, field]) =>
      '<div><dt>' + (icons.get(field) || '') + esc(label) + '</dt><dd>' + fmt(total(highlightRows, field)) +
      '</dd></div>').join('') + '</dl>' : '<p class="footnote">' +
      (data.highlights == null ? 'Data unavailable for these filters.' : 'No results.') + '</p>') +
    '<p class="footnote">Across app versions (Question 188). Combines Single Player batting and bowling with Multiplayer bowling.</p></section>';
  const matchWithHighlights = match.replace(/<\/section>$/, highlights + '</section>');

  const session = timeSeries(data.session, 'session');
  const gameplay = timeSeries(data.gameplay, 'gameplay');
  const maxMinutes = Math.ceil(Math.max(1, ...session.values(), ...gameplay.values()) / 20) * 20;
  const peak = series => dates.reduce((best, date) => Number.isFinite(series.get(date)) &&
    (!best || series.get(date) > best.value) ? { date, value: series.get(date) } : best, null);
  const sessionPeak = peak(session);
  const gameplayPeak = peak(gameplay);
  const samePeak = sessionPeak && sessionPeak.date === gameplayPeak?.date;
  const engagementTitle = samePeak && !singleDay ? 'Time per user peaked on ' + monthDay.format(new Date(sessionPeak.date)) : 'Daily time per user';
  const peakText = singleDay ? '' : samePeak ? fixed(sessionPeak.value) + ' minutes of session time and ' + fixed(gameplayPeak.value) + ' minutes of gameplay per user at the peak' :
    [['Session time', sessionPeak], ['Gameplay', gameplayPeak]].filter(([, point]) => point).map(([label, point]) =>
      label + ' peaked at ' + fixed(point.value) + ' minutes per user on ' + monthDay.format(new Date(point.date))).join('. ');
  const dateTick = date => singleMonth ? String(Number(date.slice(-2))) : displayDate.format(new Date(date)).replace(/ \d{4}$/, '');
  const dailyTables = [];
  const tableWidth = Math.ceil(dates.length / Math.ceil(dates.length / 10));
  for (let offset = 0; offset < dates.length; offset += tableWidth) {
    const days = dates.slice(offset, offset + tableWidth);
    dailyTables.push(table('Daily minutes per user', [singleMonth ? month : 'Date (IST)', ...days.map(dateTick)], [
      ['Session min', ...days.map(date => fixed(session.get(date)))], ['Gameplay min', ...days.map(date => fixed(gameplay.get(date)))],
    ], true));
  }
  const engagement = card('engagement-title', 'Daily engagement', engagementTitle,
    (peakText ? '<p class="lede">' + esc(peakText) + '</p>' : '') + '<div class="split">' +
    [['Session time per user', session], ['Gameplay time per user', gameplay]].map(([label, series], index) =>
      '<figure class="pack-panel engagement-card"><figcaption><h3>' + label + '</h3><p class="pack-total">Minutes per user · ' +
      (index === 0 ? 'selected app ' + (versions.length === 1 ? 'version' : 'versions') : 'all app versions') + '</p></figcaption>' +
      (singleDay ? '<p class="branch-metric"><b>' + fixed(series.get(start)) + ' min</b></p>' :
        lineChart(label, dates.map(date => ({ label: dateTick(date), value: series.get(date) })), maxMinutes, { compact: true, alt: index === 1 })) +
      '</figure>').join('') + '</div><details><summary>View daily values</summary>' + dailyTables.join('') + '</details>');

  const packTitle = [openSummary.top[0] && openSummary.top[0].label + ' led opens.',
    spendSummary.top[0] && spendSummary.top[0].label + ' led spending.'].filter(Boolean).join(' ') || 'Card pack activity';
  const spendText = spendSummary.count >= 1e6 ? fixed(spendSummary.count / 1e6) + 'M' : fmt(spendSummary.count);
  const packs = card('pack-title', 'Meta features', packTitle,
    '<p class="lede">Pack activity by share of opens and ECoins spent across app versions</p><div class="pack-grid">' +
    [['Pack opens', openSummary, fmt(openSummary.count) + ' opens', 'unique openers', data.opens],
      ['ECoins spent on packs', spendSummary, spendText + ' ECoins', 'transactions', data.spend]]
      .map(([label, summary, headline, unit, source], index) => '<figure class="pack-panel' + (index ? ' spend' : '') +
        '"><figcaption><h3>' + label + '</h3>' + (summary.top.length ? '<p class="pack-total">' + headline +
          (summary.extra == null ? '' : ' · ' + fmt(summary.extra) + ' ' + unit) + '</p>' : '') +
        '</figcaption>' + (source == null ? '<p class="footnote">Data unavailable for these filters.</p>' : packShareBars(summary)) + '</figure>').join('') + '</div>');
  const welcomeLeader = (data.welcome || []).reduce((best, row) => number(exact(row, 'num_users')) > number(exact(best, 'num_users')) ? row : best, null);
  const welcomeTitle = welcomeLeader ? packName(exact(welcomeLeader, 'pack_name')) + ' had the most welcome pack openers' : 'Welcome pack openers';
  const welcome = card('welcome-title', 'Welcome packs', welcomeTitle,
    '<p class="lede">Users who opened each welcome pack, ' + esc(dateLabel) + ' · ' + esc(versionLabel) + '</p>' +
    stack(data.welcome, 'pack_name', 'num_users', { figureClass: 'pack-panel welcome-chart range-chart', legendClass: 'health-legend',
      labelFor: packName, colorFor: label => ({ imperialdragons:'pack-imperial', roaringspartans:'pack-roaring', mightypaladins:'pack-mighty' }[key(label)]) }) +
    '<p class="footnote">Question 291. Shares use the sum of per-pack opener counts. A user can contribute to more than one pack.</p>');

  const outcomeKey = row => key(exact(row, 'match_end_type'));
  const disrupted = total((data.mp || []).filter(row => outcomeKey(row) === 'opponentleft' || outcomeKey(row).startsWith('unfinished')), 'events');
  const healthTitle = mpTotal ? pct(ratio(disrupted, mpTotal)) + ' of multiplayer sessions ended with an opponent leaving or had no recorded end' : 'Match outcomes and network health';
  const health = card('multiplayer-title', 'Priority · Gameplay Health', healthTitle,
    (data.healthScope ? '<p class="lede">' + esc(data.healthScope) + '</p>' : '') +
    (mpTotal ? '<p class="lede">Match outcomes across ' + fmt(mpTotal) + ' multiplayer player sessions</p>' : '') +
    stack(data.mp, 'match_end_type', 'events', { figureClass: 'outcome-chart',
      labelFor: label => key(label).startsWith('unfinished') ? 'No end recorded by cutoff' : String(label).replace(/^ematchendtype::/, '').replace(/^./, letter => letter.toUpperCase()),
      colorFor: label => key(label).startsWith('unfinished') ? 'unfinished' : ({
        ematchendtypecompleted:'completed', completed:'completed', opponentleft:'left', matchforfeited:'forfeited',
        opponentforfeited:'opp-forfeited', matchcouldntstart:'could-not-start',
      }[key(label)]) }) +
    '<div class="split"><section class="pack-panel health-panel"><h3>Matchmaking outcomes</h3>' +
    distributionBars(data.matchmaking, 'matchmaking_end_type', 'events') + '</section><section class="pack-panel health-panel"><h3>Network errors</h3>' +
    distributionBars(data.network, 'network_error_message', 'events') + '</section></div><div class="split">' +
    [['Single Player', 'sp'], ['Multiplayer', 'mp']].map(([label, prefix]) => '<section><h3>' + label +
      ' by ruleset</h3>' + table(label + ' by ruleset', ['Ruleset', 'Match sessions', 'Unfinished'],
        data.rules.map(([value, ruleLabel]) => [ruleLabel ?? value, ...unfinished(data[prefix + ':' + value])])) +
      '</section>').join('') + '</div><p class="footnote">Unfinished means no match end was recorded by the cutoff. A ruleset with zero sessions has no unfinished rate. Matchmaking and network figures count events.</p>',
    'priority-card');

  const filterLink = new URL('/dashboard/41-realtime-dashboard', base);
  filterLink.search = new URLSearchParams({ start_date: start, end_date: end });
  for (const value of versions) filterLink.searchParams.append('app_version', value);
  const levelSource = new URL('/question/177', base);
  levelSource.search = filterLink.search;
  const progression = levelSurvivalCard(data.levelSurvival, levelSource);
  const sections = { funnel:'User Funnel', retention:'Retention cohorts', curve:'Retention curve',
    match:'Match Activity', session:'Daily session and gameplay time', gameplay:'Gameplay time', opens:'Pack opens',
    spend:'Pack purchases', matchmaking:'Matchmaking', network:'Network errors', mp:'Multiplayer outcomes', completion:'Multiplayer outcomes',
    highlights:'Match Highlights', welcome:'Welcome Pack Open', levelSurvival:'Level Survival Curve' };
  const unavailable = new Set(data.errors.map(([name]) => name.startsWith('ccu:') ? 'some CCU dates' :
    /^(sp|mp|completion):/.test(name) ? 'ruleset outcomes' : (sections[name] ?? name)));
  const missing = data.errors.length ? '<aside class="focus"><h3>Partial report</h3><p>Unavailable for these filters: ' +
    esc([...unavailable].join(', ')) + '. Missing values are shown as dashes.</p></aside>' : '';
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>' + esc(reportTitle) + ' · ' + esc(dateLabel) + '</title><style>' + css +
    '</style></head><body><main class="report">' + hero + missing + funnel + retention + progression + ccu +
    matchWithHighlights + engagement + packs + welcome + health +
    '<footer><a href="' + esc(filterLink.href) + '">Main source · Realtime Dashboard 41</a> · Additional sources: questions 177, 188 and 291.</footer>' +
    '</main></body></html>';
}

async function main() {
  const { values } = parseArgs({ options: {
    start: { type: 'string' }, end: { type: 'string' }, version: { type: 'string', multiple: true },
    title: { type: 'string' }, out: { type: 'string' }, pdf: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('node generate-realtime-report.mjs --start YYYY-MM-DD --end YYYY-MM-DD --version 9.12.0,9.12.1 [--title "Report title"] [--out report.html] [--pdf report.pdf]');
    console.log('In a terminal, the script prompts for missing filters and the report title. Set METABASE_API_KEY first.');
    return;
  }
  const missingFilters = !values.start || !values.end || !values.version;
  if (missingFilters && !stdin.isTTY) throw new Error('Provide --start, --end, and --version when running non-interactively.');
  if (stdin.isTTY && (missingFilters || values.title === undefined)) {
    const prompt = createInterface({ input: stdin, output: stdout });
    try {
      values.start ||= (await prompt.question('Start date (YYYY-MM-DD): ')).trim();
      values.end ||= (await prompt.question('End date (YYYY-MM-DD): ')).trim();
      values.version ||= await prompt.question('App versions (comma-separated): ');
      values.title ??= await prompt.question('Report title [' + DEFAULT_REPORT_TITLE + ']: ');
    } finally { prompt.close(); }
  }
  const { start, end } = values;
  inputsAreValid(start, end);
  const version = appVersions(values.version);
  const base = new URL(process.env.METABASE_URL || 'https://metabase.lightfurygames.dev');
  if (base.protocol !== 'https:' || base.username || base.password) throw new Error('Use an HTTPS Metabase origin without credentials in its URL.');
  const token = process.env.METABASE_API_KEY;
  if (!token) throw new Error('Set METABASE_API_KEY to an existing key with permission to run the source cards.');
  const output = values.out || ('ecricket-report-' + start + '-to-' + end + '-' + version.join('_') + '.html');
  const data = await collect(client(base, token), start, end, version);
  const html = render(data, { start, end, version, base, title: values.title });
  writeFileSync(output, html, { flag: 'wx' });
  console.log('HTML: ' + output);
  for (const [name, error] of data.errors) console.warn(name + ': ' + error);
  if (values.pdf) console.log('PDF: ' + exportPdf(output, values.pdf));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

export { collect, mappedParameters, render, weightedRetention };
