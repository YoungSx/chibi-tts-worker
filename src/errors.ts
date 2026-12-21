export class ApiError extends Error {
  status: number;
  code: string;
  param: string | null;
  allow: string | undefined;

  constructor(status: number, message: string, code: string, param: string | null = null, allow?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.param = param;
    this.allow = allow;
  }
}

export function errorBody(error: unknown) {
  const known = error instanceof ApiError;
  const status = known ? error.status : 503;
  return { error: {
    message: known ? error.message : 'The speech service is temporarily unavailable.',
    type: status >= 500 ? 'server_error' : status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : 'invalid_request_error',
    param: known ? error.param : null,
    code: known ? error.code : 'service_unavailable',
  } };
}

export function errorResponse(error: unknown, requestId: string): Response {
  const known = error instanceof ApiError;
  const status = known ? error.status : 503;
  const headers = new Headers({ 'Cache-Control': 'no-store', 'X-Request-Id': requestId });
  if (status === 405) headers.set('Allow', known ? error.allow ?? 'POST' : 'POST');
  if (known && error.code === 'model_busy') headers.set('Retry-After', '1');
  if (status === 503) headers.set('Retry-After', '1');
  return Response.json(errorBody(error), { status, headers });
}
