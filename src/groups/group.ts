import { absent, conflict, denied, invalid, lookup, unique, type Actor, type Minute } from '../core.js';
import type { State } from '../store.js';
import { getPool } from '../inventory/pools.js';
import * as inventory from '../inventory/pools.js';
import { activeIncident } from '../inventory/incidents.js';
import * as tariffs from '../billing/tariffs.js';
import * as accounts from '../billing/ledger.js';
import * as usage from '../metering/usage.js';
import type { Price } from '../billing/tariffs.js';
import type { Profile } from '../inventory/pools.js';
import type { Invoice } from '../orders/contracts.js';

export const GROUP_WINDOW_MAX = 7 * 1440;
export const GROUP_LEG_COUNT = 2;
export const RECEIPT_PREFIX = 'group:';

export type GroupPhase =
    | 'quoted'
    | 'confirmed'
    | 'running'
    | 'settling'
    | 'settled'
    | 'failed'
    | 'cancelled';

export type LegPhase =
    | 'quoted'
    | 'confirmed'
    | 'ready'
    | 'started'
    | 'finished'
    | 'invoiced'
    | 'released';

export type GroupEndReason =
    | 'quote_expired'
    | 'window_missed'
    | 'supplier_unavailable'
    | 'tenant_cancelled'
    | 'pool_blocked'
    | 'incident';

export interface GroupLegSpec {
    key: string;
    poolId: string;
    units: number;
    timeout: number;
}

export interface GroupLegInvoice extends Invoice {
    legKey: string;
}

export interface GroupEvent {
    at: Minute;
    event: string;
    actor?: Actor;
    detail?: Record<string, unknown>;
}

export interface GroupLeg {
    key: string;
    allocationId: string;
    poolId: string;
    supplier: string;
    region: string;
    profile: Profile;
    units: number;
    timeout: number;
    createdAt: Minute;
    expiresAt: Minute;
    price: Price;
    /** Portion of the single group commitment allocated to this leg's ceiling. */
    voucherHold: number;
    walletHold: number;
    phase: LegPhase;
    readyAt?: Minute;
    readyNote?: string;
    unavailableAt?: Minute;
    unavailableReason?: string;
    effectiveStart?: Minute;
    effectiveEnd?: Minute;
    outcome?: 'finished' | 'cancelled' | 'no_show' | 'fault';
    invoice?: GroupLegInvoice;
}

export interface Group {
    id: string;
    tenant: string;
    /** The common window in which the joint rental is allowed to start. */
    start: Minute;
    end: Minute;
    /** Enterprise-confirmed total cap requested on the application. */
    maximum: number;
    voucherId?: string;
    createdAt: Minute;
    confirmedAt?: Minute;
    phase: GroupPhase;
    commonStart?: Minute;
    endedAt?: Minute;
    endReason?: GroupEndReason;
    failureNote?: string;
    legs: GroupLeg[];
    events: GroupEvent[];
}

export interface CreateGroupInput {
    id: string;
    tenant: string;
    start: Minute;
    end: Minute;
    maximum: number;
    voucherId?: string;
    legs: GroupLegSpec[];
}

export function totalCeiling(group: Group): number {
    return group.legs.reduce((sum, leg) => sum + leg.price.ceiling, 0);
}

export function receiptRef(groupId: string, legKey: string): string {
    return RECEIPT_PREFIX + groupId + ':' + legKey;
}

export function groupById(groups: Record<string, Group>, id: string): Group {
    return lookup(groups, id, '成组申请');
}

export function legOf(group: Group, key: string): GroupLeg {
    const leg = group.legs.find(item => item.key === key);
    if (!leg) {
        absent('leg_missing', '没有查到该成组资源腿');
    }
    return leg;
}

