// Zero-dependency SVG/DOM chart primitives. Charts are rendered at the container's pixel width
// (no viewBox scaling) so text stays crisp; callers re-render on resize.
import { el } from './format.js';

const NS = 'http://www.w3.org/2000/svg';

export function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  for (const child of children.flat()) {
    if (child) node.appendChild(child);
  }
  return node;
}

// ------------------------------------------------------------------ tooltip

let tipNode = null;

function ensureTip() {
  if (!tipNode) {
    tipNode = el('div.tooltip', { role: 'tooltip' });
    document.body.appendChild(tipNode);
  }
  return tipNode;
}

/** Attach a floating tooltip; `content` is a string or () => string (multi-line via \n). */
export function attachTip(node, content) {
  const show = (ev) => {
    const text = typeof content === 'function' ? content() : content;
    if (!text) return;
    const tip = ensureTip();
    tip.textContent = text;
    tip.classList.add('show');
    move(ev);
  };
  const move = (ev) => {
    if (!tipNode?.classList.contains('show')) return;
    const pad = 12;
    const rect = tipNode.getBoundingClientRect();
    let x = ev.clientX + pad;
    let y = ev.clientY + pad;
    if (x + rect.width > window.innerWidth - 4) x = Math.max(4, ev.clientX - rect.width - pad);
    if (y + rect.height > window.innerHeight - 4) y = Math.max(4, ev.clientY - rect.height - pad);
    tipNode.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  };
  const hide = () => tipNode?.classList.remove('show');
  node.addEventListener('pointerenter', show);
  node.addEventListener('pointermove', move);
  node.addEventListener('pointerleave', hide);
  node.addEventListener('pointerdown', show);
  return node;
}

export function hideTip() {
  tipNode?.classList.remove('show');
}

// ------------------------------------------------------------------ ring gauge

/**
 * Donut gauge. `percent` may exceed 100 (overflow is drawn as a full ring in the crit color).
 */
export function ring({ percent = 0, pressure = 'healthy', size = 112, stroke = 10, center = '', sub = '' }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, percent));
  const color = { healthy: 'var(--ok)', elevated: 'var(--warn)', high: 'var(--crit)', overflow: 'var(--crit)' }[pressure] || 'var(--accent)';
  const node = svg('svg', { width: size, height: size, viewBox: `0 0 ${size} ${size}`, class: 'ring', role: 'img' },
    svg('circle', { cx: size / 2, cy: size / 2, r, fill: 'none', stroke: 'var(--track)', 'stroke-width': stroke }),
    // 65% / 80% threshold markers on the track underneath the arc (no notches cut out of the arc)
    ...[65, 80].map((p) => {
      const a = (p / 100) * 2 * Math.PI - Math.PI / 2;
      const r1 = r - stroke / 2;
      const r2 = r + stroke / 2;
      return svg('line', {
        x1: size / 2 + r1 * Math.cos(a), y1: size / 2 + r1 * Math.sin(a),
        x2: size / 2 + r2 * Math.cos(a), y2: size / 2 + r2 * Math.sin(a),
        stroke: 'var(--bg-elev)', 'stroke-width': 1.5, opacity: 0.9,
      });
    }),
    svg('circle', {
      cx: size / 2,
      cy: size / 2,
      r,
      fill: 'none',
      stroke: color,
      'stroke-width': stroke,
      'stroke-linecap': clamped > 0 && clamped < 100 ? 'round' : 'butt',
      'stroke-dasharray': `${(clamped / 100) * c} ${c}`,
      transform: `rotate(-90 ${size / 2} ${size / 2})`,
      class: 'ring-arc',
    }),
  );
  const centerText = svg('text', { x: size / 2, y: size / 2 + (sub ? -2 : 5), 'text-anchor': 'middle', class: 'ring-center' });
  centerText.textContent = center;
  node.appendChild(centerText);
  if (sub) {
    const subText = svg('text', { x: size / 2, y: size / 2 + 15, 'text-anchor': 'middle', class: 'ring-sub' });
    subText.textContent = sub;
    node.appendChild(subText);
  }
  return node;
}

