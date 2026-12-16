import { type Id } from "@worldsim/core";
import type { WorkbenchMeasurements } from "../contracts.js";
import { receivedPosition } from "../support-briefing.js";
import { inspectBudgetLine } from '@worldsim/core';
import { decisionCommandSchema, structuredCommandAction, structuredFieldIssues, type StructuredDecisionCommand } from "../decision-preflight.js";
import { RuntimeError } from "../visibility.js";
import { CampaignStore } from "../store.js";
import type { IdentityAccess } from "../identity/access.js";
import type { CommunicationWindows } from "../communication/windows.js";
import type { BriefingMessages } from "../briefing/messages.js";

interface Dependencies {
  readonly measurements: () => WorkbenchMeasurements | undefined;
  readonly store: CampaignStore;
  readonly identityAccess: Pick<IdentityAccess, "withSeat">;
  readonly communicationWindows: Pick<CommunicationWindows, "mailWindow">;
  readonly briefingMessages: Pick<BriefingMessages, "notice">;
}

export class DecisionPreflight {
  constructor(private readonly deps: Dependencies) {}

  preflightDecision(token: string, base: string, proposed: Record<string, unknown>) {
    return this.deps.identityAccess.withSeat(token, binding => this.inspect(binding, base, proposed));
  }

  inspect(binding: import("../store.js").Row, base: string, proposed: Record<string, unknown>) {
      const branch = String(binding.branch);
      const window = this.deps.communicationWindows.mailWindow(branch);
      const packet = window?.phase === "decision" ? this.deps.briefingMessages.notice(binding, window.id)?.payload.packet : undefined;
      if (!packet) throw new RuntimeError("ERR_SCOPE");
      if (packet.base_node_hash !== base) return { status: "invalid_fields",
        issues: [{ field: "base_node_hash", issue: "请使用本轮实发行动简报的节点哈希" }] };
      const parsed = decisionCommandSchema.safeParse(proposed);
      if (!parsed.success) return { base_node_hash: base, status: "invalid_fields",
        issues: parsed.error.issues.map(issue => ({ field: issue.path.join("."), issue: issue.message })) };
      const command: StructuredDecisionCommand = parsed.data;
      const action = structuredCommandAction(command);
      const actionGrants = (packet.views.mandates ?? []).filter(row => {
        const grant = row.value as { action?: string; principal_id?: string; target?: string };
        return grant.action === action && (!["record_support","record_outreach","political_commitment"].includes(action) ||
          grant.principal_id === grant.target);
      });
      const targetGrants = actionGrants.filter(row => (row.value as { target?: string }).target === command.target_id);
      const grants = targetGrants.filter(row => !command.mandate_id || command.mandate_id === row.id);
      if (!grants.length) return {
        status: "unpermitted_action", issues: [{
          field: !actionGrants.length ? "op_type" : !targetGrants.length ? "target_id" : "mandate_id",
          issue: "条款未匹配本席实发授权。请从该动作的授权选择目标和授权编号",
        }],
        available_grants: actionGrants.slice(0, 20).map(row => ({ mandate_id: row.id, target_id: (row.value as { target: string }).target })),
      };
      const knownAccounts = packet.views.accounts ?? [];
      const parties = command.op_type === "TransferMoney" || command.op_type === "TransferInventory" ||
        command.op_type === "ReserveCommitment" || command.op_type === "PayCommitment" || command.op_type === "ReleaseCommitment"
        ? [command.payload.recipient] : [];
      const hiddenSource = parties.length > 0 && !knownAccounts.some(row => row.id === command.target_id);
      if (hiddenSource && !packet.political_identity) return { status: "unpermitted_action",
        issues: [{ field: "target_id", issue: "付款或发货账户未出现在本席实发账目中" }] };
      const currencies = new Set(knownAccounts.flatMap(({ value }) => {
        const account = value as { currency?: string };
        return account.currency ? [account.currency] : [];
      }));
      const issues = structuredFieldIssues(command);
      if (command.op_type === "RecordSupport") {
        if (!receivedPosition(packet, command.payload, command.target_id)) {
          issues.push({ field: "payload.responds_to", issue: "请引用实收的其他主体同议题、同对象正式立场" });
        }
        if (command.payload.contribute && command.payload.stance !== "support") {
          issues.push({ field: "payload.contribute", issue: "只有正式支持可以声明愿意投入资源" });
        }
      }
      if (command.op_type === "RecordOutreach") {
        const p = command.payload;
        const resources = packet.support?.resources?.filter(row => row.subject === command.target_id) ?? [];
        const matched = resources.find(row => row.id === p.channel && row.kind !== "hours" &&
          resources.some(crew => crew.id === p.crew && crew.kind === "hours" && crew.month === row.month));
        if (!matched) issues.push({ field: "payload.channel", issue: "本期未获发匹配的渠道和同期工时资料" });
        if (!p.position && (matched?.requires_position || resources.some(r => r.id === p.crew && r.requires_position))) {
          issues.push({ field: "payload.position", issue: "请引用主体明确愿意投入的正式支持编号" });
        }
        if (matched?.kind === "print" && (!p.payment_request || !p.service_record)) {
          issues.push({ field: "payload.payment_request", issue: "印刷活动须提交实付和服务凭据" });
        }
        if (p.unique > p.contacts) issues.push({ field: "payload.unique", issue: "实际人数不能超过人次" });
      }
      if ("commitment_id" in command.payload) {
        const { commitment_terms: terms, maximum } = grants[0]!.value as { commitment_terms?: Record<string, unknown>; maximum?: number };
        const p: Record<string, unknown> = command.payload;
        if (!terms || Object.entries(terms).some(([key, value]) => key in p && p[key] !== value) ||
          (command.currency && command.currency !== p.currency) || (maximum !== undefined && command.payload.qty > maximum)) {
          issues.push({ field: "payload", issue: "申请与实发出资条款或额度不符" });
        }
      }
      if (command.currency && !currencies.has(command.currency) &&
        !Object.values(packet.map?.markets ?? {}).some(m => m.currency === command.currency)) {
        issues.push({ field: "currency", issue: "币种未出现在本席实发市场和账目中" });
      }
      const goods = new Set(Object.values(packet.map?.markets ?? {}).flatMap(m => Object.keys(m.prices ?? {})));
      const chosenGood = command.op_type === "TransferInventory" ? command.payload.good :
        command.op_type === "UpdateBudgetLine" ? command.payload.good_id : undefined;
      const commodityKeys = command.op_type === "SetTariff" ? Object.keys(command.payload.goods ?? {}) :
        command.op_type === "SetTaxRates" ? Object.keys(command.payload.sales_tax_by_good ?? {}) :
        command.op_type === "SetMarketDecree" ? [...Object.keys(command.payload.price_caps ?? {}), ...Object.keys(command.payload.ration_tiers ?? {}),
          ...Object.keys(command.payload.tax_code?.sales_tax_by_good ?? {})] : chosenGood ? [chosenGood] : [];
      if (commodityKeys.some(good => !goods.has(good) && !knownAccounts.some(({ value }) =>
        Object.hasOwn((value as { inventory?: object }).inventory ?? {}, good)))) {
        issues.push({ field: "payload", issue: "有商品编号未出现在本席实发市场和账目中" });
      }
      const knownUnit = chosenGood ? this.deps.measurements()?.good_units?.[chosenGood] : undefined;
      if (knownUnit && command.unit && knownUnit !== command.unit) issues.push({ field: "unit", issue: "单位与实发商品口径不符" });
      const currency = command.op_type === "SetMarketDecree" ? packet.map?.markets[command.target_id]?.currency :
        (knownAccounts.find(row => row.id === command.target_id)?.value as { currency?: Id } | undefined)?.currency ??
        (currencies.size === 1 ? [...currencies][0] : undefined);
      if (currency && command.currency && currency !== command.currency) issues.push({ field: "currency", issue: "币种与已知账目口径不符" });
      const funding = command.op_type === "UpdateBudgetLine" && command.payload.qty !== undefined && command.payload.max_price !== undefined
        ? { monthly_cap: command.payload.monthly_cap, qty_times_limit_price: command.payload.qty * command.payload.max_price,
          currency, quantity_basis: "engine_unit", price_basis: "per_engine_unit", periodicity: "monthly" } : undefined;
      if (funding && !Number.isFinite(funding.qty_times_limit_price)) issues.push({ field: "payload.qty", issue: "数量与限价的乘积超出数值范围" });
      const account = knownAccounts.find(row => row.id === command.target_id)?.value as { cash?: number; currency?: Id } | undefined;
      const warnings: string[] = [];
      if (hiddenSource) warnings.push("本席仅获发相应执行授权，未获发付款或发货账户的账目，余额和库存由正式结算核对。");
      let current:Record<string,unknown> | undefined;
      if (command.op_type === "UpdateBudgetLine") {
        const budget = this.deps.store.lookupNode(base)?.snapshot.state_economy?.[command.target_id]?.budget;
        const p = command.payload;
        if (budget && knownAccounts.some(row => row.id === budget.treasury_id)) {
          const {line,issue} = inspectBudgetLine(budget,p);
          if (issue) issues.push(issue);
          if (line) current = {monthly_cap:line.monthly_cap,priority:line.priority,
            ...(line.kind === "social_transfer" && {per_capita_amount:line.per_capita_amount,max_l1_satisfaction:line.max_l1_satisfaction}),
            ...(line.cap_term && {cap_term:line.cap_term})};
          if (line?.cap_term || p.duration_months !== undefined && !line)
            issues.push({field:"payload.duration_months",issue:"请指定尚无临时上限的现有预算科目"});
          if (p.kind === "public_works" && p.monthly_cap > 0 &&
              (p.contractor_id === budget.treasury_id || !p.contractor_id && line?.kind !== "public_works"))
            issues.push({field:"payload.contractor_id",issue:"新增公共工程须有明确承包方，不能填国库本身"});
        }
        warnings.push("月度预算上限不会保证足额付款。只改上限不改变受益人和人均标准。临时上限写 duration_months，含首月。");
      }
      if (command.op_type === "SetPolicyRate" || command.op_type === "SetTaxRates") {
        // 只披露本席已经获发国库账目的国家、所申请的具体字段。赋值始终具有业务含义。
        const regime = this.deps.store.lookupNode(base)?.snapshot.state_economy?.[command.target_id];
        if (regime?.budget && knownAccounts.some(row => row.id === regime.budget!.treasury_id)) {
          const actual = command.op_type === "SetPolicyRate" ? regime.central_bank : regime.tax_code;
          current = Object.fromEntries(Object.keys(command.payload).map(key => [key,Reflect.get(actual,key) ?? null]));
        }
        if (Object.values(command.payload).includes(0)) warnings.push("零值会将相应政策改为零。维持现状请使用 maintain 并去掉 structured。");
      }
      if (funding && funding.qty_times_limit_price > funding.monthly_cap) {
        warnings.push("按限价买足目标数量的金额高于月度科目总上限。实际成交可能受资金或供给限制。");
      }
      if (parties.some(id => !knownAccounts.some(row => row.id === id))) {
        warnings.push("收方资料未在本席简报中公开，身份和收付条件由正式裁定核对。");
      }
      if ((command.op_type === "ReserveCommitment" || command.op_type === "TransferMoney") &&
        account && "spendable" in account && typeof account.spendable === "number" && command.payload.qty > account.spendable) {
        warnings.push("申请超过已知可处分余额，已有占用不得重复支用。");
      }
      if (command.op_type === "TransferMoney" && typeof account?.cash === "number" && command.payload.qty > account.cash) {
        warnings.push("请求超过本席实发时的现金余额。支付与融资由正式结算确定。");
      }
      return { base_node_hash: base, status: issues.length ? "invalid_fields" : "ready_for_review", command, issues,
        warnings, mandate_ids: grants.map(row => row.id), currency, good_unit: knownUnit, ...(current && { current }),
        ...(funding && Number.isFinite(funding.qty_times_limit_price) ? { funding } : {}) };
  }
}
