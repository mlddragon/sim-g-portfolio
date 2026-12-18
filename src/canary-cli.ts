import { runCanary } from './canary-main.js';

// The release canary's only process side effects: run it, then exit with its
// status, so a provider client's open handle never keeps the container alive.
// The release window runs it as a one-shot container of the serving image.
process.exit(await runCanary({ env: process.env, stdout: process.stdout }));
