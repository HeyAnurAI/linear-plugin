/**
 * A Linear that answers from memory, for check runs only (`ANUR_LINEAR_FAKE`
 * with `ANUR_SCREENSHOT`): the map's Linear parts can be seen without a real
 * workspace. Never used in a normal launch. `ANUR_LINEAR_FAKE` may hold
 * issues Linear already has, as JSON by number, each with the status it has
 * there: `{"CHK-7":"done"}`.
 */
import type {
  TaskTracker,
  TrackerIssue,
  TrackerState,
  TrackerStatus,
} from "../../../packages/core/src/index.ts";

const STATE: Record<TrackerStatus, string> = {
  pending: "Todo",
  in_progress: "In Progress",
  done: "Done",
  blocked: "Blocked",
  cancelled: "Canceled",
};

const urlOf = (id: string) => `https://linear.app/check/issue/${id}/check`;

export function fakeLinear(seed = ""): TaskTracker {
  let next = 128;
  const issues = new Map<string, TrackerIssue>();
  try {
    const had = JSON.parse(seed) as Record<string, TrackerStatus>;
    for (const [id, status] of Object.entries(had))
      if (status in STATE)
        issues.set(id, {
          id,
          url: urlOf(id),
          title: `Issue ${id}`,
          state: STATE[status],
          status,
          assignee: null,
          updatedAt: new Date().toISOString(),
        });
  } catch {
    // `ANUR_LINEAR_FAKE=1`: a Linear with no issues yet.
  }
  const state: TrackerState = {
    ready: true,
    connected: true,
    places: [{ id: "team-check", key: "CHK", name: "Check" }],
  };
  return {
    owns: (url) => url.startsWith("https://linear.app/"),
    state: () => Promise.resolve(state),
    connect: () => Promise.resolve(state),
    disconnect: () => Promise.resolve(),
    create: (title) => {
      const id = `CHK-${String(next++)}`;
      const issue: TrackerIssue = {
        id,
        url: urlOf(id),
        title,
        state: "Todo",
        status: "pending",
        assignee: null,
        updatedAt: new Date().toISOString(),
      };
      issues.set(id, issue);
      return Promise.resolve(issue);
    },
    read: (ids) =>
      Promise.resolve(
        ids.flatMap((id) => {
          const x = issues.get(id);
          return x ? [x] : [];
        }),
      ),
    setStatus: (id, status) => {
      const was = issues.get(id);
      if (!was) return Promise.reject(new Error(`${id} isn't in Linear any more.`));
      // A team with no Blocked state, as most of Linear's are.
      if (status === "blocked" && id.startsWith("NOB-"))
        return Promise.reject(new Error("This issue's team has no Blocked state in Linear."));
      issues.set(id, { ...was, status, state: STATE[status] });
      return Promise.resolve();
    },
  };
}
