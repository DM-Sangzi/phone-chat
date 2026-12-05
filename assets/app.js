/* 手机端轻量对话页 —— 无依赖实现
 * 两种连接方式：
 *   直连：浏览器直接请求 api.deepseek.com（key 只存在本机）
 *   服务器：请求 /api/chat（口令鉴权，适合不希望 key 落在手机上时）
 * 对话与设置全部存在本机 localStorage。
 */

const STORE_KEY = 'dsh-phone-chat/v1';
const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const MODELS = {
  'deepseek-flash': { label: 'V4.1 Flash', vision: true },
  'deepseek-v4-pro': { label: 'V4 Pro', vision: false },
};
const LEGACY_MODELS = { 'deepseek-chat': 'deepseek-flash', 'deepseek-reasoner': 'deepseek-v4-pro' };
const BUILD = '2026-12-05 口令自检';
const SUGGESTIONS_FALLBACK = '新对话';
const MAX_IMAGES = 4;
const MAX_FILES = 4;
const MAX_FILE_CHARS = 120000;
const SYNC_PATH = 'sync/conversations.json';

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: '搜索互联网，适合新闻、时事、你不确定的事实。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '搜索关键词，简短准确' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: '查询某个城市当前的实时天气和今日气温范围。',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string', description: '城市名，中文或英文均可' } },
        required: ['city'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_url',
      description: '读取一个网页的正文内容。当用户给出链接、或需要查看某个具体页面时使用。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: '完整的 http/https 链接' } },
        required: ['url'],
      },
    },
  },
];

/* ---------------- state ---------------- */

const state = {
  convos: [],
  activeId: null,
  model: 'deepseek-flash',
  apiKey: '',
  passcode: '',
  authMode: 'key',
  webSearch: false,
  sync: { repo: '', token: '', lastSync: 0 },
  remote: { url: '', token: '' },
  attachments: [],
  streaming: false,
  controller: null,
  live: null,
};

function modelLabel(id) {
  return MODELS[id]?.label ?? id;
}

function uid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const data = JSON.parse(raw);
    if (Array.isArray(data.convos)) state.convos = data.convos;
    if (typeof data.model === 'string') {
      const migrated = LEGACY_MODELS[data.model] ?? data.model;
      if (MODELS[migrated]) state.model = migrated;
    }
    if (typeof data.webSearch === 'boolean') state.webSearch = data.webSearch;
    if (data.sync && typeof data.sync === 'object') {
      state.sync = {
        repo: typeof data.sync.repo === 'string' ? data.sync.repo : '',
        token: typeof data.sync.token === 'string' ? data.sync.token : '',
        lastSync: typeof data.sync.lastSync === 'number' ? data.sync.lastSync : 0,
      };
    }
    if (data.remote && typeof data.remote === 'object') {
      state.remote = {
        url: typeof data.remote.url === 'string' ? data.remote.url : '',
        token: typeof data.remote.token === 'string' ? data.remote.token : '',
      };
    }
    if (typeof data.apiKey === 'string') state.apiKey = data.apiKey;
    if (typeof data.passcode === 'string') state.passcode = data.passcode;
    if (data.authMode === 'key' || data.authMode === 'pass') state.authMode = data.authMode;
    if (typeof data.activeId === 'string') state.activeId = data.activeId;
  } catch {
    /* 损坏的数据直接忽略，不阻塞启动 */
  }
}

// 图片和文件内容很占地方：只保留最近 6 条消息里的原始数据，更早的变成占位标签
function serializeConvos() {
  return state.convos.slice(0, 60).map((convo) => ({
    ...convo,
    messages: convo.messages.map((message, index) => {
      const keep = index >= convo.messages.length - 6;
      const out = { role: message.role, content: message.content ?? '' };
      if (message.reasoning) out.reasoning = message.reasoning;
      if (message.usage) out.usage = message.usage;
      if (message.error) out.error = message.error;
      if (message.images?.length) {
        out.images = message.images.map((img) =>
          keep && img.dataUrl && img.dataUrl.length < 400000
            ? { name: img.name, dataUrl: img.dataUrl, w: img.w, h: img.h }
            : { name: img.name, dropped: true },
        );
      }
      if (message.files?.length) {
        out.files = message.files.map((file) =>
          keep && file.text && file.text.length <= 20000
            ? { name: file.name, text: file.text }
            : { name: file.name, dropped: true },
        );
      }
      return out;
    }),
  }));
}

function save() {
  try {
    localStorage.setItem(
      STORE_KEY,
      JSON.stringify({
        convos: serializeConvos(),
        activeId: state.activeId,
        model: state.model,
        apiKey: state.apiKey,
        passcode: state.passcode,
        authMode: state.authMode,
        webSearch: state.webSearch,
        sync: state.sync,
        remote: state.remote,
      }),
    );
  } catch {
    /* 超出配额时静默失败，聊天下一步仍可用 */
  }
}

/* ---------------- dom ---------------- */

const $ = (id) => document.getElementById(id);
const el = {
  thread: $('thread'),
  scroller: $('scroller'),
  empty: $('empty'),
  input: $('input'),
  composer: $('composer'),
  send: $('btn-send'),
  attachBtn: $('btn-attach'),
  attachMenu: $('attach-menu'),
  attachStrip: $('attach-strip'),
  pickImage: $('pick-image'),
  pickFile: $('pick-file'),
  webSearch: $('web-search'),
  menu: $('btn-menu'),
  newChat: $('btn-new'),
  drawer: $('drawer'),
  drawerMask: $('drawer-mask'),
  drawerClose: $('btn-drawer-close'),
  convList: $('conv-list'),
  modelSeg: $('model-seg'),
  clearAll: $('btn-clear-all'),
  settings: $('btn-settings'),
  syncBtn: $('btn-sync'),
  remoteBtn: $('btn-remote'),
  browserBtn: $('btn-browser'),
  browser: $('browser'),
  browserUrl: $('browser-url'),
  browserGo: $('browser-go'),
  browserReload: $('browser-reload'),
  browserClose: $('browser-close'),
  browserFrame: $('browser-frame'),
  browserHint: $('browser-hint'),
  remoteGate: $('remote-gate'),
  remoteForm: $('remote-form'),
  remoteUrl: $('remote-url'),
  remoteToken: $('remote-token'),
  remoteError: $('remote-error'),
  remoteStatus: $('remote-status'),
  remoteClose: $('remote-close'),
  syncGate: $('sync-gate'),
  syncForm: $('sync-form'),
  syncRepo: $('sync-repo'),
  syncToken: $('sync-token'),
  syncError: $('sync-error'),
  syncStatus: $('sync-status'),
  syncClose: $('sync-close'),
  usageTotal: $('usage-total'),
  buildTag: $('build-tag'),
  title: $('conv-title'),
  modelLabel: $('model-label'),
  gate: $('gate'),
  gateForm: $('gate-form'),
  gateDesc: $('gate-desc'),
  gateInput: $('gate-input'),
  gateMode: $('gate-mode'),
  gateError: $('gate-error'),
  gateSubmit: $('gate-submit'),
  toast: $('toast'),
};

/* ---------------- markdown ---------------- */

function esc(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function inline(text) {
  const codes = [];
  let s = esc(text);
  s = s.replace(/`([^`]+)`/g, (_, code) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (whole, label, href) => {
    if (!/^(https?:\/\/|mailto:)/i.test(href)) return whole;
    return `<a href="${href.replace(/"/g, '%22')}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/\u0000(\d+)\u0000/g, (_, index) => `<code class="inline">${codes[Number(index)]}</code>`);
  return s;
}

