import { createHash } from 'node:crypto';

// Conservative local trial. Keep only a bounded goal, never the conversation,
// handover, tool output or assistant prose. A completed turn proves no artifact.
export function goalFromMessage(content) {
  const text = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : content;
  if (typeof text !== 'string' || text.length > 90 || /不要|别记|无需|不必|密码|密钥|验证码|隐私|保密/.test(text)) return;
  const match = /^(我决定[，,]?)?(?:请)?(?:帮我|为我)?(整理|编写|制定|生成|完成|修订|设计|复盘)((?:[\p{Script=Han}]{1,12}项目)?(?:的)?(?:验收清单|测试计划|项目计划|项目总结|设计方案|阶段报告|发布计划|复盘报告))[。！!]?$/u.exec(text.trim());
  if (!match) return;
  return { goal: match[2] + match[3], user_contribution: match[1] ? '决定本次工作目标' : null };
}

const outcomes = {
  completed: ['completed', 'DSH 已完成本轮并给出答复，交付内容待用户核实'],
  aborted: ['cancelled', 'DSH 已停止执行，未核实部分成果'],
  blocked: ['failed', '任务轮次被阻止'],
  error: ['failed', 'DSH 执行出错'],
  'max-tokens': ['failed', 'DSH 输出达到上限，内容可能不完整'],
};

export function proposal(task, goal) {
  const last = task.last_outcome;
  if (!goal || task.experience_ambiguous || !task.started_at || task.turn_end == null ||
      !Number.isSafeInteger(last?.seq) || last.seq < task.turn_end || !Object.hasOwn(outcomes, last.kind) || task.cancellation ||
      Object.values(task.guidance ?? {}).some((guide) => guide.phase !== 'done' ||
        guide.bindingVersion !== task.binding_version_at_submit)) return;
  const [status, result] = outcomes[last.kind];
  if (task.status !== status || (status === 'completed' && !last.answered)) return;
  return { task_id: task.task_id, ...goal, status, result,
    agent_contribution: status === 'completed' ? '处理工作请求并提供答复' : null };
}

export async function deliver(client, item, signal, authorized) {
  // Replaying the same terminal task after recovery must not create a new key.
  const key = 'qi-experience-' + createHash('sha256').update(item.task_id).digest('hex');
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal.aborted || !authorized()) return;
    try {
      const receipt = await client.submitExperience(item, { signal, key });
      if (!signal.aborted && authorized()) return receipt;
      return;
    } catch (error) {
      if (signal.aborted || !authorized()) return;
      if (attempt || error.cause?.name !== 'TimeoutError') throw error;
    }
  }
}
