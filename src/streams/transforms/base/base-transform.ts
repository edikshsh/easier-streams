import { Duplex, Readable, Transform, TransformOptions, Writable, pipeline as streamPipeline } from 'node:stream';
import { pipeline as streamPipelinePromise } from 'node:stream/promises';
import { PromisifyEventReturnType } from '../../../emitters/Emitter';
import { EventEmitterTypes } from '../../../emitters/event-emitter-types.interface';
import { eventPromisifier } from '../../../emitters/eventPromisifier';
import { isPromiseLike, noop } from '../../../helpers/helper-functions';
import { TransformEvents } from '../typed-transform/transform-events.type';
import { ErrorCollector } from '../../errors';
import { StreamTypes, TypedStream } from '../typed-transform/typed-stream';
import { TypedTransform } from '../typed-transform/typed-transform.interface';
import { TypedTransformCallback } from '../types/typed-transform-callback';

/** A sync or async function applied to each item. Returning undefined or null drops the item. */
export type ItemFunction<TSource, TResult> = (item: TSource) => TResult;
export type ItemFunctionOutput<TResult> = NonNullable<Awaited<TResult>>;

// Types only: carries the item types on the class, and adds editor hints to Node's own methods.
export interface BaseTransform<TSource, TDestination> extends StreamTypes<TSource, TDestination> {
    /** @deprecated This is Node's `map`: it returns a plain, untyped Readable and leaves the chain. Use `pipeMap`. */
    map(...args: Parameters<Readable['map']>): ReturnType<Readable['map']>;

    /** @deprecated This is Node's `filter`: it returns a plain, untyped Readable and leaves the chain. Use `pipeFilter`. */
    filter(...args: Parameters<Readable['filter']>): ReturnType<Readable['filter']>;
}