/** Resolve a URL leg token: declared key first, then 1-based / 0-based position. */
export function legByToken(group: Group, token: string): GroupLeg {
    const exact = group.legs.find(item => item.key === token);
    if (exact) {
        return exact;
    }
    if (/^\d+$/.test(token)) {
        const number = Number(token);
        if (number >= 1 && number <= group.legs.length) {
            return group.legs[number - 1]!;
        }
        if (number >= 0 && number < group.legs.length) {
            return group.legs[number]!;
        }
    }
    absent('leg_missing', '没有查到该成组资源腿');
}

export function accessGroup(actor: Actor, group: Group): void {
    if (actor.role === 'tenant') {
        if (actor.id !== group.tenant) {
            denied();
        }
    } else if (actor.role === 'supplier') {
        if (!group.legs.some(leg => leg.supplier === actor.id)) {
            denied();
        }
    } else {
        if (actor.role !== 'dispatcher' && actor.role !== 'finance') {
            denied();
        }
    }
}

/** Maker-facing stage: waiting for the other pool, already usable, or ended. */
export function stageOf(group: Group): string {
    switch (group.phase) {
        case 'quoted':
            return 'awaiting_confirmation';
        case 'confirmed': {
            const ready = group.legs.filter(leg => leg.phase === 'ready' || leg.phase === 'started').length;
            return ready >= group.legs.length ? 'available' : 'waiting_other';
        }
        case 'running':
            return 'available';
        case 'settling':
            return 'settling';
        case 'settled':
            return 'completed';
        case 'cancelled':
            return 'cancelled';
        case 'failed':
            return 'ended';
    }
}

function addEvent(group: Group, at: Minute, event: string, actor?: Actor, detail?: Record<string, unknown>): void {
    group.events.push({ at, event, actor, detail });
}

/**
 * Create a grouped application in one transaction: both leg quotes are priced
 * and both inventory holds are placed together. A failure on either leg discards
 * the whole attempt, so the customer never ends with a single usable reservation.
 */
export function createGroup(state: State, input: CreateGroupInput, now: Minute): Group {
    unique(state.groups, input.id, '成组申请');
    if (input.legs.length !== GROUP_LEG_COUNT) {
        invalid('group_legs', '成组申请须恰好约定两种资源（两条资源腿）');
    }
    if (!(input.end > input.start) || input.end - input.start > GROUP_WINDOW_MAX) {
        invalid('invalid_window', '共同开始窗口须在 1 分钟至 7 天之间');
    }
    if (input.start < now || input.end <= now) {
        invalid('hold_window', '共同开始窗口须完全位于当前时间之后');
    }
    const keys = new Set<string>();
    const legs: GroupLeg[] = [];
    let ceiling = 0;
    let voucherRegion: string | undefined;
    for (const spec of input.legs) {
        if (keys.has(spec.key)) {
            invalid('leg_key', '成组内两条资源腿的编号不能重复');
        }
        keys.add(spec.key);
        const pool = getPool(state.inventory, spec.poolId);
        if (activeIncident(state, pool.id)) {
            conflict('pool_fault', '资源池因故障暂不接单');
        }
        const price = tariffs.priceFor(state.tariffs, pool.id,
            { start: input.start, end: input.end }, spec.units);
        const expiresAt = Math.min(now + spec.timeout, input.start);
        const leg: GroupLeg = {
            key: spec.key,
            allocationId: input.id + ':' + spec.key,
            poolId: pool.id,
            supplier: pool.supplier,
            region: pool.region,
            profile: pool.profile,
            units: spec.units,
            timeout: spec.timeout,
            createdAt: now,
            expiresAt,
            price,
            voucherHold: 0,
            walletHold: 0,
            phase: 'quoted',
        };
        legs.push(leg);
        ceiling += price.ceiling;
        if (voucherRegion === undefined) {
            voucherRegion = pool.region;
        } else if (input.voucherId && pool.region !== voucherRegion) {
            conflict('voucher_region_mismatch', '成组的两池分属不同地区时不能共用一张地区算力券');
        }
    }
    if (ceiling > input.maximum) {
        invalid('price_ceiling', '两池报价合计高于企业接受的整单费用上限');
    }
    // Re-check funds up front, exactly like the single-pool quote entry.
    accounts.affordability(state.ledger, input.tenant, voucherRegion ?? legs[0]!.region,
        input.end, ceiling, now, input.voucherId);

    const group: Group = {
        id: input.id,
        tenant: input.tenant,
        start: input.start,
        end: input.end,
        maximum: input.maximum,
        voucherId: input.voucherId,
        createdAt: now,
        phase: 'quoted',
        legs,
        events: [],
    };
    addEvent(group, now, 'group_created', undefined, {
        totalCeiling: ceiling,
        legs: legs.map(leg => ({
            key: leg.key, poolId: leg.poolId, supplier: leg.supplier, region: leg.region,
            units: leg.units, ceiling: leg.price.ceiling, expiresAt: leg.expiresAt, tariffId: leg.price.tariffId,
        })),
    });
    state.groups[group.id] = group;

    // Both holds are part of the same cloned transaction; a capacity failure on
    // the second leg throws and the store discards every mutation.
    for (const leg of legs) {
        inventory.offer(state.inventory, {
            id: leg.allocationId,
            poolId: leg.poolId,
            start: group.start,
            end: group.end,
            units: leg.units,
            expiresAt: leg.expiresAt,
        }, now);
    }
    return group;
}

