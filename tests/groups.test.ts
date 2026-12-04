import assert from 'node:assert/strict';
import test from 'node:test';
import type { Actor } from '../src/core.js';
import { at, connect, dispatcher, finance, other, reading, stamp, tenant, window, type Desk } from './support.js';

const lab: Actor = { role: 'supplier', id: 'lab' };
const gpuVendor: Actor = { role: 'supplier', id: 'gpu-vendor' };
const preVendor: Actor = { role: 'supplier', id: 'pre-vendor' };
const cashVendor: Actor = { role: 'supplier', id: 'cash-vendor' };
const soloVendor: Actor = { role: 'supplier', id: 'solo-vendor' };

const GPU_CEILING = 60 * 2 * 3 + 20; // 380
const PRE_CEILING = 60 * 4 * 1 + 10; // 250
const TOTAL_CEILING = GPU_CEILING + PRE_CEILING; // 630

function groupBody(id: string, extra: Record<string, unknown> = {}) {
    return {
        id,
        ...window('12:00', '13:00'),
        maximum: 5000,
        legs: [
            { key: 'compute', poolId: 'gpu', units: 2, timeout: 60 },
            { key: 'prep', poolId: 'pre', units: 4, timeout: 45 },
        ],
        ...extra,
    };
}

async function setupTwoSuppliers(h: Desk, credit = 100_000) {
    await h.send('/pools', dispatcher, {
        id: 'gpu', supplier: gpuVendor.id, region: 'east', profile: 'simulation', capacity: 4,
    });
    await h.send('/pools', dispatcher, {
        id: 'pre', supplier: preVendor.id, region: 'east', profile: 'render-small', capacity: 8,
    });
    await h.send('/pools/gpu/tariffs', gpuVendor, {
        id: 'gpu-rate', ...window('09:00', '18:00'), unitRate: 3, bookingFee: 20, cancelFee: 5,
    });
    await h.send('/pools/pre/tariffs', preVendor, {
        id: 'pre-rate', ...window('09:00', '18:00'), unitRate: 1, bookingFee: 10, cancelFee: 2,
    });
    await h.send('/wallets', finance, { tenant: tenant.id });
    await h.send('/wallets/studio/credit', finance, { payment: 'credit-group', amount: credit });
}

