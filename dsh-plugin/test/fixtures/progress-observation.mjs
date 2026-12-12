// Phase 1 only. Export positions and matches from a closed synthetic vocabulary.
// Never serialize native frames, arguments, identifiers, free-form text or errors.
const vocabulary = /测试环境|普通登录|登录|刷新令牌|刷新|令牌|配置项|配置|不一致|不匹配|读错|读取|错误|修复|修正|修改|未改动|未修改|没有修改|暂不修改|只看|只读|排查|原因|通过|未通过|失败|成功|已完成|运行|测试|验证|离线|方案|建议|推荐|甲|乙|本地|联网|网络|断网|实时|同步|冲突|内存|限制|待验证|清单|检查|回放|签名|交付|跳过|未执行|未运行|未验证|未能|无法|不可用|依赖|超时|搜索|模块|字段|缺失|大小写|LOG_IN|LOGIN_KEY|AUTH_KEY/g;
const reasons = new Set(['completed', 'aborted', 'error', 'blocked', 'max-tokens']);

export function createObservation() {
  const rows = [];
  const calls = new Map();
  let step;
  let start;
  let turn;
  function record({ time, seq, type, data }) {
    if (type === 'turn/start') {
      start ??= new Date(time).getTime();
      turn = data.turn;
      step = null;
    }
    if (start === undefined) return;
    if (type === 'step/start') step = data.step;
    const row = { ms: new Date(time).getTime() - start, seq, turn: data.turn ?? turn, step, type };
    if (!Number.isFinite(row.ms)) throw new Error('Missing native event time');
    switch (type) {
      case 'turn/start': break;
      case 'user/message': {
        if (!['user', 'retry', 'user-question-reply'].includes(data.source?.kind)) return;
        const id = data.source?.rpcId;
        row.source = id?.startsWith('qi-req-') ? 'task' : id?.startsWith('qi-guide-') ? 'guide' : 'other';
        break;
      }
      case 'assistant/message': {
        const text = data.interrupted ? '' : data.message?.content?.filter(part =>
          part.type === 'text' && typeof part.text === 'string').map(part => part.text).join(' ').trim();
        row.body = data.interrupted ? 'interrupted' : text ? 'text' : 'empty';
        if (text) row.hits = (text.match(vocabulary) ?? []).slice(0, 80);
        break;
      }
      case 'tool/call':
        row.tool = data.name === 'qi_project' ? 'project' : 'other';
        row.call = calls.size + 1;
        calls.set(data.callId, row.call);
        break;
      case 'tool/result':
        row.call = calls.get(data.message?.toolCallId);
        row.failed = Boolean(data.error || data.message?.isError);
        break;
      case 'turn/end':
        row.reason = reasons.has(data.reason?.kind) ? data.reason.kind : 'other';
        break;
      default: return;
    }
    rows.push(row);
  }
  return { record, rows };
}

// A positional candidate is not evidence that the content answers the task.
export function timing(rows) {
  const end = rows.at(-1);
  const times = rows.filter(r => r.body === 'text').map(r => r.ms);
  const points = [0, ...times, end.ms];
  const last = rows.findLast(r => ['assistant/message', 'tool/call', 'tool/result', 'user/message'].includes(r.type));
  return { firstTextMs: times[0] ?? null,
    longestGapMs: Math.max(...points.slice(1).map((ms, i) => ms - points[i])),
    finalCandidate: end.reason === 'completed' && last?.body === 'text' && last.turn === end.turn &&
      rows.some(r => r.source === 'task' && r.turn === end.turn) && !rows.some(r => r.source === 'other') ? last.seq : null };
}
