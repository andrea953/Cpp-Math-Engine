import { relations, sql } from "drizzle-orm";
import {
  jsonb,
  pgPolicy,
  pgTable,
  serial,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  uid: text("uid").notNull().unique(),
  email: text("email").notNull(),
  role: text("role").notNull().default("planner"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
});

export const scenariosTable = pgTable(
  "scenarios",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id").notNull(),
    title: text("title").notNull(),
    clientName: text("client_name"),
    notes: text("notes"),
    inputs: jsonb("inputs").notNull(),
    shareToken: text("share_token").unique(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  () => [
    pgPolicy("scenarios_owner_all", {
      as: "permissive",
      for: "all",
      to: "public",
      using: sql`user_id = NULLIF(current_setting('app.current_user_id', true), '')`,
      withCheck: sql`user_id = NULLIF(current_setting('app.current_user_id', true), '')`,
    }),
    pgPolicy("scenarios_practice_owner_all", {
      as: "permissive",
      for: "all",
      to: "public",
      using: sql`EXISTS (SELECT 1 FROM public.users u WHERE u.uid = NULLIF(current_setting('app.current_user_id', true), '') AND u.role = 'practice_owner')`,
      withCheck: sql`EXISTS (SELECT 1 FROM public.users u WHERE u.uid = NULLIF(current_setting('app.current_user_id', true), '') AND u.role = 'practice_owner')`,
    }),
    pgPolicy("scenarios_advisor_claim_select", {
      as: "permissive",
      for: "select",
      to: "public",
      using: sql`EXISTS (SELECT 1 FROM public.advisor_mappings am WHERE am.replit_user_id = scenarios.user_id AND am.claimed_by_uid IS NULL AND lower(trim(am.advisor_email)) = lower(trim(NULLIF(current_setting('app.current_user_email', true), ''))))`,
    }),
    pgPolicy("scenarios_advisor_claim_update", {
      as: "permissive",
      for: "update",
      to: "public",
      using: sql`EXISTS (SELECT 1 FROM public.advisor_mappings am WHERE am.replit_user_id = scenarios.user_id AND am.claimed_by_uid IS NULL AND lower(trim(am.advisor_email)) = lower(trim(NULLIF(current_setting('app.current_user_email', true), ''))))`,
      withCheck: sql`user_id = NULLIF(current_setting('app.current_user_id', true), '')`,
    }),
    pgPolicy("scenarios_shared_token_select", {
      as: "permissive",
      for: "select",
      to: "public",
      using: sql`share_token IS NOT NULL AND share_token = NULLIF(current_setting('app.share_token', true), '')`,
    }),
  ],
);

export const advisorMappings = pgTable("advisor_mappings", {
  id: serial("id").primaryKey(),
  replitUserId: text("replit_user_id").notNull().unique(),
  advisorEmail: text("advisor_email").notNull(),
  claimedByUid: text("claimed_by_uid"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
});

export const usersRelations = relations(users, ({ many }) => ({
  scenarios: many(scenariosTable),
}));

export const scenariosRelations = relations(scenariosTable, ({ one }) => ({
  owner: one(users, {
    fields: [scenariosTable.userId],
    references: [users.uid],
  }),
}));

export type UserRow = typeof users.$inferSelect;
export type ScenarioRow = typeof scenariosTable.$inferSelect;
export type InsertScenarioRow = typeof scenariosTable.$inferInsert;
export type AdvisorMappingRow = typeof advisorMappings.$inferSelect;
