import { main } from './cli.ts';

// The exit code is set, not forced: what is still being written to a pipe is not lost.
process.exitCode = await main(process.argv.slice(2));
