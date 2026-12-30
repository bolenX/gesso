# Blazon conformance fixture (v1)

`blazon-conformance-v1/` is the synthetic Blazon Brand Package v1 shared by Blazon, Gesso and Cuttlebone. Its
three logo SVGs are neutral, generated marks (180 × 100 artwork inside 10 px of transparent padding, aspect 1.8),
and `brand.json` lists their real SHA-256 digests. The brand, colours and rules are a demonstration, not any real
brand's policy.

`FIXTURE.sha256` lists the digest of every file. The other repositories ship the same files; comparing this
manifest (or its own SHA-256, checked in `blazon.test.ts`) shows the copies are identical. Tests zip the folder
deterministically into `burgrab-demo-r1.blazon.zip` with `writeZip`.
