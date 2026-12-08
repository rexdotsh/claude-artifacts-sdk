export type PlanCap = "daily_new" | "daily_pushes";

/** Why a call didn't do what was asked. `message` is safe to show: it never holds a token. */
export type Failure =
  | { ok: false; reason: "invalid"; message: string }
  | { ok: false; reason: "not_found"; message: string; neverPublished: boolean }
  | { ok: false; reason: "link_only"; message: string }
  | { ok: false; reason: "refused"; message: string; status: number; code: string | null }
  | { ok: false; reason: "unauthorized"; message: string }
  | {
      ok: false;
      reason: "rate_limited";
      message: string;
      retryAfterSeconds: number | null;
      planCap: PlanCap | null;
    }
  | { ok: false; reason: "conflict"; message: string; liveVersion: string | null }
  | { ok: false; reason: "server"; message: string; status: number }
  | { ok: false; reason: "network"; message: string }
  | { ok: false; reason: "timeout"; message: string }
  | { ok: false; reason: "unexpected"; message: string; status: number };

export type Result<T> = ({ ok: true } & T) | Failure;

export const invalid = (message: string): Failure => ({ ok: false, reason: "invalid", message });

export const unexpected = (message: string, status: number): Failure => ({
  ok: false,
  reason: "unexpected",
  message,
  status,
});
