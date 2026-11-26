import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptRetryIds } from '../lib/Utils/retry-budget.js';

const makeBudget = (limit) => {
    const counts = new Map();
    const key = (id, participant) => `${id}:${participant}`;
    return {
        counts,
        willSendMessageAgain: async (id, participant) => (counts.get(key(id, participant)) ?? 0) < limit,
        updateSendMessageAgainCount: async (id, participant) => {
            const countKey = key(id, participant);
            counts.set(countKey, (counts.get(countKey) ?? 0) + 1);
        }
    };
};

test('acceptRetryIds accepts a retry and charges its budget exactly once', async () => {
    const budget = makeBudget(1);
    const first = await acceptRetryIds(['A'], 'user@s.whatsapp.net', budget.willSendMessageAgain, budget.updateSendMessageAgainCount);
    const second = await acceptRetryIds(['A'], 'user@s.whatsapp.net', budget.willSendMessageAgain, budget.updateSendMessageAgainCount);

    assert.deepEqual(first, ['A']);
    assert.deepEqual(second, []);
    assert.equal(budget.counts.get('A:user@s.whatsapp.net'), 1);
});

test('acceptRetryIds evaluates every ID independently when the first is exhausted', async () => {
    const budget = makeBudget(1);
    budget.counts.set('A:user@s.whatsapp.net', 1);

    const accepted = await acceptRetryIds(
        ['A', 'B', 'C'],
        'user@s.whatsapp.net',
        budget.willSendMessageAgain,
        budget.updateSendMessageAgainCount
    );

    assert.deepEqual(accepted, ['B', 'C']);
    assert.equal(budget.counts.get('A:user@s.whatsapp.net'), 1);
    assert.equal(budget.counts.get('B:user@s.whatsapp.net'), 1);
    assert.equal(budget.counts.get('C:user@s.whatsapp.net'), 1);
});

test('acceptRetryIds skips empty IDs and keeps budgets per participant', async () => {
    const budget = makeBudget(2);
    const accepted = await acceptRetryIds(
        ['', 'A'],
        'first@s.whatsapp.net',
        budget.willSendMessageAgain,
        budget.updateSendMessageAgainCount
    );

    assert.deepEqual(accepted, ['A']);
    assert.equal(budget.counts.get('A:first@s.whatsapp.net'), 1);
    assert.equal(budget.counts.has(':first@s.whatsapp.net'), false);
    assert.equal(budget.counts.has('A:second@s.whatsapp.net'), false);
});
