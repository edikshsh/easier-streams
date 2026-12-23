import { isPromiseLike } from '../../../helpers/helper-functions';
import { arrayJoinTransform } from '../utility/array-join-transform';
import { arraySplitTransform } from '../utility/array-split-transform';
import { ConcurrentTransform } from '../utility/concurrent-transform';
import { AsyncForkTransform } from '../utility/fork-transform';
import { StreamTypes } from '../typed-transform/typed-stream';
import { BaseTransform, ItemFunction, ItemFunctionOutput } from './base-transform';

// These live outside the class because the transforms they create extend it.

export type PipeMapOptions = {
    /** How many calls may run at once. Above 1, results are emitted as they finish, so the order is not kept. */
    concurrency?: number;
};

type ElementOf<TArray> = TArray extends readonly (infer TItem)[] ? TItem : never;

declare module './base-transform' {
    interface BaseTransform<TSource, TDestination> {
        /**
         * Replaces each item with the result of a sync or async function.
         * Returning undefined or null drops the item.
         */
        pipeMap<TResult>(
            mapper: ItemFunction<TDestination, TResult>,
            options?: PipeMapOptions,
        ): BaseTransform<TDestination, ItemFunctionOutput<TResult>>;

        /** Keeps the items for which a sync or async function returns true. A type guard narrows the item type. */
        pipeFilter<TNarrowed extends TDestination>(
            predicate: (item: TDestination) => item is TNarrowed,
        ): BaseTransform<TDestination, TNarrowed>;
        pipeFilter(
            predicate: (item: TDestination) => boolean | Promise<boolean>,
        ): BaseTransform<TDestination, TDestination>;

        /** Calls a sync or async function with each item, waits for it, and passes the same item on. */
        pipeTap(sideEffect: (item: TDestination) => unknown): BaseTransform<TDestination, TDestination>;

        /** Groups items into arrays of `size`. The last one can be smaller. */
        pipeBatch(size: number): BaseTransform<TDestination, TDestination[]>;

        /** Emits the elements of each array one by one. Only available when the items are arrays. */
        pipeFlat(
            this: StreamTypes<any, readonly unknown[]>,
        ): BaseTransform<TDestination, NonNullable<ElementOf<TDestination>>>;

        /**
         * Splits the chain in two with a sync or async function.
         * Read both branches: if one is not read, it fills up and the other one stops too.
         */
        pipeFork(
            predicate: (item: TDestination) => boolean | Promise<boolean>,
        ): Pick<AsyncForkTransform<TDestination>, 'filterTrueTransform' | 'filterFalseTransform'>;
    }
}

const objectMode = { objectMode: true };

function assertPositiveInteger(name: string, value: number) {
    if (!Number.isInteger(value) || value < 1) {
        throw new RangeError(`${name} must be a positive integer, got ${value}`);
    }
}

BaseTransform.prototype.pipeMap = function (mapper, { concurrency = 1 } = {}) {
    assertPositiveInteger('concurrency', concurrency);
    if (concurrency === 1) {
        return this.pipeOne(mapper);
    }
    return this.pipeOne(new ConcurrentTransform<any, any>(async (item) => mapper(item), concurrency, objectMode));
};

BaseTransform.prototype.pipeFilter = function (predicate: (item: any) => boolean | Promise<boolean>) {
    return this.pipeOne((item) => {
        const keep = predicate(item);
        return isPromiseLike(keep) ? keep.then((kept) => (kept ? item : undefined)) : keep ? item : undefined;
    }) as BaseTransform<any, any>;
};

BaseTransform.prototype.pipeTap = function (sideEffect) {
    return this.pipeOne((item) => {
        const done = sideEffect(item);
        return isPromiseLike(done) ? done.then(() => item) : item;
    }) as BaseTransform<any, any>;
};

BaseTransform.prototype.pipeBatch = function (size) {
    assertPositiveInteger('size', size);
    return this.pipeOne(arrayJoinTransform<any>(size, objectMode)) as BaseTransform<any, any>;
};

BaseTransform.prototype.pipeFlat = function () {
    return (this as BaseTransform<any, any>).pipeOne(arraySplitTransform<any[]>(objectMode)) as BaseTransform<any, any>;
};

BaseTransform.prototype.pipeFork = function (predicate) {
    const fork = new AsyncForkTransform<any>(async (item) => predicate(item), objectMode);
    this.pipeOne(fork);
    return { filterTrueTransform: fork.filterTrueTransform, filterFalseTransform: fork.filterFalseTransform };
};