test('一个请求约定两池与共同窗口：两份报价可查、确认只产生一份承诺，齐备后按共同起点分别计量出账', async t => {
    const h = await connect(t);
    // Both pools belong to the SAME supplier.
    await h.send('/pools', dispatcher, {
        id: 'gpu', supplier: lab.id, region: 'east', profile: 'simulation', capacity: 4,
    });
    await h.send('/pools', dispatcher, {
        id: 'pre', supplier: lab.id, region: 'east', profile: 'render-small', capacity: 8,
    });
    await h.send('/pools/gpu/tariffs', lab, {
        id: 'gpu-rate', ...window('09:00', '18:00'), unitRate: 3, bookingFee: 20, cancelFee: 5,
    });
    await h.send('/pools/pre/tariffs', lab, {
        id: 'pre-rate', ...window('09:00', '18:00'), unitRate: 1, bookingFee: 10, cancelFee: 2,
    });
    await h.send('/wallets', finance, { tenant: tenant.id });
    await h.send('/wallets/studio/credit', finance, { payment: 'credit-lab', amount: 100_000 });

    const created = await h.send('/groups', tenant, groupBody('grp1'));
    const group = created.result;
    assert.equal(group.phase, 'quoted');
    assert.equal(group.stage, 'awaiting_confirmation');
    assert.equal(group.totalCeiling, TOTAL_CEILING);
    assert.equal(group.legs[0].key, 'compute');
    assert.equal(group.legs[0].price.ceiling, GPU_CEILING);
    assert.equal(group.legs[1].price.ceiling, PRE_CEILING);
    // The two quote validities differ because per-leg hold timeouts differ.
    assert.equal(group.legs[0].expiresAt, stamp('10:00'));
    assert.equal(group.legs[1].expiresAt, stamp('09:45'));
    assert.ok(group.legs[0].expiresAt > group.legs[1].expiresAt);

    const gpuForecast = await h.get('/pools/gpu/forecast' +
        '?start=' + at('12:00') + '&end=' + at('13:00'), dispatcher);
    assert.equal(gpuForecast.segments[0].held, 2);
    assert.equal(gpuForecast.segments[0].sellable, 2);

    const confirmed = await h.send('/groups/grp1/confirm', tenant, {}, 'grp1-confirm-key');
    assert.equal(confirmed.replayed, false);
    assert.equal(confirmed.result.commitment.id, 'grp1');
    assert.equal(confirmed.result.commitment.ceiling, TOTAL_CEILING);
    assert.equal(confirmed.result.commitment.walletHold, TOTAL_CEILING);
    const replay = await h.send('/groups/grp1/confirm', tenant, {}, 'grp1-confirm-key');
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, confirmed.revision);

    const view = await h.get('/groups/grp1', tenant);
    assert.equal(view.phase, 'confirmed');
    assert.equal(view.stage, 'waiting_other');
    assert.equal(view.commitment.state, 'held');
    assert.equal((await h.get('/wallets/studio', tenant)).wallet.held, TOTAL_CEILING);
    // No independent single-pool orders were created for the legs.
    assert.equal((await h.get('/orders', tenant)).orders.length, 0);

    h.time('12:05');
    const readyFirst = await h.send('/groups/grp1/legs/compute/ready', lab, { note: '计算卡已上电' });
    assert.equal(readyFirst.result.started, false);
    assert.equal(readyFirst.result.group.stage, 'waiting_other');
    assert.equal(readyFirst.result.group.legs[0].readyNote, '计算卡已上电');

    h.time('12:10');
    const readySecond = await h.send('/groups/grp1/legs/prep/ready', lab, {});
    assert.equal(readySecond.result.started, true);
    assert.equal(readySecond.result.commonStart, stamp('12:10'));
    const running = readySecond.result.group;
    assert.equal(running.phase, 'running');
    assert.equal(running.stage, 'available');
    assert.equal(running.commonStart, stamp('12:10'));
    for (const leg of running.legs) {
        assert.equal(leg.metering.startedAt, stamp('12:10'));
        assert.equal(leg.effectiveStart, stamp('12:10'));
    }

    h.time('12:25');
    await h.send('/groups/grp1/legs/prep/close-service', lab, {});
    await h.send('/groups/grp1/legs/prep/readings', lab, reading('pre-r1', '12:10', '12:25', 40));
    h.time('12:40');
    await h.send('/groups/grp1/legs/compute/close-service', lab, {});
    await h.send('/groups/grp1/legs/compute/readings', lab, reading('gpu-r1', '12:10', '12:40', 50));

    const pending = await h.get('/operations/pending', dispatcher);
    assert.deepEqual(pending.groups.readyForBill.map((item: { legKey: string }) => item.legKey).sort(),
        ['compute', 'prep']);

    const billPrep = await h.send('/groups/grp1/legs/prep/invoice', finance, { receipt: 'grp-bill-prep' });
    assert.deepEqual(billPrep.result.invoice, {
        receipt: 'grp-bill-prep', at: stamp('12:40'), usage: 40, fee: 10, rate: 1,
        metered: 40, total: 50, voucher: 0, wallet: 50, legKey: 'prep',
    });
    const billGpu = await h.send('/groups/grp1/legs/compute/invoice', finance, { receipt: 'grp-bill-gpu' });
    assert.equal(billGpu.result.invoice.total, 170);
    assert.equal(billGpu.result.group.phase, 'settled');
    assert.equal(billGpu.result.group.paidTotal, 220);

    const wallet = await h.get('/wallets/studio', tenant);
    assert.equal(wallet.wallet.held, 0);
    assert.equal(wallet.wallet.spent, 220);
    assert.equal(wallet.wallet.available, 100_000 - 220);
    assert.deepEqual(wallet.problems, []);

    const prepReceipt = await h.get('/invoices/grp-bill-prep', lab);
    assert.equal(prepReceipt.grouped, true);
    assert.equal(prepReceipt.legKey, 'prep');
    assert.equal(prepReceipt.invoice.total, 50);
    assert.equal(prepReceipt.commitment, undefined);
    const gpuReceipt = await h.get('/invoices/grp-bill-gpu', tenant);
    assert.equal(gpuReceipt.commitment.state, 'closed');
    assert.deepEqual(gpuReceipt.commitment.receipts, ['grp-bill-prep', 'grp-bill-gpu']);

    const history = await h.get('/groups/grp1/history', tenant);
    const events = history.events.map((event: { event: string }) => event.event);
    for (const name of ['group_created', 'group_confirmed', 'leg_ready', 'group_started',
        'leg_closed', 'leg_invoiced', 'group_settled']) {
        assert.ok(events.includes(name), '缺少事件 ' + name);
    }
    assert.equal(events.filter((name: string) => name === 'leg_ready').length, 2);
});

