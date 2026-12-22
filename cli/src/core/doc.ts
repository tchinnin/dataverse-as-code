/** Generated documents: printed, written, or compared with a committed file. */
import { ExitError } from './errors.ts';
import { isFile, readText, writeText } from './files.ts';
import { print, printError } from './output.ts';

export function writeOrCheck(content: string, out: string | undefined, check: boolean): number {
  if (check) {
    if (!out) throw new ExitError('ERROR: --check needs --out <file>');
    if (!isFile(out) || readText(out) !== content) {
      printError(`STALE: ${out} differs from the model — regenerate it`);
      return 1;
    }
    print(`Up to date: ${out}`);
  } else if (out) {
    writeText(out, content);
    print(`Written: ${out}`);
  } else process.stdout.write(content);
  return 0;
}