/**
 * Atomic enterprise confirmation: every leg quote must still be live, every
 * hold must still be bookable and the single group total must be fundable.
 * On success there is exactly one ledger commitment for the whole group.
 */
export function confirmGroup(state: State, group: Group, now: Minute, actor?: Actor) {
    if (group.phase !== 'quoted') {
        conflict('group_state', '成组申请已确认或已结束，不能重复确认');
    }
    for (const leg of group.legs) {
        if (leg.phase !== 'quoted' || leg.expiresAt <= now) {
            conflict('group_quote_inactive', '资源腿「' + leg.key + '」的报价已失效，整组不能确认');
        }
        // Validates hold expiry, pool state and overlapping maintenance; mutates
        // the cloned state only until the whole confirmation succeeds.
        inventory.book(state.inventory, leg.allocationId, now);
    }
    const ceiling = totalCeiling(group);
    const commitment = accounts.reserve(state.ledger, group.id, group.tenant,
        group.legs[0]!.region, group.end, ceiling, now, group.voucherId);

    // Split the single commitment's holds across legs in quote order so each
    // leg invoice can settle against the one group commitment independently.
    let remainingVoucher = commitment.voucherHold;
    for (const leg of group.legs) {
        const voucherPart = Math.min(leg.price.ceiling, remainingVoucher);
        leg.voucherHold = voucherPart;
        leg.walletHold = leg.price.ceiling - voucherPart;
        remainingVoucher -= voucherPart;
        leg.phase = 'confirmed';
    }
    group.phase = 'confirmed';
    group.confirmedAt = now;
    addEvent(group, now, 'group_confirmed', actor, {
        commitment: group.id,
        ceiling,
        walletHold: commitment.walletHold,
        voucherHold: commitment.voucherHold,
    });
    return { group, commitment };
}

interface StartResult {
    started: boolean;
    ended?: boolean;
    reason?: string;
    commonStart?: Minute;
}

/**
 * Joint start gate. The common start is the later of the agreed window opening
 * and the latest readiness report, and must stay inside the half-open window.
 * Meters always begin at this common instant, so time where the two pools were
 * not simultaneously available is never metered as production usage.
 */
