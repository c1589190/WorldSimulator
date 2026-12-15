import { type Amounts, type Id } from "../domain.js";
import { type ReservePolicy } from "../policies.js";

export interface TaxCode {
  /** 商品流转/消费税率：按商品 ID 配置 */
  sales_tax_by_good?: Amounts;
  /** 商品流转/消费税率：按商品层级（L1/L2/L3/industrial/strategic）配置 */
  sales_tax_by_tier?: Amounts;
  /** 企业当月实际净利润所得税率 (0..1) */
  corporate_profit_tax: number;
  /** 富裕住户超额财产月税率 (0..1)，仅对超过生计安全垫的净流动/金融财富征收 */
  wealth_tax_rate?: number;
  /** 商业囤积存货月税率 (0..1) */
  inventory_tax_rate?: number;
  /** 税款归属国库账户 ID */
  treasury_id: Id;
}

export type BudgetLine = {
  /** 尚待履行的自动恢复义务，最后一个适用月结算完立即移除。 */
  cap_term?: { last_month:number; restore_cap:number };
} & (
  | {
      kind: "military_upkeep";
      priority: number;
      monthly_cap: number;
      pay_per_personnel: number;
      supply_goods?: Amounts;
    }
  | {
      kind: "public_service";
      priority: number;
      monthly_cap: number;
      recipient_unit_ids: Id[];
    }
  | {
      kind: "social_transfer";
      priority: number;
      monthly_cap: number;
      max_l1_satisfaction: number;
      per_capita_amount: number;
    }
  | {
      kind: "procurement";
      priority: number;
      monthly_cap: number;
      good_id: Id;
      qty: number;
      max_price: number;
      delivery_months: number;
      to_reserve?: boolean;
    }
  | {
      kind: "public_works";
      application?: import("../administration.js").WorksApplication;
      priority: number;
      monthly_cap: number;
      contractor_id: Id;
      target_link_id?: Id;
      capacity_gain_per_unit?: number;
      good_id?: Id;
      qty?: number;
      max_price?: number;
      wage_transfer_pop_id?: Id;
      wage_share?: number;
    }
  | {
      kind: "local_grant";
      priority: number;
      monthly_cap: number;
      commitment_id: Id;
    });

export interface StandingBudget {
  budget_id: Id;
  enacted_case_id: Id | null;
  legislative_matter_id?: Id;
  effective_from_month: number;
  expires_after_month: number | null;
  treasury_id: Id;
  /** 法定国债存量上限（本币） */
  debt_ceiling: number;
  /** 目标国库周转现金缓冲月数（默认 1） */
  target_cash_buffer_months?: number;
  /** 月度常态支出项，按 priority 从小到大执行 */
  lines: BudgetLine[];
}

export interface SovereignBond {
  bond_id: Id;
  issuer_treasury_id: Id;
  holder_id: Id;
  currency: Id;
  principal: number;
  /** 月票息率 */
  coupon_rate: number;
  issued_month: number;
  maturity_month: number;
  overdue_months: number;
}

export interface CentralBankState {
  issuer_org_id: Id;
  /** 央行政策基准月利率 */
  policy_rate: number;
  /** 是否开启最后贷款人贴现窗 */
  discount_window_enabled: boolean;
  /** 贴现窗合格抵押品折价率 (0..1) */
  lolr_collateral_haircut: number;
  /** 每月贴现窗最高再贷款额度 */
  lolr_monthly_limit: number;
  /** 商业银行法定准备金率下限 */
  min_reserve_ratio: number;
  /** 是否实行法定存款保险 */
  deposit_insurance: boolean;
  /** 每季度央行获准直接购债发行基础货币上限 */
  monetization_limit_per_quarter: number;
  /** 汇率制度 */
  fx_regime: "floating" | "managed" | "fixed";
  /** 管理浮动目标区间 */
  fx_band?: { lower: number | null; upper: number | null };
}

export interface MarketRegulation {
  minimum_wages: Amounts;
  wage_priority_zones?: Id[];
  /** 集体协商权重 (0..1)，按比例对冲雇主买方垄断 HHI_labor */
  collective_bargaining_weight?: number;
  ltv_limit?: number;
  ban_inventory_investment?: boolean;
  ban_portfolio_exchange?: boolean;
  /** 行业集合体强制公开供给比例 (org_id -> competitive_share 0..1) */
  open_offer_shares?: Amounts;
  /** 公共平价出货主体清单（如国有控股机构在 control_blocks 中放弃垄断惜售） */
  public_pricing_owners?: Id[];
  reserve_rules?: ReservePolicy[];
}

export interface CountryEconomicRegime {
  pending_fiscal?: import("../period-state.js").FiscalChange[];
  country_id: Id;
  tax_code: TaxCode;
  budget: StandingBudget | null;
  central_bank: CentralBankState;
  regulation: MarketRegulation;
  sovereign_bonds: Record<Id, SovereignBond>;
  sovereign_default_month?: number;
  /** 国有控股主体 ID（可参与破产资产竞购与混合持股，如 IRI） */
  state_holding_org_id?: Id;
  /** 国债发行序号 */
  next_bond_seq?: number;
}

export type ZoneSatisfactionSnapshot = {
  readonly public_satisfaction: number;
  readonly l1_satisfaction: number;
  readonly l2_satisfaction: number;
  readonly unemployment_rate: number;
  readonly price_index: number;
  readonly unrest: number;
  readonly primary_drag: string;
};

export interface CountryFiscalSnapshot {
  country_id: Id;
  month: number;
  currency: Id | null;
  tax_sales: number;
  tax_corporate: number;
  tax_wealth: number;
  tax_inventory: number;
  tax_tariff: number;
  tax_total: number;
  spend_military: number;
  spend_public_service: number;
  spend_social_transfer: number;
  spend_procurement: number;
  spend_public_works: number;
  spend_local_grant: number;
  spend_debt_interest: number;
  spend_total: number;
  fiscal_balance: number;
  fiscal_shortfall: number;
  /** 主权核算第 3 版起，仅在债限阻止全部或部分拍卖时记录可发行金额的差额。 */
  bonds_ceiling_blocked?: number;
  bonds_requested: number;
  bonds_sold_market: number;
  bonds_sold_cb: number;
  bonds_unsubscribed: number;
  sovereign_debt_outstanding: number;
  sovereign_defaulted: number;
  lolr_issued: number;
  suspended_banks: number;
  avg_l1_satisfaction: number;
  avg_l2_satisfaction?: number;
  avg_public_satisfaction?: number;
  avg_unrest?: number;
  unemployment_rate: number;
  avg_price_index: number;
  zone_satisfaction?: Readonly<Record<Id, ZoneSatisfactionSnapshot>>;
}
