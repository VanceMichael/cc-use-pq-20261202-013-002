import { allow, denied, owns } from '../core.js';
import * as groups from '../groups/group.js';
import type { Route, Input } from './mutations.js';
import type { QueryRoute } from './queries.js';
import * as input from './input.js';

const COLLECTION = String.raw`(?:groups|group-requests|group-orders|bundles)`;
const ITEM = String.raw`${COLLECTION}/([^/]+)`;
const LEG = String.raw`${ITEM}/legs/([^/]+)`;

function group(context: Input) {
    return groups.groupById(context.state.groups, context.ids[0] ?? '');
}

function ownedGroup(context: Input) {
    const record = group(context);
    owns(context.actor, 'tenant', record.tenant);
    return record;
}

function leg(context: Input) {
    const record = group(context);
    const token = context.ids[1] ?? '';
    return { group: record, leg: groups.legByToken(record, token) };
}

function supplierLeg(context: Input) {
    const found = leg(context);
    owns(context.actor, 'supplier', found.leg.supplier);
    return found;
}

export const groupMutations: Route[] = [
    {
        path: new RegExp('^/' + COLLECTION + '$'),
        action: 'create_group',
        execute: ({ state, actor, data, now }) => {
            allow(actor, 'tenant');
            const application = input.groupApplication(data, actor.id);
            const record = groups.createGroup(state, application, now);
            return groups.groupView(state, record, actor, now);
        },
    },
    {
        path: new RegExp('^/' + ITEM + '/confirm$'),
        action: 'confirm_group',
        execute: context => {
            const record = ownedGroup(context);
            const { group: confirmed, commitment } = groups.confirmGroup(
                context.state, record, context.now, context.actor);
            return { group: groups.groupView(context.state, confirmed, context.actor, context.now), commitment };
        },
    },
    {
        path: new RegExp('^/' + ITEM + '/cancel$'),
        action: 'cancel_group',
        execute: context => {
            const record = ownedGroup(context);
            const reason = input.explanation(context.data.reason, '撤销理由');
            const cancelled = groups.cancelGroup(context.state, record, reason, context.now, context.actor);
            return { group: groups.groupView(context.state, cancelled, context.actor, context.now) };
        },
    },
    {
        path: new RegExp('^/' + ITEM + '/(?:start|activate)$'),
        action: 'start_group',
        execute: context => {
            const record = group(context);
            if (context.actor.role === 'tenant') {
                owns(context.actor, 'tenant', record.tenant);
            } else if (context.actor.role === 'supplier') {
                if (!record.legs.some(legItem => legItem.supplier === context.actor.id)) {
                    denied();
                }
            } else {
                allow(context.actor, 'dispatcher');
            }
            const result = groups.startGroup(context.state, record, context.now, context.actor);
            return { ...result, group: groups.groupView(context.state, record, context.actor, context.now) };
        },
    },
    {
        path: new RegExp('^/' + LEG + '/(?:ready|prepare|mark-ready|readiness)$'),
        action: 'group_leg_ready',
        execute: context => {
            const { group: record, leg: target } = supplierLeg(context);
            const note = input.optionalExplanation(context.data.note, '准备说明');
            const result = groups.reportReady(context.state, record, target.key, note, context.now, context.actor);
            return { ...result, group: groups.groupView(context.state, record, context.actor, context.now) };
        },
    },
    {
        path: new RegExp('^/' + LEG + '/(?:unavailable|cannot-start|decline|fail|abort)$'),
        action: 'group_leg_unavailable',
        execute: context => {
            const { group: record, leg: target } = supplierLeg(context);
            const reason = input.explanation(context.data.reason ?? context.data.message, '无法启动原因');
            const ended = groups.reportUnavailable(context.state, record, target.key, reason, context.now, context.actor);
            return { group: groups.groupView(context.state, ended, context.actor, context.now) };
        },
    },
    {
        path: new RegExp('^/' + LEG + '/(?:close-service|close)$'),
        action: 'close_group_leg',
        execute: context => {
            const { group: record, leg: target } = leg(context);
            if (context.actor.role === 'tenant') {
                owns(context.actor, 'tenant', record.tenant);
            } else if (context.actor.role === 'supplier') {
                owns(context.actor, 'supplier', target.supplier);
            } else {
                allow(context.actor, 'dispatcher');
            }
            const closed = groups.closeLeg(context.state, record, target.key, context.now, context.actor);
            return { legKey: closed.key, phase: closed.phase, effectiveEnd: closed.effectiveEnd,
                group: groups.groupView(context.state, record, context.actor, context.now) };
        },
    },
    {
        path: new RegExp('^/' + LEG + '/readings$'),
        action: 'submit_group_leg_usage',
        execute: context => {
            const { group: record, leg: target } = supplierLeg(context);
            const reading = {
                ...input.window(context.data),
                receipt: input.identifier(context.data.receipt, '计量回执'),
                unitMinutes: input.count(context.data.unitMinutes, '资源分钟量', 0, 10_000_000),
            };
            const received = groups.receiveLegReading(context.state, record, target.key, reading, context.now);
            return { reading: received, group: groups.groupView(context.state, record, context.actor, context.now) };
        },
    },
    {
        path: new RegExp('^/' + LEG + '/invoice$'),
        action: 'settle_group_leg_invoice',
        execute: context => {
            allow(context.actor, 'finance');
            const { group: record, leg: target } = leg(context);
            const receipt = input.identifier(context.data.receipt, '结算回执');
            const settled = groups.invoiceLeg(context.state, record, target.key, receipt, context.now, context.actor);
            return {
                invoice: settled.invoice,
                group: groups.groupView(context.state, settled.group, context.actor, context.now),
            };
        },
    },
    {
        path: /^\/operations\/groups-sweep$/,
        action: 'sweep_groups',
        execute: ({ state, actor, now }) => {
            allow(actor, 'dispatcher');
            return groups.sweepGroups(state, now);
        },
    },
];

export const groupQueries: QueryRoute[] = [
    {
        path: new RegExp('^/' + COLLECTION + '$'),
        execute: ({ state, actor, params, now }) => {
            const rawPhase = input.field(params, 'phase');
            const phase = rawPhase === undefined ? undefined
                : input.pick(rawPhase, '成组状态',
                    ['quoted', 'confirmed', 'running', 'settling', 'settled', 'failed', 'cancelled'] as const);
            const after = input.optionalId(input.field(params, 'after'), '游标');
            const limit = input.page(params, 'limit', 30, 1, 100);
            return groups.listGroups(state, actor, phase, after, limit, now);
        },
    },
    {
        path: new RegExp('^/' + ITEM + '$'),
        execute: ({ state, actor, ids, now }) => {
            const record = groups.groupById(state.groups, ids[0] ?? '');
            groups.accessGroup(actor, record);
            return groups.groupView(state, record, actor, now);
        },
    },
    {
        path: new RegExp('^/' + ITEM + '/history$'),
        execute: ({ state, actor, ids }) => {
            const record = groups.groupById(state.groups, ids[0] ?? '');
            groups.accessGroup(actor, record);
            return { id: record.id, phase: record.phase, events: [...record.events].sort((a, b) => a.at - b.at) };
        },
    },
];
