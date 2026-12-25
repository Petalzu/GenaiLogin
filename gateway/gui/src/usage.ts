import './usage.css';

type Counts = {
  requests: number; tokens_in: number; tokens_out: number; usage_reports: number;
  succeeded: number; failed: number; cancelled: number; duration_ms: number;
  cached_tokens: number; cache_reports: number;
};
type RecordRow = {
  timestamp: number; model: string; kind: string; stream: boolean; status: number;
  outcome: 'success' | 'failed' | 'cancelled'; duration_ms: number; first_byte_ms?: number;
  tokens_in?: number; tokens_out?: number; cached_tokens?: number;
};
type Usage = Counts & {
  model_usage: Record<string, Counts>;
  hourly: Array<Counts & {timestamp: number; cache_input_tokens?: number; cache_hit_tokens?: number}>;
  recent: RecordRow[];
};
const fmt = (v?: number) => typeof v === 'number' && Number.isFinite(v) ? v.toLocaleString('zh-CN') : '—';
const short = (v: number) => v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e4 ? (v / 1e3).toFixed(1) + 'K' : fmt(v);
const ms = (v?: number) => v == null ? '—' : v < 1000 ? Math.round(v) + ' ms' : (v / 1000).toFixed(2) + ' s';
const tokens = (row: Counts) => (row.tokens_in || 0) + (row.tokens_out || 0);
const colors = ['#83b6ff','#7dd9c3','#ffab73','#bf9cff','#f58da6','#c0cf80','#8c96ae'];
const pad = (v: number) => String(v).padStart(2, '0');
const date = (d: Date) => pad(d.getMonth()+1) + '/' + pad(d.getDate());
const time = (d: Date) => pad(d.getHours()) + ':' + pad(d.getMinutes());
const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const status = { success: '成功', failed: '失败', cancelled: '取消' };
const boards = new WeakMap<HTMLElement, (data: Usage) => void>();

export function renderUsage(root: HTMLElement, usage: unknown): void {
  if (!boards.has(root)) boards.set(root, createBoard(root));
  boards.get(root)!((usage || {}) as Usage);
}

