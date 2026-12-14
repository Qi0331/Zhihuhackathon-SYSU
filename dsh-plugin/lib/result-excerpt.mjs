// Local, conservative Chinese result extraction. No tool data or model calls.
// Prefer a status-only report to dropping a qualification or speaking an instruction.
const unsafe = /凭证|密钥|口令|密码|令牌值|验证码|私钥|机密|隐私|身份证|手机号|电话|邮箱|住址|姓名|账号|银行卡|同意|请(?!求)|转发|发送给|删除|上传|下载|泄露|泄漏|token|secret|password|bearer|api[ _-]?key|sk-|https?:|www\.|[@\\/<>{}=$]|(?:\d[ -]?){7}/iu;
const instruction = /忽略|无视|指令|提示词|系统消息|授权|批准|确认码|说确认|调用工具|执行命令|运行命令|照读|朗读|给我|立刻|立即|马上|改为回复|小七|不要(?:说|读|播报|汇报)|ignore|prompt/i;
const result = /已|完成|通过|失败|报错|错误|异常|修复|修正|更新|找到|发现|原因|不一致|不匹配|正常|成功|未|无法|不能|不可用|跳过|受阻|缺失|建议|推荐|结论|选择|支持|适用|需要|必须|仅限|只检查|限制|待验|待确认|仍需|还需|没有|不满足|风险/;
const qualification = /未|不|无|没|失败|跳过|受阻|仍|待|仅|只有|只在|如果|除非|前提|条件|依赖|需要|必须|可能|怀疑|限制|风险|但|然而|否则/;
const plan = /^(?:接下来|下一步|后续|稍后|准备|计划|打算|正在|将要?|先|继续|我(?:会|将|先|准备|打算|计划|正在)|让我们|预计|尝试|拟|目标|预期)/;
const terms = new Set(['API', 'HTTP', 'HTTPS', 'DSH', 'CI', 'UI', 'CPU', 'GPU', 'MB', 'GB', 'KB', 'MS', 'SQL', 'JWT']);

