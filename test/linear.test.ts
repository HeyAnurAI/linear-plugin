import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  REDIRECT_URI,
  authorizeUrl,
  issuesFrom,
  issuesQuery,
  pkce,
  refusal,
  stateFor,
  statusFromState,
  tokensFrom,
} from "../src/api.ts";
import { fakeLinear } from "../src/fake.ts";
import { linear } from "../src/index.ts";

describe("Linear sign-in", () => {
  it("makes a PKCE pair whose challenge is the verifier's SHA-256", async () => {
    const { verifier, challenge } = await pkce();
    expect(verifier).toMatch(/^[\w-]{43}$/);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
  });

  it("asks Linear for a code with the challenge, never a secret", () => {
    const url = new URL(authorizeUrl("client-1", "chal", "st"));
    expect(url.origin + url.pathname).toBe("https://linear.app/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: "client-1",
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      scope: "read,issues:create",
      state: "st",
      code_challenge: "chal",
      code_challenge_method: "S256",
    });
    expect(url.searchParams.has("client_secret")).toBe(false);
  });

  it("reads Linear's token answer, expiry included", () => {
    expect(tokensFrom({ access_token: "a", refresh_token: "r", expires_in: 100 }, 1_000)).toEqual({
      access: "a",
      refresh: "r",
      expiresAt: 101_000,
    });
    expect(tokensFrom({ error: "invalid_grant" })).toBeNull();
  });
});

describe("Linear statuses", () => {
  it("reads each state type as one of the map's five", () => {
    expect(statusFromState({ type: "backlog", name: "Backlog" })).toBe("pending");
    expect(statusFromState({ type: "unstarted", name: "Todo" })).toBe("pending");
    expect(statusFromState({ type: "started", name: "In Review" })).toBe("in_progress");
    expect(statusFromState({ type: "completed", name: "Done" })).toBe("done");
    expect(statusFromState({ type: "canceled", name: "Canceled" })).toBe("cancelled");
    expect(statusFromState({ type: "started", name: "Blocked" })).toBe("blocked");
  });

  const states = [
    { id: "b", name: "Backlog", type: "backlog", position: 0 },
    { id: "t", name: "Todo", type: "unstarted", position: 1 },
    { id: "p", name: "In Progress", type: "started", position: 2 },
    { id: "x", name: "Blocked", type: "started", position: 3 },
    { id: "d", name: "Done", type: "completed", position: 4 },
    { id: "c", name: "Canceled", type: "canceled", position: 5 },
  ];

  it("moves an issue to its team's first state of the status set on the map", () => {
    expect(stateFor("pending", states)).toBe("b");
    expect(stateFor("in_progress", states)).toBe("p");
    expect(stateFor("blocked", states)).toBe("x");
    expect(stateFor("done", states)).toBe("d");
    expect(stateFor("cancelled", states)).toBe("c");
  });

  it("has nowhere to put Blocked when the team has no such state", () => {
    expect(
      stateFor(
        "blocked",
        states.filter((s) => s.id !== "x"),
      ),
    ).toBeNull();
  });
});

describe("Linear issues", () => {
  it("asks for several issues in one request, by team key and number", () => {
    const q = issuesQuery(["PIC-1", "ENG-22"]);
    expect(q.query).toContain("issues(filter: $filter, first: $first)");
    expect(q.variables).toEqual({
      first: 2,
      filter: {
        or: [
          { team: { key: { eq: "PIC" } }, number: { eq: 1 } },
          { team: { key: { eq: "ENG" } }, number: { eq: 22 } },
        ],
      },
    });
  });

  it("reads the answer, leaving out an issue Linear didn't return", () => {
    const got = issuesFrom(["PIC-1", "PIC-2"], {
      issues: {
        nodes: [
          {
            identifier: "PIC-1",
            url: "https://linear.app/w/issue/PIC-1/x",
            title: "Pilot list",
            updatedAt: "2026-11-28T10:00:00.000Z",
            state: { name: "In Progress", type: "started" },
            assignee: { name: "Alex" },
          },
        ],
      },
    });
    expect([...got.keys()]).toEqual(["PIC-1"]);
    expect(got.get("PIC-1")).toMatchObject({
      title: "Pilot list",
      state: "In Progress",
      status: "in_progress",
      assignee: "Alex",
    });
  });
});

