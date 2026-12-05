"""Pure-volume Multi-Hop Min-Cost Spatial Network Flow & 3-Round Lexicographic Pooled Market Clearing."""

from __future__ import annotations

import heapq
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

from .finance import EPS, originate_loan, transfer_money
from .models import (
    Actor,
    CommodityKind,
    CommodityTier,
    CreditPool,
    MarketZone,
    Pop,
    ResolutionRule,
    TradeAccess,
    TransportLink,
    WorldState,
)


@dataclass
class BuyIntent:
    buyer_id: str
    desired_qty: float
    budget: float
    max_price: float = 1e6
    ration_tier: int = 2  # 0=sovereign/highest, 1=priority industry, 2=general


@dataclass
class SellOffer:
    seller_id: str
    qty: float


def _dijkstra_cheapest_paths(
    world: WorldState,
    src_zone_id: str,
    rem_cap: Dict[str, float],
    min_cap_needed: float,
    *,
    allow_delayed_first_hop_only: bool = True,
) -> Dict[str, Tuple[float, List[str]]]:
    """Find minimum unit transport+tariff cost paths from `src_zone_id` across currently open links."""
    adj: Dict[str, List[TransportLink]] = {}
    for link in world.transport_links.values():
        if rem_cap.get(link.id, 0.0) <= min_cap_needed:
            continue
        if world.has_active_mandate(link.id, "transit_pass") is None:
            continue
        adj.setdefault(link.from_zone_id, []).append(link)

    dist: Dict[str, float] = {src_zone_id: 0.0}
    paths: Dict[str, List[str]] = {src_zone_id: []}
    pq: List[Tuple[float, str, bool]] = [(0.0, src_zone_id, False)]

    while pq:
        d, u, stopped = heapq.heappop(pq)
        if d > dist.get(u, 1e18) + 1e-12:
            continue
        if stopped:
            continue
        for link in adj.get(u, []):
            if allow_delayed_first_hop_only and link.transit_delay > 0 and u != src_zone_id:
                continue
            nd = d + link.unit_freight_cost + link.unit_tariff
            v = link.to_zone_id
            if nd + 1e-12 < dist.get(v, 1e18):
                dist[v] = nd
                paths[v] = paths[u] + [link.id]
                heapq.heappush(pq, (nd, v, link.transit_delay > 0))

    return {z: (dist[z], paths[z]) for z in dist if z != src_zone_id and paths[z]}


def _estimate_zone_l1_cash_deficit(world: WorldState, zone_id: str, good_id: str) -> Tuple[float, float]:
    """Estimate unmet L1 physical shortfall in `zone_id` and cash-backed willingness-to-pay per unit.

    Returns (unmet_qty, max_affordable_unit_bid). Poor zones with zero cash return bid = 0.0!
    """
    comm = world.commodities[good_id]
    if comm.tier != CommodityTier.L1:
        return 0.0, 0.0
    zone_pops = [a for a in world.actors.values() if isinstance(a, Pop) and a.market_zone_id == zone_id]
    if not zone_pops:
        return 0.0, 0.0

    local_sellable = 0.0
    for a in world.actors.values():
        if a.market_zone_id != zone_id or a.actor_type in ("credit_pool", "pop"):
            continue
        local_sellable += a.inventory.get(good_id, 0.0)

    total_shortfall = 0.0
    total_l1_cash = 0.0
    for p in zone_pops:
        need = p.total_pop * p.l1_per_capita.get(good_id, 0.0)
        have = p.inventory.get(good_id, 0.0)
        sf = max(0.0, need - have)
        if sf > EPS:
            total_shortfall += sf
            total_l1_cash += p.total_liquid_money() * 0.55

    net_deficit = max(0.0, total_shortfall - local_sellable)
    if net_deficit <= EPS:
        return 0.0, 0.0
    affordable_bid = min(comm.base_price * 4.0, total_l1_cash / max(total_shortfall, EPS))
    return net_deficit, affordable_bid


