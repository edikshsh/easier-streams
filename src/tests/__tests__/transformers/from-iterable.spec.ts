import { transformer } from '../../../streams/transformer';
import { range, sleep } from '../../../helpers/helper-functions';

describe('fromIterable', () => {
    it('output all data from iterable', async () => {
        const arr = range(8, 1);
        const fromIterableTransform = transformer.fromIterable(arr);

        const result = await fromIterableTransform.toArray();
        expect(result).toEqual(arr);
    });

    it('output all data from sync generator', async () => {
        function* syncGenerator() {
            let i = 1;
            while (true) {
                yield i++;
                if (i === 9) break;
            }
        }
        const fromIterableTransform = transformer.fromIterable(syncGenerator());

        const result = await fromIterableTransform.toArray();
        expect(result).toEqual(range(8, 1));
    });
});

describe('fromIterable (async)', () => {
    it('output all data from async iterable', async () => {
        async function* asyncGenerator() {
            for (let i = 1; i <= 8; i++) {
                yield i;
            }
        }
        const fromIterableTransform = transformer.async.fromIterable(asyncGenerator());

        const result = await fromIterableTransform.toArray();
        expect(result).toEqual(range(8, 1));
    });

    it('forwards an error thrown by the source', async () => {
        const failure = new Error('bad source');
        async function* failing() {
            yield 1;
            throw failure;
        }

        await expect(transformer.async.fromIterable(failing()).toArray()).rejects.toBe(failure);
    });

    it('closes the source when the consumer stops early', async () => {
        let closed = false;
        async function* endless() {
            try {
                for (let i = 0; ; i++) yield i;
            } finally {
                closed = true;
            }
        }

        for await (const n of transformer.async.fromIterable(endless())) {
            if (n === 3) break;
        }
        await sleep(20);

        expect(closed).toBe(true);
    });
});