test('两池分属不同供应方：供应方只能读回自己的腿；一方报无法启动后整组结束、库存释放可再售、准备记录保留', async t => {
    const h = await connect(t);
    await setupTwoSuppliers(h, 1000);
    await h.send('/groups', tenant, groupBody('grp2'));
    await h.send('/groups/grp2/confirm', tenant, {});

    h.time('12:05');
    const gpuReady = await h.send('/groups/grp2/legs/compute/ready', gpuVendor, { note: '算力卡已就绪' });
    assert.equal(gpuReady.result.group.stage, 'waiting_other');

    // The compute supplier sees only their own leg, never the other pool's price.
    const gpuView = await h.get('/groups/grp2', gpuVendor);
    assert.equal(gpuView.legs.length, 1);
    assert.equal(gpuView.legs[0].key, 'compute');
    assert.equal(gpuView.legs[0].supplier, gpuVendor.id);
    assert.equal(gpuView.commitment, undefined);
    const gpuList = await h.get('/groups', gpuVendor);
    assert.equal(gpuList.groups.length, 1);
    assert.equal(gpuList.groups[0].legs.length, 1);

    // A supplier cannot touch the other leg's readiness.
    await h.fail('/groups/grp2/legs/prep/ready', gpuVendor, {}, 403, 'forbidden');
    // Tenants and suppliers cannot settle a group leg.
    await h.fail('/groups/grp2/legs/compute/invoice', tenant, { receipt: 'nope' }, 403, 'forbidden');
    await h.fail('/groups/grp2/legs/compute/invoice', gpuVendor, { receipt: 'nope' }, 403, 'forbidden');

    h.time('12:20');
    const abort = await h.send('/groups/grp2/legs/prep/unavailable', preVendor,
        { reason: '预处理设备故障，当天无法按约启动' });
    assert.equal(abort.result.group.phase, 'failed');
    assert.equal(abort.result.group.stage, 'ended');
    assert.equal(abort.result.group.endReason, 'supplier_unavailable');

    const view = await h.get('/groups/grp2', tenant);
    const compute = view.legs.find((leg: { key: string }) => leg.key === 'compute');
    const prep = view.legs.find((leg: { key: string }) => leg.key === 'prep');
    assert.equal(compute.phase, 'released');
    assert.equal(compute.readyAt, stamp('12:05'));
    assert.equal(compute.readyNote, '算力卡已就绪');
    assert.equal(prep.unavailableAt, stamp('12:20'));
    assert.match(prep.unavailableReason, /预处理设备故障/);
    assert.equal(compute.metering, null);

    const history = await h.get('/groups/grp2/history', tenant);
    assert.deepEqual(history.events.map((e: { event: string }) => e.event),
        ['group_created', 'group_confirmed', 'leg_ready', 'leg_unavailable', 'group_ended']);

    for (const [pool, capacity] of [['gpu', 4], ['pre', 8]] as const) {
        // Query the still-future part of the agreed window; the released legs must
        // restore full sellable capacity there.
        const forecast = await h.get('/pools/' + pool + '/forecast' +
            '?start=' + at('12:20') + '&end=' + at('13:00'), dispatcher);
        assert.equal(forecast.segments[0].sellable, capacity);
    }
    const wallet = await h.get('/wallets/studio', tenant);
    assert.equal(wallet.wallet.held, 0);
    assert.equal(wallet.wallet.available, 1000);
    assert.deepEqual(wallet.problems, []);
    assert.equal(view.commitment.state, 'closed');

    // Released inventory is immediately sellable again through the ordinary flow
    // for a later future window.
    const resale = await h.send('/quotes', tenant, {
        id: 'resale-gpu', poolId: 'gpu', units: 1, timeout: 30, maximum: 500, ...window('13:00', '14:00'),
    });
    assert.equal(resale.result.phase, 'offered');

    // The other supplier's receipt readback stays isolated once bills exist elsewhere;
    // here the failed group has no receipt, and a foreign supplier cannot read the group.
    const foreign = await fetch(h.origin + '/groups/grp2', {
        headers: { 'x-desk-role': 'supplier', 'x-desk-user': 'someone-else' },
    });
    assert.equal(foreign.status, 403);
});

