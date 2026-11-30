/* 手机端轻量对话页 —— 无依赖实现
 * 两种连接方式：
 *   直连：浏览器直接请求 api.deepseek.com（key 只存在本机）
 *   服务器：请求 /api/chat（口令鉴权，适合不希望 key 落在手机上时）
 * 对话与设置全部存在本机 localStorage。
 */

const STORE_KEY = 'dsh-phone-chat/v1';
const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const MODEL_LABEL = { 'deepseek-chat': '快速', 'deepseek-reasoner': '深度思考' };
const SUGGESTIONS_FALLBACK = '新对话';

/* ---------------- state ---------------- */

const state = {
  convos: [],
  activeId: null,
  model: 'deepseek-chat',
  apiKey: '',
  passcode: '',
  authMode: 'key',
  streaming: false,
  controller: null,
  live: null,
};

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
    if (typeof data.model === 'string' && MODEL_LABEL[data.model]) state.model = data.model;
    if (typeof data.apiKey === 'string') state.apiKey = data.apiKey;
    if (typeof data.passcode === 'string') state.passcode = data.passcode;
    if (data.authMode === 'key' || data.authMode === 'pass') state.authMode = data.authMode;
    if (typeof data.activeId === 'string') state.activeId = data.activeId;
  } catch {
    /* 损坏的数据直接忽略，不阻塞启动 */
  }
}

function save() {
  try {
    localStorage.setItem(
      STORE_KEY,
      JSON.stringify({
        convos: state.convos.slice(0, 60),
        activeId: state.activeId,
        model: state.model,
        apiKey: state.apiKey,
        passcode: state.passcode,
        authMode: state.authMode,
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
  menu: $('btn-menu'),
  newChat: $('btn-new'),
  drawer: $('drawer'),
  drawerMask: $('drawer-mask'),
  drawerClose: $('btn-drawer-close'),
  convList: $('conv-list'),
  modelSeg: $('model-seg'),
  clearAll: $('btn-clear-all'),
  settings: $('btn-settings'),
  usageTotal: $('usage-total'),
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
  el.modelLabel.textContent = MODEL_LABEL[state.model];
  scrollToBottom(true);
}

function messageNode(message) {
  const wrap = document.createElement('div');
  if (message.role === 'user') {
    wrap.className = 'msg msg-user';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = message.content;
    wrap.appendChild(bubble);
    return wrap;
  }

  wrap.className = 'msg msg-assistant';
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
  const hasText = el.input.value.trim().length > 0;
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

function describeError(status, detail) {
  const message = detail?.error?.message;
  if (status === 401) return 'API Key 无效';
  if (status === 402) return '账户余额不足，去 platform.deepseek.com 充值';
  if (status === 429) return '请求太频繁，缓一下再试';
  if (status >= 500) return '模型服务暂时不可用，稍后重试';
  return message || `请求失败（${status}）`;
}

function paintLive() {
  const live = state.live;
  live.reasonEl.hidden = !live.reasoning;
  if (live.reasoning) live.reasonText.textContent = live.reasoning;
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

  const payload = {
    model: state.model,
    messages: convo.messages
      .slice(0, -1)
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role, content: m.content })),
  };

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
    if (state.apiKey) {
      // 直连：浏览器 → DeepSeek，key 不出这台手机
      const response = await fetch(DEEPSEEK_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${state.apiKey}`,
        },
        body: JSON.stringify({ ...payload, stream: true, stream_options: { include_usage: true } }),
        signal: controller.signal,
      });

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
        body: JSON.stringify(payload),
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
    if (error?.name !== 'AbortError') failure = error?.message || '网络异常，请重试';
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
  }
}

/* ---------------- actions ---------------- */

function send(text) {
  const trimmed = text.trim();
  if (!trimmed || state.streaming) return;

  if (!state.apiKey && !state.passcode) {
    openGate();
    return;
  }

  const convo = activeConvo() ?? newConvo();
  if (!convo.messages.length) convo.title = titleFrom(trimmed);
  convo.messages.push({ role: 'user', content: trimmed });
  convo.updatedAt = Date.now();

  const assistant = { role: 'assistant', content: '', reasoning: '', error: null };
  convo.messages.push(assistant);

  el.input.value = '';
  autosize();
  renderThread();
  updateSendButton();

  streamReply(convo, assistant);
}

function stop() {
  state.controller?.abort();
}

/* ---------------- composer ---------------- */

function autosize() {
  el.input.style.height = 'auto';
  el.input.style.height = Math.min(el.input.scrollHeight, Math.round(window.innerHeight * 0.38)) + 'px';
  updateSendButton();
}

el.input.addEventListener('input', autosize);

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
  el.modelLabel.textContent = MODEL_LABEL[state.model];
  toast(`已切换到「${MODEL_LABEL[state.model]}」`);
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

/* ---------------- boot ---------------- */

function boot() {
  load();
  renderThread();
  renderDrawer();
  autosize();
  updateSendButton();

  if (!state.apiKey && !state.passcode) openGate();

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
