/**
 * Whether the provider said how many tokens an answer took. `counts` are the input and output counts as they came.
 * One of them is enough: an API may leave out a count that is zero. With neither, the answer's `usage` is left out of
 * the InvokeResult: unknown, which is not the same as zero.
 */
export const usageReported = (...counts: unknown[]): boolean => counts.some((count) => typeof count === 'number' && Number.isFinite(count));