def route_spatial_network_flows(world: WorldState) -> Dict[str, float]:
    """Stage 4a: Arrive due in-transit buckets and dispatch Multi-Hop Min-Cost Arbitrage Flows."""
    stats = {"dispatched": 0.0, "arrived": 0.0, "blocked_links": 0, "freight_paid": 0.0, "tariff_paid": 0.0}
    acc = world.tick_accountant

    # 1. Process arriving in-transit buckets (if transit_pass revoked, goods remain trapped in bucket!)
    for link in world.transport_links.values():
        link.last_flow = {}
        passed = world.has_active_mandate(link.id, "transit_pass") is not None
        if not passed:
            stats["blocked_links"] += 1
            continue

        dest_steward = _zone_trade_steward(world, link.to_zone_id)
        if dest_steward is None:
            continue

        for key in list(link.in_transit.keys()):
            good_id, arrival_tick = key
            if arrival_tick <= world.tick:
                qty = link.in_transit.pop(key)
                if qty > EPS:
                    dest_steward.inventory[good_id] = dest_steward.inventory.get(good_id, 0.0) + qty
                    stats["arrived"] += qty
                    link.last_flow[good_id] = link.last_flow.get(good_id, 0.0) + qty
                    if acc is not None:
                        acc.record_zone_flow(acc.zone_transit_in, link.to_zone_id, good_id, qty)  # type: ignore[attr-defined]

    # 2. Multi-Hop Min-Cost Flow routing across ALL open links
    rem_cap: Dict[str, float] = {
        lid: (link.phys_capacity if world.has_active_mandate(lid, "transit_pass") is not None else 0.0)
        for lid, link in world.transport_links.items()
    }

    tradable_goods = [
        (gid, comm)
        for gid, comm in world.commodities.items()
        if comm.kind == CommodityKind.FLOW and comm.trade_access == TradeAccess.PUBLIC
    ]

    # Cache L1 cash-backed deficit bids per (zone, good) so rich deficit zones pull food promptly without lagged starvation
    l1_deficits: Dict[Tuple[str, str], Tuple[float, float]] = {}
    for zid in world.market_zones:
        for gid, comm in tradable_goods:
            if comm.tier == CommodityTier.L1:
                l1_deficits[(zid, gid)] = _estimate_zone_l1_cash_deficit(world, zid, gid)

    candidates: List[Tuple[float, str, str, str, List[str], float, float, float]] = []
    for src_id, src_zone in world.market_zones.items():
        shortest = _dijkstra_cheapest_paths(world, src_id, rem_cap, min_cap_needed=EPS)
        for dst_id, (unit_path_cost, link_path) in shortest.items():
            dst_zone = world.market_zones[dst_id]
            for good_id, comm in tradable_goods:
                p_src = src_zone.prices.get(good_id, comm.base_price)
                p_dst = dst_zone.prices.get(good_id, comm.base_price)
                # Respect active price cap on destination zone when evaluating arbitrage attractiveness
                dst_cap_m = world.has_active_mandate(dst_id, "price_cap")
                if dst_cap_m is not None and good_id in dst_zone.price_caps:
                    p_dst = min(p_dst, dst_zone.price_caps[good_id])

                l1_def_qty, l1_bid = l1_deficits.get((dst_id, good_id), (0.0, 0.0))
                eff_p_dst = p_dst
                if l1_def_qty > EPS and l1_bid > p_src + unit_path_cost + 0.02:
                    eff_p_dst = max(p_dst, min(l1_bid, p_src + unit_path_cost + 0.25 * max(p_src, 0.2)))
                    if dst_cap_m is not None and good_id in dst_zone.price_caps:
                        eff_p_dst = min(eff_p_dst, dst_zone.price_caps[good_id])

                net_margin = eff_p_dst - p_src - unit_path_cost
                if net_margin > 0.015 * max(p_src, 0.1):
                    score = net_margin / max(comm.unit_transport_load, 1e-6)
                    candidates.append((score, src_id, dst_id, good_id, link_path, unit_path_cost, net_margin, l1_def_qty))

    candidates.sort(key=lambda x: x[0], reverse=True)

    for _, src_id, dst_id, good_id, link_path, unit_path_cost, net_margin, _ in candidates:
        comm = world.commodities[good_id]
        path_cap_load = min(rem_cap[lid] for lid in link_path)
        if path_cap_load <= EPS:
            continue

        src_zone = world.market_zones[src_id]
        dst_zone = world.market_zones[dst_id]
        dst_steward = _zone_trade_steward(world, dst_id)
        if dst_steward is None:
            continue

        p_src = src_zone.prices.get(good_id, comm.base_price)
        unit_total_buy = p_src + unit_path_cost

        # Gather exportable surplus in source zone
        exportable: List[Tuple[Actor, float]] = []
        total_avail = 0.0
        for a in world.actors.values():
            if a.market_zone_id != src_id or a.actor_type == "credit_pool":
                continue
            inv = a.inventory.get(good_id, 0.0)
            if inv <= EPS:
                continue
            keep = 0.0
            if a.actor_type == "pop" and comm.tier == CommodityTier.L1:
                keep = getattr(a, "total_pop", 0.0) * getattr(a, "l1_per_capita", {}).get(good_id, 0.0) * 1.10
            elif a.actor_type == "external_market":
                cap = getattr(a, "sell_offers", {}).get(good_id, inv)
                inv = min(inv, cap)
            else:
                for u in world.units.values():
                    if u.operator_id == a.id:
                        r = world.recipes[u.active_recipe_id]
                        if good_id in r.flow_inputs:
                            keep += u.last_installed_scale * r.flow_inputs[good_id] * u.target_stock_periods
            surplus = max(0.0, inv - keep)
            if surplus > EPS:
                exportable.append((a, surplus))
                total_avail += surplus

        if total_avail <= EPS:
            continue

        cap_by_path = path_cap_load / max(comm.unit_transport_load, 1e-6)
        dst_buyers_money = sum(
            a.total_liquid_money()
            for a in world.actors.values()
            if a.market_zone_id == dst_id and a.actor_type in ("pop", "organization")
        )
        p_dst = dst_zone.prices.get(good_id, comm.base_price)
        cap_by_dst_demand = (dst_buyers_money * 0.30) / max(p_dst, 0.2)
        # For non-L1 industrial intermediates, bound commercial imports by realistic destination industrial restock need!
        # (Prevents stewards from hoarding 10 ticks of steel/fuel on T1 and masking genuine supply-chain shocks!)
        if comm.tier == CommodityTier.INDUSTRIAL:
            dst_ind_need = 0.0
            for u in world.units.values():
                if u.market_zone_id != dst_id:
                    continue
                r = world.recipes[u.converting_to_recipe_id or u.active_recipe_id]
                req_in = r.flow_inputs.get(good_id, 0.0)
                if req_in > EPS:
                    op = world.actors[u.operator_id]
                    t_scale = max(u.last_installed_scale, sum(world.funds[fid].capacity for fid in u.bound_fund_ids if fid in world.funds) / max(r.fund_per_scale, EPS))
                    dst_ind_need += max(0.0, t_scale * req_in * max(u.target_stock_periods, 1.25) - op.inventory.get(good_id, 0.0))
            for em in world.external_markets():
                if em.market_zone_id == dst_id:
                    dst_ind_need += em.buy_caps.get(good_id, 0.0)
            # Subtract any existing local trade-steward warehouse stock already sitting in dst_id
            local_warehouse = sum(
                a.inventory.get(good_id, 0.0)
                for a in world.actors.values()
                if a.market_zone_id == dst_id and a.actor_type == "organization"
                and not any(u.operator_id == a.id and good_id in world.recipes[u.active_recipe_id].flow_inputs for u in world.units.values())
            )
            net_ind_need = max(0.0, dst_ind_need - local_warehouse)
            cap_by_dst_demand = min(cap_by_dst_demand, net_ind_need * 1.15)
        spread_ratio = min(1.0, net_margin / max(p_src, 0.1))
        cap_by_spread = total_avail * (0.25 + 0.45 * spread_ratio)
        # Re-evaluate live L1 cash-backed deficit so multiple corridors don't over-ship to the same zone
        live_l1_def, _ = _estimate_zone_l1_cash_deficit(world, dst_id, good_id)
        if comm.tier == CommodityTier.L1 and live_l1_def > EPS:
            cap_by_spread = max(cap_by_spread, min(total_avail, live_l1_def * 1.15))

        desired_ship = min(total_avail, cap_by_path, cap_by_spread, cap_by_dst_demand)
        if desired_ship <= EPS:
            continue

        needed_money = desired_ship * unit_total_buy
        if dst_steward.total_liquid_money() + EPS < needed_money:
            pool_id = getattr(dst_steward, "preferred_credit_pool_id", None)
            if pool_id and pool_id in world.actors and isinstance(world.actors[pool_id], CreditPool):
                cp = world.actors[pool_id]
                assert isinstance(cp, CreditPool)
                existing_loan = dst_steward.loans.get(cp.id, 0.0)
                max_trade_loan = max(0.0, min(180.0, cp.capital_equity * 0.18) - existing_loan)
                borrow_req = min(needed_money - dst_steward.total_liquid_money(), max_trade_loan)
                if borrow_req > EPS:
                    originate_loan(
                        world,
                        cp,
                        dst_steward,
                        borrow_req,
                        is_working_capital=True,
                        resolution_rule=ResolutionRule.BANKRUPTCY_WRITEOFF,
                    )

        cap_by_cash = dst_steward.total_liquid_money() / max(unit_total_buy, 1e-6)
        ship_qty = min(desired_ship, cap_by_cash)
        if ship_qty <= EPS:
            continue

        ratio = ship_qty / total_avail
        actual_shipped = 0.0
        for seller, surplus in exportable:
            take = surplus * ratio
            if take <= EPS:
                continue
            paid_goods = transfer_money(world, dst_steward, seller, take * p_src, category="market_trade")
            real_take = min(paid_goods / max(p_src, 1e-9), seller.inventory.get(good_id, 0.0))
            if real_take <= EPS:
                continue
            seller.inventory[good_id] = max(0.0, seller.inventory.get(good_id, 0.0) - real_take)
            seller.tick_operating_income += real_take * p_src
            actual_shipped += real_take

        if actual_shipped <= EPS:
            continue

        if acc is not None:
            acc.record_zone_flow(acc.zone_transit_out, src_id, good_id, actual_shipped)  # type: ignore[attr-defined]

        delayed_link: Optional[TransportLink] = None
        for lid in link_path:
            link = world.transport_links[lid]
            carrier = world.actors[link.carrier_org_id]
            customs = world.actors[link.customs_org_id] if link.customs_org_id else None
            fp = transfer_money(world, dst_steward, carrier, actual_shipped * link.unit_freight_cost, category="freight")
            tp = (
                transfer_money(world, dst_steward, customs, actual_shipped * link.unit_tariff, category="tariff")
                if (customs and link.unit_tariff > EPS)
                else 0.0
            )
            stats["freight_paid"] += fp
            stats["tariff_paid"] += tp
            carrier.tick_operating_income += fp
            if customs:
                customs.tick_claim_income += tp
            rem_cap[lid] = max(0.0, rem_cap[lid] - actual_shipped * comm.unit_transport_load)
            link.last_flow[good_id] = link.last_flow.get(good_id, 0.0) + actual_shipped
            if link.transit_delay > 0:
                delayed_link = link

        if delayed_link is not None:
            bkey = (good_id, world.tick + delayed_link.transit_delay)
            delayed_link.in_transit[bkey] = delayed_link.in_transit.get(bkey, 0.0) + actual_shipped
        else:
            dst_steward.inventory[good_id] = dst_steward.inventory.get(good_id, 0.0) + actual_shipped
            stats["arrived"] += actual_shipped
            if acc is not None:
                acc.record_zone_flow(acc.zone_transit_in, dst_id, good_id, actual_shipped)  # type: ignore[attr-defined]

        stats["dispatched"] += actual_shipped

    return stats