// ------------------------------------------------------------------ segmented bar

/** Horizontal stacked bar. items: [{ key, value, color, tip }]; `total` sets the 100% width. */
export function segBar(items, total, { height = 10, marker = null } = {}) {
  const sum = items.reduce((a, it) => a + Math.max(0, it.value || 0), 0);
  const base = Math.max(total || 0, sum, 1);
  const bar = el('div.segbar', { style: { height: `${height}px` } });
  for (const it of items) {
    const w = (Math.max(0, it.value || 0) / base) * 100;
    if (w <= 0) continue;
    const seg = el('div.seg', { style: { width: `${w}%`, background: it.color } });
    if (it.tip) attachTip(seg, it.tip);
    bar.appendChild(seg);
  }
  if (marker !== null && marker > 0 && marker < 100) {
    bar.appendChild(el('div.segbar-marker', { style: { left: `${marker}%` } }));
  }
  return bar;
}

// ------------------------------------------------------------------ axes helpers

function niceMax(v) {
  if (v <= 0) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  const f = v / exp;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nice * exp;
}

function makeScale(maxValue, height, scale) {
  if (scale === 'log') {
    const top = Math.max(1, Math.ceil(Math.log10(Math.max(10, maxValue))));
    const ticks = [];
    for (let e = 0; e <= top; e++) ticks.push(Math.pow(10, e));
    const step = Math.max(1, Math.ceil(ticks.length / 4));
    return {
      y: (v) => (v <= 0 ? 0 : (Math.log10(Math.max(1, v)) / top) * height),
      ticks: ticks.filter((_, i) => i % step === 0 || i === ticks.length - 1).filter((v) => v > 1),
      baseLabel: '0',
    };
  }
  const max = niceMax(maxValue);
  return { y: (v) => (Math.max(0, v) / max) * height, ticks: [max / 2, max], baseLabel: '0' };
}

function gridAndLabels(g, { ticks, y, left, width, top, plotH, fmt, baseLabel }) {
  for (const tick of ticks) {
    const yy = top + plotH - y(tick);
    g.appendChild(svg('line', { x1: left, x2: width, y1: yy, y2: yy, class: 'grid-line' }));
    const label = svg('text', { x: left - 5, y: yy + 3, 'text-anchor': 'end', class: 'axis-label' });
    label.textContent = fmt(tick);
    g.appendChild(label);
  }
  const baseY = top + plotH;
  g.appendChild(svg('line', { x1: left, x2: width, y1: baseY, y2: baseY, class: 'axis-line' }));
  if (baseLabel !== undefined) {
    const bl = svg('text', { x: left - 5, y: baseY + 3, 'text-anchor': 'end', class: 'axis-label' });
    bl.textContent = baseLabel;
    g.appendChild(bl);
  }
}

// ------------------------------------------------------------------ line chart

