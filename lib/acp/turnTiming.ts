import type { TurnState } from './types';

/**
 * When a finished turn ended and how long it ran, both from the server's clock: the reply's `ts`
 * comes from the browser's clock, so subtracting it from the finish time would add the clock skew.
 */
export function finishedTurnTiming(turn: Pick<TurnState, 'startedAt' | 'completedAt'>): { completedAt: number; durationMs: number } {
  turn.completedAt ??= Date.now();
  return { completedAt: turn.completedAt, durationMs: Math.max(0, turn.completedAt - turn.startedAt) };
}