def _zone_trade_steward(world: WorldState, zone_id: str) -> Actor | None:
    orgs = [
        a
        for a in world.actors.values()
        if a.market_zone_id == zone_id and a.actor_type in ("organization", "external_market")
    ]
    if orgs:
        return max(orgs, key=lambda a: a.total_liquid_money())
    others = [a for a in world.actors.values() if a.market_zone_id == zone_id and a.actor_type != "credit_pool"]
    return others[0] if others else None


def clear_single_good_pool(
    world: WorldState,
    zone: MarketZone,
    good_id: str,
    sellers: List[SellOffer],
    buyers: List[BuyIntent],
    *,
    allow_stockout_price_signal: bool = True,
) -> Tuple[float, float, float]:
    """Clear a single commodity in a MarketZone without bilateral orders.

    Enforces `price_cap` strictly across ALL regimes: abundant supply, shortage rationing, and stockout quotes!
    Returns (clearing_price, cleared_volume, total_money_exchanged).
    """
    total_supply = sum(max(0.0, s.qty) for s in sellers)
    comm = world.commodities[good_id]
    base_p = max(0.05, comm.base_price)
    prev_p = max(0.05, zone.prices.get(good_id, base_p))
    acc = world.tick_accountant

    cap_mandate = world.has_active_mandate(zone.id, "price_cap")
    price_cap = zone.price_caps.get(good_id) if cap_mandate is not None else None

    if acc is not None and comm.tier == CommodityTier.L1:
        acc.zone_sellable_l1[(zone.id, good_id)] = total_supply  # type: ignore[attr-defined]

    if not buyers:
        quoted = min(prev_p, price_cap) if price_cap is not None else prev_p
        zone.prices[good_id] = quoted
        return quoted, 0.0, 0.0

    def agg_demand(p: float) -> float:
        tot = 0.0
        for b in buyers:
            if p <= b.max_price and b.budget > EPS and b.desired_qty > EPS:
                tot += min(b.desired_qty, b.budget / p)
        return tot

    if total_supply <= EPS:
        quoted = prev_p
        if allow_stockout_price_signal:
            eff_eval_p = min(prev_p, price_cap) if price_cap is not None else prev_p
            if agg_demand(eff_eval_p) > EPS:
                max_buyer_wta = max(b.max_price for b in buyers if b.budget > EPS and b.desired_qty > EPS)
                p_ceiling = min(max_buyer_wta, 12.0 * base_p)
                if price_cap is not None:
                    p_ceiling = min(p_ceiling, price_cap)
                if p_ceiling > quoted + EPS:
                    quoted = min(p_ceiling, prev_p * 1.28)
        # Hard price-cap enforcement on stockout quote!
        if price_cap is not None:
            quoted = min(quoted, price_cap)
        zone.prices[good_id] = quoted
        if acc is not None and comm.tier == CommodityTier.L1:
            for b in buyers:
                if isinstance(world.actors.get(b.buyer_id), Pop):
                    acc.l1_market_records[(b.buyer_id, good_id)] = {  # type: ignore[attr-defined]
                        "desired_qty": b.desired_qty,
                        "affordable_qty": min(b.desired_qty, b.budget / max(quoted, EPS)),
                        "ration_tier": float(b.ration_tier),
                        "bought_qty": 0.0,
                        "paid_money": 0.0,
                        "clearing_price": quoted,
                    }
        return quoted, 0.0, 0.0

    if price_cap is not None and agg_demand(price_cap) > total_supply + EPS:
        # Price-capped shortage mode -> Mandate-Tiered Waterfall Rationing
        clearing_price = price_cap
        buyer_allocs: Dict[str, float] = {}
        rem_supply = total_supply
        tiers = sorted({b.ration_tier for b in buyers})
        for t in tiers:
            tier_buyers = [b for b in buyers if b.ration_tier == t]
            tier_demands = {
                b.buyer_id: (min(b.desired_qty, b.budget / clearing_price) if clearing_price <= b.max_price else 0.0)
                for b in tier_buyers
            }
            tier_sum = sum(tier_demands.values())
            if tier_sum <= EPS or rem_supply <= EPS:
                continue
            fill = min(1.0, rem_supply / tier_sum)
            for b in tier_buyers:
                q = tier_demands[b.buyer_id] * fill
                buyer_allocs[b.buyer_id] = buyer_allocs.get(b.buyer_id, 0.0) + q
                rem_supply -= q
    else:
        # Free Market Pool (or non-binding price cap) -> 1D Bisection Price Discovery
        # Cap single-tick panic jump to max(2.5*prev_p, 4.0*base_p) (multi-tick famines can still climb to 12*base_p)
        # and deflate excess-supply bubbles cleanly so a 10:1 glut NEVER stays stuck at 11b!
        p_lo = max(0.40 * base_p, 0.05)
        max_buyer_wta = max(b.max_price for b in buyers)
        p_hi = min(12.0 * base_p, max_buyer_wta, max(prev_p * 2.5, 4.0 * base_p))
        if price_cap is not None:
            p_lo = min(p_lo, price_cap)
            p_hi = min(p_hi, price_cap)
        p_hi = max(p_hi, p_lo)

        if agg_demand(p_lo) <= total_supply:
            d_at_base = agg_demand(base_p)
            if prev_p > base_p and total_supply >= d_at_base:
                # Abundant supply deflates speculative/famine spikes back toward normal base equilibrium
                clearing_price = max(0.55 * base_p, min(base_p * 1.05, prev_p * 0.72))
            else:
                clearing_price = max(0.50 * base_p, prev_p * 0.90)
            if price_cap is not None:
                clearing_price = min(clearing_price, price_cap)
            if agg_demand(clearing_price) <= EPS:
                clearing_price = max(p_lo, min(clearing_price, prev_p * 0.85))
                if price_cap is not None:
                    clearing_price = min(clearing_price, price_cap)
        elif agg_demand(p_hi) >= total_supply:
            clearing_price = p_hi
        else:
            lo, hi = p_lo, p_hi
            for _ in range(28):
                mid = 0.5 * (lo + hi)
                if agg_demand(mid) > total_supply:
                    lo = mid
                else:
                    hi = mid
            clearing_price = 0.5 * (lo + hi)

        # Final invariant guard: legal price cap can NEVER be exceeded!
        if price_cap is not None:
            clearing_price = min(clearing_price, price_cap)

        raw_demands = [
            (b.buyer_id, min(b.desired_qty, b.budget / clearing_price) if clearing_price <= b.max_price else 0.0)
            for b in buyers
        ]
        tot_d = sum(q for _, q in raw_demands)
        fill = min(1.0, total_supply / tot_d) if tot_d > EPS else 0.0
        buyer_allocs = {}
        for bid, q in raw_demands:
            if q * fill > EPS:
                buyer_allocs[bid] = buyer_allocs.get(bid, 0.0) + q * fill

    # Record L1 buyer intent baseline prior to execution
    l1_buyer_map: Dict[str, BuyIntent] = {}
    if acc is not None and comm.tier == CommodityTier.L1:
        for b in buyers:
            if isinstance(world.actors.get(b.buyer_id), Pop):
                l1_buyer_map[b.buyer_id] = b
                acc.l1_market_records[(b.buyer_id, good_id)] = {  # type: ignore[attr-defined]
                    "desired_qty": b.desired_qty,
                    "affordable_qty": min(b.desired_qty, b.budget / max(clearing_price, EPS)) if clearing_price <= b.max_price else 0.0,
                    "ration_tier": float(b.ration_tier),
                    "bought_qty": 0.0,
                    "paid_money": 0.0,
                    "clearing_price": clearing_price,
                }

    cleared_vol = sum(buyer_allocs.values())
    if cleared_vol <= EPS:
        zone.prices[good_id] = clearing_price
        return clearing_price, 0.0, 0.0

    sell_ratio = min(1.0, cleared_vol / total_supply)
    seller_sold: List[Tuple[Actor, float]] = []
    actual_sold_sum = 0.0
    for s in sellers:
        sq = min(s.qty * sell_ratio, world.actors[s.seller_id].inventory.get(good_id, 0.0))
        if sq > EPS:
            seller_sold.append((world.actors[s.seller_id], sq))
            actual_sold_sum += sq

    if actual_sold_sum <= EPS:
        zone.prices[good_id] = clearing_price
        return clearing_price, 0.0, 0.0

    scale_fix = min(1.0, actual_sold_sum / cleared_vol) if cleared_vol > EPS else 0.0
    buyer_final: List[Tuple[Actor, float]] = []
    actual_bought_sum = 0.0
    for bid, q in buyer_allocs.items():
        b_actor = world.actors[bid]
        fq = min(q * scale_fix, b_actor.total_liquid_money() / max(clearing_price, 1e-9))
        if fq > EPS:
            buyer_final.append((b_actor, fq))
            actual_bought_sum += fq

    if actual_bought_sum <= EPS:
        zone.prices[good_id] = clearing_price
        return clearing_price, 0.0, 0.0

    final_vol = min(actual_sold_sum, actual_bought_sum)
    s_adj = final_vol / actual_sold_sum
    b_adj = final_vol / actual_bought_sum

    seller_weights: List[Tuple[Actor, float]] = []
    for s_actor, sq in seller_sold:
        real_sq = sq * s_adj
        s_actor.inventory[good_id] = max(0.0, s_actor.inventory.get(good_id, 0.0) - real_sq)
        seller_weights.append((s_actor, real_sq))

    buyer_payments: List[Tuple[Actor, float, float]] = []
    for b_actor, fq in buyer_final:
        real_bq = fq * b_adj
        b_actor.inventory[good_id] = b_actor.inventory.get(good_id, 0.0) + real_bq
        buyer_payments.append((b_actor, real_bq, real_bq * clearing_price))

    s_idx = 0
    s_rem = seller_weights[0][1] * clearing_price if seller_weights else 0.0
    total_money = 0.0
    for b_actor, real_bq, pay_rem in buyer_payments:
        b_paid_total = 0.0
        while pay_rem > EPS and s_idx < len(seller_weights):
            s_actor = seller_weights[s_idx][0]
            chunk = min(pay_rem, s_rem)
            paid = transfer_money(world, b_actor, s_actor, chunk, category="market_trade")
            s_actor.tick_operating_income += paid
            total_money += paid
            b_paid_total += paid
            pay_rem -= chunk
            s_rem -= chunk
            if s_rem <= EPS:
                s_idx += 1
                if s_idx < len(seller_weights):
                    s_rem = seller_weights[s_idx][1] * clearing_price
        if acc is not None and comm.tier == CommodityTier.L1 and b_actor.id in l1_buyer_map:
            rec = acc.l1_market_records[(b_actor.id, good_id)]  # type: ignore[attr-defined]
            rec["bought_qty"] = real_bq
            rec["paid_money"] = b_paid_total

    zone.prices[good_id] = clearing_price
    return clearing_price, final_vol, total_money
