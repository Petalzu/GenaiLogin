import { invoke } from '@tauri-apps/api/core';
import './style.css';
let usageModule: Promise<typeof import('./usage')> | undefined;
function loadUsage() {
  return usageModule ??= import('./usage').catch(error => {
    usageModule = undefined;
    throw error;
  });
}

type GatewayStatus = {
  connection?: string;
  port?: number;
  autostart?: boolean;
  silentStartup?: boolean;
  autoConnect?: boolean;
  idleMinutes?: number;
  auth?: { has_credentials?: boolean; has_session?: boolean; last_error?: string | null };
  uptimeSeconds?: number;
  usage?: unknown;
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
          <button id="edit-port" class="icon" title="修改端口" aria-label="修改端口">${icon('settings')}</button>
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
    <section id="usage" hidden></section>
    <section id="settings" hidden>
      <h2>本地网关</h2>
      <article>
        <label for="port">监听端口</label>
        <form id="port-form" novalidate>
          <input id="port" type="number" min="1024" max="65535" required inputmode="numeric" placeholder="58379">
          <button type="button" id="default-port">恢复默认</button>
          <button id="apply-port" class="primary" disabled>应用</button>
        </form>
        <small id="port-help" role="status">仅监听本机。切换会中断当前请求，请同步更新客户端地址。</small>
      </article>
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
      <p id="login-error" role="status" hidden></p>
      <h2>启动与后台运行</h2>
      <article><label class="row">开机自动启动<input id="autostart" type="checkbox" disabled></label>
        <small>登录系统后自动运行 GENAI Login。</small></article>
      <article><label class="row">静默启动<input id="silent-startup" type="checkbox" disabled></label>
        <small>手动启动和开机自启时都只显示托盘图标。点击图标或再次打开程序可显示窗口。</small></article>
      <article><label class="row">启动时自动连接 GENAI<input id="auto-connect" type="checkbox" disabled></label>
        <small>下次启动时优先复用会话，失效后尝试用已保存的账号登录，可能需要 Duo 确认。</small></article>
      <article>
        <label for="idle-minutes">空闲后自动待命（分钟）</label>
        <form id="idle-form" novalidate>
          <input id="idle-minutes" type="number" min="1" max="1440" required inputmode="numeric" placeholder="30" aria-describedby="idle-help" disabled>
          <button type="button" id="default-idle" disabled>恢复默认</button>
          <button id="apply-idle" class="primary" disabled>应用</button>
        </form>
        <small id="idle-help">可设 1 至 1440 分钟，默认 30 分钟。对话或生图结束后开始计时。待命时保留本地端口，下次请求自动连接。</small>
      </article>
      <article class="row"><div>关闭窗口后驻留托盘<br><small>关窗后网关继续服务。选择“退出网关”才会停止本程序启动的网关。</small></div><button id="quit-settings">退出网关</button></article>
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
  if (page === 'usage') {
    void loadUsage().catch(() => message('用量页面加载失败，请刷新重试。'));
    if (!busy) void refresh();
  }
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
let savedPort: number | undefined;
let editingPort = false;
const defaultIdleMinutes = 30;
let editingIdle = false;
const diagnostics: Record<string, string> = {
  NODE_START: '无法启动 Node.js，请确认已安装 Node.js 24 并重新打开程序。',
  HELPER_MISSING: '找不到登录脚本，请完整解压程序及 auth 文件夹。',
  HELPER_FAILED: '登录组件启动失败，请检查 Node.js 版本和 auth 文件夹是否完整。',
  EDGE_START: '无法启动 Edge，请检查 Edge 安装和临时目录写入权限。',
  CREDENTIALS_REJECTED: 'UMPASS 拒绝了登录，请在账号与设置中重新保存账号和密码。',
  MFA_TIMEOUT: 'Duo 验证超时，请重新连接并在手机上确认。',
  DUO_UNAVAILABLE: '无法访问 Duo 验证页，请检查网络后再试。',
  NETWORK: '登录页面网络连接失败，请检查网络或代理设置。',
  UPSTREAM_UNAVAILABLE: '学校登录服务暂时不可用，请稍后再试。',
  LOGIN_TIMEOUT: '登录页面或会话验证超时，请稍后再试。',
  LOGIN_FAILED: '浏览器未完成登录，请检查学校登录页是否正常。',
  SESSION_STORAGE: '浏览器验证已完成，但系统密钥环无法保存会话。'
};
function showPort(port: number) {
  savedPort = port;
  if (!editingPort) input('port').value = String(port);
}
void invoke<number>('configured_port').then(port => {
  if (savedPort === undefined && Number.isInteger(port)) showPort(port);
}).catch(() => {});

function controls() {
  const state = status?.connection;
  const locked = !!busy || state === 'authenticating';
  input('port').disabled = button('default-port').disabled = locked;
  button('apply-port').disabled = locked || (!!status && input('port').valueAsNumber === savedPort);
  button('connect').disabled = !status || locked || state === 'connected';
  button('connect').textContent = busy === 'connect_gateway' || state === 'authenticating'
    ? '验证中…' : state === 'connected' ? '已连接' : status && !status.auth?.has_credentials && !status.auth?.has_session ? '设置账号' : '连接 GENAI';
  button('disconnect').disabled = !status || locked || state === 'standby';
  button('save').disabled = !status || locked;
  const settingsLocked = !status || !!busy;
  input('autostart').disabled = settingsLocked;
  input('silent-startup').disabled = settingsLocked;
  input('auto-connect').disabled = settingsLocked;
  input('idle-minutes').disabled = button('default-idle').disabled = settingsLocked;
  button('apply-idle').disabled = settingsLocked || input('idle-minutes').valueAsNumber === (status?.idleMinutes ?? defaultIdleMinutes);
  button('copy').disabled = !status;
  button('refresh').disabled = !!busy;
}

async function refresh() {
  const current = ++revision;
  try {
    const includeUsage = !$('usage').hidden;
    const data = await invoke<GatewayStatus>('gateway_status', { includeUsage });
    if (revision !== current) return;
    status = data;
    if (data.port) showPort(data.port);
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
    if (busy !== 'set_silent_startup') input('silent-startup').checked = !!data.silentStartup;
    if (busy !== 'set_auto_connect') input('auto-connect').checked = !!data.autoConnect;
    const idleMinutes = data.idleMinutes ?? defaultIdleMinutes;
    if (!editingIdle) input('idle-minutes').value = String(idleMinutes);
    if (includeUsage && !$('usage').hidden) {
      void loadUsage().then(({ renderUsage }) => {
        if (current === revision && !$('usage').hidden) renderUsage($('usage'), data.usage ?? {});
      }).catch(() => message('用量页面加载失败，请刷新重试。'));
    }
    const code = data.auth?.last_error ?? '';
    const issue = state === 'error' || state === 'retrying'
      ? (Object.hasOwn(diagnostics, code) ? diagnostics[code] + ' (' + code + ')' : '会话验证失败，请检查网络或稍后重试。') : '';
    $('login-error').hidden = !issue;
    $('login-error').textContent = issue;
    $('health').textContent = state === 'authenticating' ? '正在登录，请留意 Duo 验证。' :
      issue ? issue :
      state === 'connected' ? `空闲 ${idleMinutes} 分钟后自动待命，进行中的请求不会中断。` :
      state === 'standby' ? '本地服务可用，下次对话或生图时自动连接。' : '';
  } catch {
    if (current !== revision) return;
    status = undefined;
    $('state').textContent = ++failures < 3 ? '启动中' : '未就绪';
    $('state').dataset.state = 'error';
    $('health').textContent = failures < 3 ? '正在等待本地服务…' :
      '无法访问网关。请在账号与设置中更换监听端口，或检查网关程序是否完整。';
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
    if (command === 'set_idle_minutes') editingIdle = false;
    if (command === 'save_credentials') {
      input('password').value = '';
      input('username').value = '';
      account.open = false;
    }
    busy = '';
    message(success);
  } catch (error) {
    busy = '';
    if (command === 'set_autostart') input('autostart').checked = !!status.autostart;
    if (command === 'set_silent_startup') input('silent-startup').checked = !!status.silentStartup;
    if (command === 'set_auto_connect') input('auto-connect').checked = !!status.autoConnect;
    message(({ save_credentials: '保存失败，请检查系统密钥环是否可用。',
      set_autostart: '无法更改自启设置，请检查系统权限。',
      set_silent_startup: '无法保存静默启动设置，请检查配置目录权限。',
      set_idle_minutes: error === 'restart_required' ? '设置已保存，当前网关未应用。请重新启动新版网关。' : '无法更改待命时间，请检查网关状态后重试。',
      set_auto_connect: '无法保存自动连接设置，请检查配置目录权限。',
      connect_gateway: '连接失败，请查看页面中的具体原因。' } as Record<string, string>)[command] ?? '操作失败，请刷新状态后重试。');
  } finally {
    busy = '';
    await refresh();
  }
}

button('edit-port').onclick = () => {
  navigate('settings');
  input('port').focus();
  input('port').select();
};
input('port').oninput = () => {
  editingPort = true;
  $('port-help').textContent = '切换会中断当前请求，请同步更新客户端地址。';
  controls();
};
button('default-port').onclick = () => {
  input('port').value = '58379';
  input('port').dispatchEvent(new Event('input'));
};
$('port-form').onsubmit = async event => {
  event.preventDefault();
  if (busy || button('apply-port').disabled) return;
  const port = input('port').valueAsNumber;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    $('port-help').textContent = '请输入 1024 到 65535 之间的整数。';
    return;
  }
  busy = 'set_port';
  ++revision;
  controls();
  $('port-help').textContent = '正在检查新端口…';
  try {
    await invoke('set_port', { port });
    editingPort = false;
    showPort(port);
    $('port-help').textContent = '已保存 · http://127.0.0.1:' + port + '/v1';
  } catch (error) {
    $('port-help').textContent = typeof error === 'string' ? error : '端口切换失败，原设置已保留。';
  } finally {
    busy = '';
    await refresh();
  }
};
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
input('auto-connect').onchange = () => {
  const enabled = input('auto-connect').checked;
  void perform('set_auto_connect', { enabled }, '正在保存…', enabled ? '下次启动时将自动连接。' : '下次启动时按需连接。');
};
input('autostart').onchange = () => {
  const enabled = input('autostart').checked;
  void perform('set_autostart', { enabled }, '正在更新…', enabled ? '已启用开机自启。' : '已关闭开机自启。');
};
input('silent-startup').onchange = () => {
  const enabled = input('silent-startup').checked;
  void perform('set_silent_startup', { enabled }, '正在保存…', enabled ? '下次启动时只显示托盘图标。' : '下次启动时将显示主窗口。');
};
input('idle-minutes').oninput = () => {
  editingIdle = input('idle-minutes').valueAsNumber !== (status?.idleMinutes ?? defaultIdleMinutes);
  controls();
};
button('default-idle').onclick = () => {
  input('idle-minutes').value = String(defaultIdleMinutes);
  input('idle-minutes').dispatchEvent(new Event('input'));
};
$('idle-form').onsubmit = event => {
  event.preventDefault();
  if (button('apply-idle').disabled) return;
  const minutes = input('idle-minutes').valueAsNumber;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
    input('idle-minutes').focus();
    message('请输入 1 至 1440 之间的整数。');
    return;
  }
  void perform('set_idle_minutes', { minutes }, '正在保存…', `已应用，空闲 ${minutes} 分钟后自动待命。`);
};
$('credentials-form').onsubmit = event => {
  event.preventDefault();
  const username = input('username').value.trim();
  if (!username) { input('username').focus(); message('请输入 UMPASS 账号。'); return; }
  void perform('save_credentials', { username, password: input('password').value }, '正在保存…', '已保存，请点击连接 GENAI。');
};
account.ontoggle = () => { if (!account.open) input('password').value = ''; };
let pollTimer: number | undefined;
let pollGeneration = 0;
async function poll() {
  const generation = ++pollGeneration;
  window.clearTimeout(pollTimer);
  if (document.hidden) return;
  if (!busy) await refresh();
  if (generation === pollGeneration && !document.hidden) {
    pollTimer = window.setTimeout(poll, failures > 0 && failures < 4 ? 250 * failures : 5000);
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) input('password').value = '';
  void poll();
});
void poll();
