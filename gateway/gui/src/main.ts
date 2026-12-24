import { invoke } from '@tauri-apps/api/core';
import './style.css';

type GatewayStatus = {
  connection?: string;
  port?: number;
  autostart?: boolean;
  auth?: { has_credentials?: boolean; has_session?: boolean; last_error?: string | null };
  uptimeSeconds?: number;
  usage?: {
    requests?: number;
    tokens_in?: number;
    tokens_out?: number;
    usage_reports?: number;
    model_usage?: Record<string, { requests?: number; tokens_in?: number; tokens_out?: number }>;
  };
};

const app = document.querySelector<HTMLDivElement>('#app')!;

import catalog from '../../models.json';

const paths = {
  minimize: 'M5 12h14',
  maximize: 'M5 5h14v14H5z',
  close: 'M5 5l14 14M5 19 19 5',
  gateway: 'M4 6h16v5H4zM4 15h16v5H4zM8 8.5h.1M8 17.5h.1',
  usage: 'M4 20V10m6 10V4m6 16v-7m5 7H2',
  settings: 'M3 6h5m4 0h9M3 18h9m4 0h5M3 12h12m4 0h2M8 4v4h4V4zM15 10v4h4v-4zM12 16v4h4v-4z',
  copy: 'M8 8h12v13H8zM4 16H3V3h12v1',
  refresh: 'M20 7v5h-5M4 17v-5h5M20 12a8 8 0 0 0-14-5M4 12a8 8 0 0 0 14 5',
  power: 'M12 2v10M7 5a9 9 0 1 0 10 0',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0zm-2 5 6 6',
  left: 'M14 5l-7 7 7 7m5-14-7 7 7 7',
  user: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 8 0 0 1 16 0'
};
function icon(key: keyof typeof paths) {
  return '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="' + paths[key] + '"/></svg>';
}

app.innerHTML = `
  <aside>
    <div class="brand"><i class="mark"></i><strong>GENAI Login</strong>
      <button id="collapse" class="icon" aria-label="折叠导航" title="折叠导航">${icon('left')}</button>
    </div>
    <nav aria-label="工作区">
      <button data-page="gateway" aria-current="page" title="本地网关">${icon('gateway')}<span>本地网关</span></button>
      <button data-page="usage" title="用量统计">${icon('usage')}<span>用量统计</span></button>
      <button data-page="settings" title="账号与设置">${icon('settings')}<span>账号与设置</span></button>
    </nav>
    <footer><span>关闭窗口后驻留托盘</span><button id="quit" title="退出网关">${icon('power')}<span>退出网关</span></button></footer>
  </aside>
  <div class="main">
    <header>
      <h1 id="title">本地网关</h1>
      <span id="state" role="status">启动中</span>
      <button id="refresh" class="icon" title="刷新状态" aria-label="刷新状态">${icon('refresh')}</button>
      <button id="connect" class="primary" disabled>连接 GENAI</button>
      <div id="window-controls">
        <button class="icon" data-window="minimize" aria-label="最小化" title="最小化">${icon('minimize')}</button>
        <button class="icon" data-window="maximize" aria-label="最大化或还原" title="最大化或还原">${icon('maximize')}</button>
        <button class="icon" data-window="close" aria-label="关闭到托盘" title="关闭到托盘">${icon('close')}</button>
      </div>
    </header>
    <div class="content">
    <section id="gateway">
      <article class="endpoint">
        <div class="row">
          <div class="tile">UM</div>
          <div class="grow"><h2>澳门大学 GENAI</h2><code id="address">正在读取端口…</code></div>
          <button id="copy" title="复制地址" aria-label="复制地址" class="icon" disabled>${icon('copy')}</button>
          <button id="disconnect" title="断开连接" aria-label="断开连接" class="icon" disabled>${icon('power')}</button>
        </div>
        <div class="meta"><span>API Key</span><code>local-browser-session</code><button id="copy-key" aria-label="复制兼容密钥" title="复制兼容密钥" class="icon">${icon('copy')}</button></div>
      </article>
      <p id="health" role="status"></p>
      <div class="toolbar"><h2>模型目录 <small id="count"></small></h2>
        <label>${icon('search')}<input type="search" id="filter" aria-label="筛选模型" placeholder="筛选模型"></label>
      </div>
      <div id="models"></div>
    </section>
    <section id="usage" hidden>
      <div class="toolbar"><h2>累计用量</h2><small id="updated"></small></div>
      <div class="grid">
        <article>请求次数<strong id="requests">--</strong></article>
        <article>含用量报告<strong id="usage-reports">--</strong></article>
        <article>输入 Token<strong id="tokens-in">--</strong></article>
        <article>输出 Token<strong id="tokens-out">--</strong></article>
      </div>
      <h2>按模型统计</h2><pre id="model-usage"></pre>
    </section>
    <section id="settings" hidden>
      <h2>身份验证</h2>
      <details id="account">
        <summary>UMPASS 账号 <span id="credentials">检查中</span></summary>
        <form id="credentials-form">
          <input id="username" autocomplete="username" aria-label="UMPASS 账号" placeholder="UMPASS 账号" required>
          <input id="password" type="password" autocomplete="current-password" aria-label="密码" placeholder="密码" required>
          <button id="save" class="primary" disabled>保存到系统密钥环</button>
          <small>保存后会清除旧会话，请重新连接并完成 Duo 验证。</small>
        </form>
      </details>
      <article class="row">浏览器会话<span id="session">检查中</span></article>
      <h2>后台运行</h2>
      <article><label class="row">登录系统时静默启动<input id="autostart" type="checkbox" disabled></label>
        <small>启动时不弹出窗口。首次请求时才会尝试登录。</small></article>
      <article class="row"><div>关闭窗口后继续服务<br><small>点击托盘图标或重新打开程序即可返回。</small></div><button id="quit-settings">退出网关</button></article>
    </section>
    <p id="message" role="status"></p>
    </div>
  </div>
`;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const button = (id: string) => $<HTMLButtonElement>(id);
const account = $<HTMLDetailsElement>('account');
let noticeTimer: number;
const message = (value: string) => {
  window.clearTimeout(noticeTimer);
  $('message').textContent = value;
  if (value && !busy) noticeTimer = window.setTimeout(() => { $('message').textContent = ''; }, 3500);
};
function windowControl(action: string) {
  void invoke('window_control', { action }).catch(() => message('窗口操作未完成，请重试。'));
}
document.querySelectorAll<HTMLButtonElement>('[data-window]').forEach(item => {
  item.onclick = () => windowControl(item.dataset.window!);
});
document.querySelectorAll<HTMLElement>('header, .brand').forEach(bar => {
  bar.onmousedown = event => {
    if (event.button !== 0 || (event.target as HTMLElement).closest('button')) return;
    event.preventDefault();
    windowControl(event.detail === 2 ? 'maximize' : 'drag');
  };
});