/** points: [{ value, label, tip, highlight }] */
export function lineChart(points, { width = 360, height = 120, fmt = String, color = 'var(--accent)' } = {}) {
  const left = 36;
  const right = 8;
  const top = 8;
  const bottom = 16;
  const plotH = height - top - bottom;
  const plotW = Math.max(40, width - left - right);
  const root = svg('svg', { viewBox: `0 0 ${width} ${height}`, class: 'chart' });
  if (!points.length) return root;
  const values = points.map((p) => p.value);
  const maxV = Math.max(...values);
  const minV = Math.min(...values);
  const lo = Math.max(0, Math.floor((minV - (maxV - minV) * 0.2) / 10) * 10);
  const hi = niceMax(maxV * 1.05);
  const yOf = (v) => top + plotH - ((v - lo) / Math.max(1, hi - lo)) * plotH;
  const xOf = (i) => left + (points.length === 1 ? plotW / 2 : (i / (points.length - 1)) * plotW);

  const g = svg('g');
  for (const tick of [lo, (lo + hi) / 2, hi]) {
    const yy = yOf(tick);
    g.appendChild(svg('line', { x1: left, x2: width - right, y1: yy, y2: yy, class: 'grid-line' }));
    const label = svg('text', { x: left - 5, y: yy + 3, 'text-anchor': 'end', class: 'axis-label' });
    label.textContent = fmt(tick);
    g.appendChild(label);
  }
  root.appendChild(g);

  const coords = points.map((p, i) => [xOf(i), yOf(p.value)]);
  if (coords.length > 1) {
    root.appendChild(svg('path', {
      d: `M${coords[0][0]},${top + plotH} ${coords.map(([x, y]) => `L${x.toFixed(1)},${y.toFixed(1)}`).join(' ')} L${coords[coords.length - 1][0]},${top + plotH} Z`,
      fill: color,
      opacity: 0.1,
    }));
    root.appendChild(svg('path', {
      d: coords.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' '),
      fill: 'none',
      stroke: color,
      'stroke-width': 1.75,
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
    }));
  }
  points.forEach((p, i) => {
    const [x, y] = coords[i];
    const last = i === points.length - 1;
    const dot = svg('circle', { cx: x, cy: y, r: last ? 3.5 : 2.2, fill: last ? 'var(--ok)' : color, class: 'chart-dot' });
    if (p.tip) attachTip(dot, p.tip);
    root.appendChild(dot);
    const hit = svg('rect', { x: x - plotW / points.length / 2, y: top, width: Math.max(4, plotW / points.length), height: plotH, fill: 'transparent' });
    if (p.tip) attachTip(hit, p.tip);
    root.appendChild(hit);
  });
  const first = svg('text', { x: left, y: height - 2, class: 'axis-label' });
  first.textContent = points[0].label ?? '';
  const lastLabel = svg('text', { x: width - right, y: height - 2, 'text-anchor': 'end', class: 'axis-label' });
  lastLabel.textContent = points[points.length - 1].label ?? '';
  root.appendChild(first);
  root.appendChild(lastLabel);
  return root;
}

// ------------------------------------------------------------------ stacked bars

/**
 * bars: [{ label, parts: [{ value, color }], tip, highlight }].
 * In log scale the bar height follows log10(total) and parts split it proportionally.
 */
export function stackedBars(bars, { width = 360, height = 150, scale = 'linear', fmt = String, labelEvery = null } = {}) {
  const left = 38;
  const right = 6;
  const top = 8;
  const bottom = 18;
  const plotH = height - top - bottom;
  const plotW = Math.max(40, width - left - right);
  const root = svg('svg', { viewBox: `0 0 ${width} ${height}`, class: 'chart' });
  if (!bars.length) return root;
  const totals = bars.map((b) => b.parts.reduce((a, p) => a + Math.max(0, p.value || 0), 0));
  const sc = makeScale(Math.max(1, ...totals), plotH, scale);
  const g = svg('g');
  gridAndLabels(g, { ticks: sc.ticks, y: sc.y, left, width: width - right, top, plotH, fmt, baseLabel: sc.baseLabel });
  root.appendChild(g);

  const colW = plotW / bars.length;
  const barW = Math.max(2, Math.min(28, colW * 0.72));
  const every = labelEvery ?? Math.max(1, Math.ceil(bars.length / Math.max(2, Math.floor(plotW / 46))));
  bars.forEach((bar, i) => {
    const x = left + i * colW + (colW - barW) / 2;
    const total = totals[i];
    const h = total > 0 ? Math.max(2, sc.y(total)) : 0;
    let cursor = top + plotH;
    const group = svg('g', { class: `bar${bar.highlight ? ' bar-hl' : ''}` });
    if (total <= 0) {
      group.appendChild(svg('rect', { x, y: top + plotH - 1.5, width: barW, height: 1.5, class: 'bar-empty' }));
    } else {
      for (const part of bar.parts) {
        const v = Math.max(0, part.value || 0);
        if (v <= 0) continue;
        const ph = (v / total) * h;
        cursor -= ph;
        group.appendChild(svg('rect', { x, y: cursor, width: barW, height: Math.max(0.5, ph), fill: part.color }));
      }
    }
    const hit = svg('rect', { x: left + i * colW, y: top, width: colW, height: plotH, fill: 'transparent' });
    group.appendChild(hit);
    if (bar.tip) attachTip(group, bar.tip);
    root.appendChild(group);
    if (i % every === 0 || i === bars.length - 1) {
      if (i === bars.length - 1 && i % every !== 0 && (i % every) < every / 2) return;
      const isLast = i === bars.length - 1;
      const isFirst = i === 0;
      const anchor = isLast ? 'end' : (isFirst && colW < 28 ? 'start' : 'middle');
      const lx = isLast ? Math.min(width - 2, x + barW + 2) : (isFirst && colW < 28 ? left : x + barW / 2);
      const label = svg('text', { x: lx, y: height - 3, 'text-anchor': anchor, class: 'axis-label' });
      label.textContent = bar.label;
      root.appendChild(label);
    }
  });
  return root;
}

