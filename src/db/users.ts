import { db } from "./index.ts";
import { users } from "./schema.ts";

export async function getOrCreateUser(uid: string, email: string) {
  const isDefaultOwner = email.trim().toLowerCase() === "andrea@moderncents.ca";
  try {
    const result = await db
      .insert(users)
      .values({
        uid,
        email,
        role: isDefaultOwner ? "practice_owner" : "planner",
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: isDefaultOwner ? { email, role: "practice_owner" } : { email },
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
