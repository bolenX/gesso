# Blazon conformance set 1.0.0

`blazon-conformance-1.0.0.zip` is Blazon's shared conformance set for Blazon Brand Package 1.0.0. Blazon makes it;
Gesso and Cuttlebone copy it unchanged, so every consumer runs the same files. It stays zipped on purpose: loose logo
files can be altered in storage (line endings, metadata) and would then fail their digests.

Don't edit, re-zip or extract it here. To update it, replace the zip with Blazon's new release and update the digest
in `blazon-conformance.test.ts`.

- `blazon-conformance.test.ts` reads it in memory, checks the manifest digest (`manifest.json` describes how), then
  runs all 82 cases (50 evaluate, 31 read, 1 round trip) against Gesso's reader and rule engine, comparing only what
  the set's README says to compare.
- `blazon.test.ts` takes `archives/burgrab-demo-r1.blazon.zip` from inside it for the end-to-end tests. The brand,
  colours and rules are a demonstration, not any real brand's policy.
