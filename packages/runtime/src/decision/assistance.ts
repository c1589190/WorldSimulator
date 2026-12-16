import { z } from 'zod';
import { digest, type CampaignStore, type Row } from '../store.js';
import type { Communications } from '../communications.js';
import type { IdentityAccess } from '../identity/access.js';
import type { BriefingMessages } from '../briefing/messages.js';
import { RuntimeError } from '../visibility.js';
import type { DecisionPreflight } from './preflight.js';
import type { DecisionIntake } from './intake.js';
import { orderList, orderItems } from '../decision-intent.js';
import { modelSourceSchema } from '../adjudication-schema.js';
import { decisionCommandSchema } from '../decision-preflight.js';

const id = z.string().min(1).max(160);
const scope = z.strictObject({ round_id: id, topic: id });
export const conversation = scope;
export const message = scope.extend({ request_id: id, text: z.string().min(1).max(256000),
  part: z.strictObject({index:z.number().int().min(1).max(64),total:z.number().int().min(2).max(64)}).optional() });
export const confirmation = scope.extend({ version: id, choice: z.number().int().nonnegative(),
  model_source: modelSourceSchema.optional(), selected:z.array(z.number().int().nonnegative()).min(1).max(200).optional() });
const proposal = z.strictObject({ request_id: id, version: id, options: z.array(z.strictObject({
  orders: orderList.nonempty(), groups:z.array(id).max(200).optional(), commands: z.array(z.record(z.string(), z.unknown()).nullable()).max(200).optional(),
})).min(1).max(12) });
type Scope = z.infer<typeof scope>;
const translationFailure = z.strictObject({version:id, failure:z.enum(['invalid_translation','request_failed'])});
type Proposal = z.infer<typeof proposal> | z.infer<typeof translationFailure>;

export class Assistance {
  constructor(private readonly store: CampaignStore, private readonly access: IdentityAccess,
    private readonly communication: Communications, private readonly messages: BriefingMessages,
    private readonly preflight: DecisionPreflight, private readonly intake: DecisionIntake,
    private readonly now: () => string, private readonly notify: () => void) {}

  private context(binding: Row, input: Scope) {
    const round = this.store.currentRound(String(binding.branch));
    if (!round || round.round_id !== input.round_id) throw new RuntimeError('ERR_STALE_ROUND');
    if (round.frozen_at !== null || this.now() >= String(round.deadline)) throw new RuntimeError('ERR_FROZEN');
    const packet = this.messages.notice(binding, input.round_id)?.payload.packet;
    if (!packet || packet.round_id !== input.round_id) throw new RuntimeError('ERR_SCOPE');
    const key = [input.round_id, packet.seat_id, String(binding.token_hash), input.topic];
    const rows = this.store.rows(`SELECT actor,request_id,request_hash,body,version FROM assistance_events
      WHERE round_id=? AND seat=? AND operator_hash=? AND topic=? ORDER BY seq`, ...key);
    const latest = rows.at(-1);
    const append = (actor: string, request: string, data: unknown, build: () => unknown) => {
      const hash = digest(data);
      const prior = rows.find(row => row.actor === actor && row.request_id === request);
      if (prior) {
        if (prior.request_hash !== hash) throw new RuntimeError('ERR_WORKFLOW');
        return { version: String(prior.version) };
      }
      const body = JSON.stringify(build());
      const version = digest([key, latest?.version ?? null, actor, request, hash, body]);
      this.store.run(`INSERT INTO assistance_events(round_id,seat,operator_hash,topic,actor,request_id,request_hash,body,version,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`, ...key, actor, request, hash, body, version, this.now());
      return { version };
    };
    const history = () => {
      const events = rows.filter(row=>row.actor!=='part').map(row => ({actor: row.actor, version: row.version, body: JSON.parse(String(row.body))}));
      if (latest?.actor === 'part') {
        const {request_id,part} = JSON.parse(String(latest.body));
        const received = new Set(rows.filter(r=>r.actor==='part').map(r=>JSON.parse(String(r.body)))
          .filter(p=>p.request_id===request_id).map(p=>p.part.index));
        const missing = Array.from({length:part.total},(_,i)=>i+1).filter(i=>!received.has(i));
        events.push({actor:'part',version:latest.version,body:{request_id,missing}});
      }
      return events;
    };
    return { packet, latest, append, rows, history };
  }

