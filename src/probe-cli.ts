import { runProbe } from './probe-main.js';

// The root probe's only process side effects: run it, then exit with its
// status, so a provider client's open handle never keeps the container alive.
// It runs as a one-shot container of the gateway image about to be released.
process.exit(await runProbe({ env: process.env, stdout: process.stdout }));
