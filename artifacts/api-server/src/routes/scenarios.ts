import { Router, type IRouter } from "express";
import { and, eq, desc, inArray, sql } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import {
  advisorMappings,
  db,
  isDbConnected,
  scenariosTable,
  users,
  withRlsContext,
  type ScenarioRow,
} from "@workspace/db";
import {
  CreateScenarioBody,
  UpdateScenarioBody,
  GetScenarioParams,
  UpdateScenarioParams,
  DeleteScenarioParams,
  DuplicateScenarioParams,
  TransferScenariosBody,
} from "@workspace/api-zod";
import {
  isPracticeOwner,
  PRACTICE_OWNER_EMAIL,
  requireAuth,
  type AuthedRequest,
} from "../middlewares/requireAuth";
import {
  claimMappedScenariosForUser,
  ensureDbSeeded,
  seedMemoryStore,
} from "../lib/seedScenarios";

const router: IRouter = Router();

// In-memory store used only if Cloud SQL env vars are not configured
const memoryStore = new Map<string, ScenarioRow>();
if (!isDbConnected) {
  seedMemoryStore(memoryStore);
}

function toScenarioResponse(row: ScenarioRow, advisorEmail?: string) {
  return {
    id: row.id,
    title: row.title,
    clientName: row.clientName ?? undefined,
    notes: row.notes ?? undefined,
    inputs: row.inputs as Record<string, unknown>,
    shareToken: row.shareToken ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(advisorEmail ? { advisorEmail } : {}),
  };
}

function generateShareToken(): string {
  return randomBytes(24).toString("base64url");
}

function wantsAllPracticeClients(req: AuthedRequest): boolean {
  return (
    isPracticeOwner(req) &&
    (req.headers["x-practice-scope"] === "all" || req.query.scope === "all")
  );
}

async function buildOwnerEmailMap(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const [userRows, mappingRows] = await Promise.all([
    db.select({ uid: users.uid, email: users.email }).from(users),
    db
      .select({
        replitUserId: advisorMappings.replitUserId,
        advisorEmail: advisorMappings.advisorEmail,
      })
      .from(advisorMappings),
  ]);
  for (const m of mappingRows) {
    map.set(m.replitUserId, m.advisorEmail);
  }
  for (const u of userRows) {
    if (u.email) {
      map.set(u.uid, u.email);
    }
  }
  return map;
}

router.get("/me", requireAuth, (req, res): void => {
  const authedReq = req as AuthedRequest;
  res.json({
    uid: authedReq.userId,
    email: authedReq.userEmail ?? "",
    role: authedReq.userRole,
  });
});