function codeBlock(code, lang) {
  const label = lang ? esc(lang) : '代码';
  return (
    '<div class="code-block">' +
    `<div class="code-head"><span>${label}</span>` +
    '<button class="chip-btn copy-code" type="button">复制</button></div>' +
    `<pre><code>${esc(code)}</code></pre></div>`
  );
}

function isTableRow(line) {
  return line.includes('|') && line.trim().length > 1;
}

function isTableSep(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
}

function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function parseList(lines, start) {
  const first = lines[start].match(/^(\s*)([-*+]|\d+[.)])\s+/);
  const baseIndent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items = [];
  let i = start;
  let guard = 0;

  while (i < lines.length && guard++ < 4000) {
    const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (!m) {
      if (!lines[i].trim()) break;
      if (items.length && /^\s{2,}/.test(lines[i])) {
        items[items.length - 1].text += ' ' + lines[i].trim();
        i++;
        continue;
      }
      break;
    }
    const indent = m[1].length;
    if (indent < baseIndent) break;
    if (indent >= baseIndent + 2) {
      const sub = parseList(lines, i);
      if (sub.next <= i) break;
      if (items.length) items[items.length - 1].children.push(sub.html);
      i = sub.next;
      continue;
    }
    items.push({ text: m[3], children: [] });
    i++;
  }

  const tag = ordered ? 'ol' : 'ul';
  const html =
    `<${tag}>` +
    items.map((item) => `<li>${inline(item.text)}${item.children.join('')}</li>`).join('') +
    `</${tag}>`;
  return { html, next: i };
}

function renderMD(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;

  const startsBlock = (line) =>
    /^\s*(#{1,6}\s|```|~~~|>\s?|[-*+]\s|\d+[.)]\s|---+\s*$)/.test(line) || isTableSep(line);

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = line.match(/^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/);
    if (fence) {
      const marker = fence[1][0];
      const lang = fence[2] || '';
      const buf = [];
      i++;
      const close = new RegExp('^\\s*' + marker + '{3,}\\s*$');
      while (i < lines.length && !close.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      i++;
      out.push(codeBlock(buf.join('\n'), lang));
      continue;
    }

    const heading = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min(heading[1].length, 4);
      out.push(`<h${level}>${inline(heading[2].trim())}</h${level}>`);
      i++;
      continue;
    }

    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      out.push(`<blockquote>${renderMD(buf.join('\n'))}</blockquote>`);
      continue;
    }

    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map((cell) => {
        const left = cell.startsWith(':');
        const right = cell.endsWith(':');
        if (left && right) return 'center';
        if (right) return 'right';
        return 'left';
      });
      i += 2;
      const rows = [];
      while (i < lines.length && isTableRow(lines[i]) && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      const style = (index) => (aligns[index] ? ` style="text-align:${aligns[index]}"` : '');
      out.push(
        '<table><thead><tr>' +
          head.map((cell, index) => `<th${style(index)}>${inline(cell)}</th>`).join('') +
          '</tr></thead><tbody>' +
          rows
            .map(
              (row) =>
                '<tr>' +
                row.map((cell, index) => `<td${style(index)}>${inline(cell)}</td>`).join('') +
                '</tr>',
            )
            .join('') +
          '</tbody></table>',
      );
      continue;
    }

    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const list = parseList(lines, i);
      i = Math.max(list.next, i + 1);
      out.push(list.html);
      continue;
    }

    const buf = [];
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) {
      buf.push(lines[i]);
      i++;
    }
    if (buf.length) out.push(`<p>${buf.map(inline).join('<br>')}</p>`);
    else i++;
  }

  return out.join('');
}

/* ---------------- conversation model ---------------- */

function activeConvo() {
  return state.convos.find((convo) => convo.id === state.activeId) ?? null;
}