test('一条腿报价先到期时整组确认被拒，另一条腿不会被扣成正式订单；sweep 连带收尾后库存可再售', async t => {
    const h = await connect(t);
    await setupTwoSuppliers(h, 1000);
    await h.send('/groups', tenant, groupBody('grp-exp', {
        legs: [
            { key: 'fast', poolId: 'gpu', units: 1, timeout: 10 },
            { key: 'slow', poolId: 'pre', units: 1, timeout: 90 },
        ],
    }));
    h.time('09:15');
    await h.fail('/groups/grp-exp/confirm', tenant, {}, 409, 'group_quote_inactive');

    assert.equal((await h.get('/wallets/studio', tenant)).wallet.held, 0);
    const stillQuoted = await h.get('/groups/grp-exp', tenant);
    assert.equal(stillQuoted.phase, 'quoted');

    const gpuForecast = await h.get('/pools/gpu/forecast' +
        '?start=' + at('12:00') + '&end=' + at('13:00'), dispatcher);
    assert.equal(gpuForecast.segments[0].held, 0);
    const preForecast = await h.get('/pools/pre/forecast' +
        '?start=' + at('12:00') + '&end=' + at('13:00'), dispatcher);
    assert.equal(preForecast.segments[0].held, 1);

    const sweep = await h.send('/operations/expire', dispatcher, {});
    assert.deepEqual(sweep.result.groups.ended, [{ id: 'grp-exp', reason: 'quote_expired' }]);

    const ended = await h.get('/groups/grp-exp', tenant);
    assert.equal(ended.phase, 'failed');
    assert.equal(ended.endReason, 'quote_expired');
    const preAfter = await h.get('/pools/pre/forecast' +
        '?start=' + at('12:00') + '&end=' + at('13:00'), dispatcher);
    assert.equal(preAfter.segments[0].held, 0);

    const resale = await h.send('/quotes', tenant, {
        id: 'resale-pre', poolId: 'pre', units: 1, timeout: 30, maximum: 500, ...window('12:00', '13:00'),
    });
    assert.equal(resale.result.phase, 'offered');
    await h.fail('/groups/grp-exp/confirm', tenant, {}, 409, 'group_state');
});

