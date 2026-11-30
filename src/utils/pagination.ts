export interface PageParams {
  page: number;
  limit: number;
  skip: number;
}

/**
 * Parse ?page=&limit= with a default and a hard maximum. Invalid or missing values
 * fall back to page 1 and `defaultLimit`; `limit` is clamped to [1, maxLimit].
 * Defaults are deliberately large so existing callers that send no params keep
 * receiving the whole list for realistic data sizes.
 */
export function parsePagination(
  query: Record<string, unknown>,
  opts: { defaultLimit: number; maxLimit: number }
): PageParams {
  const rawPage = typeof query.page === 'string' ? parseInt(query.page, 10) : NaN;
  const rawLimit = typeof query.limit === 'string' ? parseInt(query.limit, 10) : NaN;
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(opts.maxLimit, Math.max(1, rawLimit))
    : Math.min(opts.defaultLimit, opts.maxLimit);
  return { page, limit, skip: (page - 1) * limit };
}
