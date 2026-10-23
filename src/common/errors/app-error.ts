/** An error that is safe to show to the client. Anything else becomes a 500. */
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code: string = 'ERROR',
    public readonly details?: unknown,
    /** Extra response headers, such as `Retry-After`. */
    public readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'AppError';
  }

  static badRequest(message = 'Bad request', details?: unknown) {
    return new AppError(400, message, 'BAD_REQUEST', details);
  }

  static unauthorized(message = 'Unauthorized') {
    return new AppError(401, message, 'UNAUTHORIZED');
  }

  static forbidden(message = 'Forbidden') {
    return new AppError(403, message, 'FORBIDDEN');
  }

  static notFound(message = 'Not found') {
    return new AppError(404, message, 'NOT_FOUND');
  }

  static conflict(message = 'Conflict') {
    return new AppError(409, message, 'CONFLICT');
  }
}