function newConvo() {
  const convo = { id: uid(), title: SUGGESTIONS_FALLBACK, createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
  state.convos.unshift(convo);
  state.activeId = convo.id;
  save();
  return convo;
}

function titleFrom(text) {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 26 ? clean.slice(0, 26) + '…' : clean || SUGGESTIONS_FALLBACK;
}

function relTime(ts) {
  const diff = Date.now() - ts;
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
  if (diff < 86400e3) return `${Math.floor(diff / 3600e3)} 小时前`;
  if (diff < 172800e3) return '昨天';
  const date = new Date(ts);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

/* ---------------- rendering ---------------- */

function renderThread() {
  const convo = activeConvo();
  const messages = convo?.messages ?? [];
  el.empty.hidden = messages.length > 0;
  el.thread.innerHTML = '';
  for (const message of messages) el.thread.appendChild(messageNode(message));
  el.title.textContent = convo?.title && convo.title !== SUGGESTIONS_FALLBACK ? convo.title : '新对话';
  el.modelLabel.textContent = modelLabel(state.model);
  scrollToBottom(true);
}

function filePill(label, warn) {
  const pill = document.createElement('span');
  pill.className = 'file-pill';
  pill.innerHTML =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>';
  const text = document.createElement('span');
  text.textContent = label;
  if (warn) text.style.color = 'var(--muted)';
  pill.appendChild(text);
  return pill;
}

function messageNode(message) {
  const wrap = document.createElement('div');
  if (message.role === 'user') {
    wrap.className = 'msg msg-user';
    if (message.content) {
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      bubble.textContent = message.content;
      wrap.appendChild(bubble);
    }
    if (message.images?.length) {
      const box = document.createElement('div');
      box.className = 'msg-images';
      for (const img of message.images) {
        if (img.dataUrl) {
          const el = document.createElement('img');
          el.src = img.dataUrl;
          el.alt = img.name || '图片';
          box.appendChild(el);
        } else {
          box.appendChild(filePill(`${img.name || '图片'}（重新打开后不再保留）`, true));
        }
      }
      wrap.appendChild(box);
    }
    if (message.files?.length) {
      const box = document.createElement('div');
      box.className = 'msg-files';
      for (const file of message.files) {
        box.appendChild(filePill(file.dropped ? `${file.name}（内容未保留）` : file.name));
      }
      wrap.appendChild(box);
    }
    return wrap;
  }

  wrap.className = 'msg msg-assistant';
  if (message.searchQuery) {
    const note = document.createElement('div');
    note.className = 'search-note static';
    note.textContent = `已联网搜索：${message.searchQuery}`;
    wrap.appendChild(note);
  }
  if (message.reasoning) wrap.appendChild(reasonNode(message.reasoning));

  const body = document.createElement('div');
  body.className = 'body';
  body.innerHTML = renderMD(message.content);
  wrap.appendChild(body);

  if (message.error) {
    const error = document.createElement('div');
    error.className = 'msg-error';
    error.textContent = message.error;
    wrap.appendChild(error);

    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'chip-btn retry-btn';
    retry.textContent = '重试';
    retry.addEventListener('click', () => retryReply());
    wrap.appendChild(retry);

    const diag = document.createElement('button');
    diag.type = 'button';
    diag.className = 'chip-btn retry-btn';
    diag.textContent = '诊断';
    diag.addEventListener('click', () => runDiagnostics());
    wrap.appendChild(diag);
  }

  if (message.content) {
    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    meta.innerHTML =
      '<div class="msg-actions"><button class="chip-btn copy-msg" type="button">' +
      '复制</button></div>';
    if (message.usage?.total_tokens) {
      const usage = document.createElement('span');
      usage.className = 'usage';
      usage.textContent = `${message.usage.total_tokens} tokens（入 ${message.usage.prompt_tokens ?? '?'} / 出 ${message.usage.completion_tokens ?? '?'}）`;
      meta.appendChild(usage);
    }
    wrap.appendChild(meta);
  }

  return wrap;
}

function reasonNode(text) {
  const details = document.createElement('details');
  details.className = 'reason';
  details.open = false;
  const summary = document.createElement('summary');
  summary.textContent = '思考过程';
  const body = document.createElement('div');
  body.textContent = text;
  details.append(summary, body);
  return details;
}

function scrollToBottom(force) {
  const scroller = el.scroller;
  const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  if (force || nearBottom) scroller.scrollTop = scroller.scrollHeight;
}

function updateSendButton() {
  const hasText = el.input.value.trim().length > 0 || state.attachments.length > 0;
  el.send.classList.toggle('streaming', state.streaming);
  el.send.classList.toggle('ready', !state.streaming && hasText);
  el.send.setAttribute('aria-label', state.streaming ? '停止生成' : '发送');
}

function renderDrawer() {
  el.convList.innerHTML = '';
  const list = state.convos.slice().sort((a, b) => b.updatedAt - a.updatedAt);
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'drawer-empty';
    empty.textContent = '还没有对话，发一条消息就会出现在这里。';
    el.convList.appendChild(empty);
  }
  for (const convo of list) {
    const item = document.createElement('div');
    item.className = 'conv-item' + (convo.id === state.activeId ? ' active' : '');

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'conv-main';
    main.style.cssText = 'border:0;background:none;padding:0;text-align:left';
    main.innerHTML =
      `<div class="conv-title">${esc(convo.title || SUGGESTIONS_FALLBACK)}</div>` +
      `<div class="conv-time">${relTime(convo.updatedAt)}</div>`;
    main.addEventListener('click', () => {
      state.activeId = convo.id;
      save();
      closeDrawer();
      renderThread();
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'conv-del';
    del.setAttribute('aria-label', '删除对话');
    del.innerHTML =
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V5h4v2M8 7l1 12h6l1-12"/></svg>';
    del.addEventListener('click', () => {
      state.convos = state.convos.filter((c) => c.id !== convo.id);
      if (state.activeId === convo.id) state.activeId = state.convos[0]?.id ?? null;
      save();
      renderDrawer();
      renderThread();
    });

    item.append(main, del);
    el.convList.appendChild(item);
  }

  for (const button of el.modelSeg.querySelectorAll('button')) {
    button.classList.toggle('on', button.dataset.model === state.model);
  }

  const total = state.convos.reduce(
    (sum, convo) => sum + convo.messages.reduce((inner, message) => inner + (message.usage?.total_tokens ?? 0), 0),
    0,
  );
  el.usageTotal.textContent = total ? `本机累计 ${total.toLocaleString('zh-CN')} tokens` : '本机还没有 token 用量';
  updateSyncButton();
  updateRemoteButton();
}

/* ---------------- gate ---------------- */

const GATE_COPY = {
  key: {
    title: '连接设置',
    desc: '直连模式：填入你的 DeepSeek API Key。它只保存在这台手机上，请求直接从手机发往 DeepSeek，不经过任何中转服务器。',
    placeholder: 'sk-...',
    submit: '保存并开始',
    switch: '改用服务器口令 →',
  },
  pass: {
    title: '服务器口令',
    desc: '口令模式只能用在带后端的地址上（EdgeOne 那台）。GitHub Pages 是纯静态站点，没有服务器，请改用 API Key 直连。',
    placeholder: '访问口令',
    submit: '保存并开始',
    switch: '← 改用 API Key 直连',
  },
};

function paintGate() {
  const copy = GATE_COPY[state.authMode];
  el.gate.querySelector('h2').textContent = copy.title;
  el.gateDesc.textContent = copy.desc;
  el.gateInput.placeholder = copy.placeholder;
  el.gateSubmit.textContent = copy.submit;
  el.gateMode.textContent = copy.switch;
}

function openGate(message, mode) {
  if (mode) state.authMode = mode;
  paintGate();
  el.gate.hidden = false;
  el.gateError.hidden = !message;
  if (message) el.gateError.textContent = message;
  el.gateSubmit.disabled = false;
  setTimeout(() => el.gateInput.focus(), 60);
}

function closeGate() {
  el.gate.hidden = true;
  el.gateInput.value = '';
}

el.gateMode.addEventListener('click', () => {
  state.authMode = state.authMode === 'key' ? 'pass' : 'key';
  el.gateError.hidden = true;
  paintGate();
  el.gateInput.focus();
});

/* ---------------- toast ---------------- */

let toastTimer = null;
function toast(text) {
  el.toast.textContent = text;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, 2200);
}

/* ---------------- streaming ---------------- */

async function readSSE(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let index;
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        let event;
        try {
          event = JSON.parse(payload);
        } catch {
          continue;
        }
        onEvent(event);
      }
    }
  }
}

/** DeepSeek 官方 SSE：delta 里带 content / reasoning_content，最后一帧带 usage */
async function readDeepSeek(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let index;
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let json;
        try {
          json = JSON.parse(payload);
        } catch {
          continue;
        }
        if (json.error) {
          onEvent({ error: json.error.message || '上游返回错误' });
          continue;
        }
        const delta = json?.choices?.[0]?.delta ?? {};
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          onEvent({ r: delta.reasoning_content });
        }
        if (typeof delta.content === 'string' && delta.content) {
          onEvent({ d: delta.content });
        }
        if (json?.usage) onEvent({ usage: json.usage });
      }
    }
  }
}

// 网络抖动时退避重试：1s → 2.5s，共 3 次；被主动中断的立刻放弃
async function fetchRetry(url, init, { attempts = 3, onRetry } = {}) {
  let lastError;
  for (let index = 0; index < attempts; index++) {
    try {
      return await fetch(url, init);
    } catch (error) {
      lastError = error;
      if (error?.name === 'AbortError') throw error;
      if (index < attempts - 1) {
        const wait = Math.round(1000 * Math.pow(2.5, index));
        onRetry?.(index + 1, attempts, wait);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }
  throw lastError;
}

function describeError(status, detail) {
  const message = detail?.error?.message;
  if (status === 401) return 'API Key 无效';
  if (status === 402) return '账户余额不足，去 platform.deepseek.com 充值';
  if (status === 429) return '请求太频繁，缓一下再试';
  if (status >= 500) return '模型服务暂时不可用，稍后重试';
  return message || `请求失败（${status}）`;
}

// fetch 抛错时浏览器给的文案各不相同，统一翻译成能指导动作的话
function describeNetworkError(error) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return '手机当前处于离线状态。恢复网络后点「重试」即可。';
  }
  const text = String(error?.message ?? '');
  if (/failed to fetch|load failed|networkerror|network error|err_/i.test(text)) {
    return '连不上 DeepSeek 服务器。可能是网络被拦、正在切换网络，或开了代理。换个 Wi-Fi/5G 再试，或点「重试」。';
  }
  return text || '网络异常，请重试';
}

/* ---------------- 附件与搜索 ---------------- */

/** 把本地消息整理成接口能吃的格式：文件拼进文本，图片变成 image_url 分片 */
function buildApiMessages(messages) {
  const out = [];
  for (const message of messages.slice(-20)) {
    let text = (message.content ?? '').trim();
    for (const file of message.files ?? []) {
      if (!file.text) continue;
      text += `\n\n【用户上传的文件：${file.name}】\n\`\`\`\n${file.text}\n\`\`\``;
    }
    const images = (message.images ?? []).filter((img) => img.dataUrl);
    if (!text && !images.length) continue;

    if (images.length) {
      const parts = [];
      if (text) parts.push({ type: 'text', text });
      for (const img of images) parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
      out.push({ role: message.role, content: parts });
    } else {
      out.push({ role: message.role, content: text });
    }
  }
  return out;
}