function tryStartGroup(state: State, group: Group, now: Minute, actor?: Actor): StartResult {
    if (group.phase !== 'confirmed') {
        return { started: false, reason: 'not_confirmed' };
    }
    if (!group.legs.every(leg => leg.phase === 'ready')) {
        return { started: false, reason: 'waiting_other' };
    }
    for (const leg of group.legs) {
        if (activeIncident(state, leg.poolId)) {
            conflict('pool_fault', '资源池故障尚未恢复，暂不能开始成组租用');
        }
    }
    const latestReady = Math.max(...group.legs.map(leg => leg.readyAt ?? now));
    const commonStart = Math.max(group.start, latestReady);
    if (commonStart >= group.end) {
        endGroup(state, group, 'failed', 'window_missed',
            '两条资源腿齐备时已超出约定的共同开始窗口', now, actor, { trigger: 'readiness_gate', commonStart });
        return { started: false, ended: true, reason: 'window_missed', commonStart };
    }
    if (commonStart > now) {
        // Both suppliers are ready before the window opens; wait for the opening
        // write (explicit start or lifecycle sweep) to anchor the rental.
        return { started: false, reason: 'before_window', commonStart };
    }
    group.phase = 'running';
    group.commonStart = commonStart;
    for (const leg of group.legs) {
        leg.phase = 'started';
        leg.effectiveStart = commonStart;
        state.meters[leg.allocationId] = usage.start(leg.allocationId, leg.supplier, leg.units, commonStart);
    }
    addEvent(group, now, 'group_started', actor, { commonStart });
    return { started: true, commonStart };
}

export function reportReady(state: State, group: Group, key: string, note: string | undefined,
    now: Minute, actor: Actor): StartResult {
    const leg = legOf(group, key);
    if (group.phase !== 'confirmed') {
        conflict('group_state', '成组租用已开始或已结束，不能再登记准备情况');
    }
    if (leg.phase === 'ready' || leg.phase === 'started') {
        conflict('leg_ready', '资源腿「' + key + '」已经报告准备就绪');
    }
    if (leg.phase !== 'confirmed') {
        conflict('leg_state', '资源腿「' + key + '」当前状态不能登记就绪');
    }
    leg.phase = 'ready';
    leg.readyAt = now;
    if (note) {
        leg.readyNote = note;
    }
    addEvent(group, now, 'leg_ready', actor, {
        key, poolId: leg.poolId, supplier: leg.supplier, note: note ?? null,
    });
    return tryStartGroup(state, group, now, actor);
}

export function startGroup(state: State, group: Group, now: Minute, actor: Actor): StartResult {
    if (group.phase === 'running') {
        return { started: true, commonStart: group.commonStart };
    }
    if (group.phase !== 'confirmed') {
        conflict('group_state', '成组申请当前状态不能启动');
    }
    if (!group.legs.every(leg => leg.phase === 'ready')) {
        conflict('group_not_ready', '尚有供应方未说明已经准备好，不能开始成组租用');
    }
    return tryStartGroup(state, group, now, actor);
}

export function reportUnavailable(state: State, group: Group, key: string, reason: string,
    now: Minute, actor: Actor): Group {
    const leg = legOf(group, key);
    if (group.phase !== 'confirmed') {
        conflict('group_state', '成组租用已经开始或已结束，不能按无法启动处理');
    }
    if (leg.phase !== 'confirmed' && leg.phase !== 'ready') {
        conflict('leg_state', '资源腿「' + key + '」当前状态不能登记无法启动');
    }
    leg.unavailableAt = now;
    leg.unavailableReason = reason;
    addEvent(group, now, 'leg_unavailable', actor, {
        key, poolId: leg.poolId, supplier: leg.supplier, reason,
    });
    endGroup(state, group, 'failed', 'supplier_unavailable',
        '供应方「' + leg.supplier + '」的资源腿「' + key + '」无法按约启动：' + reason,
        now, actor, { legKey: key });
    return group;
}

export function cancelGroup(state: State, group: Group, reason: string, now: Minute, actor: Actor): Group {
    if (group.phase !== 'quoted' && group.phase !== 'confirmed') {
        conflict('group_state', '成组申请已开始或已结束，不能撤销');
    }
    addEvent(group, now, 'group_cancel_requested', actor, { reason });
    endGroup(state, group, 'cancelled', 'tenant_cancelled', reason, now, actor);
    return group;
}

