import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigVariables, JobStatus } from '@mcma/core';
import { Worker, WorkerRequest, ProcessCancelOperation, ProcessJobAssignmentHelper, ProcessJobAssignmentOperation } from '@mcma/worker';

const id = '/job-assignments/1';
function fixture(status = JobStatus.Running) {
    const state = { stored: { status, jobId: 'job', notificationEndpoint: {}, progress: 10,
        jobOutput: { value: 'original' }, dateModified: new Date(0) }, writes: 0, notifications: [], conflicts: 0 };
    const table = {
        async readForUpdate() {
            const original = state.stored;
            return { document: structuredClone(original), async tryReplace(next) {
                if (original !== state.stored) { state.conflicts++; return false; }
                state.stored = structuredClone(next);
                state.writes++;
                return true;
            } };
        }
    };
    const manager = {
        async get(key) { return key === 'job' ? { '@type': 'Job', jobProfileId: 'profile' } : { name: 'copy' }; },
        async sendNotification(value) { state.notifications.push(value.status); }
    };
    const request = { input: { jobAssignmentDatabaseId: id } };
    const providers = { dbTableProvider: { get: async () => table }, resourceManagerProvider: { get: () => manager } };
    const helper = () => new ProcessJobAssignmentHelper(table, manager, request);
    const execute = (handler, options = JobStatus.Running) => new ProcessJobAssignmentOperation('Job', options,
        new ConfigVariables({ MCMA_TABLE_NAME: 'jobs' })).addProfile('copy', handler).execute(providers, request);
    return { state, helper, execute, table, manager, providers };
}

for (const status of ['Canceled', 'Completed', 'Failed']) test(status + ' is immutable, including on delayed invocation', async () => {
    const { state, helper, execute } = fixture(status);
    const before = structuredClone(state.stored);
    let calls = 0;
    await execute(async () => { calls++; });
    const h = helper();
    await h.initialize('Running');
    assert.equal(h.profile.name, 'copy');
    for (const result of [await h.complete(), await h.fail({}), await h.cancel(), await h.updateJobAssignmentOutput(),
        await h.updateJobAssignment(() => { calls++; }, true)]) {
        assert.deepEqual(result, before);
    }
    assert.equal(calls, 0);
    assert.deepEqual(h.jobAssignment, before);
    assert.equal(state.writes, 0);
    assert.deepEqual(state.notifications, []);
});

test('normal execution writes and notifies Running then Completed', async () => {
    const { state, execute } = fixture('New');
    await execute(async (_, h) => { h.jobOutput.result = 42; await h.complete(); });
    assert.deepEqual(state.notifications, ['Running', 'Completed']);
    assert.equal(state.stored.progress, 100);
    assert.equal(state.stored.jobOutput.result, 42);
});

test('late completion, failure and exception fallback respect cancellation', async () => {
    const { state, execute, helper } = fixture('New');
    let latest;
    await execute(async (_, h) => {
        await helper().cancel();
        await h.complete();
        await h.fail({ title: 'late' });
        latest = h.jobAssignment.status;
        throw Error('late exception');
    });
    assert.equal(latest, 'Canceled');
    assert.equal(state.stored.status, 'Canceled');
    assert.equal(state.writes, 2);
    assert.deepEqual(state.notifications, ['Running', 'Canceled']);
});

for (const action of ['cancel', 'complete', 'fail']) test('concurrent complete and ' + action + ' have one winner', async () => {
    const { state, helper } = fixture();
    const results = await Promise.all([helper().complete(), helper()[action]({ type: 'urn:test', title: 'failure' })]);
    assert.equal(state.conflicts, 1);
    assert.equal(state.writes, 1);
    assert.deepEqual(state.notifications, [state.stored.status]);
    for (const result of results) assert.deepEqual(result, state.stored);
});

test('a failed completion notification cannot turn success into failure', async () => {
    const { state, manager, execute } = fixture('New');
    manager.sendNotification = async value => {
        state.notifications.push(value.status);
        if (value.status === 'Completed') throw Error('delivery failed');
    };
    await execute(async (_, h) => h.complete());
    assert.equal(state.stored.status, 'Completed');
    assert.deepEqual(state.notifications, ['Running', 'Completed']);
});

test('legacy tables leave the service mutex alone and unlock before notifying', async () => {
    const { table, helper, manager, state } = fixture();
    delete table.readForUpdate;
    const locks = new Set([id]);
    table.createMutex = ({ name }) => ({
        async lock() { assert.ok(!locks.has(name)); locks.add(name); },
        async unlock() { locks.delete(name); }
    });
    table.get = async () => structuredClone(state.stored);
    table.put = async (_, value) => { assert.equal(locks.size, 2); state.stored = value; };
    manager.sendNotification = async () => assert.deepEqual([...locks], [id]);
    await helper().cancel();
    assert.equal((await helper().complete()).status, 'Canceled');
    assert.deepEqual([...locks], [id]);
});