test('确认时余额不足整组不成交，补款后可用原请求继续确认，全程只有一份成组承诺', async t => {
    const h = await connect(t);
    await setupTwoSuppliers(h, 700);
    // The group application is quoted while the full balance is available.
    await h.send('/groups', tenant, groupBody('grp-fund'));

    // A separate ordinary order then parks 130 of the 700 balance.
    await h.send('/pools', dispatcher, {
        id: 'cash', supplier: cashVendor.id, region: 'east', profile: 'render-small', capacity: 2,
    });
    await h.send('/pools/cash/tariffs', cashVendor, {
        id: 'cash-rate', ...window('09:00', '18:00'), unitRate: 2, bookingFee: 10, cancelFee: 3,
    });
    await h.send('/quotes', tenant, {
        id: 'cash-order', poolId: 'cash', units: 1, timeout: 45, maximum: 500, ...window('12:00', '13:00'),
    });
    await h.send('/quotes/cash-order/confirm', tenant, {});
    assert.equal((await h.get('/wallets/studio', tenant)).wallet.held, 130);

    await h.fail('/groups/grp-fund/confirm', tenant, {}, 409, 'insufficient_credit');

    assert.equal((await h.get('/wallets/studio', tenant)).wallet.held, 130);
    const forecast = await h.get('/pools/gpu/forecast' +
        '?start=' + at('12:00') + '&end=' + at('13:00'), dispatcher);
    assert.equal(forecast.segments[0].held, 2);
    assert.equal((await h.get('/groups/grp-fund', tenant)).phase, 'quoted');

    await h.send('/wallets/studio/credit', finance, { payment: 'credit-more', amount: 100 });
    const confirmed = await h.send('/groups/grp-fund/confirm', tenant, {}, 'grp-fund-confirm');
    assert.equal(confirmed.result.commitment.ceiling, TOTAL_CEILING);
    const wallet = await h.get('/wallets/studio', tenant);
    assert.equal(wallet.wallet.held, 130 + TOTAL_CEILING);
    const commitment = (await h.get('/groups/grp-fund', tenant)).commitment;
    assert.equal(commitment.id, 'grp-fund');
    assert.equal(commitment.state, 'held');
});

test('共同窗口届满仍未齐备会被 sweep 结束；第二份就绪迟到同样结束，已就绪记录保留', async t => {
    const h = await connect(t);
    await setupTwoSuppliers(h, 1000);
    await h.send('/groups', tenant, groupBody('grp-win'));
    await h.send('/groups/grp-win/confirm', tenant, {});
    h.time('12:05');
    await h.send('/groups/grp-win/legs/compute/ready', gpuVendor, {});
    h.time('13:05');
    const sweep = await h.send('/operations/groups-sweep', dispatcher, {});
    assert.deepEqual(sweep.result.ended, [{ id: 'grp-win', reason: 'window_missed' }]);
    const ended = await h.get('/groups/grp-win', tenant);
    assert.equal(ended.phase, 'failed');
    assert.equal(ended.endReason, 'window_missed');
    assert.equal(ended.legs[0].readyAt, stamp('12:05'));
    assert.equal((await h.get('/wallets/studio', tenant)).wallet.held, 0);

    // Late second readiness is recorded but the group still ends.
    await h.send('/groups', tenant, groupBody('grp-late', { ...window('14:00', '15:00') }));
    await h.send('/groups/grp-late/confirm', tenant, {});
    h.time('14:05');
    await h.send('/groups/grp-late/legs/compute/ready', gpuVendor, {});
    h.time('15:05');
    const late = await h.send('/groups/grp-late/legs/prep/ready', preVendor, { note: '晚到的准备' });
    assert.equal(late.result.started, false);
    assert.equal(late.result.ended, true);
    assert.equal(late.result.reason, 'window_missed');
    const lateView = await h.get('/groups/grp-late', tenant);
    const prepLeg = lateView.legs.find((leg: { key: string }) => leg.key === 'prep');
    assert.equal(prepLeg.readyAt, stamp('15:05'));
    assert.equal(prepLeg.readyNote, '晚到的准备');
});

