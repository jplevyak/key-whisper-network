const INITIAL_RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 60_000;

/** The wait after a failed send: doubles each time, up to a minute. */
export const nextRetryDelay = (previous?: number): number =>
  previous === undefined
    ? INITIAL_RETRY_DELAY_MS
    : Math.min(previous * 2, MAX_RETRY_DELAY_MS);
