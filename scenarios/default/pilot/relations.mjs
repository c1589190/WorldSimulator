// Projections are rebuilt from the current snapshot, including after a handover.
export function relationBrief(history, country) {
  if (!country || !history) return '';
  const visible = history.relations.filter(r => [r.a,r.b].includes(country) &&
    (!r.visible || (Object.hasOwn(r.visible,country) && r.visible[country] <= history.at)));
  if (!visible.length) return '';
  const facts = visible.map(({a,b,type,directional}) => ({a,b,type,directional}));
  const context = ' 本席已知关系' + JSON.stringify(facts);
  return context + (visible.some(r => r.type === 'war') ?
    '。请独立决定财政措施，并在理由中表明是否愿意停火、是否提出或接受赔偿与领土安排。可明确拒绝，未签署的表态不会自动生效。' :
    '。关系记录本身不授权执行新义务。按当前日期与已送达资料独立决策，未来结果未知。');
}