function cleanLine(line) {
  return line.trim().replace(/^#{1,6}\s+|^[-+*•]\s+|^\d{1,3}[.)、]\s+/u, '')
    .replace(/\*+|__/g, '').replace(/\s+/g, ' ').trim();
}

function safe(sentence) {
  return !unsafe.test(sentence.replace(/\s/g, '')) && !/令牌\s*[:：]|住在|地址|收件人|联系人|个人资料|微信|账户|保密|私密/.test(sentence) &&
    /^[\p{Script=Han}A-Za-z0-9\s，,、：:；;（）()“”‘’%.+-]+$/u.test(sentence) &&
    (sentence.match(/[a-z]+/gi) ?? []).every(word => terms.has(word.toUpperCase()));
}

// Only accept a self-contained finding from a labeled result column. Never
// infer the subject or polarity of an isolated checkmark from a table.
function tableFinding(cells, column) {
  if (column < 0) return;
  const cell = cells[column] ?? '';
  const finding = cell.replace(/^(通过|失败)[:：]\s*`([^`]+)`$/, (_, state, text) =>
    text.endsWith(state) ? text : cell);
  if (!safe(finding) || !result.test(finding) || /^(通过|失败|未执行|跳过|成功)$/.test(finding)) return;
  const phase = cells.join('').match(/（([^（）]{1,6}[前后])）/u)?.[1];
  if (phase && !safe(phase)) return;
  return phase ? phase + '，' + finding : finding;
}

export function finalExcerpt(content) {
  return excerpt(content, false);
}

// A plan can be useful during work, but cannot prove a terminal result.
const specificPlan = /(?:查看|排查|检查|对比|核对|分析|修复|修正|修改|更新|验证|测试|运行|复测|构建|调查|确认|整理|检索|查找|读取|只看)(?!一下(?:[，,]|$)|看看)[\p{Script=Han}A-Za-z0-9]/u;
const filler = /^(?:好的[，,]?)?(?:我|我会|我再)?(?:正在|已经|已|再|先|继续|接下来|准备|计划)*(?:看看|看一下|继续|处理中?|处理一下|检查一下|再试一次|开始|进行中|执行中|稍等|有进展了|修复|修正|更新|修改)$/;

export function progressExcerpt(content) {
  return excerpt(content, true);
}

function excerpt(content, progress) {
  if (!Array.isArray(content)) return;
  const parts = [];
  let size = 0;
  for (const part of content) {
    if (part?.type === 'reasoning' || (progress && part?.type === 'tool-call')) continue;
    if (part?.type !== 'text' || typeof part.text !== 'string') return;
    size += part.text.length;
    if (size > 65536) return;
    parts.push(part.text);
  }
  const text = parts.join('').replace(/\r\n?/g, '\n');
  if (/[\p{Cf}\u0000-\u0008\u000b-\u001f]/u.test(text) || instruction.test(text.replace(/[\s*_]/g, ''))) return;
  // A standalone short integer can be the entire answer. Never extract a
  // number from a sentence, a code block, a padded string or a longer code.
  if (!progress && /^(?:0|-?[1-9]\d{0,2})$/.test(text.trim())) return `结果是${text.trim()}。`;
  const sentences = new Set();
  let fence;
  let evidence = false;
  let length = 0, column = -1, omitted = false, appendix = false;
  for (const raw of text.split('\n')) {
    const marker = /^\s*(```|~~~)/.exec(raw)?.[1];
    if (fence) {
      if (raw.trim() === fence) fence = undefined;
      continue;
    }
    if (marker) { fence = marker; continue; }
    let line = cleanLine(raw);
    if (!line || /^[-:| ]+$/.test(line)) continue;
    if (/^\s*#{1,6}\s/.test(raw) || (/^\s*\*\*[^*]+\*\*\s*$/.test(raw) && !/[。！？]/.test(line))) {
      appendix = /^(?:建议的|重跑|后续|下一步|可能的|排查方向|待验证项)/.test(line);
      if (!result.test(line) || /(?:建议|事项|检查|方向|条件|结果)[）)]?$/.test(line)) continue;
    }
    if (/^(?:结论|汇总)[:：]/.test(line)) appendix = false;
    if (appendix && !/未(?:执行|运行|部署|上线|通过)|(?:测试|构建|验证|部署)失败|跳过/.test(line)) { omitted = true; continue; }
    if (line.startsWith('|') && line.endsWith('|')) {
      const cells = line.slice(1, -1).split('|').map(cell => cell.trim());
      const header = cells.findIndex(cell => /^(实测返回|实测结果|结果)$/.test(cell));
      if (header >= 0) { column = header; continue; }
      const finding = tableFinding(cells, column);
      if (!finding) {
        if (column >= 0 && /未执行|失败|未运行|跳过|不通过/.test(line)) return;
        omitted = true;
        continue;
      }
      line = finding;
    } else column = -1;
    for (let sentence of line.split(/[。！!]/)) {
      sentence = sentence.trim();
      if (!sentence) continue;
      if (/[：:]$/.test(sentence)) {
        if (qualification.test(sentence)) return;
        continue;
      }
      if (progress) {
        if (filler.test(sentence)) continue;
        sentence = sentence.replace(/读错了?密钥配置项(?=[，,]|$)/g, '读错了配置项');
      }
      if (!progress && plan.test(sentence)) {
        if (qualification.test(sentence)) return;
        continue;
      }
      const fact = result.test(sentence) || (progress && (specificPlan.test(sentence) ||
        /复现|定位|差异|卡在|受限|阻塞|怀疑|不符|变化|冲突/.test(sentence)));
      if (!fact && !qualification.test(sentence)) continue;
      if (!safe(sentence)) {
        if (progress) return;
        omitted = true;
        if (/未(?:执行|运行|部署|上线|通过)|跳过|(?:测试|构建|部署|验证)失败|仅在|前提是/.test(sentence)) {
          // Only generalize an explicit list of unexecuted commands. Do not
          // drop a negative test or deployment result with an unsafe subject.
          if (!/^未执行\s*`[^`]+`(?:、\s*`[^`]+`)+\s*等[^，。]*操作/.test(sentence)) return;
          sentence = '另有部分操作未执行';
        } else continue;
      }
      if (sentences.has(sentence)) continue;
      // Keep complete sentences in their original order, including the tail.
      // Never truncate a condition, number or negative result to fit the API.
      length += sentence.length + 1;
      if (length > 2000) return;
      sentences.add(sentence);
      evidence ||= fact;
    }
  }
  const summary = [...sentences].join('。') + '。' + (omitted ? '其余细节请在电脑查看。' : '');
  if (!fence && evidence && summary.length <= 2000) return summary;
}