router.get("/advisors", requireAuth, async (req, res): Promise<void> => {
  const authedReq = req as AuthedRequest;
  if (!isPracticeOwner(authedReq)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  if (!isDbConnected) {
    res.json([
      { email: PRACTICE_OWNER_EMAIL, hasSignedIn: true },
      { email: "jennifer@moderncents.ca", hasSignedIn: false },
      { email: "shay@moderncents.ca", hasSignedIn: false },
      { email: "vikki@moderncents.ca", hasSignedIn: false },
    ]);
    return;
  }

  try {
    await ensureDbSeeded();
    const [userRows, mappingRows] = await Promise.all([
      db.select({ email: users.email }).from(users),
      db.select({ advisorEmail: advisorMappings.advisorEmail }).from(advisorMappings),
    ]);

    const advisorMap = new Map<string, { email: string; hasSignedIn: boolean }>();
    for (const m of mappingRows) {
      const normalized = m.advisorEmail.trim().toLowerCase();
      if (normalized) {
        advisorMap.set(normalized, { email: normalized, hasSignedIn: false });
      }
    }
    for (const u of userRows) {
      const normalized = u.email?.trim().toLowerCase();
      if (normalized) {
        advisorMap.set(normalized, { email: normalized, hasSignedIn: true });
      }
    }

    const advisors = Array.from(advisorMap.values()).sort((a, b) =>
      a.email.localeCompare(b.email),
    );
    res.json(advisors);
  } catch (error) {
    req.log.error({ err: error }, "Failed to list advisors");
    res.status(500).json({ error: "Failed to load advisors. Please try again later." });
  }
});

router.post("/scenarios/transfer", requireAuth, async (req, res): Promise<void> => {
  const authedReq = req as AuthedRequest;
  if (!isPracticeOwner(authedReq)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  const parsed = TransferScenariosBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const targetEmail = parsed.data.targetAdvisorEmail.trim().toLowerCase();
  const { scenarioIds } = parsed.data;

  if (!isDbConnected) {
    let transferredCount = 0;
    const now = new Date();
    for (const id of scenarioIds) {
      const existing = memoryStore.get(id);
      if (existing) {
        memoryStore.set(id, { ...existing, userId: targetEmail, updatedAt: now });
        transferredCount++;
      }
    }
    res.json({ transferredCount, targetAdvisorEmail: targetEmail });
    return;
  }

  try {
    await ensureDbSeeded();

    const updatedRows = await withRlsContext(
      { userId: authedReq.userId, userEmail: authedReq.userEmail },
      async (tx) => {
        // Resolve target userId: prefer signed-in Firebase UID, else existing advisor_mappings key, else create pending mapping
        const [signedInUser] = await tx
          .select({ uid: users.uid })
          .from(users)
          .where(sql`lower(trim(${users.email})) = ${targetEmail}`)
          .limit(1);

        let targetUserId = signedInUser?.uid;
        if (!targetUserId) {
          const [existingMapping] = await tx
            .select()
            .from(advisorMappings)
            .where(sql`lower(trim(${advisorMappings.advisorEmail})) = ${targetEmail}`)
            .limit(1);

          if (existingMapping) {
            targetUserId = existingMapping.claimedByUid ?? existingMapping.replitUserId;
          } else {
            const pendingKey = `pending:${targetEmail}`;
            await tx
              .insert(advisorMappings)
              .values({
                replitUserId: pendingKey,
                advisorEmail: targetEmail,
              })
              .onConflictDoNothing();
            targetUserId = pendingKey;
          }
        }

        return tx
          .update(scenariosTable)
          .set({ userId: targetUserId, updatedAt: new Date() })
          .where(inArray(scenariosTable.id, scenarioIds))
          .returning({ id: scenariosTable.id });
      },
    );

    res.json({
      transferredCount: updatedRows.length,
      targetAdvisorEmail: targetEmail,
    });
  } catch (error) {
    req.log.error({ err: error, targetEmail }, "Failed to transfer scenarios");
    res.status(500).json({ error: "Failed to transfer scenarios. Please try again later." });
  }
});

router.get("/scenarios", requireAuth, async (req, res): Promise<void> => {
  const authedReq = req as AuthedRequest;
  const { userId, userEmail } = authedReq;
  const includeAll = wantsAllPracticeClients(authedReq);

  if (!isDbConnected) {
    const rows = Array.from(memoryStore.values())
      .filter((r) => includeAll || r.userId === userId)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    res.json(rows.map((r) => toScenarioResponse(r)));
    return;
  }

  try {
    await claimMappedScenariosForUser(userId, userEmail);
    if (includeAll) {
      const [rows, emailByOwner] = await Promise.all([
        withRlsContext({ userId, userEmail }, (tx) =>
          tx.select().from(scenariosTable).orderBy(desc(scenariosTable.updatedAt)),
        ),
        buildOwnerEmailMap(),
      ]);
      res.json(rows.map((r) => toScenarioResponse(r, emailByOwner.get(r.userId))));
      return;
    }

    const rows = await withRlsContext({ userId, userEmail }, (tx) =>
      tx
        .select()
        .from(scenariosTable)
        .where(eq(scenariosTable.userId, userId))
        .orderBy(desc(scenariosTable.updatedAt)),
    );
    res.json(rows.map((r) => toScenarioResponse(r)));
  } catch (error) {
    req.log.error({ err: error }, "Failed to list scenarios");
    res.status(500).json({ error: "Failed to load scenarios. Please try again later." });
  }
});

router.post("/scenarios", requireAuth, async (req, res): Promise<void> => {
  const userId = (req as AuthedRequest).userId;
  const parsed = CreateScenarioBody.safeParse(req.body);
  if (!parsed.success) {
    req.log.warn({ errors: parsed.error.message }, "Invalid create body");
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  if (!isDbConnected) {
    const now = new Date();
    const row: ScenarioRow = {
      id: randomUUID(),
      userId,
      title: parsed.data.title,
      clientName: parsed.data.clientName?.trim() || null,
      notes: parsed.data.notes ?? null,
      inputs: parsed.data.inputs,
      shareToken: null,
      createdAt: now,
      updatedAt: now,
    };
    memoryStore.set(row.id, row);
    res.status(201).json(toScenarioResponse(row));
    return;
  }

  try {
    const [row] = await withRlsContext(
      { userId, userEmail: (req as AuthedRequest).userEmail },
      (tx) =>
        tx
          .insert(scenariosTable)
          .values({
            userId,
            title: parsed.data.title,
            clientName: parsed.data.clientName?.trim() || null,
            notes: parsed.data.notes ?? null,
            inputs: parsed.data.inputs,
          })
          .returning(),
    );

    res.status(201).json(toScenarioResponse(row));
  } catch (error) {
    req.log.error({ err: error }, "Failed to create scenario");
    res.status(500).json({ error: "Failed to create scenario. Please try again later." });
  }
});

router.get("/scenarios/:id", requireAuth, async (req, res): Promise<void> => {
  const authedReq = req as AuthedRequest;
  const { userId, userEmail } = authedReq;
  const ownerOverride = isPracticeOwner(authedReq);
  const params = GetScenarioParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  if (!isDbConnected) {
    const row = memoryStore.get(params.data.id);
    if (!row || (!ownerOverride && row.userId !== userId)) {
      res.status(404).json({ error: "Scenario not found" });
      return;
    }
    res.json(toScenarioResponse(row));
    return;
  }

  try {
    await claimMappedScenariosForUser(userId, userEmail);
    const whereClause = ownerOverride
      ? eq(scenariosTable.id, params.data.id)
      : and(eq(scenariosTable.id, params.data.id), eq(scenariosTable.userId, userId));
    const [row] = await withRlsContext({ userId, userEmail }, (tx) =>
      tx.select().from(scenariosTable).where(whereClause),
    );
    if (!row) {
      res.status(404).json({ error: "Scenario not found" });
      return;
    }
    res.json(toScenarioResponse(row));
  } catch (error) {
    req.log.error({ err: error, scenarioId: params.data.id }, "Failed to get scenario");
    res.status(500).json({ error: "Failed to load scenario. Please try again later." });
  }
});

router.put("/scenarios/:id", requireAuth, async (req, res): Promise<void> => {
  const authedReq = req as AuthedRequest;
  const { userId } = authedReq;
  const ownerOverride = isPracticeOwner(authedReq);
  const params = UpdateScenarioParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }
  const body = UpdateScenarioBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: body.error.message });
    return;
  }

  if (!isDbConnected) {
    const existing = memoryStore.get(params.data.id);
    if (!existing || (!ownerOverride && existing.userId !== userId)) {
      res.status(404).json({ error: "Scenario not found" });
      return;
    }
    const updated: ScenarioRow = {
      ...existing,
      title: body.data.title,
      clientName: body.data.clientName?.trim() || null,
      notes: body.data.notes ?? null,
      inputs: body.data.inputs,
      updatedAt: new Date(),
    };
    memoryStore.set(updated.id, updated);
    res.json(toScenarioResponse(updated));
    return;
  }

  try {
    const whereClause = ownerOverride
      ? eq(scenariosTable.id, params.data.id)
      : and(eq(scenariosTable.id, params.data.id), eq(scenariosTable.userId, userId));
    const [row] = await withRlsContext(
      { userId, userEmail: authedReq.userEmail },
      (tx) =>
        tx
          .update(scenariosTable)
          .set({
            title: body.data.title,
            clientName: body.data.clientName?.trim() || null,
            notes: body.data.notes ?? null,
            inputs: body.data.inputs,
            updatedAt: new Date(),
          })
          .where(whereClause)
          .returning(),
    );

    if (!row) {
      res.status(404).json({ error: "Scenario not found" });
      return;
    }
    res.json(toScenarioResponse(row));
  } catch (error) {
    req.log.error({ err: error, scenarioId: params.data.id }, "Failed to update scenario");
    res.status(500).json({ error: "Failed to save scenario. Please try again later." });
  }
});

