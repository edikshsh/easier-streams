import { StreamError, transformer } from '../../../index';
import { range, sleep } from '../../../helpers/helper-functions';

const from = <T>(items: T[]) => transformer.fromIterable(items);

describe('pipeMap', () => {
    it('maps with sync and async functions', async () => {
        const result = await from([1, 2])
            .pipeMap((n) => n + 1)
            .pipeMap(async (n) => `${n}`)
            .toArray();

        expect(result).toEqual(['2', '3']);
    });

    it('runs up to the given number of calls at once', async () => {
        let running = 0;
        let mostRunning = 0;
        const result = await from(range(10))
            .pipeMap(
                async (n) => {
                    mostRunning = Math.max(mostRunning, ++running);
                    await sleep(5);
                    running--;
                    return n;
                },
                { concurrency: 3 },
            )
            .toArray();

        expect(mostRunning).toBe(3);
        expect(result.sort()).toEqual(range(10));
    });

    it('drops undefined and null results when concurrent', async () => {
        const result = await from([1, 2, 3, 4])
            .pipeMap(async (n) => (n === 1 ? undefined : n === 2 ? null : n), { concurrency: 2 })
            .toArray();

        expect(result.sort()).toEqual([3, 4]);
    });

    it.each([0, -1, 1.5, NaN])('rejects a concurrency of %p', (concurrency) => {
        expect(() => from([1]).pipeMap((n) => n, { concurrency })).toThrow(RangeError);
    });
});

describe('pipeFilter', () => {
    it.each([
        ['sync', (n: number) => n % 2 === 0],
        ['async', async (n: number) => n % 2 === 0],
    ])('keeps items that match a %s function', async (_name, isEven) => {
        expect(await from([0, 1, 2, 3]).pipeFilter(isEven).toArray()).toEqual([0, 2]);
    });
});

describe('pipeTap', () => {
    it('passes items on unchanged, after waiting for the function', async () => {
        const seen: number[] = [];
        const result = await from([1, 2])
            .pipeTap(async (n) => {
                await sleep(5);
                seen.push(n);
                return 'ignored';
            })
            .pipeMap((n) => [n, seen.includes(n)])
            .toArray();

        expect(result).toEqual([
            [1, true],
            [2, true],
        ]);
    });
});

describe('pipeBatch', () => {
    it('groups items, with the rest in a smaller last batch', async () => {
        expect(await from([1, 2, 3, 4, 5]).pipeBatch(2).toArray()).toEqual([[1, 2], [3, 4], [5]]);
    });

    it.each([0, -1, 1.5, NaN])('rejects a size of %p', (size) => {
        expect(() => from([1]).pipeBatch(size)).toThrow(RangeError);
    });
});

describe('pipeFlat', () => {
    it('emits the elements of each array', async () => {
        expect(await from([[1, 2], [], [3]]).pipeFlat().toArray()).toEqual([1, 2, 3]);
    });

    it('drops null and undefined elements instead of ending the stream', async () => {
        expect(await from([[1, null, 2], [undefined, 3]]).pipeFlat().toArray()).toEqual([1, 2, 3]);
    });
});

describe('pipeFork', () => {
    it.each([
        ['sync', (n: number) => n > 1],
        ['async', async (n: number) => n > 1],
    ])('splits items with a %s function', async (_name, isBig) => {
        const { filterTrueTransform, filterFalseTransform } = from([1, 2, 3]).pipeFork(isBig);

        expect(await Promise.all([filterTrueTransform.toArray(), filterFalseTransform.toArray()])).toEqual([
            [2, 3],
            [1],
        ]);
    });
});

describe('with errorsTo', () => {
    it('collects failures from every kind of step', async () => {
        const failOn = (bad: number) => (n: number): true => {
            if (n === bad) throw new Error(`failed ${n}`);
            return true;
        };
        const errors = transformer.passThrough<StreamError>();
        const { filterTrueTransform, filterFalseTransform } = from([1, 2, 3, 4, 5, 6])
            .pipeMap((n) => failOn(1)(n) && n)
            .pipeMap(async (n) => failOn(2)(n) && n, { concurrency: 2 })
            .pipeFilter(failOn(3))
            .pipeTap(failOn(4))
            .pipeFork(failOn(5));
        filterTrueTransform.errorsTo(errors);

        const [kept, , failed] = await Promise.all([
            filterTrueTransform.toArray(),
            filterFalseTransform.toArray(),
            errors.toArray(),
        ]);

        expect(kept).toEqual([6]);
        expect(failed.map(({ data }) => data).sort()).toEqual([1, 2, 3, 4, 5]);
    });
});

describe('types', () => {
    // Checked by the compiler: an unused @ts-expect-error fails the suite. Never called.
    it('follow the chain', () => {
        const check = async () => {
            const mixed = from<string | number>(['a', 1]);
            const isString = (x: unknown): x is string => typeof x === 'string';

            const strings: string[] = await mixed.pipeFilter(isString).toArray();
            const same: (string | number)[] = await mixed.pipeTap(() => 1).toArray();
            const batches: (string | number)[][] = await mixed.pipeBatch(2).toArray();
            const flat: (string | number)[] = await mixed.pipeBatch(2).pipeFlat().toArray();
            const mapped: number[] = await mixed.pipeMap(async (x) => `${x}`.length, { concurrency: 2 }).toArray();
            const branch: (string | number)[] = await mixed.pipeFork(isString).filterTrueTransform.toArray();
            // @ts-expect-error not narrowed without a type guard
            const wrong: string[] = await mixed.pipeFilter((x) => x !== 1 || true).toArray();
            // @ts-expect-error only arrays can be flattened
            mixed.pipeFlat();
            // @ts-expect-error Node's own map leaves the chain
            mixed.map((x) => x).pipeMap((x: unknown) => x);
            return [strings, same, batches, flat, mapped, branch, wrong];
        };

        expect(check).toBeInstanceOf(Function);
    });
});
