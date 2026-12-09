import { untrack } from 'svelte';
import { navigating } from '$app/state';

/**
 * Tracks in-flight, not-yet-committed user input (typing, filter changes whose
 * navigation has not settled). Background refreshers consult this so they never
 * run `invalidateAll()` while a `goto()` for the same page is pending: SvelteKit
 * aborts the in-flight navigation when an invalidation starts, which silently
 * drops the user's search term or filter change.
 */
class InputActivity {
  #holds = $state(0);

  get active(): boolean {
    return this.#holds > 0;
  }

  /** Mark input as pending. Returns an idempotent release function. */
  hold(): () => void {
    // untrack: this is called from inside effects; reading `#holds` there would
    // make the effect depend on the state it writes and re-run it endlessly.
    untrack(() => this.#holds++);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      untrack(() => this.#holds--);
    };
  }
}

export const inputActivity = new InputActivity();

interface AutoRefreshOptions {
  /** Refresh function, typically `() => invalidateAll()`. */
  refresh: () => unknown | Promise<unknown>;
  /** Poll interval in ms. */
  intervalMs: number;
  /** Extra pause condition, e.g. a batch action is running. */
  paused?: () => boolean;
}

/**
 * Poll `refresh` on an interval. Ticks are skipped while the tab is hidden, a
 * navigation is in progress, the user has uncommitted input, the page asks to
 * pause, or the previous refresh has not finished. Call during component init.
 */
export const createAutoRefresh = ({ refresh, intervalMs, paused }: AutoRefreshOptions) => {
  let visible = $state(true);
  let running = false;

  $effect(() => {
    visible = !document.hidden;
    const onVisibility = () => (visible = !document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  });

  $effect(() => {
    if (!visible) return;
    const interval = setInterval(async () => {
      if (running || navigating.to || inputActivity.active || paused?.()) return;
      running = true;
      try {
        await refresh();
      } finally {
        running = false;
      }
    }, intervalMs);
    return () => clearInterval(interval);
  });
};
