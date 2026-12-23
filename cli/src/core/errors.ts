/** The errors a command reports with a STATUS footer. Any other error ends it with exit code 1. */

/** A guard refuses to run. */
export class GuardError extends Error {}

/** A command line tool is not installed: no other attempt can work. */
export class MissingToolError extends GuardError {}

/** The command stops on a message (`ERROR: …`). */
export class ExitError extends Error {}

/** An operation of the tool failed. */
export class OperationError extends Error {}

/** The environment could not be reached: name, network, proxy or TLS. */
export class NetworkError extends Error {
  /** The connection was opened, then lost or silent (sleep, unstable network): a read can be sent again. */
  readonly lost: boolean;
  constructor(message: string, lost = false) {
    super(message);
    this.lost = lost;
  }
}

/** The Web API answered with an error. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  /** The message of the Web API alone. */
  readonly detail: string;
  constructor(status: number, code: string | null, message: string, path: string) {
    super(`${status} ${code ?? ''} ${path}: ${message}`.trim());
    this.status = status;
    this.code = code;
    this.detail = message;
  }
}
