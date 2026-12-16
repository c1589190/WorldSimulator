import { z } from 'zod';
import { orderList } from '@worldsim/runtime/decision-intent';

const translation = z.strictObject({orders:orderList.nonempty(),reviewed_copy:z.literal(true).optional()});
const prompt = `你在 GM 组内承担中立 GA 工作，仅忠实翻译 DM 原意供本人复核。不得代选政策、隐瞒风险、签署、裁定或发布。
结合 previous 中的上版完整译文和 pending 中按序列出的所有补充，返回更新后的完整译文，不能只返回增量。仅以本人明确更改的部分替换旧意。保留对象、期限、条件、否定、数量、假设、备选、歧义和未授权事项。疑问不构成行动授权。分别列出独立事项。
可反复用 {"action":"read","start":0} 回查本事项任意位置的记录，序号从 0 开始。准备好后返回 {"orders":[{"content":"送本人复核的完整原意"}]}。有多条原文时，若译文与旧稿或最后一次补充完全相同，请重新核对全部限制。确需逐字沿用时在同一对象附加 reviewed_copy:true。`;

// Without a translator, present the entire sequence verbatim for the DM to review.
function verbatim(pending) {
  const orders = [];
  for (const {text} of pending) {
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + 8000, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end-1])) end--;
      const content = text.slice(start,end);
      if (content.trim()) orders.push({content});
      start = end;
    }
  }
  return {orders};
}

export async function prepareCandidate(ga, version, choose, deadline=Infinity, signal) {
  const entries = ga.history().map(({actor,body,version},index)=>({index,actor,body,version}));
  const last = entries.at(-1);
  if (!['dm','translation_failed'].includes(last?.actor) || last.version !== version) throw new Error('协商内容已更新');
  const prior = entries.findLastIndex(e=>e.actor==='ga');
  const previous = entries[prior]?.body.options;
  const pending = entries.slice(prior+1).filter(e=>e.actor==='dm').map(e=>e.body);
  const evidence = {history:entries.slice(-8), total:entries.length, previous, pending};
  const checkTime = () => {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new Error('协商已截止，原文保留待复核');
  };
  for (;;) {
    checkTime();
    let result;
    try {
      result = choose ? await choose(prompt,evidence,deadline,signal)
        : verbatim(entries.filter(e=>e.actor==='dm').map(e=>e.body));
    } catch (error) {
      checkTime();
      ga.prepare({version,failure:'request_failed'});
      throw error;
    }
    checkTime();
    if (choose && result?.action==='read' && Number.isSafeInteger(result.start) && result.start>=0 && result.start<entries.length) {
      evidence.page = entries.slice(result.start,result.start+8);
      continue;
    }
    const parsed = translation.safeParse(result);
    if (!parsed.success || parsed.data.orders.some(o=>o.references)) return ga.prepare({version,failure:'invalid_translation'});
    const {orders,reviewed_copy} = parsed.data;
    // Detect exact copies only. Whether a revision is faithful remains a human/agent judgment.
    if (choose && !reviewed_copy && (previous || pending.length>1)) {
      const text = orders.map(o=>o.content.trim()).join('\n');
      const unchanged = previous?.some(option=>option.orders.map(o=>o.content.trim()).join('\n')===text);
      if (unchanged || text===pending.at(-1)?.text.trim()) return ga.prepare({version,failure:'invalid_translation'});
    }
    return ga.prepare({request_id:version,version,options:[{orders}]});
  }
}