export class BaseTransform<TSource, TDestination>
    extends Transform
    implements TypedTransform<TSource, TDestination>, EventEmitterTypes<TransformEvents<TDestination>>
{
    private previousStep?: BaseTransform<any, any>;
    private errorCollector?: ErrorCollector;

    constructor(options?: TransformOptions) {
        super(options);
    }

    private isKeyArray<Key extends keyof TransformEvents<TDestination>>(keys?: Key | Key[]): keys is Key[] {
        return Array.isArray(keys);
    }

    private keysToStringArray<Key extends keyof TransformEvents<TDestination>>(keys?: Key | Key[]) {
        if (this.isKeyArray(keys)) {
            return keys.map((event) => event.toString());
        }
        return keys ? [keys.toString()] : [];
    }

    promisifyEvents<Key extends keyof TransformEvents<TDestination>, Key2 extends keyof TransformEvents<TDestination>>(
        resolveEvents: Key | Key[],
        rejectEvents?: Key2 | Key2[],
    ): PromisifyEventReturnType<TransformEvents<TDestination>, Key> {
        return eventPromisifier._promisifyEvents(
            this,
            this.keysToStringArray(resolveEvents),
            this.keysToStringArray(rejectEvents),
        ) as PromisifyEventReturnType<TransformEvents<TDestination>, Key>;
    }

    on<Key extends keyof TransformEvents<TDestination>>(
        eventName: Key,
        listener: TransformEvents<TDestination>[Key],
    ): this;
    on(eventName: string | symbol, listener: (...args: unknown[]) => void): this {
        return super.on(eventName.toString(), listener);
    }

    addListener<Key extends keyof TransformEvents<TDestination>>(
        eventName: Key,
        listener: TransformEvents<TDestination>[Key],
    ): this;
    addListener(eventName: string | symbol, listener: (...args: unknown[]) => void): this {
        return super.addListener(eventName, listener);
    }

    emit<Key extends keyof TransformEvents<TDestination>>(
        ...args: [event: Key, ...params: Parameters<TransformEvents<TDestination>[Key]>]
    ): boolean;
    emit(eventName: string | symbol, ...args: unknown[]): boolean {
        return super.emit(eventName, ...args);
    }

    off<Key extends keyof TransformEvents<TDestination>>(
        eventName: Key,
        listener: TransformEvents<TDestination>[Key],
    ): this;
    off(eventName: string | symbol, listener: (...args: unknown[]) => void): this {
        return super.off(eventName, listener);
    }

    removeListener<Key extends keyof TransformEvents<TDestination>>(
        eventName: Key,
        listener: TransformEvents<TDestination>[Key],
    ): this;
    removeListener(eventName: string | symbol, listener: (...args: unknown[]) => void): this {
        return super.removeListener(eventName, listener);
    }

    once<Key extends keyof TransformEvents<TDestination>>(
        eventName: Key,
        listener: TransformEvents<TDestination>[Key],
    ): this;
    once(eventName: string | symbol, listener: (...args: unknown[]) => void): this {
        return super.once(eventName, listener);
    }

    /**
     * Connects this stream to the next step and returns that step, so calls can be chained.
     * An error in any step is forwarded to the end of the chain.
     * @param next - a transform, a sync or async function, or a stream from another library (see `typed`)
     */
    pipeOne<TNext>(next: TypedStream<TDestination, TNext>): BaseTransform<TDestination, TNext>;
    pipeOne<TResult>(
        next: ItemFunction<TDestination, TResult>,
    ): BaseTransform<TDestination, ItemFunctionOutput<TResult>>;
    pipeOne(next: Duplex | ItemFunction<TDestination, unknown>): BaseTransform<TDestination, any> {
        if (next instanceof BaseTransform) {
            streamPipeline(this as Readable, next, noop);
            next.previousStep = this;
            return next;
        }
        if (typeof next === 'function') {
            return this.pipeOne(new FunctionTransform(next));
        }
        const output = new FunctionTransform<any, any>((item) => item);
        streamPipeline(this as Readable, next, output, noop);
        output.previousStep = this;
        return output;
    }

    /** Sends every item to each of the destinations, and returns a chain for each one. */
    pipeBroadcast<TNext>(
        destinations: TypedStream<TDestination, TNext> | TypedStream<TDestination, TNext>[],
    ): BaseTransform<TDestination, TNext>[];
    pipeBroadcast<TResult>(
        destinations: (TypedStream<TDestination, TResult> | ItemFunction<TDestination, TResult>)[],
    ): BaseTransform<TDestination, ItemFunctionOutput<TResult>>[];
    pipeBroadcast(destinations: Duplex | (Duplex | ItemFunction<TDestination, unknown>)[]) {
        const steps = Array.isArray(destinations) ? destinations : [destinations];
        // every branch adds several listeners, which Node would otherwise report as a leak
        this.setMaxListeners(this.getMaxListeners() + steps.length * 10);
        return steps.map((next) => this.pipeOne(next as Duplex));
    }

    /**
     * Ends the chain in a writable stream.
     * Resolves when the destination has finished, and rejects if any step of the chain fails.
     */
    pipeTo(destination: Writable): Promise<void> {
        return streamPipelinePromise(this as Readable, destination);
    }

    /**
     * Sends items that fail in the steps above to `errorStream` as `StreamError` objects, and keeps the chain running.
     * Covers the steps already connected above this point, up to the previous `errorsTo`.
     * The error stream ends once all of those steps are done. It can be shared between chains that run together.
     *
     * The chain waits when the error stream is full, so something has to read it.
     * Errors of the source and of streams from other libraries still stop the chain.
     */
    errorsTo(errorStream: Writable): this {
        const collector = ErrorCollector.for(errorStream);
        let step: BaseTransform<any, any> | undefined = this;
        while (step && !step.errorCollector) {
            step.errorCollector = collector;
            collector.add(step);
            step = step.previousStep;
        }
        collector.endIfIdle();
        return this;
    }

    /** Handles an item that failed: goes to the error stream if there is one, and stops the chain otherwise. */
    protected failItem(error: unknown, item: TSource, callback: (error?: Error | null) => void): void {
        if (!this.errorCollector) {
            return callback(error as Error);
        }
        this.errorCollector.report(this, error as Error, item, callback);
    }

    /** Lets work that is waiting for a full error stream continue, because this step is being stopped. */
    protected stopReportingErrors() {
        this.errorCollector?.release(this);
    }

    toArray(options?: Parameters<Readable['toArray']>[0]): Promise<TDestination[]> {
        return super.toArray(options);
    }

    [Symbol.asyncIterator](): NodeJS.AsyncIterator<TDestination> {
        return super[Symbol.asyncIterator]();
    }
}

class FunctionTransform<TSource, TDestination> extends BaseTransform<TSource, TDestination> {
    constructor(private itemFunction: ItemFunction<TSource, unknown>) {
        super({ objectMode: true });
    }

    _transform(chunk: TSource, _encoding: BufferEncoding, callback: TypedTransformCallback<TDestination>) {
        let result: unknown;
        try {
            result = this.itemFunction(chunk);
        } catch (error) {
            return this.failItem(error, chunk, callback);
        }
        if (!isPromiseLike(result)) {
            return callback(null, result as TDestination);
        }
        result.then(
            (value) => callback(null, value),
            (error) => this.failItem(error, chunk, callback),
        );
    }
}
