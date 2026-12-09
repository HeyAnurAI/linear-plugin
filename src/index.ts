/**
 * The Linear plugin (standard, by Anur): a task tracker for the map
 * (`TaskTracker` in core). It signs this Mac in to Linear in the browser and
 * makes the four calls the map needs: connect, create, read status, set
 * status. Anur draws the rest. The tokens are the plugin's one secret, kept by
 * Anur encrypted with the Mac's Keychain, never in the folder.
 */
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import type {
  PluginContext,
  PluginInstance,
  TaskTracker,
  TrackerIssue,
  TrackerState,
  TrackerStatus,
} from "../../../packages/core/src/index.ts";
import {
  CALLBACK_PORT,
  GRAPHQL_URL,
  ISSUE_FIELDS,
  REDIRECT_URI,
  REVOKE_URL,
  TOKEN_URL,
  authorizeUrl,
  issueFrom,
  issuesFrom,
  issuesQuery,
  pkce,
  refusal,
  stateFor,
  tokensFrom,
  type RawIssue,
  type TeamState,
  type Tokens,
} from "./api.ts";
import { fakeLinear } from "./fake.ts";

/**
 * Anur's Linear app (linear.app/settings/api/applications, made 2026-11-28 in
 * the anur-linear workspace). Its ID is public: with PKCE no secret ships.
 * `ANUR_LINEAR_CLIENT_ID` stands in for it.
 */
const CLIENT_ID = "90a5ee5eda65575febeb1fd2e127bcbc";
const SIGN_IN_WAIT_MS = 5 * 60_000;
const NOT_CONNECTED = "Linear isn't connected on this Mac.";

const STATUS_NAME: Record<TrackerStatus, string> = {
  pending: "Todo",
  in_progress: "In progress",
  done: "Done",
  blocked: "Blocked",
  cancelled: "Cancelled",
};

/** What the plugin needs of Anur, so a test can stand in for it. */
export type LinearHost = Pick<PluginContext, "secret" | "openExternal">;

/**
 * One sign-in and one refresh at a time for the Mac, whichever folder asked:
 * every folder shares the tokens, and Linear replaces the refresh token on
 * each use, so two refreshes at once would sign the Mac out.
 */
let waiting: Server | null = null;
let refreshing: Promise<Tokens | null> | null = null;