async function callOnce(messages, extra, signal, model) {
  const response = await fetchRetry(DEEPSEEK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${state.apiKey}` },
    body: JSON.stringify({ model, messages, stream: false, ...extra }),
    signal,
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(describeError(response.status, detail));
  }
  return response.json();
}

function stripHtml(text) {
  return String(text ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .trim();
}

/** 三个源都允许浏览器跨域、都不需要 key：
 *  必应（经 r.jina.ai 中转，能拿到真实结果）/ 中文维基 / DuckDuckGo 即时答案
 */
async function runWebSearch(query) {
  const keyword = String(query ?? '').trim().slice(0, 200);
  if (!keyword) return '（搜索关键词为空）';

  // 优先走用户自己的电脑：能拿谷歌/必应的真实结果，也不受大陆线路干扰
  if (remoteReady()) {
    try {
      const wantsNews = /新闻|最新|今天|昨天|最近|突发|消息|发生了什么/.test(keyword);
      const blocks = [];

      const web = await remoteSearch(keyword, 'web');
      if (web.length) {
        blocks.push(
          '【网页搜索 · 来自用户的电脑】\n' +
            web
              .map((item, index) => `${index + 1}. ${item.title}\n   ${item.snippet}\n   ${item.url}`)
              .join('\n'),
        );
      }

      if (wantsNews) {
        const news = await remoteSearch(keyword, 'news');
        if (news.length) {
          blocks.push(
            '【最新新闻 · 来自用户的电脑】\n' +
              news.map((item, index) => `${index + 1}. ${item.title}\n   ${item.url}`).join('\n'),
          );
        }
      }

      if (blocks.length) return `搜索关键词：${keyword}\n\n${blocks.join('\n\n')}`.slice(0, 8000);
    } catch {
      /* 隧道断了就退回下面的本地源 */
    }
  }

  const encoded = encodeURIComponent(keyword);

  const sogouTask = fetch(`https://r.jina.ai/https://www.sogou.com/web?query=${encoded}`, {
    headers: { 'x-respond-with': 'text' },
  })
    .then((res) => (res.ok ? res.text() : ''))
    .catch(() => '');

  const bingTask = fetch(`https://r.jina.ai/https://www.bing.com/search?q=${encoded}`, {
    headers: { 'x-respond-with': 'text' },
  })
    .then((res) => (res.ok ? res.text() : ''))
    .catch(() => '');

  const wikiTask = fetch(
    `https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encoded}&srlimit=3&format=json&origin=*`,
  )
    .then((res) => res.json())
    .catch(() => null);

  const ddgTask = fetch(`https://api.duckduckgo.com/?q=${encoded}&format=json&no_html=1&skip_disambig=1`)
    .then((res) => res.json())
    .catch(() => null);

  const [sogou, bing, wiki, ddg] = await Promise.allSettled([sogouTask, bingTask, wikiTask, ddgTask]);
  const blocks = [];
  const clean = (text, limit) => text.replace(/\n{3,}/g, '\n\n').trim().slice(0, limit);

  // 搜狗在中文上最靠得住；页面被 Jina 转成纯文本后开头有些导航噪音，给模型一段完整的
  if (sogou.status === 'fulfilled' && sogou.value && sogou.value.length > 300) {
    blocks.push('【搜狗搜索结果】\n' + clean(sogou.value, 4000));
  }

  if (bing.status === 'fulfilled' && bing.value && bing.value.length > 300) {
    blocks.push('【必应搜索结果】\n' + clean(bing.value, 2500));
  }

  if (wiki.status === 'fulfilled' && wiki.value?.query?.search?.length) {
    blocks.push(
      '【维基百科】\n' +
        wiki.value.query.search
          .map((hit) => `- ${hit.title}：${stripHtml(hit.snippet)}`)
          .join('\n'),
    );
  }

  if (ddg.status === 'fulfilled' && ddg.value) {
    const lines = [];
    if (ddg.value.AbstractText) lines.push(`- ${ddg.value.AbstractText}`);
    for (const topic of (ddg.value.RelatedTopics ?? []).slice(0, 3)) {
      if (topic?.Text) lines.push(`- ${topic.Text}`);
    }
    if (lines.length) blocks.push('【DuckDuckGo 摘要】\n' + lines.join('\n'));
  }

  if (!blocks.length) return `没有找到「${keyword}」的相关资料，请直接基于已有知识回答，并说明无法联网核实。`;
  return `搜索关键词：${keyword}\n\n${blocks.join('\n\n')}`.slice(0, 7000);
}

/** 实时天气：wttr.in 的 JSON 接口，免 key、允许跨域 */
async function getWeather(city) {
  const name = String(city ?? '').trim().slice(0, 40);
  if (!name) return '（没有提供城市名）';
  const res = await fetch(`https://wttr.in/${encodeURIComponent(name)}?format=j1&lang=zh`);
  if (!res.ok) return `查天气失败（${res.status}）`;
  const data = await res.json();

  const current = data.current_condition?.[0] ?? {};
  const area = data.nearest_area?.[0]?.areaName?.[0]?.value ?? name;
  const country = data.nearest_area?.[0]?.country?.[0]?.value ?? '';
  const desc = current.lang_zh?.[0]?.value ?? current.weatherDesc?.[0]?.value ?? '';
  const today = data.weather?.[0] ?? {};

  return [
    `城市：${area}${country ? '（' + country + '）' : ''}`,
    `现在：${current.temp_C}°C，体感 ${current.FeelsLikeC}°C，${desc}`,
    `湿度 ${current.humidity}%，风速 ${current.windspeedKmph} km/h，气压 ${current.pressure} hPa`,
    `今日气温：${today.mintempC}~${today.maxtempC}°C`,
  ].join('\n');
}

