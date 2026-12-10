/**
 * Linear's sign-in and GraphQL, as plain functions: no network, no disk, so
 * they're tested alone. `index.ts` does the talking.
 *
 * Sign-in is OAuth with PKCE (linear.app/developers/oauth-2-0-authentication):
 * no client secret ships in the app; the browser comes back to a one-shot
 * server on 127.0.0.1.
 */
import type {
  TrackerIssue,
  TrackerPriority,
  TrackerStatus,
} from "../../../packages/core/src/index.ts";

export const AUTHORIZE_URL = "https://linear.app/oauth/authorize";
export const TOKEN_URL = "https://api.linear.app/oauth/token";
export const REVOKE_URL = "https://api.linear.app/oauth/revoke";
export const GRAPHQL_URL = "https://api.linear.app/graphql";
/** Where Linear sends the browser back; registered on Anur's Linear app as is. */
export const CALLBACK_PORT = 47391;
export const REDIRECT_URI = `http://127.0.0.1:${String(CALLBACK_PORT)}/linear/callback`;
/**
 * Read issues and teams, make issues and change their status: Linear's
 * `issues:create` "allows creating and updating issues", so the wider `write`
 * isn't asked for.
 */
export const SCOPES = "read,issues:create";

const base64url = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** Random bytes as base64url, from the Web Crypto both the Mac and the browser have. */
export const randomToken = (bytes: number) =>
  base64url(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));

/** A PKCE pair: the verifier stays here, the challenge goes in the sign-in address. */
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomToken(32);
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

export function authorizeUrl(
  clientId: string,
  challenge: string,
  state: string,
  redirect = REDIRECT_URI,
): string {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect,
    response_type: "code",
    scope: SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    // Lets a person who has several workspaces pick which one.
    prompt: "consent",
  });
  return `${AUTHORIZE_URL}?${q.toString()}`;
}

/** What Linear's token answer holds, kept on disk encrypted. */
export type Tokens = { access: string; refresh: string | null; expiresAt: number };

export function tokensFrom(body: unknown, now = Date.now()): Tokens | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (typeof b.access_token !== "string") return null;
  const secs = typeof b.expires_in === "number" ? b.expires_in : 86_399;
  return {
    access: b.access_token,
    refresh: typeof b.refresh_token === "string" ? b.refresh_token : null,
    expiresAt: now + secs * 1000,
  };
}

/**
 * A Linear workflow state as one of Anur's five. Linear has no Blocked type, so
 * a state named for it (a team's own "Blocked") reads as Blocked.
 */
export function statusFromState(state: { type: string; name: string }): TrackerStatus {
  if (/block/i.test(state.name)) return "blocked";
  switch (state.type) {
    case "started":
      return "in_progress";
    case "completed":
      return "done";
    case "canceled":
    case "duplicate":
      return "cancelled";
    default:
      // backlog, unstarted, triage
      return "pending";
  }
}

export type TeamState = { id: string; name: string; type: string; position: number };

/** The team's state a status set on the map moves the issue to; null when the team has none. */
export function stateFor(status: TrackerStatus, states: readonly TeamState[]): string | null {
  const byPos = [...states].sort((a, b) => a.position - b.position);
  const ofType = (...types: string[]) =>
    byPos.find((s) => types.includes(s.type) && !/block/i.test(s.name));
  const hit =
    status === "blocked"
      ? byPos.find((s) => /block/i.test(s.name))
      : status === "done"
        ? ofType("completed")
        : status === "cancelled"
          ? ofType("canceled")
          : status === "pending"
            ? ofType("unstarted", "backlog")
            : ofType("started");
  return hit?.id ?? null;
}

export const ISSUE_FIELDS =
  "identifier url title updatedAt priority dueDate state { name type } assignee { name displayName email } parent { identifier }";

/** An issue as Linear answers it, for `ISSUE_FIELDS`. */
export type RawIssue = {
  identifier: string;
  url: string;
  title: string;
  updatedAt: string;
  state: { name: string; type: string };
  assignee: { name: string; displayName?: string; email?: string | null } | null;
  /** 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
  priority?: number;
  dueDate?: string | null;
  parent?: { identifier: string } | null;
};

const PRIORITY_OF: Record<number, TrackerPriority | null> = {
  0: null,
  1: "urgent",
  2: "high",
  3: "medium",
  4: "low",
};
/** Linear's number for a priority; 0 clears it. */
export const priorityNumber = (p: TrackerPriority | null): number =>
  p === "urgent" ? 1 : p === "high" ? 2 : p === "medium" ? 3 : p === "low" ? 4 : 0;

/** Linear's name for someone is their email until they set one: then their display name. */
export const personName = (u: { name: string; displayName?: string }): string =>
  (u.name.includes("@") && u.displayName ? u.displayName : u.name).trim();

/** Linear's issue as the map shows it: its card and the status its heading follows. */
export function issueFrom(x: RawIssue): TrackerIssue {
  return {
    id: x.identifier,
    url: x.url,
    title: x.title,
    state: x.state.name,
    status: statusFromState(x.state),
    assignee: x.assignee ? personName(x.assignee) : null,
    updatedAt: x.updatedAt,
    owner: x.assignee ? { name: personName(x.assignee), email: x.assignee.email ?? null } : null,
    priority: PRIORITY_OF[x.priority ?? 0] ?? null,
    due: x.dueDate ?? null,
    parent: x.parent?.identifier ?? null,
  };
}

/**
 * Why Linear refused, in its own words for a person where it gives them;
 * null when the answer holds no error.
 */
export function refusal(body: unknown): string | null {
  const errors = (body as { errors?: unknown } | null)?.errors;
  if (!Array.isArray(errors) || !errors.length) return null;
  const e = errors[0] as { message?: unknown; extensions?: { userPresentableMessage?: unknown } };
  const said = e.extensions?.userPresentableMessage ?? e.message;
  return typeof said === "string" && said ? said : "Linear refused the request.";
}

/**
 * One request for several issues by number: a filter on team key and number,
 * so an issue that was deleted or can't be seen is left out of the answer.
 * Linear's `issue(id:)` can't be null, so one missing issue there threw the
 * whole answer away and every heading stopped following its issue.
 */
export function issuesQuery(ids: readonly string[]): {
  query: string;
  variables: { filter: unknown; first: number };
} {
  const or = ids.flatMap((id) => {
    const m = /^([A-Z0-9]+)-(\d+)$/.exec(id);
    return m ? [{ team: { key: { eq: m[1] } }, number: { eq: Number(m[2]) } }] : [];
  });
  return {
    query: `query($filter: IssueFilter, $first: Int) { issues(filter: $filter, first: $first) { nodes { ${ISSUE_FIELDS} } } }`,
    variables: { filter: { or }, first: Math.max(or.length, 1) },
  };
}

/** The issues Linear answered, by number; a number missing from the answer was deleted or can't be seen. */
export function issuesFrom(ids: readonly string[], data: unknown): Map<string, TrackerIssue> {
  const out = new Map<string, TrackerIssue>();
  const nodes = ((data as { issues?: { nodes?: RawIssue[] } } | null)?.issues?.nodes ?? []).filter(
    Boolean,
  );
  const byId = new Map(nodes.map((x) => [x.identifier, x]));
  for (const id of ids) {
    const x = byId.get(id);
    if (x) out.set(id, issueFrom(x));
  }
  return out;
}
