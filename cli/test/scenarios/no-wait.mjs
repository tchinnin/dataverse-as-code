// Preloaded in dvac: the waits of the tool are recorded in WAIT_LOG instead of being waited.
import { appendFileSync } from 'node:fs';
const wait = globalThis.setTimeout;
globalThis.setTimeout = (run, ms = 0, ...args) => {
  appendFileSync(process.env.WAIT_LOG, `${ms / 1000}\n`);
  return wait(run, 0, ...args);
};
