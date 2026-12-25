# DSH plugin index for Sidekick

This directory holds a [DSH plugin index](https://github.com/deepseek-ai/deepseek-harness/blob/main/docs/user/guide/plugin-market.md)
with one entry: **dsh-sidekick (Sidekick / 副驾)**.

## Add it in DSH

1. Open **Settings → Plugins → Discover** (turn on the experimental **Custom plugin indexes** bundle first
   if the tab is not there).
2. Choose **Add index source** and paste:

   ```
   https://cdn.jsdelivr.net/gh/fubaobei73-tech/dsh-sidekick@main/plugin-market/index.json
   ```

   A direct GitHub URL works too, when `raw.githubusercontent.com` is reachable:

   ```
   https://raw.githubusercontent.com/fubaobei73-tech/dsh-sidekick/main/plugin-market/index.json
   ```
3. Pick **Sidekick** and install.

The index installs the repository at a pinned commit (`source.commit`). When a new version is tagged,
update that commit and `publishTimestamp` here so the Discover entry points at it.