/**
 * Terminate a group before (or at the failure of) the joint start: release every
 * allocation that can be resold and fully unwind the single group commitment.
 * Readiness records and the event trail are left intact for later handling.
 */
export function endGroup(state: State, group: Group, phase: Extract<GroupPhase, 'failed' | 'cancelled'>,
    reason: GroupEndReason, note: string, now: Minute, actor?: Actor, detail?: Record<string, unknown>): void {
    if (group.phase === 'failed' || group.phase === 'cancelled' || group.phase === 'settled') {
        return;
    }
    group.phase = phase;
    group.endedAt = now;
    group.endReason = reason;
    group.failureNote = note;

    for (const leg of group.legs) {
        inventory.release(state.inventory, leg.allocationId, now, note);
        if (leg.phase !== 'invoiced') {
            leg.phase = 'released';
        }
    }

    const commitment = state.ledger.commitments[group.id];
    if (commitment && commitment.state === 'held') {
        const wallet = state.ledger.wallets[group.tenant];
        if (wallet) {
            wallet.held -= commitment.walletHold;
            if (commitment.walletHold > 0) {
                state.ledger.entries.push({
                    key: group.id, tenant: group.tenant, kind: 'release',
                    amount: commitment.walletHold, timestamp: now,
                });
            }
        }
        if (commitment.voucherId) {
            const voucher = state.ledger.vouchers[commitment.voucherId];
            if (voucher) {
                voucher.reserved -= commitment.voucherHold;
                if (commitment.voucherHold > 0) {
                    state.ledger.entries.push({
                        key: group.id, tenant: group.tenant, voucher: commitment.voucherId,
                        kind: 'release', amount: commitment.voucherHold, timestamp: now,
                    });
                }
            }
        }
        commitment.state = 'closed';
        commitment.closedAt = now;
    }

    addEvent(group, now, phase === 'cancelled' ? 'group_cancelled' : 'group_ended', actor, {
        reason, note, ...detail,
    });
}

/** Pool-side trouble (fault report, draining, maintenance) closes still-unconfirmed groups. */
export function endGroupsForPool(state: State, poolId: string, reason: GroupEndReason, note: string,
    now: Minute, actor?: Actor): string[] {
    const ended: string[] = [];
    for (const group of Object.values(state.groups)) {
        if (group.phase !== 'quoted') {
            continue;
        }
        if (!group.legs.some(leg => leg.poolId === poolId)) {
            continue;
        }
        endGroup(state, group, 'failed', reason, note, now, actor, { poolId });
        ended.push(group.id);
    }
    return ended.sort();
}

export function closeLeg(state: State, group: Group, key: string, now: Minute, actor: Actor): GroupLeg {
    const leg = legOf(group, key);
    if (group.phase !== 'running' || leg.phase !== 'started') {
        conflict('leg_not_running', '资源腿「' + key + '」尚未开始或已经结束');
    }
    const meter = lookup(state.meters, leg.allocationId, '计量记录');
    const effectiveEnd = Math.min(now, group.end);
    usage.stop(meter, effectiveEnd);
    leg.phase = 'finished';
    leg.outcome = 'finished';
    leg.effectiveEnd = effectiveEnd;
    addEvent(group, now, 'leg_closed', actor, { key, endedAt: effectiveEnd });
    if (group.legs.every(item => item.phase === 'finished' || item.phase === 'invoiced')) {
        group.phase = 'settling';
    }
    return leg;
}

export function receiveLegReading(state: State, group: Group, key: string,
    reading: { start: Minute; end: Minute; receipt: string; unitMinutes: number }, now: Minute) {
    const leg = legOf(group, key);
    const meter = lookup(state.meters, leg.allocationId, '计量记录');
    return usage.receive(meter, reading, group.end, now);
}

