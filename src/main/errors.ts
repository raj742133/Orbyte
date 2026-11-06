import type { ErrorCode } from '../shared/schemas/app';

/** An error whose code and message are safe to show the renderer (after redaction). */
export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}
