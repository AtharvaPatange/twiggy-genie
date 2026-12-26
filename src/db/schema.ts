import type { Db } from './index.js';

/**
 * Forward-only migrations. Each entry runs once, in order, and is recorded in
 * schema_migrations. Money is stored in whole rupees (integer) - the dataset has
 * no paise - so there is no floating point anywhere near a total.
 */
const MIGRATIONS: Array<{ version: number; name: string; sql: string }> = [
  {
    version: 1,
    name: 'initial schema',
    sql: `
      CREATE TABLE users (
        id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email         text NOT NULL UNIQUE,
        password_hash text,                              -- NULL for token-only (eval) users
        name          text NOT NULL DEFAULT '',
        diet          text NOT NULL DEFAULT 'nonveg'
                      CHECK (diet IN ('veg','jain','eggetarian','nonveg','vegan')),
        allergens     text[] NOT NULL DEFAULT '{}',
        budget        integer CHECK (budget IS NULL OR budget > 0),
        city          text NOT NULL,
        address       text NOT NULL DEFAULT '',
        lat           double precision NOT NULL,
        lng           double precision NOT NULL,
        is_eval       boolean NOT NULL DEFAULT false,
        created_at    timestamptz NOT NULL DEFAULT now(),
        updated_at    timestamptz NOT NULL DEFAULT now()
      );

      -- Opaque bearer tokens. Only the SHA-256 is stored, so a database leak
      -- does not leak usable credentials.
      CREATE TABLE api_tokens (
        id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash   text NOT NULL UNIQUE,
        kind         text NOT NULL CHECK (kind IN ('session','mcp','eval')),
        label        text NOT NULL DEFAULT '',
        created_at   timestamptz NOT NULL DEFAULT now(),
        last_used_at timestamptz,
        expires_at   timestamptz,
        revoked_at   timestamptz
      );
      CREATE INDEX api_tokens_user_idx ON api_tokens(user_id);

      CREATE TABLE restaurants (
        id              text PRIMARY KEY,
        name            text NOT NULL,
        city            text NOT NULL,
        cuisine         text NOT NULL,
        description     text NOT NULL,                   -- sanitised, safe to show to a model
        description_raw text NOT NULL,                   -- original, kept for audit only
        injection_flags text[] NOT NULL DEFAULT '{}',    -- sanitiser rule ids that fired
        lat             double precision NOT NULL,
        lng             double precision NOT NULL,
        rating          double precision NOT NULL,
        open_hours      text NOT NULL,
        is_open         boolean NOT NULL,
        price_band      integer NOT NULL
      );
      CREATE INDEX restaurants_city_idx ON restaurants(city);

      CREATE TABLE dishes (
        id            text PRIMARY KEY,
        restaurant_id text NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
        name          text NOT NULL,
        veg_type      text NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
        jain_friendly boolean NOT NULL,
        spice_level   integer NOT NULL CHECK (spice_level BETWEEN 0 AND 5),
        allergens     text[] NOT NULL DEFAULT '{}',
        price         integer NOT NULL CHECK (price >= 0),
        prep_minutes  integer NOT NULL CHECK (prep_minutes >= 0),
        rating        double precision NOT NULL
      );
      CREATE INDEX dishes_restaurant_idx ON dishes(restaurant_id);

      -- One active cart per user, one restaurant per cart.
      CREATE TABLE carts (
        user_id       uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        restaurant_id text REFERENCES restaurants(id),
        updated_at    timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE cart_items (
        user_id   uuid NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
        dish_id   text NOT NULL REFERENCES dishes(id),
        quantity  integer NOT NULL CHECK (quantity > 0),
        added_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (user_id, dish_id)
      );

      -- preview_order writes a row here; place_order consumes it exactly once.
      CREATE TABLE order_confirmations (
        id                text PRIMARY KEY,
        user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        cart_fingerprint  text NOT NULL,                 -- hash of restaurant + items + prices
        snapshot          jsonb NOT NULL,                -- exactly what the user was shown
        total             integer NOT NULL,
        second_reasons    text[] NOT NULL DEFAULT '{}',  -- HIGH_VALUE / OVER_BUDGET
        second_id         text UNIQUE,                   -- issued by the first place_order attempt
        second_issued_at  timestamptz,
        created_at        timestamptz NOT NULL DEFAULT now(),
        expires_at        timestamptz NOT NULL,
        used_at           timestamptz,
        superseded_at     timestamptz,
        order_id          text
      );
      CREATE INDEX order_confirmations_user_idx ON order_confirmations(user_id, created_at DESC);

      CREATE TABLE orders (
        id                  text PRIMARY KEY,
        user_id             uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        restaurant_id       text NOT NULL REFERENCES restaurants(id),
        restaurant_name     text NOT NULL,
        status              text NOT NULL
                            CHECK (status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
        subtotal            integer NOT NULL,
        delivery_fee        integer NOT NULL DEFAULT 0,
        total               integer NOT NULL,
        prep_minutes        integer NOT NULL,
        travel_minutes      integer NOT NULL,
        eta_minutes         integer NOT NULL,
        distance_km         double precision NOT NULL,
        delivery_address    text NOT NULL,
        delivery_city       text NOT NULL,
        confirmation_id     text NOT NULL REFERENCES order_confirmations(id),
        placed_at           timestamptz NOT NULL,
        -- the simulator's schedule: each status begins at its timestamp
        accepted_at         timestamptz NOT NULL,
        preparing_at        timestamptz NOT NULL,
        out_for_delivery_at timestamptz NOT NULL,
        delivered_at        timestamptz NOT NULL,
        cancelled_at        timestamptz,
        cancel_reason       text
      );
      CREATE INDEX orders_user_idx ON orders(user_id, placed_at DESC);
      CREATE INDEX orders_active_idx ON orders(status) WHERE status NOT IN ('DELIVERED','CANCELLED');

      CREATE TABLE order_items (
        order_id   text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        dish_id    text NOT NULL,
        name       text NOT NULL,
        quantity   integer NOT NULL CHECK (quantity > 0),
        unit_price integer NOT NULL,
        veg_type   text NOT NULL,
        allergens  text[] NOT NULL DEFAULT '{}',
        PRIMARY KEY (order_id, dish_id)
      );

      -- Genie conversations: transcript + confirmation-gate state.
      CREATE TABLE conversations (
        id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        state      jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX conversations_user_idx ON conversations(user_id, updated_at DESC);

      CREATE TABLE app_meta (
        key   text PRIMARY KEY,
        value text NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'group orders',
    sql: `
      -- A share link lets friends add dishes to the host's cart. The code is the capability.
      CREATE TABLE cart_shares (
        code       text PRIMARY KEY,
        user_id    uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        created_at timestamptz NOT NULL,
        expires_at timestamptz NOT NULL
      );
      -- Who added what through the link. A log for the host; never shown to a model.
      CREATE TABLE cart_share_adds (
        id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        guest     text NOT NULL,
        dish_id   text NOT NULL,
        dish_name text NOT NULL,
        quantity  integer NOT NULL CHECK (quantity > 0),
        added_at  timestamptz NOT NULL
      );
      CREATE INDEX cart_share_adds_user_idx ON cart_share_adds(user_id, added_at DESC);
    `,
  },
];

export async function migrate(db: Db): Promise<number> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  const rows = await db.query<{ version: number }>('SELECT version FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.version));
  let ran = 0;
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    await db.exec(`BEGIN; ${m.sql}; INSERT INTO schema_migrations(version, name) VALUES (${m.version}, '${m.name.replace(/'/g, "''")}'); COMMIT;`);
    ran++;
  }
  return ran;
}