function navigate(page: string) {
  for (const item of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-page]'))) {
    const current = item.dataset.page === page;
    $(item.dataset.page!).hidden = !current;
    if (current) {
      item.setAttribute('aria-current', 'page');
      $('title').textContent = item.textContent;
    } else item.removeAttribute('aria-current');
  }
  if (page !== 'settings') input('password').value = '';
  message('');
  document.querySelector('.content')!.scrollTop = 0;
}
document.querySelectorAll<HTMLButtonElement>('[data-page]').forEach(item => {
  item.onclick = () => navigate(item.dataset.page!);
});
$('collapse').onclick = () => {
  const label = app.classList.toggle('collapsed') ? '展开导航' : '折叠导航';
  $('collapse').title = label;
  $('collapse').setAttribute('aria-label', label);
};
function quit() {
  if (window.confirm('退出后，本程序启动的网关将停止，正在进行的请求会中断。确定退出？')) {
    void invoke('quit_gateway').catch(() => message('请通过托盘菜单退出网关。'));
  }
}
$('quit').onclick = $('quit-settings').onclick = quit;
async function copyValue(value: string, name: string) {
  try { await navigator.clipboard.writeText(value); message('已复制' + name + '。'); }
  catch { message('无法访问剪贴板，请手动复制。'); }
}
$('copy-key').onclick = () => void copyValue('local-browser-session', '兼容密钥');
function renderModels() {
  const query = input('filter').value.trim().toLowerCase();
  const entries = catalog.models.filter(model => model.id.toLowerCase().includes(query));
  $('count').textContent = String(entries.length);
  $('models').replaceChildren(...entries.map(({ id }) => {
    const row = document.createElement('article');
    row.className = 'model row';
    row.innerHTML = '<div class="tile"></div><strong class="grow"></strong><button class="icon" title="复制模型 ID">' + icon('copy') + '</button>';
    row.querySelector('.tile')!.textContent = id.slice(0,2).toUpperCase();
    row.querySelector('strong')!.textContent = id;
    const copy = row.querySelector('button')!;
    copy.setAttribute('aria-label', '复制 ' + id);
    copy.onclick = () => void copyValue(id, '模型 ID');
    return row;
  }));
  if (!entries.length) $('models').textContent = '没有匹配的模型，请更换关键词。';
}
input('filter').oninput = renderModels;
renderModels();

const labels: Record<string, string> = {
  standby: '待命', connected: '已连接', authenticating: '验证中', retrying: '暂不可用',
  'needs-login': '需要登录', error: '连接失败'
};
let status: GatewayStatus | undefined;
let busy = '';
let revision = 0;
let failures = 0;
let first = true;

