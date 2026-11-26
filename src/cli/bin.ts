#!/usr/bin/env node
// `viewport-daemon` and `vpd`. The logic lives in main.ts so tests run it in process.
import { nodeIO } from "./io.js";
import { main } from "./main.js";

const code = await main(process.argv.slice(2), nodeIO());
process.exitCode = code;
// Sockets, stdin and timers of a finished command must not keep the process alive: exit once stdout is flushed.
process.stdout.write("", () => process.exit(code));