test('双方在窗口开启前就绪不会提前计费；窗口开启后显式启动，计量起点锚定共同起点', async t => {
    const h = await connect(t);
    await setupTwoSuppliers(h, 1000);
    await h.send('/groups', tenant, groupBody('grp-early'));
    await h.send('/groups/grp-early/confirm', tenant, {});

    h.time('11:45');
    await h.send('/groups/grp-early/legs/compute/ready', gpuVendor, {});
    const bothEarly = await h.send('/groups/grp-early/legs/prep/ready', preVendor, {});
    assert.equal(bothEarly.result.started, false);
    assert.equal(bothEarly.result.reason, 'before_window');
    assert.equal(bothEarly.result.commonStart, stamp('12:00'));
    assert.equal(bothEarly.result.group.phase, 'confirmed');
    assert.equal(bothEarly.result.group.stage, 'available');

    h.time('12:00');
    const started = await h.send('/groups/grp-early/start', tenant, {});
    assert.equal(started.result.started, true);
    assert.equal(started.result.commonStart, stamp('12:00'));
    const view = await h.get('/groups/grp-early', tenant);
    assert.equal(view.commonStart, stamp('12:00'));
    assert.equal(view.legs[0].metering.startedAt, stamp('12:00'));

    // Usage covering time before the anchored common start is rejected.
    await h.fail('/groups/grp-early/legs/compute/readings', gpuVendor,
        reading('early-gap', '11:45', '12:00', 30), 422, 'outside_usage');

    h.time('12:05');
    await h.send('/groups/grp-early/legs/compute/close-service', gpuVendor, {});
    const report = await h.send('/groups/grp-early/legs/compute/readings', gpuVendor,
        reading('on-time', '12:00', '12:05', 10));
    assert.equal(report.result.reading.unitMinutes, 10);
});

test('租户可在启动前撤销成组；其他租户被拒；重启后成组状态与原请求重放保持', async t => {
    const h = await connect(t);
    await setupTwoSuppliers(h, 1000);

    // Unconfirmed application cancellation releases both holds with no commitment.
    await h.send('/groups', tenant, groupBody('grp-q'));
    await h.fail('/groups/grp-q/cancel', other, { reason: '误提交' }, 403, 'forbidden');
    await h.send('/groups/grp-q/cancel', tenant, { reason: '改走单池' });
    const cancelledQuote = await h.get('/groups/grp-q', tenant);
    assert.equal(cancelledQuote.phase, 'cancelled');
    assert.equal(cancelledQuote.endReason, 'tenant_cancelled');
    const qForecast = await h.get('/pools/gpu/forecast' +
        '?start=' + at('12:00') + '&end=' + at('13:00'), dispatcher);
    assert.equal(qForecast.segments[0].held, 0);

    // Confirmed-but-not-started cancellation unwinds the one commitment.
    await h.send('/groups', tenant, groupBody('grp-cancel'));
    await h.send('/groups/grp-cancel/confirm', tenant, {}, 'cancel-confirm-key');
    h.time('12:05');
    await h.send('/groups/grp-cancel/legs/compute/ready', gpuVendor, {});
    await h.send('/groups/grp-cancel/cancel', tenant, { reason: '任务取消' });
    const cancelled = await h.get('/groups/grp-cancel', tenant);
    assert.equal(cancelled.phase, 'cancelled');
    assert.equal(cancelled.legs[0].readyAt, stamp('12:05'));
    assert.equal((await h.get('/wallets/studio', tenant)).wallet.held, 0);
    await h.fail('/groups/grp-cancel/confirm', tenant, {}, 409, 'group_state');

    // Persistence: reopen the same snapshot and replay the confirmation write.
    const file = h.file;
    await h.close();
    const restored = await connect(t, file, '09:02');
    const replay = await restored.send('/groups/grp-cancel/confirm', tenant, {}, 'cancel-confirm-key');
    assert.equal(replay.replayed, true);
    const restoredView = await restored.get('/groups/grp-cancel', tenant);
    assert.equal(restoredView.phase, 'cancelled');
    const audit = await restored.get('/operations/audit?subject=grp-cancel', dispatcher);
    assert.deepEqual(audit.entries.map((e: { action: string }) => e.action),
        ['create_group', 'confirm_group', 'group_leg_ready', 'cancel_group']);
    assert.deepEqual(restored.errors, []);
});

