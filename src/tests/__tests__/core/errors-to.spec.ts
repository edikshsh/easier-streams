import { Transform, Writable } from 'stream';
import { StreamError, transformer } from '../../../index';
import { range, sleep } from '../../../helpers/helper-functions';

const failOn =
    (...bad: number[]) =>
    (n: number) => {
        if (bad.includes(n)) throw new Error(`failed ${n}`);
        return n;
    };
const failOnAsync =
    (...bad: number[]) =>
    async (n: number) => {
        await sleep(1);
        return failOn(...bad)(n);
    };
const collectErrors = () => transformer.passThrough<StreamError>();
const summary = (errors: StreamError[]) => errors.map(({ error, data }) => [error.message, data]);

describe('errorsTo', () => {
    it.each([
        ['a chained function', () => failOn(2)],
        ['a chained async function', () => failOnAsync(2)],
        ['fromFunction', () => transformer.fromFunction(failOn(2))],
        ['async.fromFunction', () => transformer.async.fromFunction(failOnAsync(2))],
        ['async.fromFunctionConcurrent', () => transformer.async.fromFunctionConcurrent(failOnAsync(2), 2)],
        ['filter', () => transformer.filter((n: number) => !!failOn(2)(n))],
    ])('sends items that fail in %s to the error stream and keeps going', async (_name, makeStep) => {
        const errors = collectErrors();
        const chain = transformer
            .fromIterable([1, 2, 3])
            .pipeOne(makeStep() as unknown as (n: number) => number)
            .errorsTo(errors);

        const [result, failed] = await Promise.all([chain.toArray(), errors.toArray()]);

        expect(result.sort()).toEqual([1, 3]);
        expect(summary(failed)).toEqual([['failed 2', 2]]);
    });

    it('collects from every step above it, with the item as that step received it', async () => {
        const errors = collectErrors();
        const chain = transformer
            .fromIterable([1, 2, 3])
            .pipeOne(failOn(1))
            .pipeOne((n) => n * 10)
            .pipeOne(failOnAsync(30))
            .errorsTo(errors);

        const [result, failed] = await Promise.all([chain.toArray(), errors.toArray()]);

        expect(result).toEqual([20]);
        expect(summary(failed)).toEqual([
            ['failed 1', 1],
            ['failed 30', 30],
        ]);
    });

    it('leaves failures in the steps below it fatal', async () => {
        const errors = collectErrors();
        const chain = transformer
            .fromIterable([1, 2, 3])
            .pipeOne(failOn(1))
            .errorsTo(errors)
            .pipeOne(failOn(3));

        const [result, failed] = await Promise.allSettled([chain.toArray(), errors.toArray()]);

        expect(result).toMatchObject({ status: 'rejected', reason: { message: 'failed 3' } });
        expect(failed).toMatchObject({ status: 'fulfilled', value: [{ data: 1 }] });
    });

    it('can send different parts of a chain to different error streams', async () => {
        const [first, second] = [collectErrors(), collectErrors()];
        const chain = transformer
            .fromIterable([1, 2, 3])
            .pipeOne(failOn(1))
            .errorsTo(first)
            .pipeOne(failOn(2))
            .errorsTo(second);

        const [result, a, b] = await Promise.all([chain.toArray(), first.toArray(), second.toArray()]);

        expect(result).toEqual([3]);
        expect([summary(a), summary(b)]).toEqual([[['failed 1', 1]], [['failed 2', 2]]]);
    });

    it('ends a shared error stream only after all chains using it are done', async () => {
        const errors = collectErrors();
        const fast = transformer.fromIterable([1]).pipeOne(failOn(1)).errorsTo(errors);
        const slow = transformer
            .fromIterable([2])
            .pipeOne((n) => sleep(50).then(() => failOn(2)(n)))
            .errorsTo(errors);

        const [failed] = await Promise.all([errors.toArray(), fast.toArray(), slow.toArray()]);

        expect(summary(failed)).toEqual([
            ['failed 1', 1],
            ['failed 2', 2],
        ]);
    });

    it.each([
        ['sync', () => transformer.fork((n: number) => failOn(2)(n) > 1)],
        ['async', () => transformer.async.fork(async (n: number) => (await failOnAsync(2)(n)) > 1)],
    ])('covers a failing %s fork predicate', async (_name, makeFork) => {
        const errors = collectErrors();
        const fork = makeFork();
        transformer.fromIterable([1, 2, 3]).pipeOne(fork);
        fork.filterTrueTransform.errorsTo(errors);
        fork.filterFalseTransform.errorsTo(errors);

        const [big, small, failed] = await Promise.all([
            fork.filterTrueTransform.toArray(),
            fork.filterFalseTransform.toArray(),
            errors.toArray(),
        ]);

        expect([big, small, summary(failed)]).toEqual([[3], [1], [['failed 2', 2]]]);
    });

    it('waits for a slow error stream instead of buffering every failure', async () => {
        let processed = 0;
        const errors = collectErrors(); // nobody reads it yet
        const chain = transformer
            .fromIterable(range(1000))
            .pipeOne((n): number => {
                processed++;
                throw new Error(`failed ${n}`);
            })
            .errorsTo(errors);
        const result = chain.toArray();
        await sleep(50);
        const processedWhileBlocked = processed;

        const failed = await errors.toArray();

        expect(processedWhileBlocked).toBeLessThan(100);
        expect(failed).toHaveLength(1000);
        expect(await result).toEqual([]);
    });

    it.each([
        ['one at a time', () => failOnAsync(...range(100))],
        ['concurrently', () => transformer.async.fromFunctionConcurrent(failOnAsync(...range(100)), 5)],
    ])('fails the chain when the error stream breaks while working %s', async (_name, makeStep) => {
        const failure = new Error('disk full');
        const broken = new Writable({
            objectMode: true,
            highWaterMark: 1,
            write: (_chunk, _encoding, callback) => void setTimeout(callback, 5, failure),
        });
        const chain = transformer
            .fromIterable(range(100))
            .pipeOne(makeStep() as unknown as (n: number) => number)
            .errorsTo(broken);

        await expect(chain.toArray()).rejects.toBe(failure);
    });

    it('ends the error stream when the consumer stops early', async () => {
        const errors = collectErrors();
        const chain = transformer.fromIterable(range(100)).pipeOne(failOn(0)).errorsTo(errors);

        for await (const n of chain) {
            if (n === 5) break;
        }

        expect(summary(await errors.toArray())).toEqual([['failed 0', 0]]);
    });

    it('can stop early while a concurrent step is blocked on an unread error stream', async () => {
        const errors = collectErrors();
        const chain = transformer
            .fromIterable(range(1000))
            .pipeOne(transformer.async.fromFunctionConcurrent(failOnAsync(...range(1000)), 5))
            .errorsTo(errors);
        const consumed = chain.toArray().catch((error) => error.message);
        await sleep(50);

        chain.destroy(new Error('stopped'));

        expect(await consumed).toBe('stopped');
        expect((await errors.toArray()).length).toBeGreaterThan(0);
    });

    it('does not make errors from a third-party stream recoverable', async () => {
        const failure = new Error('third party');
        const errors = collectErrors();
        const broken = new Transform({ objectMode: true, transform: (_chunk, _enc, callback) => callback(failure) });
        const chain = transformer.fromIterable([1]).pipeOne(broken).errorsTo(errors);

        const [result, failed] = await Promise.allSettled([chain.toArray(), errors.toArray()]);

        expect(result).toMatchObject({ status: 'rejected', reason: failure });
        expect(failed).toMatchObject({ status: 'fulfilled', value: [] });
    });

    it('rejects an error stream that cannot take objects', () => {
        expect(() => transformer.fromIterable([1]).errorsTo(new Writable())).toThrow('objectMode');
    });

    it('rejects an error stream that has already ended', () => {
        const errors = collectErrors();
        errors.end();
        expect(() => transformer.fromIterable([1]).errorsTo(errors)).toThrow('already ended');
    });
});