router.delete("/scenarios/:id", requireAuth, async (req, res): Promise<void> => {
  const authedReq = req as AuthedRequest;
  const { userId } = authedReq;
  const ownerOverride = isPracticeOwner(authedReq);
  const params = DeleteScenarioParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  if (!isDbConnected) {
    const existing = memoryStore.get(params.data.id);
    if (!existing || (!ownerOverride && existing.userId !== userId)) {
      res.status(404).json({ error: "Scenario not found" });
      return;
    }
    memoryStore.delete(params.data.id);
    res.sendStatus(204);
    return;
  }

  try {
    const whereClause = ownerOverride
      ? eq(scenariosTable.id, params.data.id)
      : and(eq(scenariosTable.id, params.data.id), eq(scenariosTable.userId, userId));
    const [row] = await withRlsContext(
      { userId, userEmail: authedReq.userEmail },
      (tx) => tx.delete(scenariosTable).where(whereClause).returning(),
    );

    if (!row) {
      res.status(404).json({ error: "Scenario not found" });
      return;
    }
    res.sendStatus(204);
  } catch (error) {
    req.log.error({ err: error, scenarioId: params.data.id }, "Failed to delete scenario");
    res.status(500).json({ error: "Failed to delete scenario. Please try again later." });
  }
});

