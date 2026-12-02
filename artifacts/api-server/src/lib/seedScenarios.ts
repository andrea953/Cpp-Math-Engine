import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, count, eq, isNull, sql } from "drizzle-orm";
import {
  advisorMappings,
  db,
  isDbConnected,
  scenariosTable,
  withRlsContext,
  type ScenarioRow,
} from "@workspace/db";
import { logger } from "./logger";
import { LOCAL_ADVISOR_USER_ID } from "../middlewares/requireAuth";

interface ExportedScenarioRecord {
  id: string;
  user_id: string;
  title?: string | null;
  client_name?: string | null;
  notes?: string | null;
  inputs: Record<string, unknown>;
  share_token?: string | null;
  created_at: string;
  updated_at: string;
}

const SEED_REL_PATH = path.join("public", "assets", "aistudio", "scenarios_beb0b057.json");

function resolveSeedFilePath(): string | null {
  const candidates = [path.resolve(process.cwd(), SEED_REL_PATH)];
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    candidates.push(path.join(dir, SEED_REL_PATH));
    dir = path.dirname(dir);
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function loadImportedScenarios(preserveReplitUserIds = true): ScenarioRow[] {
  const seedPath = resolveSeedFilePath();
  if (!seedPath) {
    logger.warn({ seedRelPath: SEED_REL_PATH }, "Imported scenarios file not found; starting empty");
    return [];
  }

  try {
    const raw = fs.readFileSync(seedPath, "utf8");
    const parsed = JSON.parse(raw) as ExportedScenarioRecord[];
    if (!Array.isArray(parsed)) {
      logger.warn({ seedPath }, "Imported scenarios JSON is not an array");
      return [];
    }

    return parsed
      .filter((row) => row && typeof row.id === "string" && row.inputs && typeof row.inputs === "object")
      .map((row) => ({
        id: row.id,
        userId: preserveReplitUserIds && row.user_id ? row.user_id : LOCAL_ADVISOR_USER_ID,
        title: row.title ?? "",
        clientName: row.client_name?.trim() || null,
        notes: row.notes ?? null,
        inputs: row.inputs,
        shareToken: row.share_token ?? null,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at),
      }));
  } catch (err) {
    logger.error({ err, seedPath }, "Failed to parse imported scenarios JSON");
    return [];
  }
}

export function seedMemoryStore(store: Map<string, ScenarioRow>): number {
  const rows = loadImportedScenarios(false);
  let inserted = 0;
  for (const row of rows) {
    if (!store.has(row.id)) {
      store.set(row.id, row);
      inserted++;
    }
  }
  if (inserted > 0) {
    logger.info({ count: inserted }, "Loaded imported Replit scenarios into memory store");
  }
  return inserted;
}

const DEFAULT_ADVISOR_MAPPINGS: Array<{ replitUserId: string; advisorEmail: string }> = [
  { replitUserId: "user_3D3LgN1ARH5VwzU8X6K1PXItb8H", advisorEmail: "jennifer@moderncents.ca" },
  { replitUserId: "user_3Coic25d5vAH6rpj0ggR7ulbFQe", advisorEmail: "andrea@moderncents.ca" },
  { replitUserId: "user_3CyA5l7OTjNwuUqnco9QjCbELpJ", advisorEmail: "vikki@moderncents.ca" },
  { replitUserId: "user_3MCJrB1JPV88Rz4AYRfkWRVeWup", advisorEmail: "shay@moderncents.ca" },
];

let dbSeedPromise: Promise<void> | null = null;

export function ensureDbSeeded(): Promise<void> {
  if (!isDbConnected) return Promise.resolve();
  if (!dbSeedPromise) {
    dbSeedPromise = (async () => {
      try {
        await db
          .insert(advisorMappings)
          .values(DEFAULT_ADVISOR_MAPPINGS)
          .onConflictDoNothing();

        let hasRows = false;
        try {
          const check = await db.execute<{ has_rows: boolean }>(
            sql`SELECT public.scenarios_table_has_rows() AS has_rows`,
          );
          hasRows = Boolean(check.rows[0]?.has_rows);
        } catch {
          const [existing] = await db.select({ value: count() }).from(scenariosTable);
          hasRows = (existing?.value ?? 0) > 0;
        }
        if (hasRows) {
          return;
        }
        const rows = loadImportedScenarios(true);
        if (rows.length === 0) return;

        await db.insert(scenariosTable).values(rows).onConflictDoNothing();
        logger.info({ count: rows.length }, "Seeded imported Replit scenarios into PostgreSQL");
      } catch (err) {
        dbSeedPromise = null;
        logger.error({ err }, "Failed seeding imported scenarios into PostgreSQL");
      }
    })();
  }
  return dbSeedPromise;
}

export async function claimMappedScenariosForUser(
  uid: string,
  email: string | undefined,
): Promise<void> {
  if (!isDbConnected || !uid) return;
  await ensureDbSeeded();

  const normalizedEmail = email?.trim().toLowerCase();
  if (!normalizedEmail) return;

  try {
    await withRlsContext({ userId: uid, userEmail: normalizedEmail }, async (tx) => {
      const pendingMappings = await tx
        .select()
        .from(advisorMappings)
        .where(
          and(
            sql`lower(trim(${advisorMappings.advisorEmail})) = ${normalizedEmail}`,
            isNull(advisorMappings.claimedByUid),
          ),
        );

      for (const mapping of pendingMappings) {
        await tx
          .update(scenariosTable)
          .set({ userId: uid })
          .where(eq(scenariosTable.userId, mapping.replitUserId));

        await tx
          .update(advisorMappings)
          .set({ claimedByUid: uid })
          .where(eq(advisorMappings.id, mapping.id));
      }
    });
  } catch (err) {
    logger.error({ err, uid }, "Failed claiming mapped scenarios for advisor");
  }
}
