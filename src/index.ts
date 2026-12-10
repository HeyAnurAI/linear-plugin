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
  TrackerNew,
  TrackerPatch,
  TrackerPerson,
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
  personName,
  priorityNumber,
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
export type LinearHost = Pick<PluginContext, "secret" | "openExternal" | "subscribe">;

/** How often a listener not yet connected to Linear asks again for its workspace. */
const WATCH_RETRY_MS = 60_000;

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

  /** One GraphQL call. */
  const gql = async <T>(query: string, variables?: Record<string, unknown>): Promise<T> => {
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
    if (why) throw new Error(why);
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
  const create = async (title: string, team: string, more?: TrackerNew): Promise<TrackerIssue> => {
    const input: Record<string, unknown> = { title, teamId: team };
    if (more?.description) input.description = more.description;
    const d = await gql<{ issueCreate: { issue: RawIssue | null } }>(
      `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { ${ISSUE_FIELDS} } } }`,
      { input },
    );
    if (!d.issueCreate.issue) throw new Error("Linear didn't make the issue.");
    return issueFrom(d.issueCreate.issue);
  };

  /** Each issue by its number, in pages of 50; a deleted one is left out. */
  const read = async (ids: readonly string[]): Promise<TrackerIssue[]> => {
    const out: TrackerIssue[] = [];
    for (let i = 0; i < ids.length; i += 50) {
      const page = ids.slice(i, i + 50);
      const q = issuesQuery(page);
      out.push(...issuesFrom(page, await gql<unknown>(q.query, q.variables)).values());
    }
    return out;
  };

  /** The team's active people, by the name Linear shows. */
  const members = async (team: string): Promise<TrackerPerson[]> => {
    type Member = { name: string; displayName: string; email: string | null; active: boolean };
    const d = await gql<{ team: { members: { nodes: Member[] } } | null }>(
      "query($id: String!) { team(id: $id) { members(first: 250) { nodes { name displayName email active } } } }",
      { id: team },
    );
    return (d.team?.members.nodes ?? [])
      .filter((m) => m.active)
      .map((m) => ({ name: personName(m), email: m.email }))
      .filter((m) => m.name);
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

  /**
   * Several fields at once: state, title, assignee, priority, due date. The
   * assignee is found among the issue's team by email, then by name.
   */
  const update = async (id: string, patch: TrackerPatch): Promise<void> => {
    type Member = { id: string; name: string; displayName: string; email: string | null };
    const d = await gql<{
      issue: {
        id: string;
        team: { states: { nodes: TeamState[] }; members: { nodes: Member[] } };
      } | null;
    }>(
      "query($id: String!) { issue(id: $id) { id team { states { nodes { id name type position } } members(first: 250) { nodes { id name displayName email } } } } }",
      { id },
    );
    if (!d.issue) throw new Error(`${id} was deleted in Linear, or you can't see it.`);
    const input: Record<string, unknown> = {};
    if (patch.status) {
      const stateId = stateFor(patch.status, d.issue.team.states.nodes);
      if (!stateId)
        throw new Error(`This issue's team has no ${STATUS_NAME[patch.status]} state in Linear.`);
      input.stateId = stateId;
    }
    if (patch.title !== undefined && patch.title.trim()) input.title = patch.title.trim();
    if (patch.owner !== undefined) {
      const want = patch.owner;
      if (!want) input.assigneeId = null;
      else {
        const people = d.issue.team.members.nodes;
        const email = want.email?.toLowerCase();
        const name = want.name.toLowerCase();
        const hit =
          (email ? people.find((m) => m.email?.toLowerCase() === email) : undefined) ??
          people.find(
            (m) =>
              personName(m).toLowerCase() === name ||
              m.name.toLowerCase() === name ||
              m.displayName.toLowerCase() === name,
          );
        if (!hit) throw new Error(`${want.name} isn't in this issue's team in Linear.`);
        input.assigneeId = hit.id;
      }
    }
    if (patch.priority !== undefined) input.priority = priorityNumber(patch.priority);
    if (patch.due !== undefined) input.dueDate = patch.due;
    if (patch.parent !== undefined) {
      if (!patch.parent) input.parentId = null;
      else {
        const up = await gql<{ issue: { id: string } | null }>(
          "query($id: String!) { issue(id: $id) { id } }",
          { id: patch.parent },
        );
        if (!up.issue)
          throw new Error(`${patch.parent} was deleted in Linear, or you can't see it.`);
        input.parentId = up.issue.id;
      }
    }
    if (!Object.keys(input).length) return;
    const u = await gql<{ issueUpdate: { success: boolean } }>(
      "mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }",
      { id: d.issue.id, input },
    );
    if (!u.issueUpdate.success) throw new Error("Linear didn't change the issue.");
  };

  /** Issues in the team whose number or title matches, newest first. */
  const search = async (query: string, team: string | null): Promise<TrackerIssue[]> => {
    const q = query.trim();
    if (!q) return [];
    const num = /^(?:[A-Za-z0-9]+-)?(\d+)$/.exec(q)?.[1];
    const or: unknown[] = [{ title: { containsIgnoreCase: q } }];
    if (num) or.push({ number: { eq: Number(num) } });
    const filter = team ? { team: { id: { eq: team } }, or } : { or };
    const d = await gql<{ issues: { nodes: RawIssue[] } }>(
      `query($filter: IssueFilter) { issues(filter: $filter, first: 8, orderBy: updatedAt) { nodes { ${ISSUE_FIELDS} } } }`,
      { filter },
    );
    return d.issues.nodes.map(issueFrom);
  };

  /** The connected person's Linear workspace: the channel Anur's backend says its changes on. */
  const workspace = async (): Promise<string> => {
    const d = await gql<{ viewer: { organization: { id: string } } }>(
      "query { viewer { organization { id } } }",
    );
    return d.viewer.organization.id;
  };

  /**
   * Hears a webhook's word that an issue in the workspace changed, live, where the app
   * listens (ctx.subscribe): Anur then reads the folder's issues again. Until this Mac is
   * connected, it asks for the workspace again every minute.
   */
  const watch = (changed: (issue?: string) => void): (() => void) => {
    const listen = host.subscribe;
    if (!listen) return () => undefined;
    let stop: () => void = () => undefined;
    let gone = false;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const start = () => {
      void workspace().then(
        (org) => {
          if (!gone)
            stop = listen(`/linear/${org}/*`, (notice) => {
              const issue = (notice as { ids?: { issue?: unknown } } | null)?.ids?.issue;
              changed(typeof issue === "string" ? issue : undefined);
            });
        },
        () => {
          if (!gone) retry = setTimeout(start, WATCH_RETRY_MS);
        },
      );
    };
    start();
    return () => {
      gone = true;
      if (retry) clearTimeout(retry);
      stop();
    };
  };

  return {
    owns: (url) => url.startsWith("https://linear.app/"),
    state,
    connect,
    disconnect,
    create,
    read,
    setStatus,
    update,
    search,
    members,
    ...(host.subscribe ? { watch } : {}),
  };
}

/** The stand-in, one for the run, so every folder's map sees the same issues. */
let fake: TaskTracker | null = null;

export function activate(ctx: PluginContext): PluginInstance {
  const standIn = process.env.ANUR_SCREENSHOT ? process.env.ANUR_LINEAR_FAKE : undefined;
  return { tracker: standIn ? (fake ??= fakeLinear(standIn)) : linear(ctx) };
}
