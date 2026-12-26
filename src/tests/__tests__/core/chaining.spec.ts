import { PassThrough, Transform, Writable } from 'stream';
import { transformer, typed } from '../../../index';
import { sleep } from '../../../helpers/helper-functions';

function thirdPartyStringify() {
    return new Transform({
        writableObjectMode: true,
        transform(chunk, _encoding, callback) {
            callback(null, `${JSON.stringify(chunk)}\n`);
        },
    });
}

describe('pipeOne with a function', () => {
    it('maps items with a sync function', async () => {
        const result = await transformer
            .fromIterable([1, 2, 3])
            .pipeOne((n) => n + 1)
            .toArray();

        expect(result).toEqual([2, 3, 4]);
    });

    it('awaits a plain function that returns a promise before the next step', async () => {
        const result = await transformer
            .fromIterable([1, 2, 3])
            .pipeOne((n) => sleep(1).then(() => n * 2))
            .pipeOne((n) => n + 1)
            .toArray();

        expect(result).toEqual([3, 5, 7]);
    });

    it('drops items when the function returns undefined', async () => {
        const result = await transformer
            .fromIterable([1, 2, 3])
            .pipeOne((n) => (n === 2 ? undefined : n))
            .toArray();

        expect(result).toEqual([1, 3]);
    });

    it('forwards sync and async failures to the end of the chain', async () => {
        const failure = new Error('bad item');
        const throwing = transformer.fromIterable([1]).pipeOne((_): number => {
            throw failure;
        });
        const rejecting = transformer.fromIterable([1]).pipeOne((_): Promise<number> => Promise.reject(failure));

        await expect(throwing.pipeOne((n) => n).toArray()).rejects.toBe(failure);
        await expect(rejecting.pipeOne((n) => n).toArray()).rejects.toBe(failure);
    });
});

describe('pipeOne with a third-party stream', () => {
    it('keeps the chain going after the stream', async () => {
        const result = await transformer
            .fromIterable([{ id: 1 }, { id: 2 }])
            .pipeOne(typed<{ id: number }, Buffer>(thirdPartyStringify()))
            .pipeOne((line) => line.toString().trim())
            .toArray();

        expect(result).toEqual(['{"id":1}', '{"id":2}']);
    });

    it('forwards an error from the stream', async () => {
        const failure = new Error('third party');
        const broken = new Transform({ objectMode: true, transform: (_chunk, _enc, callback) => callback(failure) });

        await expect(
            transformer
                .fromIterable([1])
                .pipeOne(broken)
                .pipeOne((x) => x)
                .toArray(),
        ).rejects.toBe(failure);
    });
});

describe('pipeBroadcast', () => {
    it('returns a chain for each destination', async () => {
        const [doubled, passed] = transformer
            .fromIterable([1, 2])
            .pipeBroadcast([(n: number) => n * 2, new PassThrough({ objectMode: true })]);

        expect(await Promise.all([doubled.toArray(), passed.toArray()])).toEqual([
            [2, 4],
            [1, 2],
        ]);
    });
});

describe('pipeTo', () => {
    it('resolves once the destination has finished', async () => {
        const written: number[] = [];
        const destination = new Writable({
            objectMode: true,
            write: (n, _encoding, callback) => {
                written.push(n);
                setTimeout(callback, 5);
            },
        });

        await transformer
            .fromIterable([1, 2, 3])
            .pipeOne((n) => n + 1)
            .pipeTo(destination);

        expect(written).toEqual([2, 3, 4]);
        expect(destination.writableFinished).toBe(true);
    });

    it('rejects with an error from any step', async () => {
        const failure = new Error('early step');
        const chain = transformer
            .fromIterable([1])
            .pipeOne((_): number => {
                throw failure;
            })
            .pipeOne((n) => n);

        await expect(chain.pipeTo(new PassThrough({ objectMode: true }).resume())).rejects.toBe(failure);
    });
});

describe('types', () => {
    // Checked by the compiler: an unused @ts-expect-error fails the suite. Never called.
    it('are enforced along the chain', () => {
        const check = async () => {
            const numbers = transformer.fromIterable([1, 2, 3]);

            const strings: string[] = await numbers.pipeOne(async (n) => (n > 1 ? n.toFixed() : undefined)).toArray();
            // @ts-expect-error toArray is typed
            const wrong: string[] = await numbers.toArray();
            // @ts-expect-error numbers have no trim
            numbers.pipeOne((n) => n.trim());
            // @ts-expect-error a string transform cannot follow numbers
            numbers.pipeOne(transformer.fromFunction((s: string) => s.length));
            // @ts-expect-error a third-party stream declared for strings cannot follow numbers
            numbers.pipeOne(typed<string, string>(new PassThrough()));
            // a transform accepting more than the chain emits is fine
            numbers.pipeOne(transformer.fromFunction((x: number | string) => `${x}`)).pipeOne((s) => s.trim());
            // @ts-expect-error an undeclared third-party stream emits unknown
            numbers.pipeOne(new PassThrough()).pipeOne((x) => x.anything);
            return [strings, wrong];
        };

        expect(check).toBeInstanceOf(Function);
    });
});
