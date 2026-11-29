/**
 * First human-readable validation message from a ZodError.
 * Zod 4 exposes `issues` (the Zod 3 `errors` alias was removed), so reading `errors`
 * silently fell back to a generic message.
 */
export function firstZodMessage(error: unknown): string | undefined {
  const e = error as { issues?: { message?: string }[]; errors?: { message?: string }[] };
  return (e?.issues ?? e?.errors)?.[0]?.message;
}
