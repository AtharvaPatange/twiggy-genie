/**
 * Typed domain errors. The same error surfaces through REST (HTTP status +
 * JSON body) and MCP (isError tool result), so agents and humans see one
 * vocabulary of failure codes.
 */
export const ERROR_STATUS = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  RESTAURANT_NOT_FOUND: 404,
  DISH_NOT_FOUND: 404,
  ORDER_NOT_FOUND: 404,
  EMAIL_TAKEN: 409,
  RESTAURANT_CLOSED: 409,
  DIET_VIOLATION: 422,
  ALLERGEN_VIOLATION: 422,
  CART_RESTAURANT_MISMATCH: 409,
  EMPTY_CART: 409,
  QUANTITY_LIMIT: 422,
  OUT_OF_DELIVERY_RANGE: 422,
  OVER_BUDGET: 422,
  CONFIRMATION_REQUIRED: 400,
  INVALID_CONFIRMATION: 404,
  CONFIRMATION_EXPIRED: 410,
  CONFIRMATION_ALREADY_USED: 409,
  CART_CHANGED: 409,
  SECOND_CONFIRMATION_REQUIRED: 428,
  INVALID_SECOND_CONFIRMATION: 403,
  NOT_CANCELLABLE: 409,
  GROUP_ORDER_NOT_FOUND: 404,
  GROUP_DISH_UNAVAILABLE: 422,
  RATE_LIMITED: 429,
  LLM_ERROR: 502,
  INTERNAL: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  /** What the caller (human or agent) should do next. */
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, opts: { hint?: string; details?: Record<string, unknown> } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.hint = opts.hint;
    this.details = opts.details;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}
