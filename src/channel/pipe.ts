import type { ErrorShape } from "../protocol/common.js";

/**
 * One duplex carrier of channel messages: a direct WebSocket, one relay connection, or memory. Each `send` is one
 * channel message (wire 4.1); `receive` resolves `undefined` once the other side closed.
 */
export interface FramePipe {
  send(message: Uint8Array): void;
  receive(): Promise<Uint8Array | undefined>;
  close(reason?: ErrorShape): void;
  readonly closed: boolean;
  /** Why the pipe closed, if a reason was given. */
  readonly closeReason: ErrorShape | undefined;
}

class Queue {
  readonly items: Uint8Array[] = [];
  waiter: ((value: Uint8Array | undefined) => void) | undefined;
  closed = false;
}

class MemoryPipe implements FramePipe {
  closeReason: ErrorShape | undefined;
  get closed(): boolean {
    return this.inbox.closed;
  }
  constructor(
    private readonly inbox: Queue,
    private readonly outbox: Queue,
    private readonly peer: () => MemoryPipe,
  ) {}

  send(message: Uint8Array): void {
    if (this.outbox.closed) return;
    const waiter = this.outbox.waiter;
    if (waiter) {
      this.outbox.waiter = undefined;
      waiter(message.slice());
    } else this.outbox.items.push(message.slice());
  }

  receive(): Promise<Uint8Array | undefined> {
    const next = this.inbox.items.shift();
    if (next) return Promise.resolve(next);
    if (this.inbox.closed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      this.inbox.waiter = resolve;
    });
  }

  close(reason?: ErrorShape): void {
    if (this.inbox.closed && this.outbox.closed) return;
    this.closeReason ??= reason;
    const peer = this.peer();
    peer.closeReason ??= reason;
    for (const queue of [this.inbox, this.outbox]) {
      queue.closed = true;
      const waiter = queue.waiter;
      queue.waiter = undefined;
      waiter?.(undefined);
    }
  }
}

/** Two connected in-memory pipes, for tests and in-process viewers. Messages are copied. */
export function memoryPipePair(): [FramePipe, FramePipe] {
  const ab = new Queue();
  const ba = new Queue();
  const a: MemoryPipe = new MemoryPipe(ba, ab, () => b);
  const b: MemoryPipe = new MemoryPipe(ab, ba, () => a);
  return [a, b];
}
