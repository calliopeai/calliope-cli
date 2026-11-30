import { isCancellation, throwIfCancelled } from './cancellation.js';

interface ActiveTurn {
  controller: AbortController;
  done: Promise<void>;
  companion?: Promise<void>;
  closing?: boolean;
}

type ControllerState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running'; readonly active: ActiveTurn }
  | { readonly kind: 'replacing'; readonly token: number; readonly active?: ActiveTurn };

/** Owns one active turn; replacement transitions directly without an idle TOCTOU gap. */
export class TurnController {
  private state: ControllerState = { kind: 'idle' };
  private replacement = 0;

  get busy(): boolean { return this.state.kind !== 'idle'; }

  cancel(): void {
    this.replacement++;
    if (this.state.kind === 'running') {
      this.state.active.controller.abort();
    } else if (this.state.kind === 'replacing') {
      this.state.active?.controller.abort();
    }
  }

  /** One control operation may join the active turn and shares its cancellation. */
  join(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.state.kind === 'idle') return this.run(work);
    if (this.state.kind === 'replacing') {
      return Promise.reject(new Error('A child admission is already running or the active turn is finishing'));
    }
    const active = this.state.active;
    if (active.companion || active.closing) {
      return Promise.reject(new Error('A child admission is already running or the active turn is finishing'));
    }
    const done = Promise.resolve()
      .then(() => { throwIfCancelled(active.controller.signal); return work(active.controller.signal); })
      .catch(error => { if (!isCancellation(error)) throw error; })
      .finally(() => { if (active.companion === done) active.companion = undefined; });
    active.companion = done;
    return done;
  }

  private start(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const controller = new AbortController();
    const active: ActiveTurn = { controller, done: Promise.resolve() };
    this.state = { kind: 'running', active };
    active.done = Promise.resolve()
      .then(() => { throwIfCancelled(controller.signal); return work(controller.signal); })
      .catch(error => {
        controller.abort();
        if (!isCancellation(error)) throw error;
      })
      .finally(async () => {
        active.closing = true;
        if (active.companion) await active.companion.catch(() => {});
        if (this.state.kind === 'running' && this.state.active === active) {
          this.state = { kind: 'idle' };
        } else if (this.state.kind === 'replacing' && this.state.active === active) {
          // Hold the replacing reservation until replace() hands off or cancels.
          this.state = { kind: 'replacing', token: this.state.token };
        }
      });
    return active.done;
  }

  run(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.state.kind !== 'idle') return Promise.reject(new Error('A turn is already running'));
    return this.start(work);
  }

  async replace(work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const token = ++this.replacement;
    const previous = this.state.kind === 'running'
      ? this.state.active
      : this.state.kind === 'replacing'
        ? this.state.active
        : undefined;
    if (!previous) {
      await this.start(work);
      return;
    }
    this.state = { kind: 'replacing', token, active: previous };
    previous.controller.abort();
    await previous.done.catch(() => {});
    if (token !== this.replacement) {
      if (this.state.kind === 'replacing' && this.state.token === token) {
        this.state = { kind: 'idle' };
      }
      return;
    }
    await this.start(work);
  }
}
