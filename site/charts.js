// Draws each chart from the table next to it, so the numbers exist only once and work without this.
const NS = 'http://www.w3.org/2000/svg';
const HEIGHT = 240;
const PAD = { top: 14, right: 14, bottom: 40, left: 50 };
const number = (cell) => Number(cell.textContent.replaceAll(',', ''));

function svg(tag, attributes, text) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

function setup(figure) {
  const table = figure.querySelector('table');
  const rows = [...table.tBodies[0].rows].map((r) => [...r.cells].map(number));
  const xs = rows.map((r) => r[0]);
  const series = [...table.querySelectorAll('[data-series]')].map((th, i) => ({
    key: th.dataset.series, name: th.textContent, values: rows.map((r) => r[i + 1]),
  }));
  const { min = 0, max, limit } = figure.dataset;
  const log = 'log' in figure.dataset;
  const title = figure.querySelector('strong').textContent;
  const chart = svg('svg', { role: 'img', tabindex: 0, height: HEIGHT, 'aria-label': `${title}. The numbers are in the table below. Use the arrow keys to read each point.` });
  const tip = document.createElement('div');
  tip.className = 'tip';
  tip.setAttribute('role', 'status');
  tip.hidden = true;
  figure.querySelector('figcaption').after(chart, tip);

  const y = (v) => {
    const part = log ? Math.log(v / min) / Math.log(max / min) : v / max;
    return HEIGHT - PAD.bottom - part * (HEIGHT - PAD.top - PAD.bottom);
  };
  let width;
  let marker;
  let current = null;
  const x = (v) => PAD.left + (v / xs.at(-1)) * (width - PAD.left - PAD.right);

  function show(i) {
    current = i;
    marker.replaceChildren();
    tip.hidden = i === null;
    if (i === null) return;
    marker.append(svg('line', { class: 'cross', x1: x(xs[i]), x2: x(xs[i]), y1: PAD.top, y2: HEIGHT - PAD.bottom }));
    for (const s of series) marker.append(svg('circle', { class: s.key, cx: x(xs[i]), cy: y(s.values[i]), r: 5 }));
    const heading = document.createElement('span');
    heading.textContent = `${xs[i].toLocaleString('en')} requests/s`;
    tip.replaceChildren(heading, ...series.map((s) => {
      const line = document.createElement('div');
      const name = document.createElement('span');
      const value = document.createElement('strong');
      line.className = s.key;
      name.textContent = s.name;
      value.textContent = s.values[i].toLocaleString('en');
      line.append(name, value);
      return line;
    }));
    const spot = 18 + x(xs[i]);
    tip.style.left = `${spot + 14 + tip.offsetWidth > figure.clientWidth ? Math.max(4, spot - 14 - tip.offsetWidth) : spot + 14}px`;
    tip.style.top = `${chart.getBoundingClientRect().top - figure.getBoundingClientRect().top + PAD.top}px`;
  }

  function draw() {
    width = chart.clientWidth;
    if (!width) return;
    chart.setAttribute('viewBox', `0 0 ${width} ${HEIGHT}`);
    const ticks = log ? [0.1, 1, 10, 100, 1000] : [0, 1, 2, 3, 4].map((i) => (max / 4) * i);
    chart.replaceChildren(
      ...ticks.flatMap((t) => [
        svg('line', { class: 'grid', x1: PAD.left, x2: width - PAD.right, y1: y(t), y2: y(t) }),
        svg('text', { x: PAD.left - 8, y: y(t) + 4, 'text-anchor': 'end' }, t.toLocaleString('en')),
      ]),
      ...[0, 2500, 5000, 7500, 10000].map((t) => svg('text', {
        x: x(t), y: HEIGHT - 22, 'text-anchor': t === 10000 ? 'end' : 'middle',
      }, t.toLocaleString('en'))),
      svg('text', { x: (PAD.left + width - PAD.right) / 2, y: HEIGHT - 4, 'text-anchor': 'middle' }, 'Requests sent per second'),
    );
    if (limit) {
      chart.append(svg('line', { class: 'limit', x1: PAD.left, x2: width - PAD.right, y1: y(max), y2: y(max) }),
        svg('text', { x: PAD.left + 6, y: y(max) + 16 }, limit));
    }
    for (const s of series.toReversed()) {
      chart.append(svg('path', { class: `line ${s.key}`, d: `M${s.values.map((v, i) => `${x(xs[i])} ${y(v)}`).join('L')}` }));
    }
    marker = svg('g', {});
    chart.append(marker);
    show(current);
  }

  const nearest = (event) => {
    const at = event.clientX - chart.getBoundingClientRect().left;
    show(xs.reduce((best, v, i) => (Math.abs(x(v) - at) < Math.abs(x(xs[best]) - at) ? i : best), 0));
  };
  chart.addEventListener('pointermove', nearest);
  chart.addEventListener('pointerdown', nearest);
  chart.addEventListener('pointerleave', () => show(null));
  chart.addEventListener('focus', () => { if (current === null) show(0); });
  chart.addEventListener('blur', () => show(null));
  chart.addEventListener('keydown', (event) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (event.key === 'Escape') show(null);
    if (!step) return;
    event.preventDefault();
    show(Math.max(0, Math.min(xs.length - 1, (current ?? -step) + step)));
  });
  new ResizeObserver(draw).observe(chart);
}

document.querySelectorAll('.chart').forEach(setup);