  requireReview(host: string, branch: string, roundId: string) {
    return this.store.transaction(() => {
      this.access.host(host);
      const round = this.store.currentRound(branch);
      if (round?.round_id !== roundId || round.frozen_at) throw new RuntimeError('ERR_STALE_ROUND');
      this.store.run('INSERT OR IGNORE INTO intake_reviews(round_id) VALUES(?)',roundId);
      return {round_id:roundId};
    });
  }

  progress(host: string, branch: string) {
    return this.store.transaction(() => {
      this.access.host(host);
      const round = this.store.currentRound(branch);
      if (!round) throw new RuntimeError('ERR_STALE_ROUND');
      const id = String(round.round_id);
      const review = this.store.row('SELECT current_digest,approved_digest FROM intake_reviews WHERE round_id=?',id);
      const seats = this.store.rows(`SELECT b.seat, s.content_hash, json_extract(s.decision_json,'$.submission_status') AS submitted,
        json_array_length(s.decision_json,'$.items') AS items, f.failure_json, e.actor, e.version,
        (SELECT count(*) FROM decision_returns d WHERE d.round_id=b.round_id AND d.seat=b.seat) AS revisions
        FROM briefings b LEFT JOIN submissions s USING(round_id,seat) LEFT JOIN seat_attempt_failures f USING(round_id,seat)
        LEFT JOIN assistance_events e ON e.seq=(SELECT max(seq) FROM assistance_events a
          JOIN seat_operator_bindings o ON o.token_hash=a.operator_hash AND o.branch=? AND o.seat=b.seat
          WHERE a.round_id=b.round_id AND a.seat=b.seat)
        WHERE b.round_id=? ORDER BY b.seat`,branch,id).map(row => ({
          seat_id:row.seat, status:row.submitted ?? (row.actor==='part' ? 'incomplete' : row.actor==='translation_failed' ? 'translation_failed' : row.actor==='ga' ? 'awaiting_confirmation' : row.failure_json ? 'failed'
            : row.actor==='dm' ? 'awaiting_ga' : row.revisions ? 'returned' : 'absent'),
          items:row.items, revisions:row.revisions, version:row.content_hash ?? row.version,
          ...(!row.submitted && row.failure_json && {failure:JSON.parse(String(row.failure_json))}),
        }));
      return {round_id:id, frozen:!!round.frozen_at, review:review ?? null, seats};
    });
  }

  read(token: string, input: Scope) {
    return this.access.withSeat(token, binding => this.context(binding, scope.parse(input)).history());
  }

  send(token: string, input: z.infer<typeof message>) {
    const data = message.parse(input);
    const result = this.access.withSeat(token, binding => {
      const ctx = this.context(binding,data);
      const {part,request_id,text} = data;
      const active = ctx.latest?.actor==='part' && JSON.parse(String(ctx.latest.body));
      if (active && active.request_id!==request_id) throw new RuntimeError('ERR_WORKFLOW');
      if (!part) {
        if (active) throw new RuntimeError('ERR_WORKFLOW');
        return ctx.append('dm',request_id,text,()=>({text}));
      }
      if (part.index>part.total || text.length>8000) throw new RuntimeError('ERR_INVALID_INPUT');
      const pieces = new Map<number,string>();
      for (const row of ctx.rows) {
        if (row.actor!=='part') continue;
        const entry = JSON.parse(String(row.body));
        if (entry.request_id!==request_id) continue;
        if (entry.part.total!==part.total) throw new RuntimeError('ERR_WORKFLOW');
        pieces.set(entry.part.index,entry.text);
      }
      if (!pieces.size && ctx.rows.some(r=>r.actor==='dm' && r.request_id===request_id)) throw new RuntimeError('ERR_WORKFLOW');
      const saved = ctx.append('part',digest([request_id,part.index]),data,()=>data);
      pieces.set(part.index,text);
      const indexes = Array.from({length:part.total},(_,i)=>i+1);
      const missing = indexes.filter(i=>!pieces.has(i));
      if (missing.length) return {...saved,missing};
      const full = indexes.map(i=>pieces.get(i)).join('');
      return this.context(binding,data).append('dm',request_id,full,()=>({text:full}));
    });
    this.notify();
    return result;
  }