test('DynamoDB compares the unchanged snapshot with a strongly consistent read', async () => {
    const { DynamoDbTable } = await import('@mcma/aws-dynamodb');
    const table = Object.create(DynamoDbTable.prototype);
    table.tableDescription = { tableName: 'jobs', keyNames: { partition: 'pk', sort: 'sk' } };
    table.docClient = { async send({ input }) {
        if (input.Key) {
            assert.equal(input.ConsistentRead, true);
            return { Item: { resource: { status: 'Running' } } };
        }
        assert.equal(input.Item.resource.status, 'Completed');
        assert.equal(input.ExpressionAttributeValues[':original'].status, 'Running');
        assert.equal(input.ConditionExpression, '#resource = :original');
        throw Object.assign(Error(), { name: 'ConditionalCheckFailedException' });
    } };
    const snapshot = await table.readForUpdate(id);
    snapshot.document.status = 'Completed';
    assert.equal(await snapshot.tryReplace(snapshot.document), false);
});

test('Cosmos DB rejects a stale ETag without upserting', async () => {
    const { CosmosDbTable } = await import('../../azure/cosmos-db/dist/lib/cosmos-db-table.js');
    const item = {
        read: async () => ({ etag: 'old', resource: { resource: { status: 'Running' } } }),
        async replace(value, options) {
            assert.deepEqual(options.accessCondition, { type: 'IfMatch', condition: 'old' });
            throw Object.assign(Error(), { code: 412 });
        }
    };
    const table = new CosmosDbTable({ item: () => item }, { partitionKey: { paths: ['/pk'] } });
    assert.equal(await (await table.readForUpdate(id)).tryReplace({ status: 'Failed' }), false);
});

test('Firestore checks the snapshot time inside the transaction', async () => {
    const { FirestoreTable } = await import('../../google-cloud/firestore/dist/lib/firestore-table.js');
    const table = new FirestoreTable({});
    const transaction = { get: async () => ({ exists: true, updateTime: { isEqual: time => time === 'new' } }) };
    table.doc = () => ({
        get: async () => ({ exists: true, updateTime: 'old', data: () => ({ status: 'Running' }) }),
        firestore: { runTransaction: fn => fn(transaction) }
    });
    assert.equal(await (await table.readForUpdate(id)).tryReplace({ status: 'Completed' }), false);
});

test('Firestore converts the document fields from the SDK snapshot', async () => {
    const { FirestoreMcmaDataConverter } = await import('../../google-cloud/firestore/dist/lib/firestore-mcma-data-converter.js');
    const converter = new FirestoreMcmaDataConverter();
    const snapshot = { data: () => ({ status: 'Canceled', dateModified: new Date(0) }) };
    assert.equal(converter.fromFirestore(snapshot).status, 'Canceled');
});

const defaultType = 'uri://mcma.ebu.ch/rfc7807/generic-job-failure';
const customFailure = { genericErrorType: 'urn:test:copy', genericErrorTitle: 'Copy failed' };

test('handler exceptions use configured problem details and initial status or legacy defaults', async () => {
    for (const options of [JobStatus.Running, { ...customFailure, initialJobStatus: JobStatus.Queued },
        { genericErrorTitle: 'Custom title' }]) {
        const { state, execute } = fixture('New');
        await execute(async () => { throw Error('backend unavailable'); }, options);
        assert.deepEqual(state.notifications, [options.initialJobStatus ?? 'Running', 'Failed']);
        assert.equal(state.stored.error.type, options.genericErrorType ?? defaultType);
        assert.equal(state.stored.error.title, options.genericErrorTitle ?? 'Generic job failure');
        assert.equal(state.stored.error.detail, 'backend unavailable');
    }
});

function inputFixture(jobInput, required) {
    const f = fixture('New');
    f.manager.get = async key => key === 'job'
        ? { '@type': 'Job', jobProfileId: 'profile', jobInput }
        : { name: 'copy', inputParameters: required.map(parameterName => ({ parameterName })) };
    return f;
}

test('strict validation lists empty required inputs without changing framework error types', async () => {
    const input = { subject: '', text: '   ', recipients: [], a: null, b: undefined, count: 0, flag: false };
    const { state, execute } = inputFixture(input, [...Object.keys(input), 'missing']);
    let calls = 0;
    await execute(async () => { calls++; }, { ...customFailure, strictInputValidation: true });
    assert.equal(calls, 0);
    assert.deepEqual(state.notifications, ['Running', 'Failed']);
    assert.equal(state.stored.error.type, defaultType);
    assert.equal(state.stored.error.title, 'Generic job failure');
    assert.equal(state.stored.error.detail,
        'One or more required input parameters are missing from the job: subject, text, recipients, a, b, missing');
});