// ------------------------------------------------------------------ calendar heatmap

/** days: [{ date: 'YYYY-MM-DD', value, tip }] oldest -> newest (UTC+8 dates). */
export function heatmap(days, { cell = 11, gap = 2, monthLabel = (m) => String(m) } = {}) {
  const top = 14;
  const left = 2;
  if (!days.length) return svg('svg', { width: 10, height: 10 });
  const firstDow = new Date(`${days[0].date}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  const weeks = Math.ceil((days.length + firstDow) / 7);
  const width = left + weeks * (cell + gap);
  const height = top + 7 * (cell + gap);
  const root = svg('svg', { width, height, class: 'heatmap' });
  const nonZero = days.map((d) => d.value).filter((v) => v > 0).sort((a, b) => a - b);
  const q = (p) => nonZero[Math.min(nonZero.length - 1, Math.floor(p * nonZero.length))] || 0;
  const cuts = [q(0.25), q(0.5), q(0.75)];
  const level = (v) => (v <= 0 ? 0 : v <= cuts[0] ? 1 : v <= cuts[1] ? 2 : v <= cuts[2] ? 3 : 4);
  let lastMonth = null;
  days.forEach((d, i) => {
    const idx = i + firstDow;
    const w = Math.floor(idx / 7);
    const dow = idx % 7;
    const x = left + w * (cell + gap);
    const y = top + dow * (cell + gap);
    const rect = svg('rect', { x, y, width: cell, height: cell, rx: 2, class: `hm-cell hm-${level(d.value)}` });
    if (d.tip) attachTip(rect, d.tip);
    root.appendChild(rect);
    const month = Number(d.date.slice(5, 7));
    if (dow === 0 && month !== lastMonth) {
      lastMonth = month;
      const label = svg('text', { x, y: 10, class: 'axis-label' });
      label.textContent = monthLabel(month);
      root.appendChild(label);
    }
  });
  return root;
}

// ------------------------------------------------------------------ waffle (10x10)

/** 100-cell grid using the largest-remainder method. items: [{ key, value, color, tip }] */
export function waffle(items, { cells = 100 } = {}) {
  const total = items.reduce((a, it) => a + Math.max(0, it.value || 0), 0) || 1;
  const raw = items.map((it) => ({ it, exact: (Math.max(0, it.value || 0) / total) * cells }));
  raw.forEach((r) => { r.n = Math.floor(r.exact); r.rem = r.exact - r.n; });
  let left = cells - raw.reduce((a, r) => a + r.n, 0);
  [...raw].sort((a, b) => b.rem - a.rem).forEach((r) => { if (left > 0 && r.it.value > 0) { r.n++; left--; } });
  const grid = el('div.waffle');
  for (const r of raw) {
    for (let i = 0; i < r.n; i++) {
      const cell = el('div.waffle-cell', { style: { background: r.it.color } });
      if (r.it.tip) attachTip(cell, r.it.tip);
      grid.appendChild(cell);
    }
  }
  return grid;
}

// ------------------------------------------------------------------ context growth (sawtooth)

/**
 * Context size per model call with compaction drops, a capacity line and optional markers.
 * points: [{ value, label, tip, mark: 'bust' | 'error' | null }]; `drops`: indexes where a
 * compaction happened before the point; `capacity` draws a dashed limit line.
 */
export function growthChart(points, { width = 360, height = 140, fmt = String, capacity = null, drops = [] } = {}) {
  const left = 38;
  const right = 8;
  const top = 8;
  const bottom = 16;
  const plotH = height - top - bottom;
  const plotW = Math.max(40, width - left - right);
  const root = svg('svg', { viewBox: `0 0 ${width} ${height}`, class: 'chart growth-chart' });
  if (!points.length) return root;
  const maxV = Math.max(...points.map((p) => p.value), capacity || 0, 1);
  const hi = niceMax(maxV * 1.04);
  const yOf = (v) => top + plotH - (Math.max(0, v) / hi) * plotH;
  const xOf = (i) => left + (points.length === 1 ? plotW / 2 : (i / (points.length - 1)) * plotW);

  const g = svg('g');
  gridAndLabels(g, { ticks: [hi / 2, hi], y: (v) => (v / hi) * plotH, left, width: width - right, top, plotH, fmt, baseLabel: '0' });
  root.appendChild(g);

  for (const idx of drops) {
    if (idx <= 0 || idx >= points.length) continue;
    const x = (xOf(idx - 1) + xOf(idx)) / 2;
    root.appendChild(svg('line', { x1: x, x2: x, y1: top, y2: top + plotH, class: 'drop-line' }));
  }

  // Area + line, broken into segments at compaction drops so the sawtooth reads clearly.
  const dropSet = new Set(drops);
  let seg = [];
  const segments = [];
  points.forEach((p, i) => {
    if (dropSet.has(i) && seg.length) {
      segments.push(seg);
      seg = [];
    }
    seg.push([xOf(i), yOf(p.value)]);
  });
  if (seg.length) segments.push(seg);
  for (const s of segments) {
    if (s.length > 1) {
      root.appendChild(svg('path', {
        d: `M${s[0][0].toFixed(1)},${top + plotH} ${s.map(([x, y]) => `L${x.toFixed(1)},${y.toFixed(1)}`).join(' ')} L${s[s.length - 1][0].toFixed(1)},${top + plotH} Z`,
        class: 'growth-area',
      }));
    }
    root.appendChild(svg('path', {
      d: s.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' '),
      class: 'growth-line',
    }));
  }

  if (capacity && capacity > 0) {
    const cy = yOf(capacity);
    root.appendChild(svg('line', { x1: left, x2: width - right, y1: cy, y2: cy, class: 'cap-line' }));
  }

  const colW = plotW / Math.max(1, points.length);
  points.forEach((p, i) => {
    const x = xOf(i);
    const y = yOf(p.value);
    if (p.mark) root.appendChild(svg('circle', { cx: x, cy: y, r: 3, class: `growth-mark mark-${p.mark}` }));
    const hit = svg('rect', { x: x - colW / 2, y: top, width: Math.max(3, colW), height: plotH, fill: 'transparent' });
    if (p.tip) attachTip(hit, p.tip);
    root.appendChild(hit);
  });
  const first = svg('text', { x: left, y: height - 2, class: 'axis-label' });
  first.textContent = points[0].label ?? '';
  const last = svg('text', { x: width - right, y: height - 2, 'text-anchor': 'end', class: 'axis-label' });
  last.textContent = points[points.length - 1].label ?? '';
  root.append(first, last);
  return root;
}
