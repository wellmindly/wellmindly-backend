const MAX_SEARCH_LENGTH = 100;

/**
 * Parse the optional ?search= query param: trimmed, capped at 100 characters,
 * undefined when absent, not a string, or blank.
 */
export function parseSearch(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().slice(0, MAX_SEARCH_LENGTH).trim();
  return trimmed || undefined;
}

/**
 * Build a Prisma filter where every whitespace-separated word of `term` must
 * case-insensitively `contain`-match at least one of `fields` (each field is a
 * function turning a string filter into a where fragment). "jane doe" therefore
 * matches firstName "Jane" + lastName "Doe". Values are passed to Prisma as
 * parameters, never interpolated into SQL.
 */
export function matchAllWords(
  term: string,
  fields: Array<(f: { contains: string; mode: 'insensitive' }) => Record<string, unknown>>
): Record<string, unknown> {
  const words = term.split(/\s+/).filter(Boolean);
  return {
    AND: words.map((w) => ({
      OR: fields.map((field) => field({ contains: w, mode: 'insensitive' as const })),
    })),
  };
}
