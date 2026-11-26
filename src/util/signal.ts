/**
 * The one way daemon code sends a real signal. Every path that signals (stop's group kill, the sweeps, the claude
 * spawn's kill, `down`) calls {@link sendSignal}, which goes through the installed signaller: `process.kill`
 * by default, a guarded or recording one in tests (test/signal-guard.ts). Signal 0 (a liveness probe) is a
 * signal too and goes the same way.
 */
export type Signaller = (target: number, signal: NodeJS.Signals | 0) => void;

const real: Signaller = (target, signal) => {
  process.kill(target, signal);
};

let current: Signaller = real;

export function sendSignal(target: number, signal: NodeJS.Signals | 0): void {
  current(target, signal);
}

/** Replace the signaller (tests). Returns a function that restores the previous one. */
export function setSignaller(signaller: Signaller): () => void {
  const previous = current;
  current = signaller;
  return () => {
    current = previous;
  };
}
