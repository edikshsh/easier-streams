import { Duplex } from 'stream';

declare const streamTypes: unique symbol;

/** Compile-time only: records what a stream accepts and emits, since Node's own stream types don't. */
export type StreamTypes<TSource, TDestination> = {
    readonly [streamTypes]?: {
        // a function property, so that a stream accepting more than it is given is still allowed
        accepts: (item: TSource) => void;
        emits: TDestination;
    };
};

export type TypedStream<TSource, TDestination> = Duplex & StreamTypes<TSource, TDestination>;

/**
 * Declares the item types of a stream from another library, so it can be used in a typed chain.
 * This is a promise to the compiler and is not checked at runtime.
 * @example
 * source.pipeOne(typed<Row, string>(new Json2CsvTransform()));
 */
export function typed<TSource, TDestination>(stream: Duplex): TypedStream<TSource, TDestination> {
    return stream as TypedStream<TSource, TDestination>;
}
