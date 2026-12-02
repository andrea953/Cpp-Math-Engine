import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

export type UserRole = "planner" | "practice_owner";

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  uid: text("uid").notNull().unique(),
  email: text("email").notNull(),
  role: text("role").notNull().default("planner"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
});

export type UserRow = typeof users.$inferSelect;
export type InsertUserRow = typeof users.$inferInsert;
