#!/usr/bin/env node
// The CLI lands in a later phase (DESIGN.md Build status). Until then the bin fails loudly instead of pretending.
process.stderr.write("viewport-daemon: the CLI is not built yet in this development version.\n");
process.exitCode = 1;
