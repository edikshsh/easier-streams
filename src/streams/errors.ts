import { finished, Transform, Writable } from 'stream';

/** An item that failed, and why. */
export class StreamError<TData = unknown> {
    constructor(
        readonly error: Error,
        readonly data: TData,
    ) {}
}

/**
 * Writes the failed items of one or more steps to an error stream,
 * and ends that stream once all of those steps are done.
 */
export class ErrorCollector {
    private static readonly collectors = new WeakMap<Writable, ErrorCollector>();

    private readonly activeSteps = new Set<Transform>();
    private readonly blocked = new Set<{ step: Transform; resume: () => void }>();

    /** Chains that share an error stream share its collector. */
    static for(errorStream: Writable): ErrorCollector {
        const existing = ErrorCollector.collectors.get(errorStream);
        if (existing) {
            return existing;
        }
        if (!errorStream.writableObjectMode) {
            throw new Error('The error stream receives StreamError objects, so it must be in objectMode');
        }
        if (errorStream.writableEnded || errorStream.destroyed) {
            throw new Error('The error stream has already ended');
        }
        const collector = new ErrorCollector(errorStream);
        ErrorCollector.collectors.set(errorStream, collector);
        return collector;
    }

    private constructor(private readonly errorStream: Writable) {
        errorStream.on('drain', this.onDrain).on('error', this.onBroken).on('close', this.onBroken);
    }

    add(step: Transform) {
        this.activeSteps.add(step);
        finished(step, () => this.release(step));
    }

    /** Calls `resume` when the step may continue with its next item. */
    report(step: Transform, error: Error, item: unknown, resume: () => void) {
        // a step that was stopped can still have async work that fails later
        if (!this.activeSteps.has(step) || this.errorStream.write(new StreamError(error, item))) {
            return resume();
        }
        this.blocked.add({ step, resume });
    }

    release(step: Transform) {
        if (this.activeSteps.delete(step)) {
            this.resumeBlocked(step);
            this.endIfIdle();
        }
    }

    endIfIdle() {
        if (this.activeSteps.size === 0 && this.detach()) {
            this.errorStream.end();
        }
    }

    private detach() {
        this.errorStream.off('drain', this.onDrain).off('error', this.onBroken).off('close', this.onBroken);
        return ErrorCollector.collectors.delete(this.errorStream);
    }

    private resumeBlocked(step?: Transform) {
        for (const entry of [...this.blocked]) {
            if (!step || entry.step === step) {
                this.blocked.delete(entry);
                entry.resume();
            }
        }
    }

    private readonly onDrain = () => this.resumeBlocked();

    // Failures can no longer be recorded, so stop the steps instead of losing them silently.
    private readonly onBroken = (error?: Error) => {
        const steps = [...this.activeSteps];
        this.activeSteps.clear();
        this.detach();
        const reason = error ?? new Error('The error stream closed before the chain was done');
        steps.forEach((step) => step.destroy(reason));
        this.resumeBlocked();
    };
}