test('同地区两池可共用一张算力券，两腿出账后券与余额按成组承诺分摊且账实相符', async t => {
    const h = await connect(t);
    await setupTwoSuppliers(h, 100_000);
    await h.send('/vouchers', finance, {
        id: 'east-grant', tenant: tenant.id, region: 'east', expiresAt: at('18:00'), amount: 100,
    });
    const created = await h.send('/groups', tenant, groupBody('grp-v', { voucherId: 'east-grant' }));
    assert.equal(created.result.voucherId, 'east-grant');
    const confirmed = await h.send('/groups/grp-v/confirm', tenant, {});
    assert.equal(confirmed.result.commitment.voucherHold, 100);
    assert.equal(confirmed.result.commitment.walletHold, TOTAL_CEILING - 100);

    h.time('12:05');
    await h.send('/groups/grp-v/legs/compute/ready', gpuVendor, {});
    h.time('12:10');
    await h.send('/groups/grp-v/legs/prep/ready', preVendor, {});
    h.time('12:30');
    await h.send('/groups/grp-v/legs/prep/close-service', preVendor, {});
    await h.send('/groups/grp-v/legs/prep/readings', preVendor, reading('v-pre', '12:10', '12:30', 60));
    h.time('12:45');
    await h.send('/groups/grp-v/legs/compute/close-service', gpuVendor, {});
    await h.send('/groups/grp-v/legs/compute/readings', gpuVendor, reading('v-gpu', '12:10', '12:45', 70));

    // Voucher holds are allocated across legs in declaration order: the compute
    // leg (ceiling 380) consumes the whole 100 voucher hold first.
    const prepBill = await h.send('/groups/grp-v/legs/prep/invoice', finance, { receipt: 'v-bill-pre' });
    // prep: 60 unit-min * 1 + fee 10 = 70, all wallet.
    assert.equal(prepBill.result.invoice.total, 70);
    assert.equal(prepBill.result.invoice.voucher, 0);
    assert.equal(prepBill.result.invoice.wallet, 70);
    const gpuBill = await h.send('/groups/grp-v/legs/compute/invoice', finance, { receipt: 'v-bill-gpu' });
    // compute: 70 * 3 + 20 = 230; 100 from voucher, 130 wallet.
    assert.equal(gpuBill.result.invoice.total, 230);
    assert.equal(gpuBill.result.invoice.voucher, 100);
    assert.equal(gpuBill.result.invoice.wallet, 130);

    const account = await h.get('/wallets/studio', tenant);
    assert.equal(account.wallet.held, 0);
    assert.equal(account.wallet.spent, 200);
    assert.equal(account.vouchers[0].redeemed, 100);
    assert.equal(account.vouchers[0].reserved, 0);
    assert.deepEqual(account.problems, []);

    // Cross-supplier receipt isolation after settlement.
    const prepByGpu = await fetch(h.origin + '/invoices/v-bill-pre', {
        headers: { 'x-desk-role': 'supplier', 'x-desk-user': gpuVendor.id },
    });
    assert.equal(prepByGpu.status, 403);
    const prepByPre = await (await fetch(h.origin + '/invoices/v-bill-pre', {
        headers: { 'x-desk-role': 'supplier', 'x-desk-user': preVendor.id },
    })).json();
    assert.equal(prepByPre.result.invoice.total, 70);
});

