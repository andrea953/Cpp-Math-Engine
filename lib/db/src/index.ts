import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema/index.ts";

const { Pool } = pg;

declare global {
  var _postgresPool: pg.Pool | undefined;
}

export const isDbConnected = Boolean(
  process.env.SQL_HOST && process.env.SQL_USER && process.env.SQL_DB_NAME,
);

export const createPool = (): pg.Pool | null => {
  if (!isDbConnected) {
    return null;
  }

  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
      max: 10,
      connectionTimeoutMillis: 15000,
    });

    global._postgresPool.on("error", (err) => {
      console.error("Unexpected error on idle SQL pool client:", err);
    });
  }

  return global._postgresPool;
};

const pool: pg.Pool | null = createPool();
let db: NodePgDatabase<typeof schema>;

if (pool) {
  db = drizzle(pool, { schema });
} else {
  const noOp = {
    findMany: async () => [],
    findFirst: async () => null,
    findUnique: async () => null,
    create: async (d: { data?: Record<string, unknown> }) => d?.data ?? {},
    update: async (d: { data?: Record<string, unknown> }) => d?.data ?? {},
    delete: async () => ({}),
  };
  db = new Proxy({} as NodePgDatabase<typeof schema>, {
    get: (_, prop) =>
      prop === "query" ? new Proxy({}, { get: () => noOp }) : async () => [],
  });
}

const DEFAULT_PRACTICE_OWNER_EMAIL = "andrea@moderncents.ca";

export async function getOrCreateUser(uid: string, email: string) {
  if (!isDbConnected) {
    return null;
  }
  const isDefaultOwner =
    email.trim().toLowerCase() === DEFAULT_PRACTICE_OWNER_EMAIL;
  try {
    const result = await db
      .insert(schema.users)
      .values({
        uid,
        email,
        role: isDefaultOwner ? "practice_owner" : "planner",
      })
      .onConflictDoUpdate({
        target: schema.users.uid,
        set: isDefaultOwner
          ? { email, role: "practice_owner" }
          : { email },
      })
      .returning();

    return result[0];
  } catch (error) {
    console.error("Database user upsert failed:", error);
    throw new Error("Database query failed. Please try again later.", {
      cause: error,
    });
  }
}

export interface RlsContext {
  userId?: string | null;
  userEmail?: string | null;
  shareToken?: string | null;
}

export type DbExecutor = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function withRlsContext<T>(
  ctx: RlsContext,
  fn: (tx: DbExecutor) => Promise<T>,
): Promise<T> {
  if (!isDbConnected) {
    return fn(db as unknown as DbExecutor);
  }
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT
        set_config('app.current_user_id', ${ctx.userId ?? ""}, true),
        set_config('app.current_user_email', ${(ctx.userEmail ?? "").trim().toLowerCase()}, true),
        set_config('app.share_token', ${ctx.shareToken ?? ""}, true)`,
    );
    return fn(tx);
  });
}

export { pool, db };
export * from "./schema/index.ts";