/**
 * Settle one leg against the single group commitment. Each leg has its own
 * receipt, invoice and meter; per-leg charges stay inside that leg's quote
 * ceiling and the split holds keep the one group commitment balanced.
 */
export function invoiceLeg(state: State, group: Group, key: string, receipt: string,
    now: Minute, actor: Actor) {
    const leg = legOf(group, key);
    if (leg.phase !== 'finished') {
        conflict('leg_not_invoiceable', '资源腿「' + key + '」尚未完成服务与用量核对');
    }
    const meter = lookup(state.meters, leg.allocationId, '计量记录');
    const totalUsage = usage.seal(meter, now);
    const outcome = leg.outcome ?? 'finished';
    const charge = tariffs.charge(leg.price, totalUsage, outcome);
    unique(state.ledger.receipts, receipt, '结算回执');
    const commitment = lookup(state.ledger.commitments, group.id, '费用承诺');
    if (commitment.state !== 'held') {
        conflict('invalid_charge', '成组承诺已经结清，不能重复出账');
    }
    const voucherPaid = Math.min(leg.voucherHold, charge.total);
    const walletPaid = charge.total - voucherPaid;
    if (walletPaid > leg.walletHold || voucherPaid > leg.voucherHold) {
        conflict('charge_outside_quote', '该腿费用超出成组承诺中分配的额度');
    }

    const wallet = lookup(state.ledger.wallets, group.tenant, '账户');
    wallet.held -= leg.walletHold;
    wallet.spent += walletPaid;
    if (walletPaid > 0) {
        state.ledger.entries.push({
            key: group.id, tenant: group.tenant, kind: 'charge', amount: walletPaid, timestamp: now,
        });
    }
    const walletRelease = leg.walletHold - walletPaid;
    if (walletRelease > 0) {
        state.ledger.entries.push({
            key: group.id, tenant: group.tenant, kind: 'release', amount: walletRelease, timestamp: now,
        });
    }
    if (group.voucherId) {
        const voucher = lookup(state.ledger.vouchers, group.voucherId, '算力券');
        voucher.reserved -= leg.voucherHold;
        voucher.redeemed += voucherPaid;
        if (voucherPaid > 0) {
            state.ledger.entries.push({
                key: group.id, tenant: group.tenant, voucher: group.voucherId,
                kind: 'charge', amount: voucherPaid, timestamp: now,
            });
        }
        const voucherRelease = leg.voucherHold - voucherPaid;
        if (voucherRelease > 0) {
            state.ledger.entries.push({
                key: group.id, tenant: group.tenant, voucher: group.voucherId,
                kind: 'release', amount: voucherRelease, timestamp: now,
            });
        }
    }

    const invoice: GroupLegInvoice = {
        receipt,
        at: now,
        usage: totalUsage,
        fee: charge.fee,
        rate: leg.price.unitRate,
        metered: charge.metered,
        total: charge.total,
        voucher: voucherPaid,
        wallet: walletPaid,
        legKey: key,
    };
    leg.invoice = invoice;
    leg.phase = 'invoiced';
    state.ledger.receipts[receipt] = receiptRef(group.id, key);
    commitment.receipts ??= [];
    commitment.receipts.push(receipt);
    addEvent(group, now, 'leg_invoiced', actor, {
        key, receipt, usage: totalUsage, total: invoice.total,
        wallet: walletPaid, voucher: voucherPaid,
    });

    if (group.legs.every(item => item.phase === 'invoiced')) {
        group.phase = 'settled';
        commitment.state = 'closed';
        commitment.closedAt = now;
        addEvent(group, now, 'group_settled', actor, {
            receipts: group.legs.map(item => item.invoice?.receipt),
            total: group.legs.reduce((sum, item) => sum + (item.invoice?.total ?? 0), 0),
        });
    }
    return { group, leg, invoice };
}

