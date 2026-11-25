/** An unbounded push queue consumed as an async iterator. Ends on `end()`, on abort, or when the consumer stops. */
export class AsyncQueue<T> implements AsyncIterableIterator<T> {
  readonly #items: T[] = [];
  #waiter: ((result: IteratorResult<T>) => void) | undefined;
  #done = false;
  readonly #onClose: (() => void) | undefined;

  constructor(options: { signal?: AbortSignal; onClose?: () => void } = {}) {
    this.#onClose = options.onClose;
    if (options.signal?.aborted) this.end();
    options.signal?.addEventListener("abort", () => this.end(), { once: true });
  }

  push(item: T): void {
    if (this.#done) return;
    const waiter = this.#waiter;
    if (waiter) {
      this.#waiter = undefined;
      waiter({ value: item, done: false });
    } else this.#items.push(item);
  }

  end(): void {
    if (this.#done) return;
    this.#done = true;
    this.#onClose?.();
    const waiter = this.#waiter;
    this.#waiter = undefined;
    waiter?.({ value: undefined, done: true });
  }

  /** Items waiting to be consumed. */
  get size(): number {
    return this.#items.length;
  }

  get ended(): boolean {
    return this.#done && this.#items.length === 0;
  }

  next(): Promise<IteratorResult<T>> {
    if (this.#items.length > 0) return Promise.resolve({ value: this.#items.shift() as T, done: false });
    if (this.#done) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => {
      this.#waiter = resolve;
    });
  }

  return(): Promise<IteratorResult<T>> {
    this.#items.length = 0;
    this.end();
    return Promise.resolve({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return this;
  }
}

/** A promise with its resolver, for one-shot signals. */
export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