test('成组流程与原有单池订单并存，单池订单仍走原确认、计量、结算路径', async t => {
    const h = await connect(t);
    await setupTwoSuppliers(h, 100_000);
    await h.send('/pools', dispatcher, {
        id: 'solo', supplier: soloVendor.id, region: 'east', profile: 'render-small', capacity: 2,
    });
    await h.send('/pools/solo/tariffs', soloVendor, {
        id: 'solo-rate', ...window('09:00', '18:00'), unitRate: 2, bookingFee: 10, cancelFee: 3,
    });
    await h.send('/groups', tenant, groupBody('grp-mix'));
    await h.send('/groups/grp-mix/confirm', tenant, {});

    const solo = await h.send('/quotes', tenant, {
        id: 'solo-order', poolId: 'solo', units: 1, timeout: 45, maximum: 500, ...window('12:00', '13:00'),
    });
    assert.equal(solo.result.price.ceiling, 130);
    await h.send('/quotes/solo-order/confirm', tenant, {});
    const orders = await h.get('/orders', tenant);
    assert.deepEqual(orders.orders.map((o: { id: string }) => o.id), ['solo-order']);

    h.time('12:05');
    await h.send('/orders/solo-order/activate', soloVendor, {});
    h.time('12:20');
    await h.send('/orders/solo-order/close-service', soloVendor, {});
    await h.send('/orders/solo-order/readings', soloVendor, reading('solo-use', '12:05', '12:20', 15));
    const bill = await h.send('/orders/solo-order/invoice', finance, { receipt: 'solo-bill' });
    assert.equal(bill.result.invoice.total, 40); // 15*2 + 10

    const groups = await h.get('/groups', tenant);
    assert.deepEqual(groups.groups.map((g: { id: string }) => g.id), ['grp-mix']);
    const reconcile = await h.get('/operations/reconcile' +
        '?start=' + at('09:00') + '&end=' + at('18:00'), finance);
    assert.equal(reconcile.total.billed, 40);
    assert.equal(reconcile.page[0].orderId, 'solo-order');
});

test('成组接口兼容别名路径、位置腿编号与常见请求字段名', async t => {
    const h = await connect(t);
    await setupTwoSuppliers(h, 1000);

    // `/group-orders` collection alias + `items`/`pool`/leg `id` field names.
    const created = await h.send('/group-orders', tenant, {
        id: 'alias2',
        ...window('12:00', '13:00'),
        maximum: 9999,
        items: [
            { id: 'compute', pool: 'gpu', units: 1, timeout: 30 },
            { id: 'prep', pool: 'pre', units: 1, timeout: 30 },
        ],
    });
    assert.equal(created.result.id, 'alias2');
    assert.deepEqual(created.result.legs.map((leg: { key: string }) => leg.key), ['compute', 'prep']);

    await h.send('/groups/alias2/confirm', tenant, {});

    h.time('12:05');
    // Positional leg token `1` (first leg) + `/mark-ready` suffix alias.
    const readyOne = await h.send('/groups/alias2/legs/1/mark-ready', gpuVendor, {});
    assert.equal(readyOne.result.started, false);
    assert.equal(readyOne.result.group.legs[0].key, 'compute');

    h.time('12:10');
    // `/bundles` prefix alias + positional token `2` + `/readiness` suffix alias.
    const readyTwo = await h.send('/bundles/alias2/legs/2/readiness', preVendor, {});
    assert.equal(readyTwo.result.started, true);
    assert.equal(readyTwo.result.commonStart, stamp('12:10'));

    const list = await h.get('/group-orders?phase=running', tenant);
    assert.deepEqual(list.groups.map((g: { id: string; stage: string }) => [g.id, g.stage]),
        [['alias2', 'available']]);
});
