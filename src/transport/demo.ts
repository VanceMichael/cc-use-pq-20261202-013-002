import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDesk } from './server.js';
import { minute, type Role } from '../core.js';

const directory = mkdtempSync(join(tmpdir(), 'compute-desk-demo-'));
const stamp = (at: string) => '2026-12-10T' + at + ':00Z';
let clock = minute(new Date(stamp('09:00')));
let serial = 0;
const server = createDesk({
    file: join(directory, 'desk.json'),
    clock: () => clock,
    onError: error => console.error(error),
});
server.listen(0, '127.0.0.1');
try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    async function call(role: Role, id: string, path: string, body?: object) {
        const response = await fetch(base + path, {
            method: body ? 'POST' : 'GET',
            body: body ? JSON.stringify(body) : undefined,
            headers: {
                'x-desk-role': role,
                'x-desk-user': id,
                'idempotency-key': 'demo-' + ++serial,
                'content-type': 'application/json',
            },
        });
        const result = await response.json();
        if (!response.ok) {
            throw new Error(JSON.stringify({ path, status: response.status, result }));
        }
        return result.result;
    }
    await call('dispatcher', 'desk', '/pools', {
        id: 'pool', supplier: 'vendor', region: 'east', profile: 'render-small', capacity: 2,
    });
    await call('supplier', 'vendor', '/pools/pool/tariffs', {
        id: 'regular', start: stamp('09:00'), end: stamp('18:00'), unitRate: 2, bookingFee: 10, cancelFee: 2,
    });
    await call('finance', 'accounts', '/wallets', { tenant: 'studio' });
    await call('finance', 'accounts', '/wallets/studio/credit', { payment: 'credit01', amount: 500 });
    await call('finance', 'accounts', '/vouchers', {
        id: 'grant', tenant: 'studio', region: 'east', expiresAt: stamp('18:00'), amount: 30,
    });
    await call('tenant', 'studio', '/quotes', {
        id: 'shoot', poolId: 'pool', start: stamp('12:00'), end: stamp('13:00'), units: 1,
        maximum: 150, timeout: 20, voucherId: 'grant',
    });
    const reservation = await call('tenant', 'studio', '/quotes/shoot/confirm', {});
    clock = minute(new Date(stamp('12:05')));
    await call('supplier', 'vendor', '/orders/shoot/activate', {});
    clock = minute(new Date(stamp('12:25')));
    await call('supplier', 'vendor', '/orders/shoot/close-service', {});
    await call('supplier', 'vendor', '/meter-reports', { entries: [
        { orderId: 'shoot', receipt: 'usage2', start: stamp('12:15'), end: stamp('12:25'), unitMinutes: 5 },
        { orderId: 'shoot', receipt: 'usage1', start: stamp('12:05'), end: stamp('12:15'), unitMinutes: 8 },
    ] });
    const receipt = await call('finance', 'accounts', '/orders/shoot/invoice', { receipt: 'bill-shoot' });
    const ledger = await call('tenant', 'studio', '/wallets/studio');
    const audit = await call('finance', 'accounts', '/invoices/bill-shoot');
    assert.equal(reservation.commitment.ceiling, 130);
    assert.equal(receipt.invoice.total, 36);
    assert.equal(receipt.invoice.wallet, 6);
    assert.equal(receipt.invoice.voucher, 30);
    assert.equal(ledger.wallet.held, 0);
    assert.equal(ledger.wallet.available, 494);
    assert.deepEqual(ledger.problems, []);
    assert.deepEqual(audit.meterReceipts, ['usage1', 'usage2']);
    console.log(JSON.stringify({ booked: reservation.order.id, paid: receipt.invoice.total,
        voucher: receipt.invoice.voucher, balance: ledger.wallet.available, metering: audit.meterReceipts }, null, 2));

    // --- 成组租用：同一请求约定计算卡池与预处理设备池（分属两个供应方），共同窗口 14:00-15:00 ---
    await call('dispatcher', 'desk', '/pools', {
        id: 'gpu', supplier: 'gpu-lab', region: 'east', profile: 'simulation', capacity: 4,
    });
    await call('dispatcher', 'desk', '/pools', {
        id: 'pre', supplier: 'pre-lab', region: 'east', profile: 'render-small', capacity: 8,
    });
    // Tariffs must start in the future relative to the demo clock (12:25).
    await call('supplier', 'gpu-lab', '/pools/gpu/tariffs', {
        id: 'gpu-rate', start: stamp('13:00'), end: stamp('18:00'), unitRate: 4, bookingFee: 20, cancelFee: 5,
    });
    await call('supplier', 'pre-lab', '/pools/pre/tariffs', {
        id: 'pre-rate', start: stamp('13:00'), end: stamp('18:00'), unitRate: 1, bookingFee: 10, cancelFee: 2,
    });
    await call('finance', 'accounts', '/wallets/studio/credit', { payment: 'credit-group', amount: 100_000 });

    const bundle = await call('tenant', 'studio', '/groups', {
        id: 'sim-bundle', start: stamp('14:00'), end: stamp('15:00'), maximum: 100_000,
        legs: [
            { key: 'compute', poolId: 'gpu', units: 2, timeout: 60 },
            { key: 'preprocess', poolId: 'pre', units: 4, timeout: 60 },
        ],
    });
    assert.equal(bundle.totalCeiling, 750); // gpu 60*2*4+20=500；pre 60*4*1+10=250
    const bundleConfirm = await call('tenant', 'studio', '/groups/sim-bundle/confirm', {});
    assert.equal(bundleConfirm.commitment.ceiling, 750);

    clock = minute(new Date(stamp('14:05')));
    await call('supplier', 'gpu-lab', '/groups/sim-bundle/legs/compute/ready', { note: '计算卡池已准备好' });
    const waiting = await call('tenant', 'studio', '/groups/sim-bundle');
    assert.equal(waiting.stage, 'waiting_other');

    clock = minute(new Date(stamp('14:10')));
    const bothReady = await call('supplier', 'pre-lab', '/groups/sim-bundle/legs/preprocess/ready', {});
    assert.equal(bothReady.started, true);
    assert.equal(bothReady.commonStart, minute(new Date(stamp('14:10'))));

    clock = minute(new Date(stamp('14:30')));
    await call('supplier', 'pre-lab', '/groups/sim-bundle/legs/preprocess/close-service', {});
    await call('supplier', 'pre-lab', '/groups/sim-bundle/legs/preprocess/readings', {
        receipt: 'bundle-pre-1', start: stamp('14:10'), end: stamp('14:30'), unitMinutes: 70,
    });

    clock = minute(new Date(stamp('14:45')));
    await call('supplier', 'gpu-lab', '/groups/sim-bundle/legs/compute/close-service', {});
    await call('supplier', 'gpu-lab', '/groups/sim-bundle/legs/compute/readings', {
        receipt: 'bundle-gpu-1', start: stamp('14:10'), end: stamp('14:45'), unitMinutes: 60,
    });

    const preBill = await call('finance', 'accounts', '/groups/sim-bundle/legs/preprocess/invoice', {
        receipt: 'bundle-bill-pre',
    });
    const gpuBill = await call('finance', 'accounts', '/groups/sim-bundle/legs/compute/invoice', {
        receipt: 'bundle-bill-gpu',
    });
    assert.equal(preBill.invoice.total, 80); // 70*1 + 10
    assert.equal(gpuBill.invoice.total, 260); // 60*4 + 20
    const settledBundle = await call('tenant', 'studio', '/groups/sim-bundle');
    assert.equal(settledBundle.phase, 'settled');
    assert.equal(settledBundle.stage, 'completed');
    assert.equal(settledBundle.paidTotal, 340);
    const gpuReadback = await call('supplier', 'gpu-lab', '/invoices/bundle-bill-gpu');
    assert.equal(gpuReadback.grouped, true);
    assert.equal(gpuReadback.provider.id, 'gpu-lab');
    assert.equal(gpuReadback.invoice.total, 260);
    const groupLedger = await call('tenant', 'studio', '/wallets/studio');
    assert.deepEqual(groupLedger.problems, []);
    console.log(JSON.stringify({
        group: settledBundle.id,
        stage: settledBundle.stage,
        legs: settledBundle.legs.map((leg: { key: string; invoice: { total: number } | null }) =>
            ({ key: leg.key, payable: leg.invoice?.total ?? null })),
        groupPaid: settledBundle.paidTotal,
        supplierReadback: gpuReadback.invoice.total,
        walletAvailable: groupLedger.wallet.available,
    }, null, 2));
} finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
}
