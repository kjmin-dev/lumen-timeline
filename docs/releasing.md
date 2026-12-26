# Releasing

The nine packages in `packages` are released together, at one version. Pushing a version tag publishes them to npm through [release.yml](../.github/workflows/release.yml), with no npm token and no one-time password.

## Release a version

1. Set the version, and merge the change to main through a pull request:

   ```sh
   npm run release:version 0.2.0
   ```

   This sets the version in the nine packages, in the dependencies between them, in the private workspaces that use them and in the lockfile.

2. Tag the commit on main:

   ```sh
   git fetch origin
   git tag v0.2.0 origin/main
   git push origin v0.2.0
   ```

There is no need to wait for main's tests before tagging. The workflow then:

1. checks that the tag names the version of every package and is on main, and waits until the Tests run of that commit has passed, which can take an hour or two;
2. builds and packs the packages, and runs `npm run pack:check`;
3. publishes them, each after the packages it depends on, with [provenance](https://docs.npmjs.com/generating-provenance-statements).

A version with a suffix, such as `0.2.0-beta.1`, gets the dist-tag `next`, so `npm install` does not pick it by default.

**When a run fails,** nothing is published unless the Publish job started. If it stopped partway, run the failed jobs again: packages already on npm are passed over. If the version itself is at fault, release a new one, as npm never takes the same version twice.

## Set up once

**npm.** Each package trusts this repository's `release.yml`, in the environment `npm` ([trusted publishing](https://docs.npmjs.com/trusted-publishers)). A trust that has not published within two days expires, so run this shortly before the next release, signed in with `npm login`:

```sh
for name in core timeline media sync live react svelte solid vue; do
  npm trust github "@lumen-timeline/$name" --repo kjmin-dev/lumen-timeline --file release.yml --env npm --allow-publish --yes
  sleep 2
done
```

npm asks for two-factor authentication at the first package. Choose to skip it for the next five minutes, and the other eight pass without asking. A package has to exist before it can trust a workflow, so the first version of a new package is published by hand.

**GitHub.** Whoever can push a version tag can publish, so two settings limit that:

- the ruleset "Version tags" lets only administrators create, move or delete `v*` tags;
- the environment `npm` accepts only runs on `v*` tags.

## Publish by hand

Without the workflow, from an account that can write to the `@lumen-timeline` scope, on the commit to release:

```sh
npm ci
npm run check
npm run pack:check
node scripts/release.mjs pack ../lumen-release
node scripts/release.mjs publish ../lumen-release
```

Do not use `npm publish --workspaces`: it fails on the documentation site, which has no version.
