# Security policy

`@nexoura/sdk` is the trust root of a Nexoura partner integration: it builds and verifies portfolio transactions
locally, against your own RPC. Please report a vulnerability privately, never in a public issue or pull request.

- Report through GitHub's private vulnerability reporting on this repository (Security, "Report a vulnerability").
- Include the version, a description, and a proof of concept if you have one.
- We acknowledge a report within 5 working days and agree on a disclosure date with you.

Supported versions: the latest published minor release.

Releases are staged on npm only by this repository's `publish` workflow, from `main`, with npm provenance (trusted
publishing; no npm token exists). A staged version becomes public only when a maintainer approves it on npm with
two-factor authentication. Check a release with `npm audit signatures`, or on its npm page ("Provenance"): the
source must be this repository and the workflow `.github/workflows/publish.yml`.
