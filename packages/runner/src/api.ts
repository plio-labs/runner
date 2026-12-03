import type { z } from 'zod';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Calls plio and unwraps its `{ success, data, message }` envelope, validating the data. */
export async function call<T extends z.ZodType>(
  api: string,
  path: string,
  schema: T,
  options: { body?: unknown; token?: string; method?: string } = {},
): Promise<z.infer<T>> {
  let res: Response;
  try {
    res = await fetch(`${api}${path}`, {
      method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
      headers: {
        'Content-Type': 'application/json',
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch (error) {
    throw new ApiError(`Can't reach ${api} (${error instanceof Error ? error.message : 'network error'}).`, 0);
  }
  const json = (await res.json().catch(() => ({}))) as { data?: unknown; message?: string };
  if (!res.ok) throw new ApiError(json.message ?? `${path} failed (${res.status}).`, res.status);
  return schema.parse(json.data);
}