export function linear(
  host: LinearHost,
  clientId = process.env.ANUR_LINEAR_CLIENT_ID ?? CLIENT_ID,
): TaskTracker {
  const load = async (): Promise<Tokens | null> => {
    try {
      const raw = await host.secret.get();
      return raw ? (JSON.parse(raw) as Tokens) : null;
    } catch {
      return null;
    }
  };
  const save = (t: Tokens | null) => host.secret.set(t ? JSON.stringify(t) : null);

  const refresh = async (t: Tokens): Promise<Tokens | null> => {
    if (!t.refresh) {
      await save(null);
      return null;
    }
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: t.refresh,
        client_id: clientId,
      }),
    }).catch(() => null);
    // Offline: the old token may still do.
    if (!res) return t;
    const next = res.ok ? tokensFrom(await res.json()) : null;
    // A refused refresh means the person has to sign in again.
    if (!next && res.status >= 400 && res.status < 500) await save(null);
    else if (next) await save(next);
    return next;
  };

  const tokens = async (): Promise<Tokens | null> => {
    const t = await load();
    if (!t || t.expiresAt - 60_000 > Date.now()) return t;
    refreshing ??= refresh(t).finally(() => {
      refreshing = null;
    });
    return refreshing;
  };

  /** One GraphQL call. `partial` takes an answer that holds errors beside its data. */
  const gql = async <T>(
    query: string,
    variables?: Record<string, unknown>,
    partial = false,
  ): Promise<T> => {
    const t = await tokens();
    if (!t) throw new Error(NOT_CONNECTED);
    const res = await fetch(GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.access}` },
      body: JSON.stringify({ query, variables }),
    }).catch(() => null);
    if (!res) throw new Error("Anur couldn't reach Linear.");
    if (res.status === 401) {
      await save(null);
      throw new Error(NOT_CONNECTED);
    }
    const body = (await res.json().catch(() => null)) as { data?: T } | null;
    const why = refusal(body);
    if (why && !(partial && body?.data)) throw new Error(why);
    if (!body?.data) throw new Error("Linear didn't answer.");
    return body.data;
  };

  const places = async () =>
    (
      await gql<{ teams: { nodes: { id: string; key: string; name: string }[] } }>(
        "query { teams(first: 50) { nodes { id key name } } }",
      )
    ).teams.nodes;

  const state = async (): Promise<TrackerState> => {
    const ready = clientId !== "";
    if (!ready || !(await load())) return { ready, connected: false, places: [] };
    const teams = await places().catch(() => null);
    return { ready, connected: teams !== null, places: teams ?? [] };
  };

  /** Opens Linear's sign-in in the browser and waits for it to come back. */
  const connect = async (): Promise<TrackerState> => {
    if (!clientId) return state();
    waiting?.close();
    const { verifier, challenge } = pkce();
    const nonce = randomBytes(16).toString("hex");
    const code = await new Promise<string | null>((resolve) => {
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", REDIRECT_URI);
        if (url.pathname !== "/linear/callback") {
          res.writeHead(404).end();
          return;
        }
        const ok = url.searchParams.get("state") === nonce && url.searchParams.get("code");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><meta charset="utf-8"><title>Anur</title><body style="font:15px -apple-system;padding:48px">${
            ok
              ? "Linear is connected. You can close this tab and go back to Anur."
              : "Linear wasn’t connected. Try again from Anur."
          }</body>`,
        );
        done(ok ? url.searchParams.get("code") : null);
      });
      const timer = setTimeout(() => {
        done(null);
      }, SIGN_IN_WAIT_MS);
      const done = (c: string | null) => {
        clearTimeout(timer);
        server.close();
        if (waiting === server) waiting = null;
        resolve(c);
      };
      server.on("error", () => {
        done(null);
      });
      waiting = server;
      server.listen(CALLBACK_PORT, "127.0.0.1", () => {
        void host.openExternal(authorizeUrl(clientId, challenge, nonce));
      });
    });
    if (!code) return state();
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
      }),
    }).catch(() => null);
    const t = res?.ok ? tokensFrom(await res.json()) : null;
    if (t) await save(t);
    return state();
  };

  const disconnect = async (): Promise<void> => {
    const t = await load();
    await save(null);
    if (t)
      await fetch(REVOKE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: t.access }),
      }).catch(() => null);
  };

  /** A new issue in the team, named as the box is. */
  const create = async (title: string, team: string): Promise<TrackerIssue> => {
    const d = await gql<{ issueCreate: { issue: RawIssue | null } }>(
      `mutation($title: String!, $team: String!) { issueCreate(input: { title: $title, teamId: $team }) { issue { ${ISSUE_FIELDS} } } }`,
      { title, team },
    );
    if (!d.issueCreate.issue) throw new Error("Linear didn't make the issue.");
    return issueFrom(d.issueCreate.issue);
  };

  /** Each issue by its number; a deleted one fails only its own part of the answer. */
  const read = async (ids: readonly string[]): Promise<TrackerIssue[]> => {
    if (!ids.length) return [];
    const data = await gql<unknown>(issuesQuery(ids), undefined, true);
    return [...issuesFrom(ids, data).values()];
  };

  /** Moves the issue to its team's state for that status. */
  const setStatus = async (id: string, status: TrackerStatus): Promise<void> => {
    const d = await gql<{
      issue: { id: string; team: { states: { nodes: TeamState[] } } } | null;
    }>(
      "query($id: String!) { issue(id: $id) { id team { states { nodes { id name type position } } } } }",
      { id },
    );
    if (!d.issue) throw new Error(`${id} was deleted in Linear, or you can't see it.`);
    const stateId = stateFor(status, d.issue.team.states.nodes);
    if (!stateId)
      throw new Error(`This issue's team has no ${STATUS_NAME[status]} state in Linear.`);
    const u = await gql<{ issueUpdate: { success: boolean } }>(
      "mutation($id: String!, $state: String!) { issueUpdate(id: $id, input: { stateId: $state }) { success } }",
      { id: d.issue.id, state: stateId },
    );
    if (!u.issueUpdate.success) throw new Error("Linear didn't change the issue's status.");
  };

  return {
    owns: (url) => url.startsWith("https://linear.app/"),
    state,
    connect,
    disconnect,
    create,
    read,
    setStatus,
  };
}

/** The stand-in, one for the run, so every folder's map sees the same issues. */
let fake: TaskTracker | null = null;

export function activate(ctx: PluginContext): PluginInstance {
  const standIn = process.env.ANUR_SCREENSHOT ? process.env.ANUR_LINEAR_FAKE : undefined;
  return { tracker: standIn ? (fake ??= fakeLinear(standIn)) : linear(ctx) };
}
