/**
 * Praise-toggle polling cap: poll every 6s only while the desired
 * op is pending/flushing, for at most 5 minutes per pending
 * cycle. The baseline resets whenever a NEW pending cycle starts
 * — entering pending/flushing from any other status (including
 * a retry click after sitting in failed/enqueue-failed/
 * unconfirmed for longer than the cap, where enabled does not
 * change), an enabled change, or an explicit reset on mutate.
 * Without the entering-pending reset, a retry after >5min idle
 * in failed would land in pending with an already-expired
 * baseline and never poll again.
 */
export interface PraisePollState {
  baseline: number;
  prevStatus: string;
  prevEnabled: boolean | null;
}

export function newPraisePollState(): PraisePollState {
  return { baseline: 0, prevStatus: "", prevEnabled: null };
}

const isLanding = (st: string) => st === "pending" || st === "flushing";

/** Observe the latest status/enabled; resets the cap baseline
 * at the start of each pending cycle. Mutates and returns state. */
export function praisePollObserve(
  state: PraisePollState,
  status: string,
  enabled: boolean,
  now: number,
): PraisePollState {
  if (
    (isLanding(status) && !isLanding(state.prevStatus)) ||
    state.prevEnabled !== enabled
  ) {
    state.baseline = now;
  }
  state.prevStatus = status;
  state.prevEnabled = enabled;
  return state;
}

/** Explicit reset (toggle/retry click): the next pending cycle
 * gets a full 5-minute window even before its first poll. */
export function praisePollReset(
  state: PraisePollState,
  now: number,
): PraisePollState {
  state.baseline = now;
  state.prevStatus = "";
  return state;
}

export function praisePollInterval(
  state: PraisePollState,
  status: string | undefined,
  now: number,
): number | false {
  return isLanding(status ?? "") && now - state.baseline < 5 * 60 * 1000
    ? 6000
    : false;
}