/** Dispatcher lifecycle sweep: expire stale quotes, close missed windows, start ripe groups. */
export function sweepGroups(state: State, now: Minute) {
    const ended: { id: string; reason: GroupEndReason }[] = [];
    const started: string[] = [];
    for (const group of Object.values(state.groups)) {
        if (group.phase === 'quoted') {
            const stale = group.legs.find(leg => leg.expiresAt <= now);
            if (stale) {
                endGroup(state, group, 'failed', 'quote_expired',
                    '资源腿「' + stale.key + '」的报价已届期，整组申请结束', now);
                ended.push({ id: group.id, reason: 'quote_expired' });
            }
            continue;
        }
        if (group.phase !== 'confirmed') {
            continue;
        }
        if (group.legs.every(leg => leg.phase === 'ready')) {
            const result = tryStartGroup(state, group, now);
            if (result.started) {
                started.push(group.id);
            } else if (result.ended) {
                ended.push({ id: group.id, reason: group.endReason ?? 'window_missed' });
            }
        } else if (now >= group.end) {
            endGroup(state, group, 'failed', 'window_missed',
                '共同开始窗口已经届满，仍有资源腿未报告准备就绪', now);
            ended.push({ id: group.id, reason: 'window_missed' });
        }
    }
    return { ended, started };
}

export interface GroupPending {
    waiting: { id: string; ready: number; total: number; end: Minute }[];
    live: { id: string; commonStart?: Minute; end: Minute; legs: number }[];
    needsUse: { id: string; legKey: string; supplier: string; gaps: unknown[] }[];
    readyForBill: { id: string; legKey: string; supplier: string }[];
}

export function pendingGroups(state: State, now: Minute, supplier?: string): GroupPending {
    const result: GroupPending = { waiting: [], live: [], needsUse: [], readyForBill: [] };
    for (const group of Object.values(state.groups).sort((a, b) => a.end - b.end || a.id.localeCompare(b.id))) {
        const visibleLegs = supplier ? group.legs.filter(leg => leg.supplier === supplier) : group.legs;
        if (!visibleLegs.length) {
            continue;
        }
        if (group.phase === 'confirmed') {
            const ready = group.legs.filter(leg => leg.phase === 'ready').length;
            result.waiting.push({ id: group.id, ready, total: group.legs.length, end: group.end });
            continue;
        }
        if (group.phase === 'running' || group.phase === 'settling') {
            result.live.push({ id: group.id, commonStart: group.commonStart, end: group.end, legs: visibleLegs.length });
        }
        for (const leg of visibleLegs) {
            const meter = state.meters[leg.allocationId];
            if (!meter || leg.phase === 'invoiced') {
                continue;
            }
            const view = usage.summary(meter, group.end);
            if (view.gaps.length) {
                result.needsUse.push({ id: group.id, legKey: leg.key, supplier: leg.supplier, gaps: view.gaps });
            } else if (leg.phase === 'finished') {
                result.readyForBill.push({ id: group.id, legKey: leg.key, supplier: leg.supplier });
            }
        }
    }
    return result;
}

function legView(state: State, group: Group, leg: GroupLeg, now: Minute) {
    const meter = state.meters[leg.allocationId];
    const allocation = state.inventory.allocations[leg.allocationId];
    const metering = meter ? usage.summary(meter, group.end) : null;
    return {
        key: leg.key,
        poolId: leg.poolId,
        supplier: leg.supplier,
        region: leg.region,
        profile: leg.profile,
        units: leg.units,
        // The slot reserved for this pool's quote (the agreed common window).
        start: group.start,
        end: group.end,
        window: { start: group.start, end: group.end },
        timeout: leg.timeout,
        createdAt: leg.createdAt,
        expiresAt: leg.expiresAt,
        quoteLive: leg.phase === 'quoted' ? leg.expiresAt > now : leg.phase !== 'released',
        price: leg.price,
        phase: leg.phase,
        readyAt: leg.readyAt,
        readyNote: leg.readyNote,
        unavailableAt: leg.unavailableAt,
        unavailableReason: leg.unavailableReason,
        effectiveStart: leg.effectiveStart,
        effectiveEnd: leg.effectiveEnd,
        outcome: leg.outcome,
        allocation: allocation ? {
            state: allocation.state,
            start: allocation.start,
            end: allocation.end,
            closedAt: allocation.closedAt,
            reason: allocation.reason,
        } : null,
        metering,
        invoice: leg.invoice ?? null,
    };
}

