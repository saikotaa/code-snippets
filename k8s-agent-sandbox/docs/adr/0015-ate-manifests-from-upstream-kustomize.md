# 15. Build ATE manifests from upstream with kustomize

- Status: Accepted
- Date: 2026-11-11

## Context

[ADR 12](0012-ate-install-model.md) kept ATE in sync by exporting what the
installer applied: 70 objects, 3,488 generated lines in `manifests/ate`. It
rejected a kustomize overlay because that would copy installer logic, and it
assumed ATE ships nothing to build on.

Both points turned out weaker than stated. ATE's repository holds plain
manifests and kustomize bases under `manifests/ate-install`. Of the 70
objects, 66 come straight from 17 upstream files, and 55 of those need no
change. What the installer adds is small: image digests in place of `ko://`
placeholders, a few arguments from its flags, three ConfigMaps, and a hash
annotation. Our EKS changes (S3, the ECR credential plugin, the storage
class) were already patches.

A copy of 3,488 lines also hides what is ours. A reader cannot tell upstream
content from our settings.

## Decision

`manifests/ate` is a kustomize overlay. (The folder was renamed
`manifests/ate-system` later the same day, and worker pools got their own
folder, `manifests/ate-workerpools`.)

- **Resources:** 17 upstream files, by URL, at a pinned tag (`v1.0.0`).
- **Patches:** image digests, installer-derived arguments, and the EKS
  changes.
- **`settings.yaml`:** the three ConfigMaps the installer generates from its
  flags, and the kubelet credential provider config from
  [ADR 13](0013-ax-on-ate-with-private-images.md).

Argo CD builds the overlay at sync time. The installer still runs once per
new cluster (`mise run ate:install <cluster>`), because it generates Secrets
and sets up Postgres roles, which cannot be in Git.

`ate:export` and `scripts/ate-export.py` are removed.

This replaces the "from then on" part of ADR 12 and the instruction in ADR 13
to run `ate:export` after changing ATE.

## Checks made before the switch

| Check | Result |
|---|---|
| Objects in the build against the export | 70 of 70 |
| Field differences | 0, apart from 44 fields the API server fills in by default (`protocol: TCP`, `fieldRef.apiVersion: v1`) |
| Order of containers, arguments, environment, volumes | identical |
| Server-side dry run against the live cluster | no change to any workload |
| First Argo CD comparison after the push | 70 of 70 Synced, nothing to apply, no pod restarted |
| Managed Argo CD fetching the upstream files from GitHub | works |

## Consequences

- Our settings are 225 lines in two files. Upstream content is no longer
  copied.
- To change ATE, edit the overlay and push. The `ate-system` application (named `ate` when this was written) no longer
  needs to be paused, because the installer is not run for a change.
- An ATE upgrade is: change the tag in every URL, replace the image digests,
  build, review. The installer resolved digests before; now we look them up.
  Whether an upgrade also needs the installer (new Secrets, database
  changes) depends on the release and is not tested.
- Patches address containers by position, to keep upstream's order and so
  restart nothing. If upstream reorders containers, a patch lands on the
  wrong one and the build still succeeds. Review the build output on every
  tag change.
- The `ate.dev/env-hash` annotation on `ate-api-server` is a fixed value.
  The installer computed it to restart the pods when
  `ate-api-server-envvars` changes. After editing that ConfigMap, change the
  annotation by hand.
- The EKS changes now exist twice: here, and in
  `scripts/ate-patch-manifests.py` for the installer's first apply on a new
  cluster. They must be kept equal until the installer run is reduced to
  Secrets and database setup.
- `settings.yaml` holds cluster-specific values (OIDC issuer, snapshot
  bucket). A second cluster needs its own overlay.
- A sync depends on `raw.githubusercontent.com` being reachable. If it is
  not, Argo CD reports a comparison error and changes nothing.
- The Postgres volume claim template is repeated in full, because a
  StatefulSet rejects any change to it.
