import type { Request, Response, NextFunction } from "express";
import type { DecodedIdToken } from "firebase-admin/auth";
import { getOrCreateUser, type UserRole } from "@workspace/db";
import { adminAuth } from "../lib/firebase-admin";
import { logger } from "../lib/logger";

export interface AuthedRequest extends Request {
  userId: string;
  userEmail?: string;
  userRole: UserRole;
  emailVerified?: boolean;
}

export const LOCAL_ADVISOR_USER_ID = "local-advisor";
export const PRACTICE_OWNER_EMAIL = "andrea@moderncents.ca";

export function isPracticeOwner(req: AuthedRequest): boolean {
  return req.emailVerified === true && req.userRole === "practice_owner";
}

const syncedUsers = new Map<string, { email: string; role: UserRole }>();

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).json({ error: "Unauthorized: Missing token" });
    return;
  }

  const token = authHeader.slice("Bearer ".length).trim();
  if (!token) {
    res.status(401).json({ error: "Unauthorized: Missing token" });
    return;
  }

  let decodedToken: DecodedIdToken;
  try {
    decodedToken = await adminAuth.verifyIdToken(token);
  } catch (error) {
    logger.warn({ err: error }, "Error verifying Firebase ID token");
    res.status(401).json({ error: "Unauthorized: Invalid token" });
    return;
  }

  const uid = decodedToken.uid;
  const email = decodedToken.email ?? "";

  let cached = syncedUsers.get(uid);
  if (!cached || cached.email !== email) {
    try {
      const userRow = await getOrCreateUser(uid, email);
      const role: UserRole =
        userRow?.role === "practice_owner" ? "practice_owner" : "planner";
      cached = { email, role };
      syncedUsers.set(uid, cached);
    } catch (error) {
      logger.error({ err: error, uid }, "Failed to sync authenticated user");
      res.status(500).json({ error: "Failed to initialize user account" });
      return;
    }
  }

  (req as AuthedRequest).userId = uid;
  (req as AuthedRequest).userEmail = email;
  (req as AuthedRequest).userRole = cached.role;
  (req as AuthedRequest).emailVerified = decodedToken.email_verified;
  next();
}
