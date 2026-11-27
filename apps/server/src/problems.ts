import type { GatewayError } from '@gcu/core';
import type { z } from 'zod';

export interface ProblemBody {
  type: string;
  status: number;
  code: string;
  title: string;
  detail?: string;
  errors?: unknown[];
}

/** RFC 9457 problem details with a stable `code`. */
export function problem(status: number, code: string, title: string, detail?: string, errors?: unknown[]): ProblemBody {
  return {
    type: `https://errors.gcu.app/${code}`,
    status,
    code,
    title,
    ...(detail ? { detail } : {}),
    ...(errors ? { errors } : {}),
  };
}

/** Thrown by route handlers; the app's error handler turns it into problem+json. */
export class HttpProblem extends Error {
  readonly body: ProblemBody;
  constructor(status: number, code: string, title: string, detail?: string, errors?: unknown[]) {
    super(title);
    this.body = problem(status, code, title, detail, errors);
  }
}

export interface FieldProblem {
  path: string;
  message: string;
}

/** Validates a request body; on failure answers 422 with one entry per field. */
export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const parsed = schema.safeParse(body ?? {});
  if (parsed.success) return parsed.data;
  const errors: FieldProblem[] = parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  throw new HttpProblem(422, 'validation_failed', 'Some values are not valid', undefined, errors);
}

/** What a creator sees when a model call fails: a plain reason and a stable code, never provider internals. */
export function gatewayProblem(e: GatewayError): ProblemBody {
  switch (e.kind) {
    case 'budget_exceeded':
      return problem(402, 'budget_exceeded', 'The AI budget is used up', e.message);
    case 'not_configured':
    case 'capability':
      return problem(409, 'models_not_ready', 'The AI models are not set up', e.message);
    case 'refusal':
      return problem(422, 'model_declined', 'The AI declined this request', 'Try rewording it.');
    case 'filtered':
      return problem(422, 'content_blocked', 'The AI provider blocked this answer', 'Try rewording it.');
    case 'truncated':
      return problem(
        502,
        'model_output_too_long',
        'The answer was too long',
        'Raise the output limit for this job in Settings.',
      );
    case 'invalid_output':
    case 'bad_request':
      return problem(502, 'model_output_invalid', 'The AI returned an answer we could not use', 'Try again.');
    case 'cancelled':
      return problem(499, 'cancelled', 'The request was cancelled');
    default:
      return problem(503, 'model_unavailable', 'The AI provider is not available right now', 'Try again in a moment.');
  }
}
