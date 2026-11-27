/**
 * Backend API (BAPI) sessions client for the Effect code path.
 *
 * Sessions created from an actor token carry the initiating actor in
 * `session.actor` (the CLI stamps `cli:<login-email>`), which is how
 * `clerk impersonate revoke` finds and ends a live impersonation once the
 * actor token itself was accepted and can no longer be revoked.
 */

import { Effect } from "effect";
import { Bapi } from "./bapi.ts";

/** The actor claim stamped onto sessions created from an actor token. */
export type SessionActor = {
  sub?: string;
  iss?: string;
};

/** The subset of BAPI's Session object the CLI consumes. */
export type Session = {
  id: string;
  status?: string;
  actor?: SessionActor | null;
};

/**
 * `query.userId`'s sessions, narrowed to `query.status` when given.
 */
export const listUserSessions = Effect.fn("Sessions.list")(function* (
  secretKey: string,
  query: { userId: string; status?: string },
) {
  const params = new URLSearchParams({ user_id: query.userId });
  if (query.status) {
    params.set("status", query.status);
  }

  const body = yield* (yield* Bapi).get(`/sessions?${params}`, secretKey);
  // Unpaginated BAPI list endpoints (like this one) return a plain array —
  // same convention as `/users` (see pick-user.ts).
  return Array.isArray(body) ? (body as Session[]) : [];
});

/**
 * Revoke the session `sessionId`.
 */
export const revokeSession = Effect.fn("Sessions.revoke")(function* (
  secretKey: string,
  sessionId: string,
) {
  yield* (yield* Bapi).request("POST", `/sessions/${sessionId}/revoke`, secretKey);
});
