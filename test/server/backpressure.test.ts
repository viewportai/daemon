import { afterEach, describe, expect, test } from "vitest";
import { memoryPipePair } from "../../src/channel/pipe.js";
import { pair } from "../../src/client/index.js";
import type { Push } from "../../src/protocol/pushes.js";
import { type DaemonServer, serve } from "../../src/server/index.js";
import { type L3Sink, Outbound } from "../../src/server/outbound.js";
import {
  createTestSupervisor,
  exit,
  fakeRunner,
  output,
  type TestSupervisor,
  waitForInput,
} from "../../src/testing/index.js";
import { waitFor } from "../helpers.js";
import { viewer } from "./helpers.js";

const limits = { pauseAt: 100, resumeBelow: 10, closeAt: 1000 };

function fakeSink() {
  const sent: string[] = [];
  const state = { buffered: 0, closed: false };
  const sink: L3Sink = {
    send: (text) => sent.push(text),
    buffered: () => state.buffered,
    close: () => {
      state.closed = true;
    },
  };
  return { sink, sent, state };
}

describe("Outbound (wire 3.5)", () => {
  test("stops output above pauseAt, never other events, and resumes below resumeBelow with session.lagged", async () => {
    const { sink, sent, state } = fakeSink();
    const out = new Outbound(sink, { limits });
    out.send("o1", { sessionId: "a", seq: 1, output: true });
    state.buffered = 150;
    out.send("s2", { sessionId: "a", seq: 2, output: false });
    expect(out.paused).toBe(true);
    out.send("o3", { sessionId: "a", seq: 3, output: true });
    out.send("o4", { sessionId: "a", seq: 4, output: true });
    out.send("m5", { sessionId: "a", seq: 5, output: false });
    out.send("b1", { sessionId: "b", seq: 7, output: true });
    out.send("r", undefined);
    expect(sent).toEqual(["o1", "s2", "m5", "r"]);
    state.buffered = 50;
    out.check();
    expect(out.paused).toBe(true); // between the thresholds: still paused
    state.buffered = 0;
    await waitFor(() => !out.paused);
    expect(sent.slice(4).map((t) => JSON.parse(t))).toEqual([
      { type: "session.lagged", session_id: "a", skipped_from_seq: 3, resume_from_seq: 6 },
      { type: "session.lagged", session_id: "b", skipped_from_seq: 7, resume_from_seq: 8 },
    ]);
    out.send("o6", { sessionId: "a", seq: 6, output: true });
    expect(sent.at(-1)).toBe("o6");
    out.close();
  });

  test("forget drops the lagged push of an unsubscribed session", () => {
    const { sink, sent, state } = fakeSink();
    const out = new Outbound(sink, { limits });
    state.buffered = 150;
    out.send("x", { sessionId: "a", seq: 1, output: false });
    out.send("o", { sessionId: "a", seq: 2, output: true });
    out.forget("a");
    state.buffered = 0;
    out.check();
    expect(sent).toEqual(["x"]);
    out.close();
  });

  test("above closeAt the slow consumer is closed and nothing more is sent", () => {
    const { sink, sent, state } = fakeSink();
    const out = new Outbound(sink, { limits });
    state.buffered = 2000;
    out.send("x");
    expect(state.closed).toBe(true);
    expect(sent).toEqual([]);
    out.send("y");
    expect(sent).toEqual([]);
  });
});

describe("backpressure end to end", () => {
  let supervisor: TestSupervisor;
  let server: DaemonServer;
  afterEach(async () => {
    await server.close();
    await supervisor.close();
  });

  test("a lagged viewer gets session.lagged and RemoteSession fills the gap with no hole", async () => {
    supervisor = createTestSupervisor({
      runners: [fakeRunner("agent", [waitForInput(), output("a"), output("b"), output("c"), waitForInput(), exit(0)])],
    });
    server = await serve(supervisor, { direct: { port: 0 }, backpressure: { pauseAt: 1000, resumeBelow: 100 } });
    const pressure = { bytes: 0 };
    const v = await viewer();
    const offer = await server.pair({ role: "controller" });
    const client = await pair(offer.link, {
      identity: v.identity,
      store: v.store,
      transports: () => [
        {
          kind: "direct",
          open: async () => {
            const [mine, theirs] = memoryPipePair();
            void server.acceptPipe(theirs, { buffered: () => pressure.bytes });
            return mine;
          },
        },
      ],
    });
    const pushes: Push[] = [];
    client.onPush((p) => pushes.push(p));
    const remote = await client.startSession({ runner: "agent", cwd: "/tmp" });
    const seqs: number[] = [];
    let waits = 0;
    for await (const event of remote.events()) {
      seqs.push(event.seq);
      if (event.type === "status" && event.status === "waiting_input") {
        waits += 1;
        if (waits === 1) {
          pressure.bytes = 5000; // the transport is backed up: output is skipped from here
          // The transport drains on its own once the next status went out; RemoteSession holds that status back
          // until the gap is filled, so the drain cannot wait for the consumer.
          const waiting = (p: Push) =>
            p.type === "event" && p.event.type === "status" && p.event.status === "waiting_input";
          void waitFor(() => pushes.filter(waiting).length >= 2).then(() => {
            pressure.bytes = 0; // drained: the daemon resumes and reports the gap
          });
          await remote.input("go");
        } else {
          expect(pushes.some((p) => p.type === "session.lagged")).toBe(true);
          await remote.input("end");
        }
      }
    }
    const lagged = pushes.find((p) => p.type === "session.lagged");
    expect(lagged).toMatchObject({ type: "session.lagged", session_id: remote.id });
    const liveOutputs = pushes.filter((p) => p.type === "event" && p.event.type === "output");
    expect(liveOutputs).toEqual([]);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1)); // in order, no hole
    client.close();
  });

  test("past 16 MiB the daemon sends bye daemon.slow_consumer and closes", async () => {
    supervisor = createTestSupervisor({ runners: [fakeRunner("agent", [exit(0)])] });
    server = await serve(supervisor, { direct: { port: 0 } });
    const pressure = { bytes: 0 };
    const v = await viewer();
    const client = await pair((await server.pair({ role: "controller" })).link, {
      identity: v.identity,
      store: v.store,
      transports: () => [
        {
          kind: "direct",
          open: async () => {
            const [mine, theirs] = memoryPipePair();
            void server.acceptPipe(theirs, { buffered: () => pressure.bytes });
            return mine;
          },
        },
      ],
    });
    pressure.bytes = 17 * 1024 * 1024;
    await expect(client.request("ping", {})).rejects.toBeDefined();
    expect(await client.closed).toMatchObject({ code: "daemon.slow_consumer" });
  });
});