  // Only this frozen capability crosses the GM → GA boundary. Recheck the assignment on every call.
  grant(host: string, branch: string, seat: string, input: Scope) {
    this.access.host(host);
    const target = scope.parse(input);
    const current = () => {
      const binding = this.communication.binding(branch, seat);
      if (!binding || !this.access.liveBinding(binding)) throw new RuntimeError('ERR_SCOPE');
      return binding;
    };
    const owner = current().token_hash;
    const use = <T>(fn: (ctx: ReturnType<Assistance['context']>, binding: Row) => T) => this.store.transaction(() => {
      const binding = current();
      if (binding.token_hash !== owner) throw new RuntimeError('ERR_SCOPE');
      return fn(this.context(binding, target), binding);
    });
    use(ctx => { if (!ctx.latest) throw new RuntimeError('ERR_SCOPE'); });
    return Object.freeze({
      role: 'ga' as const,
      history: () => use(ctx => ctx.history()),
      prepare: (input: Proposal) => {
        if ('failure' in input) {
          const data = translationFailure.parse(input);
          const result = use(({append,latest})=>append('translation_failed',data.version,data,()=>{
            if (latest?.version!==data.version || !['dm','translation_failed'].includes(String(latest.actor))) {
              throw new RuntimeError('ERR_WORKFLOW');
            }
            return {reason:data.failure};
          }));
          this.notify();
          return result;
        }
        const data = proposal.parse(input);
        const result = use(({append, latest, packet}, binding) => append('ga', data.request_id, data, () => {
          if (latest?.version !== data.version || latest.actor === 'confirmed' || latest.actor === 'part') throw new RuntimeError('ERR_WORKFLOW');
          return { instruction: '请本人比较各项预检结果和限制并决定是否送审。争议请直接交总主持。',
            options: data.options.map(({orders, commands, groups}) => {
              if ((commands && commands.length !== orders.length) || (groups && groups.length !== orders.length)) throw new RuntimeError('ERR_INVALID_INPUT');
              return { orders, groups, checks: orders.map((_, i) => {
                const command = commands?.[i];
                return command ? this.preflight.inspect(binding, packet.base_node_hash, command) : null;
              }) };
            }) };
        }));
        this.notify();
        return result;
      },
    });
  }

  confirm(token: string, input: z.infer<typeof confirmation>) {
    const data = confirmation.parse(input);
    const result = this.access.withSeat(token, binding => {
      const { latest, packet, append } = this.context(binding, data);
      if (latest?.actor === 'confirmed' && latest.request_hash === digest(data)) {
        const receipt = JSON.parse(String(latest.body)) as {content_hash:string; submission_id:string; choice:number};
        if (!this.store.row('SELECT 1 FROM submissions WHERE round_id=? AND seat=? AND content_hash=?',
          data.round_id,packet.seat_id,receipt.content_hash)) throw new RuntimeError('ERR_WORKFLOW');
        return receipt;
      }
      if (latest?.actor !== 'ga' || latest.version !== data.version) throw new RuntimeError('ERR_WORKFLOW');
      const option = JSON.parse(String(latest.body)).options[data.choice];
      if (!option) throw new RuntimeError('ERR_INVALID_INPUT');
      const order = orderItems(orderList.parse(option.orders));
      const selected = new Set(data.selected ?? order.items.map((_,i)=>i));
      if (data.selected && (selected.size!==data.selected.length || data.selected.some(i=>i>=order.items.length))) {
        throw new RuntimeError('ERR_INVALID_INPUT');
      }
      const groups = new Set([...selected].map(i=>option.groups?.[i]));
      const items = order.items.flatMap((item, i) => {
        if (!selected.has(i)) {
          if (option.groups && groups.has(option.groups[i])) throw new RuntimeError('ERR_WORKFLOW');
          return [];
        }
        const check = option.checks[i];
        if (!check) return item;
        if (check.status !== 'ready_for_review') throw new RuntimeError('ERR_WORKFLOW');
        return {...item, structured: decisionCommandSchema.parse(check.command)};
      });
      const submission_id = digest([packet.briefing_id, data]);
      const content_hash = this.intake.submitBound(binding, { ...order, items, branch:packet.branch, turn:packet.turn,
        round_id:data.round_id, seat_id:packet.seat_id, base_node_hash:packet.base_node_hash,
        submission_id, ...(data.model_source && {model_source:data.model_source as import('../contracts.js').DecisionModelSource}),
        ...(packet.political_identity && {political_identity:packet.political_identity}) });
      const receipt = { content_hash, submission_id, choice: data.choice };
      append('confirmed', data.version, data, () => receipt);
      return receipt;
    });
    this.notify();
    return result;
  }
}