describe("Linear's refusals", () => {
  it("says Linear's own words for the person, else its message", () => {
    expect(
      refusal({
        errors: [{ message: "Forbidden", extensions: { userPresentableMessage: "No access." } }],
      }),
    ).toBe("No access.");
    expect(refusal({ errors: [{ message: "Entity not found" }] })).toBe("Entity not found");
    expect(refusal({ data: {} })).toBeNull();
  });
});

/** The plugin with a secret kept in memory and Linear's API answered by `answer`. */
function signedIn(
  answer: (query: string) => unknown,
  subscribe?: (channel: string, fn: (n: unknown) => void) => () => void,
) {
  let secret: string | null = JSON.stringify({
    access: "tok",
    refresh: "r",
    expiresAt: Date.now() + 3_600_000,
  });
  const asked: { query: string; auth: string | null; variables?: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    (_url: string, init: { body: string; headers: Record<string, string> }) => {
      const { query, variables } = JSON.parse(init.body) as { query: string; variables?: unknown };
      asked.push({ query, auth: init.headers.Authorization ?? null, variables });
      return Promise.resolve(new Response(JSON.stringify(answer(query)), { status: 200 }));
    },
  );
  const tracker = linear(
    {
      secret: {
        get: () => Promise.resolve(secret),
        set: (v) => {
          secret = v;
          return Promise.resolve();
        },
      },
      openExternal: () => Promise.resolve(),
      ...(subscribe ? { subscribe } : {}),
    },
    "client-1",
  );
  return { tracker, asked };
}

