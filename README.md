# Linear plugin for Anur

Link a box to a Linear issue: Create Linear issue in its menu, or ⌘L, puts the issue's number after its name, and the heading's status follows Linear's.

Built against `@anur/plugin-api` (HeyAnurAI/plugin-api); Anur installs it from its signed feed.

- `pnpm test`: typecheck and tests
- `pnpm release`: tests, builds `dist/<id>-<version>.mjs`, and makes the GitHub release `v<version>` from a clean, pushed main

To ship a release, name its version in Anur's `plugins/external.json`; Anur's next release signs and publishes it.
A change needs a new `version` in `manifest.json`: the feed keeps each version's file for good.
