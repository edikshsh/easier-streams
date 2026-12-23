import { pipeline, Readable, TransformOptions } from 'stream';
import { noop } from '../../../helpers/helper-functions';
import { TypedPassThrough } from './typed-pass-through';

export function fromIterable<T>(iterable: Iterable<T> | AsyncIterable<T>, options?: TransformOptions) {
    const output = new TypedPassThrough<T>(options);
    pipeline(Readable.from(iterable), output, noop);
    return output;
}