describe("the Linear plugin as a task tracker", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const states = [
    { id: "t", name: "Todo", type: "unstarted", position: 1 },
    { id: "d", name: "Done", type: "completed", position: 4 },
  ];
  const team = { data: { issue: { id: "uuid-1", team: { states: { nodes: states } } } } };

  it("owns linear.app addresses and nobody else's", () => {
    const { tracker } = signedIn(() => ({}));
    expect(tracker.owns("https://linear.app/w/issue/PIC-1/x")).toBe(true);
    expect(tracker.owns("https://acme.atlassian.net/browse/PIC-1")).toBe(false);
  });

  it("moves an issue to its team's state for the status, with the Mac's token", async () => {
    const { tracker, asked } = signedIn((q) =>
      q.startsWith("mutation") ? { data: { issueUpdate: { success: true } } } : team,
    );
    await tracker.setStatus("PIC-1", "done");
    expect(asked.map((a) => a.auth)).toEqual(["Bearer tok", "Bearer tok"]);
    expect(asked[1]?.query).toContain("issueUpdate");
  });

  it("says why when Linear refuses the change, instead of passing as done", async () => {
    const { tracker } = signedIn((q) =>
      q.startsWith("mutation")
        ? { errors: [{ message: "Invalid scope: `write` required" }] }
        : team,
    );
    await expect(tracker.setStatus("PIC-1", "done")).rejects.toThrow(
      "Invalid scope: `write` required",
    );
  });

  it("says so when the team has no state for the status", async () => {
    const { tracker, asked } = signedIn(() => team);
    await expect(tracker.setStatus("PIC-1", "blocked")).rejects.toThrow(
      "This issue's team has no Blocked state in Linear.",
    );
    expect(asked).toHaveLength(1);
  });

  it("starts a new issue in the team's state for the box's status", async () => {
    const made = {
      identifier: "PIC-9",
      url: "https://linear.app/w/issue/PIC-9/x",
      title: "Set up cal.com",
      updatedAt: "2026-12-11T10:00:00.000Z",
      state: { name: "In Progress", type: "started" },
      assignee: null,
    };
    const started = [...states, { id: "s", name: "In Progress", type: "started", position: 2 }];
    const { tracker, asked } = signedIn((q) =>
      q.startsWith("mutation")
        ? { data: { issueCreate: { issue: made } } }
        : { data: { team: { states: { nodes: started } } } },
    );
    const issue = await tracker.create("Set up cal.com", "team-1", { status: "in_progress" });
    expect(issue.status).toBe("in_progress");
    expect(asked.map((a) => a.query.split("(")[0])).toEqual(["query", "mutation"]);
    expect(asked[1]?.variables).toMatchObject({ input: { teamId: "team-1", stateId: "s" } });
  });

  it("leaves a new To do issue to the team's own default state", async () => {
    const made = {
      identifier: "PIC-10",
      url: "https://linear.app/w/issue/PIC-10/x",
      title: "Later",
      updatedAt: "2026-12-11T10:00:00.000Z",
      state: { name: "Backlog", type: "backlog" },
      assignee: null,
    };
    const { tracker, asked } = signedIn(() => ({ data: { issueCreate: { issue: made } } }));
    await tracker.create("Later", "team-1", { status: "pending" });
    expect(asked).toHaveLength(1);
  });

  it("reads the issues Linear still has when one of them was deleted", async () => {
    // Linear's filter leaves a deleted issue out; it never fails the answer for it.
    const { tracker } = signedIn(() => ({
      data: {
        issues: {
          nodes: [
            {
              identifier: "PIC-1",
              url: "https://linear.app/w/issue/PIC-1/x",
              title: "Pilot list",
              updatedAt: "2026-11-28T10:00:00.000Z",
              state: { name: "Done", type: "completed" },
              assignee: null,
            },
          ],
        },
      },
    }));
    expect(await tracker.read(["PIC-1", "PIC-2"])).toMatchObject([{ id: "PIC-1", status: "done" }]);
  });
});

describe("the stand-in Linear of a check run", () => {
  it("makes issues, keeps a status set on it, and refuses what a real team would", async () => {
    const t = fakeLinear('{"CHK-7":"done","NOB-1":"pending"}');
    expect(await t.read(["CHK-7", "CHK-9"])).toMatchObject([{ id: "CHK-7", status: "done" }]);
    const made = await t.create("Pilot list", "team-check");
    expect(made).toMatchObject({ id: "CHK-128", status: "pending", title: "Pilot list" });
    await t.setStatus("CHK-128", "in_progress");
    expect(await t.read(["CHK-128"])).toMatchObject([{ status: "in_progress" }]);
    await expect(t.setStatus("NOB-1", "blocked")).rejects.toThrow("no Blocked state");
    await expect(t.setStatus("CHK-999", "done")).rejects.toThrow("isn't in Linear any more");
  });
});

describe("Linear heard live", () => {
  it("listens on its workspace's channel, and a notice reads the folder again", async () => {
    const heard: { channel: string; fn: (n: unknown) => void }[] = [];
    let stopped = 0;
    const { tracker } = signedIn(
      () => ({ data: { viewer: { organization: { id: "org-1" } } } }),
      (channel, fn) => {
        heard.push({ channel, fn });
        return () => {
          stopped++;
        };
      },
    );
    const changed: (string | undefined)[] = [];
    const stop = tracker.watch?.((issue) => {
      changed.push(issue);
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(heard.map((h) => h.channel)).toEqual(["/linear/org-1/*"]);
    heard[0]?.fn({ type: "issue.changed", ids: { issue: "PIC-1" } });
    expect(changed).toEqual(["PIC-1"]);
    stop?.();
    expect(stopped).toBe(1);
  });

  it("has nothing to watch with where the app can't listen", () => {
    const { tracker } = signedIn(() => ({}));
    expect("watch" in tracker).toBe(false);
  });
});
