export type DesktopErrorCode =
  | 'DESKTOP_UNSUPPORTED_PLATFORM'
  | 'DESKTOP_WINDOW_NOT_FOUND'
  | 'DESKTOP_ELEMENT_NOT_FOUND'
  | 'DESKTOP_ACTION_FAILED'
  | 'DESKTOP_VISION_FALLBACK_DISABLED'
  | 'DESKTOP_WORKER_TIMEOUT'
  | 'DESKTOP_CAPTURE_FAILED'
  | 'DESKTOP_SESSION_LOCKED';

export interface DesktopErrorOptions {
  hint?: string;
  retryable?: boolean;
  cause?: unknown;
}

/**
 * Structured error thrown by `DesktopController` implementations and surfaced
 * by the `agentmesh-desktop` MCP server.
 */
export class DesktopError extends Error {
  readonly code: DesktopErrorCode;
  readonly hint?: string;
  readonly retryable: boolean;

  constructor(
    code: DesktopErrorCode,
    message: string,
    options: DesktopErrorOptions = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DesktopError';
    this.code = code;
    this.hint = options.hint;
    this.retryable = options.retryable ?? false;
  }
}

export function isDesktopError(err: unknown): err is DesktopError {
  return err instanceof DesktopError;
}

export function formatDesktopErrorPayload(err: unknown): {
  errorCode: DesktopErrorCode;
  message: string;
  hint?: string;
  retryable: boolean;
} {
  if (err instanceof DesktopError) {
    return {
      errorCode: err.code,
      message: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
      retryable: err.retryable,
    };
  }
  return {
    errorCode: 'DESKTOP_ACTION_FAILED',
    message: err instanceof Error ? err.message : String(err),
    retryable: false,
  };
}