/** 读网页：r.jina.ai 把页面转成纯文本，免 key、允许跨域 */
async function readUrl(url) {
  const target = String(url ?? '').trim();
  if (!/^https?:\/\//i.test(target)) return '（不是合法的 http/https 链接）';
  const res = await fetch(`https://r.jina.ai/${target}`, { headers: { 'x-respond-with': 'text' } });
  if (!res.ok) return `读取失败（${res.status}）`;
  const text = await res.text();
  return `网页：${target}\n${text.replace(/\n{3,}/g, '\n\n').slice(0, 5000)}`;
}

function paintLive() {
  const live = state.live;
  live.reasonEl.hidden = !live.reasoning;
  if (live.reasoning) {
    live.reasonText.textContent = live.reasoning;
    // 边想边显示：思考型模型首字要等几秒，展开让人看到"它在动"
    if (state.streaming) live.reasonEl.open = !live.content;
  }
  live.bodyEl.innerHTML =
    renderMD(live.content) +
    (state.streaming ? '<span class="caret"></span>' : '');
}

async function streamReply(convo, assistant) {
  state.streaming = true;
  updateSendButton();

  const controller = new AbortController();
  state.controller = controller;

  const liveNode = document.createElement('div');
  liveNode.className = 'msg msg-assistant';
  const reasonEl = document.createElement('details');
  reasonEl.className = 'reason';
  reasonEl.hidden = true;
  const reasonSummary = document.createElement('summary');
  reasonSummary.textContent = '思考过程';
  const reasonText = document.createElement('div');
  reasonEl.append(reasonSummary, reasonText);
  const bodyEl = document.createElement('div');
  bodyEl.className = 'body';
  bodyEl.innerHTML = '<span class="thinking"><i></i><i></i><i></i></span>';
  liveNode.append(reasonEl, bodyEl);
  el.thread.appendChild(liveNode);
  scrollToBottom(true);

  state.live = { el: liveNode, bodyEl, reasonEl, reasonText, content: '', reasoning: '' };

  const noteEl = document.createElement('div');
  noteEl.className = 'search-note';
  noteEl.hidden = true;
  liveNode.insertBefore(noteEl, bodyEl);

  const apiMessages = buildApiMessages(convo.messages.slice(0, -1));
  const hasImages = apiMessages.some((m) => Array.isArray(m.content));
  const model = hasImages && !MODELS[state.model]?.vision ? 'deepseek-flash' : state.model;
  if (hasImages && !MODELS[state.model]?.vision) toast('图片要用视觉模型，本次自动切到「快速」');

  let failure = null;
  let dropPlaceholder = false;

  let raf = 0;
  const schedule = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      paintLive();
      scrollToBottom(false);
    });
  };

  const handleEvent = (event) => {
    if (typeof event.r === 'string') {
      state.live.reasoning += event.r;
      schedule();
    } else if (typeof event.d === 'string') {
      state.live.content += event.d;
      assistant.content = state.live.content;
      schedule();
    } else if (event.usage) {
      assistant.usage = event.usage;
      state.live.usage = event.usage;
    } else if (event.error) {
      failure = typeof event.error === 'string' ? event.error : '上游返回错误';
    }
  };

  try {
    let finalMessages = apiMessages;

    // 联网：先让模型决定要不要搜，再带着搜索结果回答
    if (state.webSearch && state.apiKey) {
      noteEl.hidden = false;
      noteEl.textContent = '正在判断要不要联网…';

      let planMessage = null;
      try {
        const plan = await callOnce(apiMessages, { tools: TOOLS, tool_choice: 'auto' }, controller.signal, model);
        planMessage = plan?.choices?.[0]?.message ?? null;
      } catch {
        planMessage = null; // 规划失败就退化成直接搜
      }

      const results = [];
      const notes = [];

      for (const call of planMessage?.tool_calls ?? []) {
        const name = call.function?.name;
        let args = {};
        try {
          args = JSON.parse(call.function?.arguments ?? '{}');
        } catch {
          args = {};
        }

        try {
          if (name === 'web_search') {
            const q = String(args.query ?? '').trim().slice(0, 100);
            if (!q) continue;
            noteEl.textContent = `正在搜索：${q}`;
            results.push(await runWebSearch(q));
            notes.push(`搜索「${q}」`);
          } else if (name === 'get_weather') {
            const city = String(args.city ?? '').trim().slice(0, 40);
            if (!city) continue;
            noteEl.textContent = `正在查天气：${city}`;
            results.push(await getWeather(city));
            notes.push(`天气「${city}」`);
          } else if (name === 'read_url') {
            const url = String(args.url ?? '').trim();
            if (!/^https?:\/\//i.test(url)) continue;
            noteEl.textContent = '正在读取网页…';
            results.push(await readUrl(url));
            notes.push('读取网页');
          }
        } catch (error) {
          results.push(`工具 ${name} 执行失败：${error?.message ?? '未知错误'}`);
        }
      }

      // 模型既没调工具也没直接回答：拿用户最后一句兜底搜一次
      if (!results.length && !planMessage?.content) {
        const last = apiMessages[apiMessages.length - 1];
        const fallback = typeof last?.content === 'string' ? last.content.slice(0, 100) : '';
        if (fallback) {
          noteEl.textContent = `正在搜索：${fallback}`;
          try {
            results.push(await runWebSearch(fallback));
            notes.push(`搜索「${fallback}」`);
          } catch {
            /* 搜不到就算了，让模型自己回答 */
          }
        }
      }

      if (results.length) {
        noteEl.hidden = true;
        assistant.searchQuery = notes.join(' · ') || '联网';
        // 这套接口不接受 tool 消息回传（试过四种格式都 400），
        // 所以把工具结果作为 system 资料注入，稳定且不损失效果。
        finalMessages = [
          {
            role: 'system',
            content:
              '下面是刚刚联网获取的资料，回答时优先采用；资料不足时请说明「没有查到可靠信息」，不要编造。\n\n' +
              results.join('\n\n'),
          },
          ...apiMessages,
        ];
      } else {
        noteEl.hidden = true;
        if (planMessage?.content) {
          // 模型觉得不用联网，直接用这次的回答，省一次请求
          assistant.content = planMessage.content;
          state.live.content = planMessage.content;
          paintLive();
          return;
        }
      }
    }

    if (state.apiKey) {
      // 直连：浏览器 → DeepSeek，key 不出这台手机
      const response = await fetchRetry(
        DEEPSEEK_URL,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${state.apiKey}`,
          },
          body: JSON.stringify({ model, messages: finalMessages, stream: true, stream_options: { include_usage: true } }),
          signal: controller.signal,
        },
        {
          onRetry: (attempt, total) => {
            noteEl.hidden = false;
            noteEl.textContent = `网络不稳定，正在重试（${attempt}/${total - 1}）…`;
          },
        },
      );
      noteEl.hidden = true;

      if (response.status === 401) {
        state.apiKey = '';
        save();
        dropPlaceholder = true;
        openGate('API Key 无效，可能已被删除或重置。', 'key');
        return;
      }

      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        throw new Error(describeError(response.status, detail));
      }

      await readDeepSeek(response, handleEvent);
    } else {
      // 服务器：由 /api/chat 转发，口令鉴权
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-passcode': state.passcode },
        body: JSON.stringify({ model, messages: finalMessages }),
        signal: controller.signal,
      });

      if (response.status === 401) {
        state.passcode = '';
        save();
        dropPlaceholder = true;
        openGate('口令不对，再试一次。', 'pass');
        return;
      }

      // 纯静态托管没有后端：404/405 说明这里只能直连
      if (response.status === 404 || response.status === 405) {
        state.passcode = '';
        save();
        dropPlaceholder = true;
        openGate('这个地址没有服务器，改成填 API Key 就能直接对话。', 'key');
        return;
      }

      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        throw new Error(detail?.error || `请求失败（${response.status}）`);
      }

      await readSSE(response, handleEvent);
    }

    state.live.content = assistant.content;
    state.live.reasoning = assistant.reasoning = state.live.reasoning;
  } catch (error) {
    if (error?.name !== 'AbortError') failure = describeNetworkError(error);
  } finally {
    state.streaming = false;
    state.controller = null;
    state.live = null;
    if (dropPlaceholder) {
      const index = convo.messages.indexOf(assistant);
      if (index >= 0) convo.messages.splice(index, 1);
    } else {
      if (failure) assistant.error = failure;
      if (!assistant.content && !failure) assistant.error = '没有收到回复，请重试';
      convo.updatedAt = Date.now();
    }
    save();
    renderThread();
    renderDrawer();
    updateSendButton();
    if (syncReady()) syncNow();
  }
}

/* ---------------- actions ---------------- */

function send(text) {
  const trimmed = text.trim();
  if (state.streaming) return;

  const pending = state.attachments.slice();
  if (!trimmed && !pending.length) return;

  if (!state.apiKey && !state.passcode) {
    openGate();
    return;
  }

  const convo = activeConvo() ?? newConvo();
  const message = { role: 'user', content: trimmed };
  const images = pending.filter((item) => item.kind === 'image');
  const files = pending.filter((item) => item.kind === 'file');
  if (images.length) message.images = images.map(({ kind, ...rest }) => rest);
  if (files.length) message.files = files.map(({ kind, ...rest }) => rest);

  if (!convo.messages.length) {
    convo.title = titleFrom(trimmed || (images.length ? '图片' : '文件'));
  }
  convo.messages.push(message);
  convo.updatedAt = Date.now();

  state.attachments = [];
  renderAttachStrip();

  const assistant = { role: 'assistant', content: '', reasoning: '', error: null };
  convo.messages.push(assistant);

  el.input.value = '';
  autosize();
  renderThread();
  updateSendButton();

  streamReply(convo, assistant);
}

/* ---------------- 附件 ---------------- */

function fileIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.cssText = 'width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round';
  svg.innerHTML = '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>';
  return svg;
}

function renderAttachStrip() {
  const items = state.attachments;
  el.attachStrip.hidden = items.length === 0;
  el.attachStrip.innerHTML = '';

  items.forEach((item, index) => {
    const chip = document.createElement('div');
    chip.className = 'attach-chip';

    if (item.kind === 'image') {
      const img = document.createElement('img');
      img.src = item.dataUrl;
      img.alt = item.name;
      chip.appendChild(img);
    } else {
      chip.appendChild(fileIcon());
    }

    const meta = document.createElement('div');
    meta.className = 'meta';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = item.name;
    const size = document.createElement('span');
    size.className = 'size';
    size.textContent =
      item.kind === 'image' ? `${item.w}×${item.h}` : `${Math.max(1, Math.round((item.text?.length ?? 0) / 1000))}k 字符`;
    meta.append(name, size);
    chip.appendChild(meta);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', '移除附件');
    remove.addEventListener('click', () => {
      state.attachments.splice(index, 1);
      renderAttachStrip();
      updateSendButton();
    });
    chip.appendChild(remove);
    el.attachStrip.appendChild(chip);
  });
}

function loadBitmap(file) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(file);
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      resolve(img);
      URL.revokeObjectURL(url);
    };
    img.onerror = () => {
      reject(new Error('无法解码'));
      URL.revokeObjectURL(url);
    };
    img.src = url;
  });
}

async function readImageFile(file) {
  const bitmap = await loadBitmap(file);
  const maxSide = 1400;
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
  bitmap.close?.();
  if (dataUrl.length > 1_400_000) throw new Error('图片太大');
  return { kind: 'image', name: file.name || '图片', dataUrl, w: width, h: height, size: file.size };
}

async function addImages(files) {
  for (const file of files) {
    const count = state.attachments.filter((item) => item.kind === 'image').length;
    if (count >= MAX_IMAGES) {
      toast(`最多 ${MAX_IMAGES} 张图片`);
      break;
    }
    try {
      state.attachments.push(await readImageFile(file));
    } catch (error) {
      toast(`读不了这张图：${file.name || '未知文件'}`);
    }
  }
  renderAttachStrip();
  updateSendButton();
}

async function addFiles(files) {
  for (const file of files) {
    const count = state.attachments.filter((item) => item.kind === 'file').length;
    if (count >= MAX_FILES) {
      toast(`最多 ${MAX_FILES} 个文件`);
      break;
    }
    if (file.size > 400 * 1024) {
      toast(`${file.name} 超过 400KB，先传个小点的`);
      continue;
    }
    try {
      const text = await file.text();
      state.attachments.push({
        kind: 'file',
        name: file.name,
        text: text.slice(0, MAX_FILE_CHARS),
        size: file.size,
      });
    } catch {
      toast(`读不了 ${file.name}`);
    }
  }
  renderAttachStrip();
  updateSendButton();
}

function stop() {
  state.controller?.abort();
}

// 失败后重试：丢掉失败的占位，用同一段对话再发一次
function retryReply() {
  const convo = activeConvo();
  if (!convo || state.streaming) return;
  const last = convo.messages[convo.messages.length - 1];
  if (!last || last.role !== 'assistant') return;

  convo.messages.pop();
  const assistant = { role: 'assistant', content: '', reasoning: '', error: null };
  convo.messages.push(assistant);
  renderThread();
  streamReply(convo, assistant);
}

/* ---------------- composer ---------------- */

function autosize() {
  el.input.style.height = 'auto';
  el.input.style.height = Math.min(el.input.scrollHeight, Math.round(window.innerHeight * 0.38)) + 'px';
  updateSendButton();
}

el.input.addEventListener('input', autosize);

/* 附件按钮与菜单 */
el.attachBtn.addEventListener('click', (event) => {
  event.stopPropagation();
  el.attachMenu.hidden = !el.attachMenu.hidden;
});

document.addEventListener('click', (event) => {
  if (el.attachMenu.hidden) return;
  if (el.attachMenu.contains(event.target) || el.attachBtn.contains(event.target)) return;
  el.attachMenu.hidden = true;
});

el.attachMenu.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-act]');
  if (!button) return;
  el.attachMenu.hidden = true;
  if (button.dataset.act === 'image') el.pickImage.click();
  else el.pickFile.click();
});

el.pickImage.addEventListener('change', async () => {
  await addImages([...el.pickImage.files]);
  el.pickImage.value = '';
});

el.pickFile.addEventListener('change', async () => {
  await addFiles([...el.pickFile.files]);
  el.pickFile.value = '';
});

/* 联网开关 */
el.webSearch.addEventListener('change', () => {
  state.webSearch = el.webSearch.checked;
  save();
  toast(state.webSearch ? '联网搜索已开启' : '联网搜索已关闭');
});

el.input.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  if (window.matchMedia('(pointer: coarse)').matches) return; // 手机交给键盘的“发送”
  event.preventDefault();
  send(el.input.value);
});

el.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  if (state.streaming) stop();
  else send(el.input.value);
});

/* ---------------- drawer ---------------- */

function openDrawer() {
  renderDrawer();
  el.drawer.hidden = false;
  el.drawerMask.hidden = false;
}

function closeDrawer() {
  el.drawer.hidden = true;
  el.drawerMask.hidden = true;
}

el.menu.addEventListener('click', openDrawer);
el.drawerClose.addEventListener('click', closeDrawer);
el.drawerMask.addEventListener('click', closeDrawer);

el.newChat.addEventListener('click', () => {
  if (state.streaming) stop();
  state.activeId = null;
  save();
  renderThread();
  closeDrawer();
  el.input.focus();
});

el.modelSeg.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-model]');
  if (!button) return;
  state.model = button.dataset.model;
  save();
  renderDrawer();
  el.modelLabel.textContent = modelLabel(state.model);
  toast(`已切换到「${modelLabel(state.model)}」`);
});

el.settings.addEventListener('click', () => {
  closeDrawer();
  openGate();
});

el.clearAll.addEventListener('click', () => {
  if (!state.convos.length) return;
  if (!confirm('清空全部对话？此操作不可撤销。')) return;
  state.convos = [];
  state.activeId = null;
  save();
  renderDrawer();
  renderThread();
  closeDrawer();
});

/* ---------------- gate form ---------------- */

el.gateForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const value = el.gateInput.value.trim();
  if (!value) return;
  if (state.authMode === 'key') {
    state.apiKey = value;
    state.passcode = '';
  } else {
    state.passcode = value;
    state.apiKey = '';
  }
  save();
  closeGate();
  toast(state.authMode === 'key' ? '已保存 API Key' : '已保存口令');
});

/* ---------------- delegated clicks ---------------- */

el.thread.addEventListener('click', async (event) => {
  const copyCode = event.target.closest('.copy-code');
  if (copyCode) {
    const code = copyCode.closest('.code-block')?.querySelector('code')?.textContent ?? '';
    await copyText(code, copyCode);
    return;
  }

  const copyMsg = event.target.closest('.copy-msg');
  if (copyMsg) {
    const body = copyMsg.closest('.msg')?.querySelector('.body')?.innerText ?? '';
    await copyText(body, copyMsg);
  }
});

async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    const original = button.textContent;
    button.textContent = '已复制';
    setTimeout(() => {
      button.textContent = original;
    }, 1400);
  } catch {
    toast('复制失败，请长按选择文本');
  }
}

el.empty.addEventListener('click', (event) => {
  const chip = event.target.closest('button[data-prompt]');
  if (chip) send(chip.dataset.prompt);
});

/* ---------------- 远程搜索（走用户自己的电脑） ---------------- */

function remoteReady() {
  return Boolean(state.remote.url && state.remote.token);
}

function updateRemoteButton() {
  el.remoteBtn.textContent = remoteReady() ? '远程搜索（已开启）' : '远程搜索（未开启）';
}

function setRemoteStatus(text) {
  if (el.remoteStatus) el.remoteStatus.textContent = text;
}

function openRemoteGate() {
  el.remoteUrl.value = state.remote.url;
  el.remoteToken.value = state.remote.token;
  el.remoteError.hidden = true;
  setRemoteStatus(remoteReady() ? '已配置。点「保存并测试」验证一次。' : '');
  el.remoteGate.hidden = false;
  setTimeout(() => el.remoteUrl.focus(), 60);
}

function closeRemoteGate() {
  el.remoteGate.hidden = true;
}

async function remoteSearch(query, kind = 'web') {
  const base = state.remote.url.replace(/\/+$/, '');
  const timeout = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
    ? AbortSignal.timeout(9000)
    : undefined;
  const res = await fetch(`${base}/search`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-token': state.remote.token },
    body: JSON.stringify({ q: query, kind }),
    signal: timeout,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (!data.ok) throw new Error(data.error ?? '搜索失败');
  return Array.isArray(data.results) ? data.results : [];
}

el.remoteBtn.addEventListener('click', () => {
  closeDrawer();
  openRemoteGate();
});

el.remoteClose.addEventListener('click', closeRemoteGate);

el.remoteForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const url = el.remoteUrl.value.trim().replace(/\/+$/, '');
  const token = el.remoteToken.value.trim();

  if (!/^https:\/\/[^\s/]+/i.test(url)) {
    el.remoteError.hidden = false;
    el.remoteError.textContent = '地址要写成 https:// 开头，例如 https://xxx.trycloudflare.com';
    return;
  }
  if (!token) {
    el.remoteError.hidden = false;
    el.remoteError.textContent = '还差一个口令';
    return;
  }

  state.remote = { url, token };
  save();
  el.remoteError.hidden = true;
  updateRemoteButton();
  setRemoteStatus('测试中…');

  try {
    const results = await remoteSearch('重庆', 'web');
    setRemoteStatus(`连接成功，试搜返回 ${results.length} 条结果 ✅`);
    toast('远程搜索已连接');
    setTimeout(closeRemoteGate, 1200);
  } catch (error) {
    setRemoteStatus('');
    el.remoteError.hidden = false;
    el.remoteError.textContent = `连不上：${error?.message ?? '未知错误'}。检查隧道是否还在运行，或口令对不对。`;
  }
});

/* ---------------- 远程浏览器（iframe + 电脑端代理） ---------------- */

function browserTarget(input) {
  const text = String(input ?? '').trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) return text;
  if (/^[\w-]+(\.[\w-]+)+([/?#].*)?$/.test(text)) return 'https://' + text;
  return 'https://www.bing.com/search?q=' + encodeURIComponent(text);
}

function loadInBrowser(target) {
  const base = state.remote.url.replace(/\/+$/, '');
  el.browserUrl.value = target;
  el.browserHint.hidden = false;
  el.browserHint.textContent = '正在通过电脑加载…';
  el.browserFrame.src = `${base}/browse?url=${encodeURIComponent(target)}&k=${encodeURIComponent(state.remote.token)}`;
}

async function openBrowser(initial) {
  if (!remoteReady()) {
    openRemoteGate();
    toast('浏览器要用电脑当出口，先把远程搜索配好');
    return;
  }

  el.browser.hidden = false;
  el.browserHint.hidden = false;
  el.browserHint.textContent = '正在连接电脑…';

  // 先探一下电脑端在不在，别让 WebView 直接甩一个"无法打开网页"
  const base = state.remote.url.replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (error) {
    el.browserHint.textContent = `连不上电脑（${error?.message ?? '超时'}）。检查电脑上的 start-search.ps1 是否还在运行。`;
    return;
  }

  // 再验一次口令，避免打开后只看到 {"error":"口令不对"}
  try {
    const res = await fetch(`${base}/auth?k=${encodeURIComponent(state.remote.token)}`, {
      signal: AbortSignal.timeout(8000),
      cache: 'no-store',
    });
    if (res.status === 401) {
      el.browserHint.textContent = '口令不对。重新填一次「远程搜索」里的口令。';
      setTimeout(openRemoteGate, 1200);
      return;
    }
  } catch {
    /* /auth 探测失败不阻塞，继续用旧行为 */
  }

  loadInBrowser(initial || 'https://www.bing.com/');
}

el.browserBtn.addEventListener('click', () => {
  closeDrawer();
  openBrowser();
});

el.browserClose.addEventListener('click', () => {
  el.browser.hidden = true;
  el.browserFrame.src = 'about:blank';
});

el.browserGo.addEventListener('click', () => {
  const target = browserTarget(el.browserUrl.value);
  if (target) loadInBrowser(target);
});

el.browserReload.addEventListener('click', () => {
  const target = browserTarget(el.browserUrl.value);
  if (target) loadInBrowser(target);
});

el.browserUrl.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  const target = browserTarget(el.browserUrl.value);
  if (target) loadInBrowser(target);
});

el.browserFrame.addEventListener('load', () => {
  el.browserHint.hidden = true;
});

/* ---------------- 云同步（用 GitHub 私有仓库当存储） ---------------- */

function toBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(value) {
  const binary = atob(String(value).replace(/\s+/g, ''));
  return new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
}

function syncReady() {
  return Boolean(state.sync.repo && state.sync.token);
}

async function ghRequest(path, init = {}) {
  return fetch(`https://api.github.com/repos/${state.sync.repo}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${state.sync.token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
    cache: 'no-store',
  });
}

async function fetchRemote() {
  const res = await ghRequest(`/contents/${SYNC_PATH}`);
  if (res.status === 404) return { conversations: [], sha: null };
  if (res.status === 401 || res.status === 403) throw new Error('token 无效或没有该仓库权限');
  if (!res.ok) throw new Error(`读取失败（${res.status}）`);
  const data = await res.json();
  let parsed;
  try {
    parsed = JSON.parse(fromBase64(data.content));
  } catch {
    throw new Error('云端文件格式不对');
  }
  return { conversations: Array.isArray(parsed?.conversations) ? parsed.conversations : [], sha: data.sha };
}

// 同步只带文字：图片和文件原文留在各自设备上，云端只留名字
function stripMediaForSync(conversations) {
  return conversations.map((convo) => ({
    ...convo,
    messages: (convo.messages ?? []).map((message) => {
      const out = { role: message.role, content: message.content ?? '' };
      if (message.reasoning) out.reasoning = message.reasoning;
      if (message.usage) out.usage = message.usage;
      if (message.searchQuery) out.searchQuery = message.searchQuery;
      if (message.images?.length) out.images = message.images.map((img) => ({ name: img.name, dropped: true }));
      if (message.files?.length) out.files = message.files.map((file) => ({ name: file.name, dropped: true }));
      return out;
    }),
  }));
}

async function pushRemote(conversations, sha) {
  // GitHub 的 contents 接口对超过 1MB 的文件不返回正文，所以主动压到 900KB 以内
  let list = stripMediaForSync(conversations);
  const encode = (items) =>
    JSON.stringify({ version: 1, updatedAt: Date.now(), conversations: items });
  while (list.length > 1 && encode(list).length > 900_000) {
    list = list.slice(0, Math.max(1, Math.floor(list.length * 0.8)));
  }

  const res = await ghRequest(`/contents/${SYNC_PATH}`, {
    method: 'PUT',
    body: JSON.stringify({
      message: `sync ${new Date().toISOString().slice(0, 16)}`,
      content: toBase64(encode(list)),
      ...(sha ? { sha } : {}),
    }),
  });
  if (res.status === 409) throw new Error('云端刚被另一台设备改过，再点一次同步');
  if (!res.ok) throw new Error(`上传失败（${res.status}）`);
  return res.json();
}

// 同一条对话取 updatedAt 更新的那份；本地与云端取并集
function mergeConvos(remoteList, localList) {
  const map = new Map();
  for (const convo of [...remoteList, ...localList]) {
    if (!convo?.id) continue;
    const prev = map.get(convo.id);
    if (!prev || (convo.updatedAt ?? 0) > (prev.updatedAt ?? 0)) map.set(convo.id, convo);
  }
  return [...map.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, 60);
}

let syncing = false;

function setSyncStatus(text) {
  if (el.syncStatus) el.syncStatus.textContent = text;
}

async function syncNow(manual = false) {
  if (!syncReady()) {
    if (manual) openSyncGate();
    return;
  }
  if (syncing || state.streaming) return;

  syncing = true;
  setSyncStatus('同步中…');
  try {
    const remote = await fetchRemote();
    const merged = mergeConvos(remote.conversations, state.convos);
    // 用「id + 更新时间」判断有没有真变化，避免每次同步都产生一个提交
    const sig = (list) => list.map((convo) => `${convo.id}@${convo.updatedAt ?? 0}`).sort().join('|');
    const remoteChanged = sig(merged) !== sig(remote.conversations);
    const localChanged = sig(merged) !== sig(state.convos);

    if (remoteChanged) await pushRemote(merged, remote.sha);
    if (localChanged) {
      state.convos = merged;
      if (!state.convos.some((convo) => convo.id === state.activeId)) {
        state.activeId = state.convos[0]?.id ?? null;
      }
      save();
      renderThread();
    }

    state.sync.lastSync = Date.now();
    save();
    renderDrawer();
    setSyncStatus(
      `已同步 · ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`,
    );
    if (manual) toast(remoteChanged || localChanged ? '同步完成' : '已是最新');
  } catch (error) {
    setSyncStatus(`同步失败：${error?.message ?? '未知错误'}`);
    if (manual) toast('同步失败');
  } finally {
    syncing = false;
    updateSyncButton();
  }
}

function updateSyncButton() {
  el.syncBtn.textContent = syncReady()
    ? `云同步（已开启 · ${state.sync.lastSync ? relTime(state.sync.lastSync) : '还没同步过'}）`
    : '云同步（未开启）';
}

function openSyncGate() {
  el.syncRepo.value = state.sync.repo;
  el.syncToken.value = state.sync.token;
  el.syncError.hidden = true;
  setSyncStatus(state.sync.lastSync ? `上次同步：${relTime(state.sync.lastSync)}` : '');
  el.syncGate.hidden = false;
  setTimeout(() => el.syncRepo.focus(), 60);
}

function closeSyncGate() {
  el.syncGate.hidden = true;
}

el.syncBtn.addEventListener('click', () => {
  closeDrawer();
  openSyncGate();
});

el.syncClose.addEventListener('click', closeSyncGate);

el.syncForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const repo = el.syncRepo.value.trim();
  const token = el.syncToken.value.trim();

  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    el.syncError.hidden = false;
    el.syncError.textContent = '仓库要写成「用户名/仓库名」的形式';
    return;
  }
  if (!token) {
    el.syncError.hidden = false;
    el.syncError.textContent = '还差一个 token';
    return;
  }

  state.sync = { ...state.sync, repo, token };
  save();
  el.syncError.hidden = true;
  closeSyncGate();
  updateSyncButton();
  syncNow(true);
});

