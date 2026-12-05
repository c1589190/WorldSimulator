"""Per-tick SNA Social Accounting Tables, Household L1 Breakdown, and Micro-Level Conservation Auditing."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

from .models import (
    SKILL_ORDER,
    Actor,
    CommodityKind,
    ConservationLedger,
    CreditPool,
    Pop,
    ProductionUnit,
    WorldState,
)

EPS = 1e-9


@dataclass
class TickAccountant:
    """Collects exact per-actor, per-unit, per-zone, and L1 household telemetry during a single tick."""

    tick: int
    # Opening snapshots
    open_actor_liquid: Dict[str, float] = field(default_factory=dict)
    open_actor_inv: Dict[str, Dict[str, float]] = field(default_factory=dict)
    open_zone_prices: Dict[str, Dict[str, float]] = field(default_factory=dict)
    open_zone_stock: Dict[Tuple[str, str], float] = field(default_factory=dict)

    # Exact liquid-money flow journal per actor (used to assert per-actor cash-flow identity!)
    actor_cash_in: Dict[str, float] = field(default_factory=dict)
    actor_cash_out: Dict[str, float] = field(default_factory=dict)

    # Categorized SNA actor flows
    sales_revenue: Dict[str, float] = field(default_factory=dict)
    wage_income: Dict[str, float] = field(default_factory=dict)
    rent_claim_income: Dict[str, float] = field(default_factory=dict)
    interest_income: Dict[str, float] = field(default_factory=dict)
    transfer_income: Dict[str, float] = field(default_factory=dict)

    intermediate_purchases: Dict[str, float] = field(default_factory=dict)
    consumption_spend: Dict[str, float] = field(default_factory=dict)
    wage_paid: Dict[str, float] = field(default_factory=dict)
    rent_claim_paid: Dict[str, float] = field(default_factory=dict)
    interest_paid: Dict[str, float] = field(default_factory=dict)
    transfer_out: Dict[str, float] = field(default_factory=dict)
    capex_spend: Dict[str, float] = field(default_factory=dict)
    net_borrowing: Dict[str, float] = field(default_factory=dict)
    haircut_loss: Dict[str, float] = field(default_factory=dict)

    # Per-unit SNA production account accumulators
    unit_gross_output_val: Dict[str, float] = field(default_factory=dict)
    unit_intermediate_val: Dict[str, float] = field(default_factory=dict)
    unit_own_use_val: Dict[str, float] = field(default_factory=dict)
    unit_depreciation_val: Dict[str, float] = field(default_factory=dict)
    unit_wages_accrued: Dict[str, float] = field(default_factory=dict)
    unit_wages_paid: Dict[str, float] = field(default_factory=dict)
    unit_wages_arrears_paid: Dict[str, float] = field(default_factory=dict)
    unit_wages_new_arrears: Dict[str, float] = field(default_factory=dict)

    # Per-zone physical stock flow ledger: (zone_id, good_id) -> float
    zone_produced: Dict[Tuple[str, str], float] = field(default_factory=dict)
    zone_prod_consumed: Dict[Tuple[str, str], float] = field(default_factory=dict)
    zone_house_consumed: Dict[Tuple[str, str], float] = field(default_factory=dict)
    zone_mil_consumed: Dict[Tuple[str, str], float] = field(default_factory=dict)
    zone_spoilage: Dict[Tuple[str, str], float] = field(default_factory=dict)
    zone_service_poured: Dict[Tuple[str, str], float] = field(default_factory=dict)
    zone_service_expired: Dict[Tuple[str, str], float] = field(default_factory=dict)
    zone_salvage: Dict[Tuple[str, str], float] = field(default_factory=dict)
    zone_transit_out: Dict[Tuple[str, str], float] = field(default_factory=dict)
    zone_transit_in: Dict[Tuple[str, str], float] = field(default_factory=dict)
    zone_xzone_delta: Dict[Tuple[str, str], float] = field(default_factory=dict)

    # L1 household market breakdown: (pop_id, good_id) -> telemetry dict
    l1_market_records: Dict[Tuple[str, str], Dict[str, float]] = field(default_factory=dict)
    zone_sellable_l1: Dict[Tuple[str, str], float] = field(default_factory=dict)

    @classmethod
    def start_tick(cls, world: WorldState) -> "TickAccountant":
        acc = cls(tick=world.tick)
        for zid, mz in world.market_zones.items():
            acc.open_zone_prices[zid] = dict(mz.prices)
        for aid, a in world.actors.items():
            acc.open_actor_liquid[aid] = a.total_liquid_money()
            combined_inv: Dict[str, float] = {}
            for g, q in a.inventory.items():
                combined_inv[g] = combined_inv.get(g, 0.0) + q
            for g, q in a.isolated_reserves.items():
                combined_inv[g] = combined_inv.get(g, 0.0) + q
            acc.open_actor_inv[aid] = combined_inv
            for g, q in combined_inv.items():
                if g in world.commodities:
                    key = (a.market_zone_id, g)
                    acc.open_zone_stock[key] = acc.open_zone_stock.get(key, 0.0) + q
        for mf in world.military_forces.values():
            pop = world.actors.get(mf.pop_id)
            if pop is not None:
                for g, q in mf.equipment_stock.items():
                    if g in world.commodities:
                        key = (pop.market_zone_id, g)
                        acc.open_zone_stock[key] = acc.open_zone_stock.get(key, 0.0) + q
        return acc

    def register_new_actor(self, actor: Actor) -> None:
        if actor.id not in self.open_actor_liquid:
            self.open_actor_liquid[actor.id] = 0.0
            self.open_actor_inv[actor.id] = {}

    def record_money_transfer(
        self,
        payer: Actor,
        payee: Actor,
        amount: float,
        category: str = "other",
    ) -> None:
        if amount <= 1e-15:
            return
        if not isinstance(payer, CreditPool):
            self.actor_cash_out[payer.id] = self.actor_cash_out.get(payer.id, 0.0) + amount
        if not isinstance(payee, CreditPool):
            self.actor_cash_in[payee.id] = self.actor_cash_in.get(payee.id, 0.0) + amount

        if category == "market_trade":
            self.sales_revenue[payee.id] = self.sales_revenue.get(payee.id, 0.0) + amount
            if isinstance(payer, Pop):
                self.consumption_spend[payer.id] = self.consumption_spend.get(payer.id, 0.0) + amount
            else:
                self.intermediate_purchases[payer.id] = self.intermediate_purchases.get(payer.id, 0.0) + amount
        elif category == "wage":
            self.wage_income[payee.id] = self.wage_income.get(payee.id, 0.0) + amount
            self.wage_paid[payer.id] = self.wage_paid.get(payer.id, 0.0) + amount
        elif category == "claim":
            self.rent_claim_income[payee.id] = self.rent_claim_income.get(payee.id, 0.0) + amount
            self.rent_claim_paid[payer.id] = self.rent_claim_paid.get(payer.id, 0.0) + amount
        elif category == "loan_interest":
            self.interest_income[payee.id] = self.interest_income.get(payee.id, 0.0) + amount
            self.interest_paid[payer.id] = self.interest_paid.get(payer.id, 0.0) + amount
        elif category == "loan_repayment":
            self.net_borrowing[payer.id] = self.net_borrowing.get(payer.id, 0.0) - amount
        elif category == "capex":
            self.capex_spend[payer.id] = self.capex_spend.get(payer.id, 0.0) + amount
            self.sales_revenue[payee.id] = self.sales_revenue.get(payee.id, 0.0) + amount
        elif category == "freight":
            self.intermediate_purchases[payer.id] = self.intermediate_purchases.get(payer.id, 0.0) + amount
            self.sales_revenue[payee.id] = self.sales_revenue.get(payee.id, 0.0) + amount
        elif category == "tariff":
            self.rent_claim_paid[payer.id] = self.rent_claim_paid.get(payer.id, 0.0) + amount
            self.rent_claim_income[payee.id] = self.rent_claim_income.get(payee.id, 0.0) + amount
        elif category == "tuition":
            self.consumption_spend[payer.id] = self.consumption_spend.get(payer.id, 0.0) + amount
            self.sales_revenue[payee.id] = self.sales_revenue.get(payee.id, 0.0) + amount
        else:
            self.transfer_out[payer.id] = self.transfer_out.get(payer.id, 0.0) + amount
            self.transfer_income[payee.id] = self.transfer_income.get(payee.id, 0.0) + amount

    def record_loan_origination(self, borrower: Actor, amount: float) -> None:
        if amount <= 1e-15:
            return
        if not isinstance(borrower, CreditPool):
            self.actor_cash_in[borrower.id] = self.actor_cash_in.get(borrower.id, 0.0) + amount
        self.net_borrowing[borrower.id] = self.net_borrowing.get(borrower.id, 0.0) + amount

    def record_deposit_interest(self, depositor: Actor, amount: float) -> None:
        if amount <= 1e-15:
            return
        if not isinstance(depositor, CreditPool):
            self.actor_cash_in[depositor.id] = self.actor_cash_in.get(depositor.id, 0.0) + amount
        self.interest_income[depositor.id] = self.interest_income.get(depositor.id, 0.0) + amount

    def record_haircut(self, depositor: Actor, amount: float) -> None:
        if amount <= 1e-15:
            return
        if not isinstance(depositor, CreditPool):
            self.actor_cash_out[depositor.id] = self.actor_cash_out.get(depositor.id, 0.0) + amount
        self.haircut_loss[depositor.id] = self.haircut_loss.get(depositor.id, 0.0) + amount

    def record_zone_flow(self, bucket: Dict[Tuple[str, str], float], zone_id: str, good_id: str, qty: float) -> None:
        if abs(qty) <= EPS:
            return
        key = (zone_id, good_id)
        bucket[key] = bucket.get(key, 0.0) + qty

    def record_cross_zone_transfer(self, from_zone_id: str, to_zone_id: str, good_id: str, qty: float) -> None:
        if qty <= EPS or from_zone_id == to_zone_id:
            return
        self.record_zone_flow(self.zone_xzone_delta, from_zone_id, good_id, -qty)
        self.record_zone_flow(self.zone_xzone_delta, to_zone_id, good_id, qty)


def verify_micro_conservation(world: WorldState, acc: TickAccountant) -> Dict[str, float]:
    """Verify per-actor, per-contract, and per-zone conservation invariants (no global error cancellation!)."""
    # 1. Per-contract loan & deposit mirror sync + full-reserve vault coverage
    max_contract_err = 0.0
    for pool in world.credit_pools():
        # Check every loan contract belongs to a valid actor & sums match actor.loans[pool.id]
        by_borrower: Dict[str, float] = {}
        for lid, rec in pool.loans_out.items():
            assert rec.loan_id == lid, f"Loan key mismatch {lid} != {rec.loan_id}"
            assert rec.principal >= -1e-9, f"Negative loan principal on {lid}"
            by_borrower[rec.borrower_id] = by_borrower.get(rec.borrower_id, 0.0) + rec.principal
        all_borrowers = set(by_borrower.keys()) | {
            aid for aid, a in world.actors.items() if pool.id in a.loans and abs(a.loans[pool.id]) > 1e-12
        }
        for bid in all_borrowers:
            pool_sum = by_borrower.get(bid, 0.0)
            actor_sum = world.actors[bid].loans.get(pool.id, 0.0)
            err = abs(pool_sum - actor_sum)
            max_contract_err = max(max_contract_err, err)
            assert err < 1e-6, f"Tick {world.tick} Loan mirror mismatch pool={pool.id} borrower={bid}: {pool_sum} vs {actor_sum}"

        all_depositors = set(pool.deposits_in.keys()) | {
            aid for aid, a in world.actors.items() if pool.id in a.deposits and abs(a.deposits[pool.id]) > 1e-12
        }
        for did in all_depositors:
            p_dep = pool.deposits_in.get(did, 0.0)
            a_dep = world.actors[did].deposits.get(pool.id, 0.0)
            err = abs(p_dep - a_dep)
            max_contract_err = max(max_contract_err, err)
            assert err < 1e-6, f"Tick {world.tick} Deposit mirror mismatch pool={pool.id} dep={did}: {p_dep} vs {a_dep}"

        if pool.reserve_ratio >= 1.0:
            assert pool.cash + 1e-6 >= pool.total_deposits, (
                f"Tick {world.tick} Full-reserve pool {pool.id} violated vault coverage: "
                f"cash={pool.cash:.4f} < deposits={pool.total_deposits:.4f}"
            )

    # 2. Per-actor non-negativity and exact cash-flow identity
    max_actor_cf_err = 0.0
    for aid, a in world.actors.items():
        assert a.cash >= -1e-7, f"Tick {world.tick} Actor {aid} negative cash: {a.cash}"
        for g, q in a.inventory.items():
            assert q >= -1e-7, f"Tick {world.tick} Actor {aid} negative inventory {g}: {q}"
        for g, q in a.isolated_reserves.items():
            assert q >= -1e-7, f"Tick {world.tick} Actor {aid} negative isolated reserve {g}: {q}"
        if isinstance(a, CreditPool):
            continue
        open_liq = acc.open_actor_liquid.get(aid, 0.0)
        close_liq = a.total_liquid_money()
        expected_liq = open_liq + acc.actor_cash_in.get(aid, 0.0) - acc.actor_cash_out.get(aid, 0.0)
        err = abs(close_liq - expected_liq)
        max_actor_cf_err = max(max_actor_cf_err, err)
        assert err < 1e-6, (
            f"Tick {world.tick} Per-actor cashflow identity failed for {aid}: "
            f"open={open_liq:.4f}, in={acc.actor_cash_in.get(aid, 0.0):.4f}, "
            f"out={acc.actor_cash_out.get(aid, 0.0):.4f}, close={close_liq:.4f}, err={err:.3e}"
        )

    # 3. Per-zone physical stock conservation (only storable Flow commodities stored at zones)
    close_zone_stock: Dict[Tuple[str, str], float] = {}
    for a in world.actors.values():
        for g, q in a.inventory.items():
            if g in world.commodities:
                key = (a.market_zone_id, g)
                close_zone_stock[key] = close_zone_stock.get(key, 0.0) + q
        for g, q in a.isolated_reserves.items():
            if g in world.commodities:
                key = (a.market_zone_id, g)
                close_zone_stock[key] = close_zone_stock.get(key, 0.0) + q
    for mf in world.military_forces.values():
        pop = world.actors.get(mf.pop_id)
        if pop is not None:
            for g, q in mf.equipment_stock.items():
                if g in world.commodities:
                    key = (pop.market_zone_id, g)
                    close_zone_stock[key] = close_zone_stock.get(key, 0.0) + q

    all_keys = (
        set(acc.open_zone_stock.keys())
        | set(close_zone_stock.keys())
        | set(acc.zone_produced.keys())
        | set(acc.zone_transit_out.keys())
        | set(acc.zone_transit_in.keys())
        | set(acc.zone_xzone_delta.keys())
    )
    max_zone_flow_err = 0.0
    for key in all_keys:
        zid, g = key
        comm = world.commodities.get(g)
        if comm is None:
            continue
        oq = acc.open_zone_stock.get(key, 0.0)
        cq = close_zone_stock.get(key, 0.0)
        exp_q = (
            oq
            + acc.zone_produced.get(key, 0.0)
            + acc.zone_transit_in.get(key, 0.0)
            - acc.zone_transit_out.get(key, 0.0)
            + acc.zone_xzone_delta.get(key, 0.0)
            - acc.zone_prod_consumed.get(key, 0.0)
            - acc.zone_house_consumed.get(key, 0.0)
            - acc.zone_mil_consumed.get(key, 0.0)
            - acc.zone_spoilage.get(key, 0.0)
            - acc.zone_service_poured.get(key, 0.0)
            - acc.zone_service_expired.get(key, 0.0)
            + acc.zone_salvage.get(key, 0.0)
        )
        err = abs(cq - exp_q)
        max_zone_flow_err = max(max_zone_flow_err, err)
        assert err < 1e-6, (
            f"Tick {world.tick} Per-zone physical conservation violated for ({zid}, {g}): "
            f"open={oq:.4f}, close={cq:.4f}, expected={exp_q:.4f}, err={err:.3e}"
        )

    return {
        "contract_err": max_contract_err,
        "actor_cf_err": max_actor_cf_err,
        "zone_flow_err": max_zone_flow_err,
    }


def build_sna_tables(
    world: WorldState, acc: TickAccountant
) -> Tuple[List[Dict[str, object]], List[Dict[str, object]]]:
    """Generate traceable SNA Unit Production Accounts and Actor Distribution/CashFlow/BalanceSheet rows."""
    unit_rows: List[Dict[str, object]] = []
    for u in world.units.values():
        gross = acc.unit_gross_output_val.get(u.id, 0.0)
        interm = acc.unit_intermediate_val.get(u.id, 0.0)
        own_use = acc.unit_own_use_val.get(u.id, 0.0)
        dep = acc.unit_depreciation_val.get(u.id, 0.0)
        w_acc = acc.unit_wages_accrued.get(u.id, 0.0)
        w_paid = acc.unit_wages_paid.get(u.id, 0.0)
        w_arr_paid = acc.unit_wages_arrears_paid.get(u.id, 0.0)
        w_new_arr = acc.unit_wages_new_arrears.get(u.id, 0.0)
        va = gross - interm
        surplus = va - w_acc - dep
        unit_rows.append(
            {
                "tick": world.tick,
                "unit_id": u.id,
                "country_id": u.country_id,
                "zone_id": u.market_zone_id,
                "operator_id": u.operator_id,
                "recipe_id": u.active_recipe_id,
                "scale": round(u.last_scale, 4),
                "gross_output_val": round(gross, 4),
                "intermediate_cons_val": round(interm, 4),
                "own_use_val": round(own_use, 4),
                "value_added": round(va, 4),
                "wages_accrued": round(w_acc, 4),
                "wages_paid": round(w_paid, 4),
                "wages_arrears_paid": round(w_arr_paid, 4),
                "wages_new_arrears": round(w_new_arr, 4),
                "depreciation_val": round(dep, 4),
                "operating_surplus": round(surplus, 4),
            }
        )

    actor_rows: List[Dict[str, object]] = []
    for aid, a in world.actors.items():
        mz = world.market_zones[a.market_zone_id]
        open_p = acc.open_zone_prices.get(a.market_zone_id, mz.prices)
        close_p = mz.prices

        open_inv = acc.open_actor_inv.get(aid, {})
        close_inv: Dict[str, float] = {}
        for g, q in a.inventory.items():
            close_inv[g] = close_inv.get(g, 0.0) + q
        for g, q in a.isolated_reserves.items():
            close_inv[g] = close_inv.get(g, 0.0) + q

        all_g = set(open_inv.keys()) | set(close_inv.keys())
        open_inv_val = 0.0
        close_inv_val = 0.0
        inv_vol_change_val = 0.0
        inv_reval_gain = 0.0
        for g in all_g:
            if g not in world.commodities:
                continue
            bp = world.commodities[g].base_price
            p0 = open_p.get(g, bp)
            p1 = close_p.get(g, bp)
            q0 = open_inv.get(g, 0.0)
            q1 = close_inv.get(g, 0.0)
            open_inv_val += q0 * p0
            close_inv_val += q1 * p1
            # Exact SNA split: volume change valued at closing price + holding gain on opening stock
            inv_vol_change_val += (q1 - q0) * p1
            inv_reval_gain += q0 * (p1 - p0)

        fund_val = sum(f.capacity * f.valuation_per_unit for f in world.funds.values() if f.owner_id == aid)
        loans_close = sum(a.loans.values())
        deps_close = sum(a.deposits.values())
        liq_close = a.total_liquid_money()
        if isinstance(a, CreditPool):
            net_worth = a.capital_equity + fund_val + close_inv_val
        else:
            net_worth = liq_close + close_inv_val + fund_val - loans_close

        actor_rows.append(
            {
                "tick": world.tick,
                "actor_id": aid,
                "actor_type": a.actor_type,
                "country_id": a.country_id,
                "zone_id": a.market_zone_id,
                "opening_liquid": round(acc.open_actor_liquid.get(aid, 0.0), 4),
                "sales_revenue": round(acc.sales_revenue.get(aid, 0.0), 4),
                "wage_income": round(acc.wage_income.get(aid, 0.0), 4),
                "rent_claim_income": round(acc.rent_claim_income.get(aid, 0.0), 4),
                "interest_income": round(acc.interest_income.get(aid, 0.0), 4),
                "transfer_income": round(acc.transfer_income.get(aid, 0.0), 4),
                "intermediate_purchases": round(acc.intermediate_purchases.get(aid, 0.0), 4),
                "consumption_spend": round(acc.consumption_spend.get(aid, 0.0), 4),
                "wage_paid": round(acc.wage_paid.get(aid, 0.0), 4),
                "rent_claim_paid": round(acc.rent_claim_paid.get(aid, 0.0), 4),
                "interest_paid": round(acc.interest_paid.get(aid, 0.0), 4),
                "capex_spend": round(acc.capex_spend.get(aid, 0.0), 4),
                "net_borrowing": round(acc.net_borrowing.get(aid, 0.0), 4),
                "closing_liquid": round(liq_close, 4),
                "open_inv_val": round(open_inv_val, 4),
                "close_inv_val": round(close_inv_val, 4),
                "inv_vol_change_val": round(inv_vol_change_val, 4),
                "inv_revaluation_gain": round(inv_reval_gain, 4),
                "loans_closing": round(loans_close, 4),
                "deposits_closing": round(deps_close, 4),
                "fund_assets_val": round(fund_val, 4),
                "net_worth": round(net_worth, 4),
            }
        )

    return unit_rows, actor_rows