test('legacy validation accepts present empty values and strict mode accepts zero and false', async () => {
    for (const [options, input] of [[JobStatus.Running, { a: '', b: [], c: null, d: undefined }],
        [{ strictInputValidation: true }, { count: 0, flag: false, text: ' hello ', items: [0] }]]) {
        const { state, execute } = inputFixture(input, Object.keys(input));
        await execute(async (_, helper) => helper.complete(), options);
        assert.equal(state.stored.status, 'Completed');
    }
});

function cancelFixture(options, status) {
    const f = fixture(status);
    const errors = [];
    let tail = Promise.resolve();
    f.table.createMutex = ({ name }) => {
        assert.equal(name, 'mcma-worker-cancel/%2Fjob-assignments%2F1');
        let release;
        return {
            lock() {
                const previous = tail;
                tail = new Promise(resolve => { release = resolve; });
                return previous;
            },
            unlock() { release(); }
        };
    };
    const operation = new ProcessCancelOperation(options, new ConfigVariables({ MCMA_TABLE_NAME: 'jobs' }));
    const worker = new Worker(f.providers).addOperation(operation);
    const request = new WorkerRequest({ operationName: 'ProcessCancel', input: { jobAssignmentDatabaseId: id } });
    const cancel = ctx => worker.doWork(request, ctx);
    request.logger = { info() {}, debug() {}, error(...args) { errors.push(args); } };
    return { ...f, errors, cancel, operation, request };
}

test('ProcessCancel handles concurrent requests with one write and notification, without loading the job', async () => {
    const { state, cancel, manager, operation, providers } = cancelFixture();
    manager.get = assert.fail;
    assert.equal(await operation.accepts(providers, { operationName: 'ProcessJobAssignment' }), false);
    await Promise.all([cancel(), cancel()]);
    assert.equal(state.stored.status, JobStatus.Canceled);
    assert.deepEqual(state.stored.jobOutput, { value: 'original' });
    assert.equal(state.writes, 1);
    assert.deepEqual(state.notifications, [JobStatus.Canceled]);
});

test('ProcessCancel skips final assignments before fetching the job or invoking the hook', async () => {
    for (const status of [JobStatus.Completed, JobStatus.Failed, JobStatus.Canceled]) {
        const { state, cancel, manager } = cancelFixture({ onCancel: assert.fail, onCancelError: 'throw' }, status);
        manager.get = assert.fail;
        await cancel();
        assert.equal(state.writes, 0);
        assert.deepEqual(state.notifications, []);
    }
});

test('ProcessCancel serializes duplicate hooks and preserves concurrent output', async () => {
    let calls = 0;
    const ctx = {};
    const { providers, state, cancel } = cancelFixture({
        onCancelError: 'throw',
        async onCancel(p, helper, context) {
            calls++;
            assert.equal(p, providers);
            assert.equal(context, ctx);
            assert.equal(helper.profile.name, 'copy');
            assert.equal(helper.jobAssignment.status, JobStatus.Running);
            state.stored = { ...state.stored, jobOutput: { value: 'updated' } };
        }
    });
    await Promise.all([cancel(ctx), cancel(ctx)]);
    assert.equal(calls, 1);
    assert.equal(state.stored.jobOutput.value, 'updated');
    assert.deepEqual(state.notifications, [JobStatus.Canceled]);
});

test('ProcessCancel logs hook failure without exposing the exception and still cancels', async () => {
    const { cancel, errors, state } = cancelFixture({ async onCancel() { throw Error('secret'); } });
    await cancel();
    assert.equal(errors.length, 1);
    assert.doesNotMatch(JSON.stringify(errors), /secret/);
    assert.equal(state.stored.status, JobStatus.Canceled);
    assert.deepEqual(state.notifications, [JobStatus.Canceled]);
});

test('ProcessCancel can propagate hook failure and release the lock for retry', async () => {
    let attempts = 0;
    const { cancel, state, operation, providers, request } = cancelFixture({
        onCancelError: 'throw', async onCancel() { if (!attempts++) throw Error('unavailable'); }
    });
    await assert.rejects(operation.execute(providers, request), /unavailable/);
    assert.equal(state.stored.status, JobStatus.Running);
    assert.equal(state.writes, 0);
    await cancel();
    assert.deepEqual(state.notifications, [JobStatus.Canceled]);
});

test('ProcessCancel respects completion during the backend hook', async () => {
    const { cancel, state, helper } = cancelFixture({ onCancelError: 'throw', async onCancel() { await helper().complete(); } });
    await cancel();
    assert.equal(state.stored.status, JobStatus.Completed);
    assert.deepEqual(state.notifications, [JobStatus.Completed]);
});
