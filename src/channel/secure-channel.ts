import { DaemonError, isDaemonError } from "../errors.js";
import type { ErrorShape } from "../protocol/common.js";
import { MAX_MESSAGE_BYTES } from "../protocol/constants.js";
import { fromUtf8, utf8 } from "./bytes.js";
import { decodeFrame, encodeFrame } from "./frames.js";
import type { CipherState, NoiseTransport } from "./noise.js";
import type { FramePipe } from "./pipe.js";

/** wire 4.2: at most 2^32 transport messages per direction, then the channel closes and the viewer reconnects. */
export const MAX_TRANSPORT_MESSAGES = 2n ** 32n;
const EMPTY = new Uint8Array(0);

/**
 * An authenticated, encrypted L2 channel carrying L3 JSON messages. Any protocol violation, failed decryption or
 * oversize message closes it (wire 4.1).
 */
export class SecureChannel {
  readonly #pipe: FramePipe;
  readonly #send: CipherState;
  readonly #receive: CipherState;
  readonly #limit: bigint;
  #onFirstReceive: (() => Promise<void>) | undefined;
  /** The first receive failure; later receives rethrow it rather than deliver anything. */
  #failed: DaemonError | undefined;
  /** Serializes encryption so counter nonces match send order. */
  #sending: Promise<void> = Promise.resolve();
  /**
   * Serializes receives: one decrypt at a time (counter nonces), and no message is returned before the first one's
   * `onFirstReceive` commit has finished.
   */
  #receiving: Promise<unknown> = Promise.resolve();
  readonly handshakeHash: Uint8Array;
  readonly remoteStatic: Uint8Array;

  constructor(
    pipe: FramePipe,
    transport: NoiseTransport,
    options: {
      maxMessages?: bigint;
      /** Runs once, after the first incoming message decrypts and before it is returned. Throwing closes. */
      onFirstReceive?: () => Promise<void>;
    } = {},
  ) {
    this.#pipe = pipe;
    this.#onFirstReceive = options.onFirstReceive;
    this.#send = transport.send;
    this.#receive = transport.receive;
    this.#limit = options.maxMessages ?? MAX_TRANSPORT_MESSAGES;
    this.handshakeHash = transport.handshakeHash;
    this.remoteStatic = transport.remoteStatic;
  }

  get closed(): boolean {
    return this.#pipe.closed;
  }

  /** Encrypt and send one L3 message. Sends are ordered even when not awaited. */
  send(message: string): Promise<void> {
    const plaintext = utf8.encode(message);
    const next = this.#sending.then(async () => {
      if (plaintext.byteLength > MAX_MESSAGE_BYTES) {
        throw new DaemonError("channel.message_too_large", `L3 message is ${plaintext.byteLength} bytes.`, {
          details: { bytes: plaintext.byteLength, limit: MAX_MESSAGE_BYTES },
        });
      }
      if (this.#send.nonce >= this.#limit) {
        this.close({ code: "channel.protocol_error", message: "Transport message limit reached; reconnect." });
        throw new DaemonError("channel.protocol_error", "Transport message limit reached; reconnect.");
      }
      this.#pipe.send(encodeFrame("transport", await this.#send.encryptWithAd(EMPTY, plaintext)));
    });
    this.#sending = next.catch(() => {});
    return next;
  }

  /** The next L3 message, or `undefined` when the channel closed cleanly. Concurrent calls are served in order. */
  receive(): Promise<string | undefined> {
    const next = this.#receiving.then(() => this.#receiveOne());
    this.#receiving = next.catch(() => {});
    return next;
  }

  async #receiveOne(): Promise<string | undefined> {
    if (this.#failed) throw this.#failed;
    const bytes = await this.#pipe.receive();
    if (bytes === undefined) return undefined;
    try {
      const frame = decodeFrame(bytes);
      if (frame.kind !== "transport")
        throw new DaemonError("channel.protocol_error", `Unexpected ${frame.kind} frame.`);
      if (this.#receive.nonce >= this.#limit)
        throw new DaemonError("channel.protocol_error", "Transport message limit reached.");
      const plaintext = await this.#receive.decryptWithAd(EMPTY, frame.body);
      if (plaintext.byteLength > MAX_MESSAGE_BYTES) {
        throw new DaemonError("channel.message_too_large", `L3 message is ${plaintext.byteLength} bytes.`);
      }
      const text = fromUtf8(plaintext);
      const first = this.#onFirstReceive;
      if (first) {
        this.#onFirstReceive = undefined;
        await first().catch((cause: unknown) => {
          throw isDaemonError(cause)
            ? cause
            : new DaemonError("channel.protocol_error", "Channel setup failed.", { cause });
        });
      }
      return text;
    } catch (error) {
      this.#failed ??= isDaemonError(error) ? error : new DaemonError("channel.protocol_error", "Channel failed.");
      const shape: ErrorShape = isDaemonError(error)
        ? error.toJSON()
        : {
            code: "channel.protocol_error",
            message: "L3 message is not valid UTF-8.",
          };
      this.close(shape);
      throw isDaemonError(error) ? error : new DaemonError("channel.protocol_error", shape.message, { cause: error });
    }
  }

  close(reason?: ErrorShape): void {
    this.#pipe.close(reason);
  }
}