function controls() {
  const state = status?.connection;
  const locked = !!busy || state === 'authenticating';
  button('connect').disabled = !status || locked || state === 'connected';
  button('connect').textContent = busy === 'connect_gateway' || state === 'authenticating'
    ? '验证中…' : state === 'connected' ? '已连接' : status && !status.auth?.has_credentials && !status.auth?.has_session ? '设置账号' : '连接 GENAI';
  button('disconnect').disabled = !status || locked || state === 'standby';
  button('save').disabled = !status || locked;
  input('autostart').disabled = !status || !!busy;
  button('copy').disabled = !status;
  button('refresh').disabled = !!busy;
}

async function refresh() {
  const current = ++revision;
  try {
    const data = await invoke<GatewayStatus>('gateway_status');
    if (revision !== current) return;
    status = data;
    failures = 0;
    const state = data.connection ?? 'standby';
    $('state').textContent = labels[state] ?? '状态未知';
    $('state').dataset.state = state;
    $('address').textContent = 'http://127.0.0.1:' + data.port + '/v1';
    $('credentials').textContent = data.auth?.has_credentials ? '已保存' : '未设置';
    $('session').textContent = data.auth?.has_session ? '已保存' : '未保存';
    if (first) account.open = !data.auth?.has_credentials && !data.auth?.has_session;
    first = false;
    if (busy !== 'set_autostart') input('autostart').checked = !!data.autostart;
    const usage = data.usage ?? {};
    const fmt = (n?: number) => typeof n === 'number' ? n.toLocaleString() : '--';
    $('requests').textContent = fmt(usage.requests);
    $('usage-reports').textContent = fmt(usage.usage_reports);
    $('tokens-in').textContent = usage.usage_reports ? fmt(usage.tokens_in) : '--';
    $('tokens-out').textContent = usage.usage_reports ? fmt(usage.tokens_out) : '--';
    $('model-usage').textContent = Object.entries(usage.model_usage ?? {}).map(([model, row]) =>
      model + ' · ' + fmt(row.requests) + ' 次').join('\n') || '暂时没有模型调用记录。';
    $('updated').textContent = '更新于 ' + new Date().toLocaleTimeString();
    $('health').textContent = state === 'authenticating' ? '请完成 Duo 验证。' :
      state === 'error' || state === 'retrying' ? '请检查网络、Node.js 和 Edge，再重新连接。' :
      state === 'standby' ? '本地服务可用，首次请求会触发登录。' : '';
  } catch {
    if (current !== revision) return;
    status = undefined;
    $('state').textContent = ++failures < 3 ? '启动中' : '未就绪';
    $('state').dataset.state = 'error';
    $('health').textContent = failures < 3 ? '正在等待本地服务…' :
      '无法访问网关。请检查端口占用及网关程序是否完整，稍后会自动重试。';
    $('address').textContent = '等待网关响应';
  } finally {
    if (current === revision) controls();
  }
}

async function perform(command: string, args: Record<string, unknown>, pending: string, success: string) {
  if (busy || !status) return;
  busy = command;
  ++revision;
  controls();
  message(pending);
  try {
    await invoke(command, args);
    if (command === 'save_credentials') {
      input('password').value = '';
      input('username').value = '';
      account.open = false;
    }
    busy = '';
    message(success);
  } catch {
    busy = '';
    if (command === 'set_autostart') input('autostart').checked = !!status.autostart;
    message(({ save_credentials: '保存失败，请检查系统密钥环是否可用。',
      set_autostart: '无法更改自启设置，请检查系统权限。',
      connect_gateway: '连接失败。请检查账号、网络和 Duo 验证状态。' } as Record<string, string>)[command] ?? '操作失败，请刷新状态后重试。');
  } finally {
    busy = '';
    await refresh();
  }
}

button('connect').onclick = () => {
  if (!status?.auth?.has_credentials && !status?.auth?.has_session) {
    navigate('settings');
    account.open = true;
    input('username').focus();
    return;
  }
  void perform('connect_gateway', {}, '正在连接，请留意 Duo 验证。', 'GENAI 已连接。');
};
button('disconnect').onclick = () => void perform('disconnect_gateway', {}, '正在断开…', '已回到待命状态。');
button('refresh').onclick = () => { message(''); void refresh(); };
button('copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('address').textContent!); message('已复制 Base URL。'); }
  catch { message('无法访问剪贴板，请选中地址手动复制。'); }
};
input('autostart').onchange = () => {
  const enabled = input('autostart').checked;
  void perform('set_autostart', { enabled }, '正在更新…', enabled ? '已启用开机自启。' : '已关闭开机自启。');
};
$('credentials-form').onsubmit = event => {
  event.preventDefault();
  const username = input('username').value.trim();
  if (!username) { input('username').focus(); message('请输入 UMPASS 账号。'); return; }
  void perform('save_credentials', { username, password: input('password').value }, '正在保存…', '已保存，请点击连接 GENAI。');
};
account.ontoggle = () => { if (!account.open) input('password').value = ''; };
async function poll() {
  if (!document.hidden && !busy) await refresh();
  window.setTimeout(poll, failures > 0 && failures < 4 ? 750 : 5000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && !busy) void refresh(); });
void poll();
