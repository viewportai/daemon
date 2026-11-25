import type { FramePipe } from "../../src/channel/pipe.js";
import { memoryPipePair } from "../../src/channel/pipe.js";

/**
 * A man in the middle: viewer <-> [mitm] <-> daemon. `tamper` sees every message with its direction and returns the
 * messages to forward (none to drop, two to inject, the same to pass).
 */
export function mitm(
  tamper: (message: Uint8Array, direction: "up" | "down", index: number) => Uint8Array[],
): [FramePipe, FramePipe] {
  const [viewer, relayV] = memoryPipePair();
  const [relayD, daemon] = memoryPipePair();
  const pump = async (from: FramePipe, to: FramePipe, direction: "up" | "down") => {
    let index = 0;
    for (;;) {
      const message = await from.receive();
      if (message === undefined) {
        to.close(from.closeReason);
        return;
      }
      for (const out of tamper(message, direction, index++)) to.send(out);
    }
  };
  void pump(relayV, relayD, "up");
  void pump(relayD, relayV, "down");
  return [viewer, daemon];
}
