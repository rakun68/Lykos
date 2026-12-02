Pinned model data from the upstream `ai` package at `1.6.1`: `dist/providers/data/*.json` and `.manifest.json`.
Tests read these through the `vitest.base.ts` redirect; shipped builds still use live generated data.
`radius.json` is `{}` because Lykos ships no Radius catalog; the refresh script resets it.
Refresh: `node scripts/upstream/pin-model-data.mjs 1.6.1`.
