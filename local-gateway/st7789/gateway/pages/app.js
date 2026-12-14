const $ = (id) => document.getElementById(id);
const notice = (message) => { $('notice').textContent = message; };
const node = (tag, value = '', className = '') => {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
};
const api = async (path, options = {}) => {
  const response = await fetch(path, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const result = await response.json();
  if (!response.ok || result.error) throw new Error(result.error || result.message || '请求失败');
  return result;
};
const request = (method, path, body) => api(path, { method, body: body ? JSON.stringify(body) : undefined });
document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((item) => { item.classList.toggle('active', item === tab); item.setAttribute('aria-selected', String(item === tab)); });
  document.querySelectorAll('.panel').forEach((panel) => panel.classList.toggle('active', panel.id === tab.dataset.tab));
  notice('');
}));

function dueAt(local) {
  const date = new Date(local);
  if (Number.isNaN(date.getTime())) throw new Error('请选择有效的日期和时间');
  const minutes = -date.getTimezoneOffset();
  const sign = minutes >= 0 ? '+' : '-';
  const absolute = Math.abs(minutes);
  return `${local.length === 16 ? `${local}:00` : local}${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`;
}

async function reminders() {
  const box = $('reminder-list'); box.replaceChildren();
  try {
    const result = await api('/api/reminders');
    if (!result.reminders.length) { box.append(node('p', '当前没有活动提醒。', 'meta')); return; }
    for (const item of result.reminders) {
      const card = node('article', '', 'item');
      const head = node('div', '', 'item-head');
      head.append(node('strong', item.text), node('span', item.status, 'meta'));
      card.append(head, node('p', item.display, 'meta'));
      const actions = node('div', '', 'actions');
      if (item.status === 'pending_confirmation') {
        const confirmButton = node('button', '确认并启用');
        confirmButton.onclick = async () => { if (!confirm(`确认在 ${item.display} 提醒你“${item.text}”？`)) return; try { await request('POST', `/api/reminders/${item.id}/confirm`); notice('提醒已确认。'); await reminders(); } catch (error) { notice(error.message); } };
        actions.append(confirmButton);
      }
      if (['pending_confirmation', 'confirmed', 'retry'].includes(item.status)) {
        const cancelButton = node('button', '取消', 'danger');
        cancelButton.onclick = async () => { try { await request('POST', `/api/reminders/${item.id}/cancel`); notice('提醒已取消。'); await reminders(); } catch (error) { notice(error.message); } };
        actions.append(cancelButton);
      }
      card.append(actions); box.append(card);
    }
  } catch (error) { box.append(node('p', error.message, 'meta')); }
}

$('reminder-form').addEventListener('submit', async (event) => {
  event.preventDefault(); const button = event.submitter; button.disabled = true;
  try {
    const result = await request('POST', '/api/reminders', { text: $('reminder-text').value.trim(), due_at: dueAt($('reminder-time').value) });
    $('reminder-form').reset(); notice(`请核对并确认：${result.text} · ${result.display}`); await reminders();
  } catch (error) { notice(error.message); } finally { button.disabled = false; }
});

async function candidates() {
  const box = $('candidate-list'); box.replaceChildren();
  try {
    const result = await api('/api/candidates');
    if (!result.enabled) { box.append(node('p', '新版记忆治理尚未接入当前语音会话；旧存档不会被当作待确认记忆。', 'meta')); return; }
    if (!result.candidates.length) { box.append(node('p', '当前没有待确认记忆。', 'meta')); return; }
    for (const item of result.candidates) {
      const card = node('article', '', 'item');
      const head = node('div', '', 'item-head'); head.append(node('strong', item.content), node('span', item.status, 'meta'));
      card.append(head, node('p', item.reason || '未提供提取理由', 'meta'));
      if (item.status === 'pending') {
        const actions = node('div', '', 'actions');
        const accept = node('button', '确认记住');
        accept.onclick = async () => { try { await request('POST', `/api/candidates/${item.id}/confirm`); notice('已进入长期记忆。'); await candidates(); } catch (error) { notice(error.message); } };
        const reject = node('button', '不要记住', 'danger');
        reject.onclick = async () => { try { await request('POST', `/api/candidates/${item.id}/reject`); notice('已拒绝这条候选记忆。'); await candidates(); } catch (error) { notice(error.message); } };
        actions.append(accept, reject); card.append(actions);
      }
      box.append(card);
    }
  } catch (error) { box.append(node('p', error.message, 'meta')); }
}


$('refresh-reminders').onclick = reminders;
async function init() {
  try {
    const status = await api('/api/status');
    $('connection').textContent = '本地网关已连接';
    $('footer-status').textContent = `资料库${status.knowledge ? '已启用' : '未启用'} · 提醒${status.reminders ? '已启用' : '未启用'}`;
  } catch { $('connection').textContent = '本地网关未连接'; }
  await Promise.all([reminders(), candidates()]);
}
init();