// 回到前台时补一次（至少间隔 30 秒，避免频繁请求）
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!syncReady()) return;
  if (Date.now() - state.sync.lastSync < 30000) return;
  syncNow();
});

// 网络状态变化时给个提示，别让人对着转圈猜
window.addEventListener('offline', () => toast('网络已断开'));
window.addEventListener('online', () => toast('网络已恢复'));

/* ---------------- 网络诊断（?diag=1） ---------------- */

async function runDiagnostics() {
  const lines = [];
  const push = (label, value) => lines.push(`${label}：${value}`);
  const key = state.apiKey;

  push('页面地址', location.origin + location.pathname);
  push('联网状态', navigator.onLine ? '在线' : '离线');
  push('SW 接管', navigator.serviceWorker?.controller ? '是' : '否');
  push('API Key', key ? `已填（${key.slice(0, 7)}…）` : '未填');
  push('UA', navigator.userAgent.slice(0, 70));

  const timeIt = async (label, run) => {
    const start = performance.now();
    try {
      const value = await run();
      push(label, `${value}（${Math.round(performance.now() - start)}ms）`);
    } catch (error) {
      push(label, `失败 ${Math.round(performance.now() - start)}ms → ${error?.message ?? error}`);
    }
  };

  // 1. 纯 TLS/DNS：不带 key，401 也说明连通
  await timeIt('models 接口', async () => {
    const res = await fetch('https://api.deepseek.com/models', { cache: 'no-store' });
    return `HTTP ${res.status}`;
  });

  // 2. 带 key 的真实请求（问一句，立刻取消）
  await timeIt('对话接口', async () => {
    if (!key) return '跳过（未填 key）';
    const res = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'ping' }] }),
    });
    await res.body?.cancel().catch(() => {});
    return `HTTP ${res.status}`;
  });

  // 3. 跨域预检
  await timeIt('CORS 预检', async () => {
    const res = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'OPTIONS',
      headers: {
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type',
      },
    });
    return `HTTP ${res.status} · ACAO=${res.headers.get('access-control-allow-origin') ?? '无'}`;
  });

  // 4. 站点自身
  await timeIt('本站资源', async () => {
    const res = await fetch('./assets/app.js?diag=' + Date.now(), { cache: 'no-store' });
    return `HTTP ${res.status}`;
  });

  const box = document.createElement('div');
  box.className = 'diag';
  const title = document.createElement('h2');
  title.textContent = '网络诊断';
  const pre = document.createElement('pre');
  pre.textContent = lines.join('\n');
  const again = document.createElement('button');
  again.type = 'button';
  again.className = 'primary-btn';
  again.textContent = '重新测试';
  again.addEventListener('click', () => runDiagnostics());
  const hint = document.createElement('p');
  hint.className = 'diag-hint';
  hint.textContent = '把上面这段截图发给大肥鱼就行。';

  box.append(title, pre, again, hint);
  document.body.innerHTML = '';
  document.body.appendChild(box);
}

/* ---------------- boot ---------------- */

function boot() {
  load();
  el.webSearch.checked = state.webSearch;
  el.buildTag.textContent = `版本 ${BUILD}`;
  renderThread();
  renderDrawer();
  renderAttachStrip();
  autosize();
  updateSendButton();
  updateSyncButton();
  updateRemoteButton();

  if (syncReady()) setTimeout(() => syncNow(), 1500);

  if (!state.apiKey && !state.passcode) openGate();

  if (new URLSearchParams(location.search).has('diag')) {
    runDiagnostics();
    return;
  }

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  window.addEventListener('resize', () => {
    autosize();
    scrollToBottom(false);
  });

  // iOS 键盘弹出时把输入区顶上来
  if (window.visualViewport) {
    const viewport = window.visualViewport;
    const sync = () => {
      document.documentElement.style.setProperty('--vvh', viewport.height + 'px');
      scrollToBottom(false);
    };
    viewport.addEventListener('resize', sync);
    viewport.addEventListener('scroll', sync);
    sync();
  }
}

boot();
