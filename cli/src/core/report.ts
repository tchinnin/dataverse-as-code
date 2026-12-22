/** Errors and warnings of an offline validation. */
export class Report {
  readonly errors: string[] = [];
  readonly warnings: string[] = [];

  error(where: string, message: string): void {
    this.errors.push(`[${where}] ${message}`);
  }

  warn(where: string, message: string): void {
    this.warnings.push(`[${where}] ${message}`);
  }
}
