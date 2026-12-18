import { createServer } from 'node:http';

import {
  createFrontDoor,
  frontDoorSettings,
  googleComputeClient,
  type FrontDoorSettings,
} from './front-door.js';

/**
 * Runs the development front door (front-door.ts) as an HTTP server on
 * $PORT. Log lines are JSON on standard output, for Cloud Logging. Without
 * valid settings it refuses to start with one fixed line, like the gateway.
 */
const log = (line: Readonly<Record<string, unknown>>): void => {
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), ...line })}\n`,
  );
};

let settings: FrontDoorSettings;
try {
  settings = frontDoorSettings(process.env);
} catch {
  process.stderr.write(
    '{"severity":"ERROR","msg":"startup_failed","reason":"front_door_settings_invalid"}\n',
  );
  process.exit(1);
}

const handler = createFrontDoor({
  upstream: settings.upstream,
  compute: googleComputeClient({ instance: settings.instance }),
  log,
});
const server = createServer(handler);
server.listen(settings.port, () => {
  log({ severity: 'INFO', msg: 'front_door_listening', port: settings.port });
});
process.once('SIGTERM', () => {
  server.close(() => {
    handler.close();
  });
});
