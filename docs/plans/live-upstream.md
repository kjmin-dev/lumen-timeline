# Proposals for moq.dev

Drafts of what the [live timeline](live-timeline.md) found that belongs upstream, in [`moq-dev/moq`](https://github.com/moq-dev/moq). None is posted. Its `CONTRIBUTING.md` wants an issue before a new feature or public API and takes a bug fix as a pull request, whose description has Problem, Approach, Impact, Alternatives and Follow-ups. Check each against the current release first; these were found in `@moq/watch` 0.6.6 and `@moq/signals` 0.2.6.

## Declarations that resolve under NodeNext (a fix)

**Problem.** The declaration files of `@moq/watch` re-export with relative paths that have no extension. Under `"moduleResolution": "nodenext"` TypeScript does not follow those, so `Player` and others are missing from the package's types, and a library that builds on the player cannot be compiled that way.

**Approach.** Write `.js` extensions in the relative imports of the sources, or have the build add them to the declarations, and check the published package with `attw` or a small NodeNext consumer.

**Impact.** Types only.

**Alternatives.** Consumers can use `"moduleResolution": "bundler"`, which every package above them must then do too.

## SolidJS 2 in the optional peer range (a fix)

**Problem.** `@moq/signals` names `solid-js` `^1.9.15` as an optional peer. npm still holds an installed SolidJS to the range, so a project on SolidJS 2 cannot install `@moq/watch` without an override, though it never imports the SolidJS adapter.

**Approach.** Widen the range once the adapter is tried against SolidJS 2, or move the adapter to a package of its own.

**Alternatives.** An `overrides` entry in each consumer, as this repository has.

## Signal adapters for Vue and Svelte (an issue first)

**Problem.** `@moq/signals` ships adapters for React and SolidJS. In Vue and Svelte each application writes its own bridge from a `Signal` to a ref or a store.

**Approach.** For Vue, a function that returns a `shallowRef` following the signal and unsubscribes with the effect scope. For Svelte 5, one over `createSubscriber`, so a signal is followed only while something reads it. Each as an entry of its own with its framework an optional peer.

**Question for the maintainers.** Whether they want the adapters in `@moq/signals` or kept outside it.