router.post("/scenarios/:id/duplicate", requireAuth, async (req, res): Promise<void> => {
  const authedReq = req as AuthedRequest;
  const { userId } = authedReq;
  const ownerOverride = isPracticeOwner(authedReq);
  const params = DuplicateScenarioParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  if (!isDbConnected) {
    const src = memoryStore.get(params.data.id);
    if (!src || (!ownerOverride && src.userId !== userId)) {
      res.status(404).json({ error: "Scenario not found" });
      return;
    }
    const now = new Date();
    const copy: ScenarioRow = {
      id: randomUUID(),
      userId: src.userId,
      title: `${src.title} (Copy)`,
      clientName: src.clientName,
      notes: src.notes,
      inputs: structuredClone(src.inputs),
      shareToken: null,
      createdAt: now,
      updatedAt: now,
    };
    memoryStore.set(copy.id, copy);
    res.status(201).json(toScenarioResponse(copy));
    return;
  }

  try {
    const whereClause = ownerOverride
      ? eq(scenariosTable.id, params.data.id)
      : and(eq(scenariosTable.id, params.data.id), eq(scenariosTable.userId, userId));
    const row = await withRlsContext(
      { userId, userEmail: authedReq.userEmail },
      async (tx) => {
        const [src] = await tx.select().from(scenariosTable).where(whereClause);
        if (!src) return null;
        const [inserted] = await tx
          .insert(scenariosTable)
          .values({
            userId: src.userId,
            title: `${src.title} (Copy)`,
            clientName: src.clientName,
            notes: src.notes,
            inputs: src.inputs,
          })
          .returning();
        return inserted;
      },
    );
    if (!row) {
      res.status(404).json({ error: "Scenario not found" });
      return;
    }

    res.status(201).json(toScenarioResponse(row));
  } catch (error) {
    req.log.error({ err: error, scenarioId: params.data.id }, "Failed to duplicate scenario");
    res.status(500).json({ error: "Failed to duplicate scenario. Please try again later." });
  }
});

