import type { ErrorShape } from "../protocol/common.js";

/** Where an L3 connection's messages go: a local WebSocket or an encrypted channel. */
export interface L3Sink {
  send(text: string): void;
  /** Bytes accepted but not yet written to the network. */
  buffered(): number;
  close(reason?: ErrorShape): void;
}

/** What the queue needs to know about an `event` push to apply wire 3.5. */
export interface EventMeta {
  sessionId: string;
  seq: number;
  output: boolean;
}

/** A connection's outbound queue. */
export class Outbound {
  readonly #sink: L3Sink;

  constructor(sink: L3Sink) {
    this.#sink = sink;
  }

  send(text: string, _event?: EventMeta): void {
    this.#sink.send(text);
  }

  close(): void {}
}