function createBoard(root: HTMLElement) {
  root.classList.add('usage-board');
  root.innerHTML = `
    <div class="u-head"><h2>累计概览</h2><small id="updated"></small></div>
    <div class="u-kpis"></div>
    <div class="u-panels">
      <article>
        <div class="u-head"><h2>模型占比</h2>
          <select id="usage-mode" aria-label="模型占比指标"><option value="requests">请求数</option><option value="tokens">Token</option></select>
        </div>
        <div id="usage-pie"></div>
      </article>
      <article>
        <div class="u-head"><h2>用量趋势</h2>
          <select id="usage-metric" aria-label="Token 用量范围"><option value="tokens">总 Token</option><option value="in">输入 Token</option><option value="out">输出 Token</option></select>
          <select id="usage-period" aria-label="趋势时段"><option value="24">24 小时</option><option value="168">7 天</option></select>
        </div>
        <div id="usage-trend"></div>
      </article>
    </div>
    <article>
      <div class="u-head"><h2>近期请求</h2>
        <select id="usage-model" aria-label="筛选模型"></select>
        <select id="usage-outcome" aria-label="筛选结果"><option value="">全部结果</option><option value="success">成功</option><option value="failed">失败</option><option value="cancelled">取消</option></select>
      </div>
      <div id="usage-log"></div>
      <small>最多保留最近 100 条。未报告的用量以 — 显示。</small>
    </article>`;
  const find = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const select = (id: string) => root.querySelector<HTMLSelectElement>('#usage-' + id)!;
  let data: Usage;
  let previous = '';
  let selectedPoint = -1;

  function overview() {
    const total = (data.succeeded || 0) + (data.failed || 0) + (data.cancelled || 0);
    const card = (title: string, value: string, note: string, id = '') => `
      <article><small>${title}</small><strong ${id ? 'id="' + id + '"' : ''}>${value}</strong><small>${note}</small></article>`;
    find('.u-kpis').innerHTML =
      card('请求总数', fmt(data.requests ?? 0), '成功 ' + fmt(data.succeeded) + ' · 失败 ' + fmt(data.failed), 'requests') +
      card('成功率', total ? (data.succeeded / total * 100).toFixed(1) + '%' : '—', '取消 ' + fmt(data.cancelled) + ' · 已分类 ' + fmt(total)) +
      card('Token 总量', data.usage_reports ? fmt(tokens(data)) : '—', data.usage_reports ? '输入 ' + short(data.tokens_in) + ' · 输出 ' + short(data.tokens_out) : '暂无用量报告') +
      card('平均耗时', total ? ms(data.duration_ms / total) : '—', '缓存 ' + (data.cache_reports ? short(data.cached_tokens) : '—') + ' Token');
  }

  function pie() {
    const byToken = select('mode').value === 'tokens';
    const rows = Object.entries(data.model_usage || {}).map(([name, item]) => ({
      name, value: byToken ? tokens(item) : item.requests, item
    })).filter(r => r.value > 0).sort((a,b) => b.value - a.value);
    const total = rows.reduce((n, r) => n + r.value, 0);
    const area = find('#usage-pie');
    let offset = 0;
    const arcs = rows.map(({value}, i) => {
      const p = value / total * 100;
      const arc = `<circle cx="60" cy="60" r="49" pathLength="100" stroke="${colors[i % colors.length]}"
        stroke-dasharray="${p} 100" stroke-dashoffset="${-offset}" transform="rotate(-90 60 60)"/>`;
      offset += p;
      return arc;
    });
    area.innerHTML = `<svg viewBox="0 0 120 120" aria-hidden="true">
        <circle cx="60" cy="60" r="49" stroke="#41414a"/>${arcs.join('')}
        <text x="60" y="59" text-anchor="middle">${byToken && !data.usage_reports ? '—' : short(total)}</text>
        <text x="60" y="76" text-anchor="middle">${byToken ? 'Token' : '次请求'}</text>
      </svg><div class="u-models">${rows.map(({name,value,item},i) =>
        `<button type="button" title="${escape(name)} · ${fmt(item.requests)} 次请求&#10;输入 ${fmt(item.usage_reports ? item.tokens_in : undefined)} · 输出 ${fmt(item.usage_reports ? item.tokens_out : undefined)} · 缓存 ${fmt(item.cache_reports ? item.cached_tokens : undefined)}" aria-label="查看 ${escape(name)} 的近期请求">
          <svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="${colors[i % colors.length]}"/></svg>
          <span>${escape(name)}</span><b>${(value / total * 100).toFixed(1)}%</b></button>`
      ).join('') || '<small>暂无分布数据</small>'}</div>`;
    const arcsList = area.querySelectorAll('circle[pathLength]');
    area.querySelectorAll('button').forEach((button,i) => {
      const highlight = (on: boolean) => {
        arcsList.forEach((a,n) => a.setAttribute('opacity', on && n !== i ? '0.25' : '1'));
        area.querySelector('text')!.textContent = short(on ? rows[i].value : total);
      };
      button.onfocus = button.onmouseenter = () => highlight(true);
      button.onblur = button.onmouseleave = () => highlight(false);
      button.onclick = () => {
        select('model').value = rows[i].name;
        log();
        select('model').focus();
        find('#usage-log').scrollIntoView({block:'nearest'});
      };
    });
  }

  function trend() {
    const metric = select('metric').value;
    const hours = Number(select('period').value);
    const step = hours === 24 ? 1 : 6;
    const start = Math.floor(Date.now()/3600000) - hours + 1;
    const points = Array.from({length: hours / step}, (_, i) => ({
      date: new Date((start + i*step)*3600000), amount: 0, hits: 0, input: 0, requests: 0, reports: 0
    }));
    for (const hour of data.hourly || []) {
      const point = points[Math.floor((hour.timestamp / 3600 - start) / step)];
      if (!point) continue;
      point.amount += metric === 'in' ? hour.tokens_in : metric === 'out' ? hour.tokens_out : tokens(hour);
      const legacy = hour.cache_reports > 0 && hour.cache_reports === hour.usage_reports;
      const input = hour.cache_input_tokens ?? (legacy ? hour.tokens_in : 0);
      const hits = hour.cache_input_tokens != null ? hour.cache_hit_tokens : hour.cached_tokens;
      if (input > 0 && hits != null && hits >= 0 && hits <= input) {
        point.input += input;
        point.hits += hits;
      }
      point.requests += hour.requests;
      point.reports += hour.usage_reports;
    }
    const labelToken = select('metric').selectedOptions[0].text;
    const max = Math.ceil(Math.max(2, ...points.map(p => p.amount))/2)*2;
    const x = (i: number) => 48 + i * 278/(points.length-1);
    const y = (v: number) => 128 - v/max*114;
    const amounts = points.map(p => !p.requests || p.reports ? y(p.amount) : null);
    const rates = points.map(p => p.input ? 128 - p.hits / p.input * 114 : null);
    const area = find('#usage-trend');
    const path = (values: Array<number|null>) => values.map((v,i) => v == null ? '' :
      (values[i-1] == null ? 'M' : 'L') + x(i) + ' ' + v).join(' ');
    area.innerHTML = `<div class="u-key"><span>${labelToken}</span><span title="命中缓存的输入 Token ÷ 有缓存报告的输入 Token">缓存命中率</span><small>每 ${step} 小时</small></div>
      <svg viewBox="0 0 370 158" aria-label="用量趋势，左右键切换时段" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="${points.length - 1}">
      ${[0,max/2,max].map((v,i) => `<path d="M48 ${y(v)} H326" stroke="#45454d"/><text class="u-left" x="42" y="${y(v)+4}" text-anchor="end">${short(v)}</text><text class="u-right" x="334" y="${y(v)+4}">${50*i}%</text>`).join('')}
      ${[0,6,12,18,points.length-1].map(i => `<text x="${x(i)}" y="149" text-anchor="middle">${step === 1 ? time(points[i].date) : date(points[i].date)}</text>`).join('')}
      <path d="${path(amounts)}" stroke="${colors[0]}" stroke-width="2.5"/>
      <path d="${path(rates)}" stroke="${colors[2]}" stroke-width="2" stroke-dasharray="4 4"/>
      ${rates.map((v,i) => v == null ? '' : `<circle class="u-hit" cx="${x(i)}" cy="${v}" r="2" fill="${colors[2]}"/>`).join('')}
      <g id="u-cursor"></g></svg><div class="u-detail"></div>`;
    const svg = area.querySelector('svg')!;
    const show = (index: number) => {
      const point = points[index];
      const label = date(point.date) + ' ' + time(point.date);
      const rate = point.input ? (point.hits / point.input * 100).toFixed(1) + '%' : '—';
      const detail = label + ' · ' + labelToken + ' ' + (amounts[index] == null ? '—' : fmt(point.amount)) + ' · 缓存命中率 ' + rate;
      find('.u-detail').textContent = points.some(p => p.requests) ? detail : '此时段暂无请求记录';
      svg.setAttribute('aria-valuenow', String(index));
      svg.setAttribute('aria-valuetext', detail);
      find('#u-cursor').innerHTML = `<path d="M${x(index)} 12 V128" stroke="#777783" stroke-dasharray="3 3"/>` +
        (amounts[index] == null ? '' : `<circle cx="${x(index)}" cy="${amounts[index]}" r="4" fill="${colors[0]}"/>`) +
        (rates[index] == null ? '' : `<circle cx="${x(index)}" cy="${rates[index]}" r="4" fill="${colors[2]}"/>`);
    };
    const move = (i:number) => show(selectedPoint = Math.min(points.length-1, Math.max(i,0)));
    svg.onpointermove = e => {
      const rect = svg.getBoundingClientRect();
      move(Math.round(((e.clientX-rect.left)/rect.width*370-48)/278*(points.length-1)));
    };
    svg.onkeydown = e => {
      if (!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
      e.preventDefault();
      move(e.key === 'Home' ? 0 : e.key === 'End' ? points.length-1 : selectedPoint + (e.key === 'ArrowLeft' ? -1 : 1));
    };
    let initial = points.length - 1;
    if (points.some(p => p.requests)) while (initial > 0 && !points[initial].requests) initial--;
    move(selectedPoint < 0 ? initial : selectedPoint);
  }

  function log() {
    const selected = select('model').value;
    const outcome = select('outcome').value;
    const records = (data.recent || []).filter(r => (!selected || r.model === selected) && (!outcome || outcome === r.outcome));
    find('#usage-log').innerHTML = records.length ? `
      <table><thead><tr><th>时间</th><th>模型 / 类型</th><th>结果</th><th>输入 / 输出</th><th>缓存</th><th>首字节 / 总耗时</th></tr></thead>
      <tbody>${records.map(r => {
        const d = new Date(r.timestamp*1000);
        return `<tr><td>${date(d)}<br>${time(d)}:${pad(d.getSeconds())}</td>
          <td>${escape(r.model)}<br><small>${r.kind === 'image' ? '生图' : r.stream ? '流式对话' : '对话'}</small></td>
          <td><span class="u-${escape(r.outcome)}">${Object.hasOwn(status, r.outcome) ? status[r.outcome] : '未知'} ${r.status ? fmt(r.status) : ''}</span></td>
          <td>${fmt(r.tokens_in)} / ${fmt(r.tokens_out)}</td><td>${fmt(r.cached_tokens)}</td>
          <td>${ms(r.first_byte_ms)} / ${ms(r.duration_ms)}</td></tr>`;
      }).join('')}</tbody></table>` : '<p>暂无符合条件的请求</p>';
  }
  select('model').onchange = select('outcome').onchange = log;
  select('mode').onchange = pie;
  select('metric').onchange = select('period').onchange = () => { selectedPoint = -1; trend(); };
  return (next: Usage) => {
    find('#updated').textContent = '更新于 ' + new Date().toLocaleTimeString();
    const key = Math.floor(Date.now()/3600000) + JSON.stringify(next);
    if (previous === key) return;
    previous = key;
    data = next;
    const model = select('model');
    const selected = model.value;
    const names = new Set([...Object.keys(data.model_usage || {}), ...(data.recent || []).map(r => r.model)]);
    if (selected) names.add(selected);
    model.replaceChildren(new Option('全部模型', ''), ...Array.from(names, name => new Option(name,name)));
    model.value = selected;
    overview();
    pie();
    trend();
    log();
  };
}