router.post("/scenarios/:id/share", requireAuth, async (req, res): Promise<void> => {
  const authedReq = req as AuthedRequest;
  const { userId } = authedReq;
  const ownerOverride = isPracticeOwner(authedReq);
  const params = GetScenarioParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  if (!isDbConnected) {
    const existing = memoryStore.get(params.data.id);
    if (!existing || (!ownerOverride && existing.userId !== userId)) {
      res.status(404).json({ error: "Scenario not found" });
      return;
    }
    const shareToken = existing.shareToken ?? generateShareToken();
    memoryStore.set(existing.id, { ...existing, shareToken });
    res.json({
      shareToken,
      sharePath: `/shared/${shareToken}`,
    });
    return;
  }

  try {
    // Atomic + idempotent: only sets share_token if currently NULL
    const candidate = generateShareToken();
    const whereClause = ownerOverride
      ? eq(scenariosTable.id, params.data.id)
      : and(eq(scenariosTable.id, params.data.id), eq(scenariosTable.userId, userId));
    const [row] = await withRlsContext(
      { userId, userEmail: authedReq.userEmail },
      (tx) =>
        tx
          .update(scenariosTable)
          .set({ shareToken: sql`COALESCE(${scenariosTable.shareToken}, ${candidate})` })
          .where(whereClause)
          .returning({ shareToken: scenariosTable.shareToken }),
    );

    if (!row || !row.shareToken) {
      res.status(404).json({ error: "Scenario not found" });
      return;
    }

    res.json({
      shareToken: row.shareToken,
      sharePath: `/shared/${row.shareToken}`,
    });
  } catch (error) {
    req.log.error({ err: error, scenarioId: params.data.id }, "Failed to share scenario");
    res.status(500).json({ error: "Failed to create share link. Please try again later." });
  }
});

router.delete("/scenarios/:id/share", requireAuth, async (req, res): Promise<void> => {
  const authedReq = req as AuthedRequest;
  const { userId } = authedReq;
  const ownerOverride = isPracticeOwner(authedReq);
  const params = GetScenarioParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  if (!isDbConnected) {
    const existing = memoryStore.get(params.data.id);
    if (!existing || (!ownerOverride && existing.userId !== userId)) {
      res.status(404).json({ error: "Scenario not found" });
      return;
    }
    memoryStore.set(existing.id, { ...existing, shareToken: null });
    res.sendStatus(204);
    return;
  }

  try {
    const whereClause = ownerOverride
      ? eq(scenariosTable.id, params.data.id)
      : and(eq(scenariosTable.id, params.data.id), eq(scenariosTable.userId, userId));
    const [row] = await withRlsContext(
      { userId, userEmail: authedReq.userEmail },
      (tx) =>
        tx
          .update(scenariosTable)
          .set({ shareToken: null })
          .where(whereClause)
          .returning(),
    );

    if (!row) {
      res.status(404).json({ error: "Scenario not found" });
      return;
    }
    res.sendStatus(204);
  } catch (error) {
    req.log.error({ err: error, scenarioId: params.data.id }, "Failed to revoke share link");
    res.status(500).json({ error: "Failed to revoke share link. Please try again later." });
  }
});

router.get("/shared/:token", async (req, res): Promise<void> => {
  const token = req.params.token;
  if (!token || typeof token !== "string" || token.length < 8 || token.length > 128) {
    res.status(404).json({ error: "Shared scenario not found" });
    return;
  }

  if (!isDbConnected) {
    const row = Array.from(memoryStore.values()).find((r) => r.shareToken === token);
    if (!row) {
      res.status(404).json({ error: "Shared scenario not found" });
      return;
    }
    res.json({
      title: row.title,
      notes: row.notes ?? undefined,
      inputs: row.inputs as Record<string, unknown>,
      sharedAt: row.updatedAt.toISOString(),
    });
    return;
  }

  try {
    await ensureDbSeeded();
    const [row] = await withRlsContext({ shareToken: token }, (tx) =>
      tx.select().from(scenariosTable).where(eq(scenariosTable.shareToken, token)),
    );
    if (!row) {
      res.status(404).json({ error: "Shared scenario not found" });
      return;
    }

    res.json({
      title: row.title,
      notes: row.notes ?? undefined,
      inputs: row.inputs as Record<string, unknown>,
      sharedAt: row.updatedAt.toISOString(),
    });
  } catch (error) {
    req.log.error({ err: error }, "Failed to load shared scenario");
    res.status(500).json({ error: "Failed to load shared scenario. Please try again later." });
  }
});

export default router;
