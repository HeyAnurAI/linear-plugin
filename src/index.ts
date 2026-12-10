/**
 * The Linear plugin (standard, by Anur): a task tracker for the map
 * (`TaskTracker` in core, made in `tracker.ts`). On the Mac, Linear's
 * sign-in comes back to a one-shot server on 127.0.0.1. The tokens are the
 * plugin's one secret, kept by Anur encrypted with the Mac's Keychain, never
 * in the folder.
 */
import { createServer, type Server } from "node:http";
import type {
  PluginContext,
  PluginInstance,
  TaskTracker,
} from "../../../packages/core/src/index.ts";
import { CALLBACK_PORT, REDIRECT_URI } from "./api.ts";
import { fakeLinear } from "./fake.ts";
import { CLIENT_ID, linear as tracker, type LinearHost, type SignIn } from "./tracker.ts";

const SIGN_IN_WAIT_MS = 5 * 60_000;

/** One sign-in at a time for the Mac, whichever folder asked. */
let waiting: Server | null = null;

/** Opens the sign-in in the person's browser and waits for it on 127.0.0.1. */
export function localSignIn(open: (url: string) => Promise<void>): SignIn {
  return {
    redirect: REDIRECT_URI,
    wait: (authorize, nonce) => {
      waiting?.close();
      return new Promise<string | null>((resolve) => {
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
          void open(authorize);
        });
      });
    },
  };
}

/** Linear for the Mac: the tracker, signing in through the browser and back to 127.0.0.1. */
export function linear(
  host: LinearHost & Pick<PluginContext, "openExternal">,
  clientId = process.env.ANUR_LINEAR_CLIENT_ID ?? CLIENT_ID,
): TaskTracker {
  return tracker(host, localSignIn(host.openExternal), clientId);
}

/** The stand-in, one for the run, so every folder's map sees the same issues. */
let fake: TaskTracker | null = null;

export function activate(ctx: PluginContext): PluginInstance {
  const standIn = process.env.ANUR_SCREENSHOT ? process.env.ANUR_LINEAR_FAKE : undefined;
  return { tracker: standIn ? (fake ??= fakeLinear(standIn)) : linear(ctx) };
}