export function groupView(state: State, group: Group, actor: Actor, now: Minute) {
    const supplierView = actor.role === 'supplier';
    const legs = supplierView ? group.legs.filter(leg => leg.supplier === actor.id) : group.legs;
    const paidTotal = group.legs.reduce((sum, leg) => sum + (leg.invoice?.total ?? 0), 0);
    return {
        id: group.id,
        tenant: group.tenant,
        phase: group.phase,
        stage: stageOf(group),
        start: group.start,
        end: group.end,
        window: { start: group.start, end: group.end },
        maximum: group.maximum,
        totalCeiling: totalCeiling(group),
        paidTotal,
        voucherId: group.voucherId ?? null,
        createdAt: group.createdAt,
        confirmedAt: group.confirmedAt ?? null,
        commonStart: group.commonStart ?? null,
        endedAt: group.endedAt ?? null,
        endReason: group.endReason ?? null,
        failureNote: group.failureNote ?? null,
        readyCount: group.legs.filter(leg => leg.phase === 'ready' || leg.phase === 'started').length,
        legs: legs.map(leg => legView(state, group, leg, now)),
        commitment: supplierView ? undefined : (state.ledger.commitments[group.id] ?? null),
    };
}

export function listGroups(state: State, actor: Actor, phase: GroupPhase | undefined,
    after: string | undefined, limit: number, now: Minute) {
    const ordered = Object.values(state.groups)
        .filter(group => actor.role === 'tenant' ? group.tenant === actor.id
            : actor.role === 'supplier' ? group.legs.some(leg => leg.supplier === actor.id)
            : true)
        .filter(group => !phase || group.phase === phase)
        .filter(group => !after || group.id > after)
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        .slice(0, limit + 1);
    const visible = ordered.slice(0, limit);
    return {
        groups: visible.map(group => groupView(state, group, actor, now)),
        next: ordered.length > limit ? visible.at(-1)?.id ?? null : null,
    };
}

/** Read a settled group-leg receipt through the existing invoice lookup. */
export function readGroupInvoice(state: State, ref: string, actor: Actor) {
    const parts = ref.split(':');
    if (parts.length !== 3 || parts[0] !== 'group') {
        absent('receipt_missing', '没有查到结算回执');
    }
    const group = groupById(state.groups, parts[1]!);
    const leg = group.legs.find(item => item.key === parts[2]);
    if (!leg) {
        absent('receipt_missing', '没有查到该成组资源腿的结算回执');
    }
    accessGroup(actor, group);
    if (actor.role === 'supplier' && leg.supplier !== actor.id) {
        denied();
    }
    const meter = state.meters[leg.allocationId];
    return {
        grouped: true,
        groupId: group.id,
        legKey: leg.key,
        orderId: ref,
        tenant: group.tenant,
        provider: { id: leg.supplier, poolId: leg.poolId, region: leg.region },
        price: leg.price,
        outcome: leg.outcome,
        billedWindow: leg.effectiveStart === undefined ? null : {
            start: leg.effectiveStart,
            end: leg.effectiveEnd,
        },
        meterReceipts: meter?.readings.map(reading => reading.receipt) ?? [],
        invoice: leg.invoice,
        commitment: actor.role !== 'supplier' ? state.ledger.commitments[group.id] : undefined,
    };
}
