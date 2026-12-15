import { type WorldState } from "../snapshot.js";
import { type Id, type Pop } from "../domain.js";
import { type CountryFiscalSnapshot, type ZoneSatisfactionSnapshot } from "./contracts.js";
import { type Journal } from "../ledger.js";
import { type MarketMonthlyReport, hasMarketDecrees } from "../market-decree.js";
import { orderedKeys, orderedValues, amount, sumAmounts, population, QUANTITY_EPSILON } from "../state.js";

/** Finalize monthly fiscal & macro-political feedback snapshots and store them in `world.fiscal_reports`. */
export function finalizeFiscalSnapshots(
  world: WorldState, trackers: Map<Id, CountryFiscalSnapshot>, journal: Journal,
  marketTrackers?: Map<Id, MarketMonthlyReport>,
  sovereignVersion: 1 | 2 = 2,
): void {
  if (world.economy_month === undefined) return;
  if (marketTrackers?.size && hasMarketDecrees(world)) {
    const mReports = world.market_reports ??= [];
    for (const zoneId of orderedKeys(world.market_zones)) {
      const mt = marketTrackers.get(zoneId);
      if (mt) mReports.push({ ...mt, turnover_by_currency: { ...mt.turnover_by_currency } });
    }
  }
  const regimes = world.state_economy;
  if (!regimes || !trackers.size) return;
  for (const event of journal) {
    if (event.type !== "money" || event.category !== "tariff" || !event.payee) continue;
    const recipient = world.actors[event.payee];
    const tracker = recipient ? trackers.get(recipient.country_id) : undefined;
    if (tracker) tracker.tax_tariff += event.qty;
  }
  const reports = world.fiscal_reports ??= [];
  for (const countryId of orderedKeys(regimes)) {
    const regime = regimes[countryId]!;
    const t = trackers.get(countryId)!;
    t.tax_total = t.tax_sales + t.tax_corporate + t.tax_wealth + t.tax_inventory + t.tax_tariff;
    t.spend_total = t.spend_military + t.spend_public_service + t.spend_social_transfer +
      t.spend_procurement + t.spend_public_works + t.spend_local_grant + t.spend_debt_interest;
    t.fiscal_balance = t.tax_total - t.spend_total;
    const bonds = orderedValues(regime.sovereign_bonds);
    if (sovereignVersion === 1) {
      t.sovereign_debt_outstanding = bonds.reduce((s, b) => s + b.principal, 0) +
        amount(world.actors[regime.tax_code.treasury_id]?.public_debt ?? {}, regime.central_bank.issuer_org_id);
    } else {
      // 逐券发行与直接发行都已过入国库负债。每一国库只汇总一次，持有人镜像由守恒审计核对。
      const treasuries = new Set([regime.tax_code.treasury_id, ...bonds.map(b => b.issuer_treasury_id)]);
      if (regime.budget) treasuries.add(regime.budget.treasury_id);
      for (const id of treasuries) t.sovereign_debt_outstanding += sumAmounts(world.actors[id]?.public_debt ?? {});
    }
    t.suspended_banks = orderedValues(world.actors).filter(a => a.actor_type === "credit_pool" && a.country_id === countryId && a.liquidity_suspended).length;

    const pops = orderedValues(world.actors).filter((a): a is Pop => a.actor_type === "pop" && a.country_id === countryId);
    const totalPop = pops.reduce((s, p) => s + population(p), 0);
    t.avg_l1_satisfaction = totalPop > 0 ? pops.reduce((s, p) => s + population(p) * p.l1_satisfaction, 0) / totalPop : 1;
    t.avg_l2_satisfaction = totalPop > 0
      ? pops.reduce((s, p) => s + population(p) * (p.l2_satisfaction ?? p.l1_satisfaction), 0) / totalPop
      : 1;
    t.avg_public_satisfaction = totalPop > 0
      ? pops.reduce((s, p) => s + population(p) * (p.public_satisfaction ?? p.l1_satisfaction), 0) / totalPop
      : 1;
    t.avg_unrest = totalPop > 0 ? pops.reduce((s, p) => s + population(p) * p.unrest, 0) / totalPop : 0;

    const laborPops = pops.filter(p => p.participation_rate > QUANTITY_EPSILON);
    const active = laborPops.reduce((s, p) => s + sumAmounts(p.alloc_active_labor), 0);
    const laborForce = laborPops.reduce(
      (s, p) => s + (sumAmounts(p.alloc_active_labor) + sumAmounts(p.alloc_idle_domestic)) * p.participation_rate,
      0,
    );
    t.unemployment_rate = laborForce > QUANTITY_EPSILON ? Math.max(0, 1 - active / laborForce) : 0;

    const zones = orderedValues(world.market_zones).filter(z => z.country_id === countryId);
    let ratioSum = 0;
    let ratioCount = 0;
    const zoneSat: Record<Id, ZoneSatisfactionSnapshot> = {};
    for (const z of zones) {
      const opening = z.price_history[0] ?? z.prices;
      let zRatioSum = 0;
      let zRatioCount = 0;
      for (const goodId of orderedKeys(z.prices)) {
        const openP = amount(opening, goodId);
        const curP = amount(z.prices, goodId);
        if (openP > QUANTITY_EPSILON && curP > QUANTITY_EPSILON) {
          const ratio = curP / openP;
          ratioSum += ratio;
          ratioCount++;
          zRatioSum += ratio;
          zRatioCount++;
        }
      }
      const zPops = pops.filter(p => p.market_zone_id === z.id);
      const zPopTotal = zPops.reduce((s, p) => s + population(p), 0);
      const zL1 = zPopTotal > 0 ? zPops.reduce((s, p) => s + population(p) * p.l1_satisfaction, 0) / zPopTotal : 1;
      const zL2 = zPopTotal > 0
        ? zPops.reduce((s, p) => s + population(p) * (p.l2_satisfaction ?? p.l1_satisfaction), 0) / zPopTotal
        : 1;
      const zPub = zPopTotal > 0
        ? zPops.reduce((s, p) => s + population(p) * (p.public_satisfaction ?? p.l1_satisfaction), 0) / zPopTotal
        : 1;
      const zUnrest = zPopTotal > 0 ? zPops.reduce((s, p) => s + population(p) * p.unrest, 0) / zPopTotal : 0;
      const zLaborPops = zPops.filter(p => p.participation_rate > QUANTITY_EPSILON);
      const zActive = zLaborPops.reduce((s, p) => s + sumAmounts(p.alloc_active_labor), 0);
      const zLf = zLaborPops.reduce(
        (s, p) => s + (sumAmounts(p.alloc_active_labor) + sumAmounts(p.alloc_idle_domestic)) * p.participation_rate,
        0,
      );
      const zUnemp = zLf > QUANTITY_EPSILON ? Math.max(0, 1 - zActive / zLf) : 0;
      const zPriceIdx = zRatioCount > 0 ? zRatioSum / zRatioCount : 1;

      const driverPairs: [string, number][] = zPopTotal > 0 ? [
        ["l1_subsistence", zPops.reduce((s, p) => s + population(p) * (p.satisfaction_drivers?.l1 ?? p.l1_satisfaction), 0) / zPopTotal],
        ["l2_consumption", zPops.reduce((s, p) => s + population(p) * (p.satisfaction_drivers?.l2 ?? p.l2_satisfaction ?? p.l1_satisfaction), 0) / zPopTotal],
        ["unemployment", zPops.reduce((s, p) => s + population(p) * (p.satisfaction_drivers?.employment ?? 1), 0) / zPopTotal],
        ["purchasing_power", zPops.reduce((s, p) => s + population(p) * (p.satisfaction_drivers?.purchasing_power ?? 1), 0) / zPopTotal],
        ["financial_stability", zPops.reduce((s, p) => s + population(p) * (p.satisfaction_drivers?.financial_stability ?? 1), 0) / zPopTotal],
      ] : [];
      driverPairs.sort((a, b) => a[1] - b[1]);
      const primaryDrag = driverPairs[0] && driverPairs[0][1] < 0.78 ? driverPairs[0][0] : "stable";

      z.public_satisfaction = Number(zPub.toFixed(4));
      z.l2_satisfaction = Number(zL2.toFixed(4));
      z.unemployment_rate = Number(zUnemp.toFixed(4));
      z.unrest = Number(zUnrest.toFixed(4));
      zoneSat[z.id] = {
        public_satisfaction: z.public_satisfaction,
        l1_satisfaction: Number(zL1.toFixed(4)),
        l2_satisfaction: z.l2_satisfaction,
        unemployment_rate: z.unemployment_rate,
        price_index: Number(zPriceIdx.toFixed(4)),
        unrest: z.unrest,
        primary_drag: primaryDrag,
      };
    }
    t.zone_satisfaction = zoneSat;
    t.avg_price_index = ratioCount > 0 ? ratioSum / ratioCount : 1;
    reports.push({ ...t });
  }
}
