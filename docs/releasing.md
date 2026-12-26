# Releasing

Releases run on their own. Read this when one fails.

The [workflow](../.github/workflows/release.yml) puts the version in the npm
archive. The tag points to the verified source commit. Use the installed
package for versioned evals. A source checkout reports its local manifest version.

Re-run failed jobs in the original run. Keep the original archive and notes.
Never move or delete a tag. If the registry and GitHub disagree, follow the
[shared recovery steps](https://github.com/uinaf/.github#release-an-npm-package).
Keep the `release` environment and workflow filename for npm trusted publishing.
