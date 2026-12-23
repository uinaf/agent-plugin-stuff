# Contributing

## Setup

Node (see `.node-version`) and [pnpm](https://pnpm.io/installation):

```sh
pnpm install --frozen-lockfile
```

The install also wires the commit hook.

## Validation

```sh
pnpm run verify        # cached
pnpm run verify:full   # uncached; what CI runs
```

While iterating:

```sh
pnpm exec vp check --fix
pnpm exec vp test run
pnpm exec vp test watch
```

`run`, `sweep`, and `summarize` need model auth ([usage](docs/usage.md#auth))
and are not part of the gate.

## Pull requests

Use Conventional Commits.
