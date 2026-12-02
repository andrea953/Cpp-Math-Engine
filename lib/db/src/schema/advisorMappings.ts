import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

export const advisorMappings = pgTable("advisor_mappings", {
  id: serial("id").primaryKey(),
  replitUserId: text("replit_user_id").notNull().unique(),
  advisorEmail: text("advisor_email").notNull(),
  claimedByUid: text("claimed_by_uid"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
});

export type AdvisorMappingRow = typeof advisorMappings.$inferSelect;
export type InsertAdvisorMappingRow = typeof advisorMappings.$inferInsert;
