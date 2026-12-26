import { EventEmitter } from 'node:events';
import type { Config } from './config.js';
import type { Catalog } from './catalog/store.js';
import type { Db } from './db/index.js';
import type { WeatherService } from './weather.js';

export type UserEvent =
  | { type: 'order.updated'; order: unknown }
  | { type: 'cart.updated'; cart: unknown }
  | { type: 'group.updated'; added: { guest: string; dish_id: string; dish: string; quantity: number; at: string }; cart_total: number };

/** In-process pub/sub keyed by user id. Feeds the SSE stream that pushes cart and order updates to the web app. */
export class EventBus {
  private emitter = new EventEmitter().setMaxListeners(0);

  publish(userId: string, event: UserEvent): void {
    this.emitter.emit(userId, event);
  }

  subscribe(userId: string, listener: (event: UserEvent) => void): () => void {
    this.emitter.on(userId, listener);
    return () => this.emitter.off(userId, listener);
  }
}

/** Everything a request handler needs. Passed explicitly: no module-level singletons, so tests can build isolated instances. */
export interface AppContext {
  config: Config;
  db: Db;
  catalog: Catalog;
  events: EventBus;
  /** Current weather per city, for suggestions only. Disabled in tests and evals. */
  weather: WeatherService;
  /** Injectable clock: tests move time forward to exercise expiry and the order simulator. */
  now: () => Date;
}
