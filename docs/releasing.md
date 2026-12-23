# Releasing

Releases run on their own. Read this when one fails.

- If a release fails after GitHub accepts its version commit, finish only the
  missing publication steps from that commit; never cut another version.
- Never move or delete a tag. Consumers still pin legacy git tags, and
  semantic-release continues from them.
- The `release` environment holds `UINAF_CI_APP_CLIENT_ID` and
  `UINAF_CI_APP_PRIVATE_KEY`; deleting it deletes them.

Check the next version without publishing:

```sh
pnpm dlx semantic-release --dry-run --no-ci
```
