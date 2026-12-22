# 1. Record architecture decisions

- Status: Accepted
- Date: 2026-11-10

## Context

This repository provisions a Rancher control plane, EKS clusters, and the
workloads that run on them. The design spans several tools (Terraform,
Terragrunt, Rancher, Fleet, Helm). We need a durable record of why the
pieces fit together the way they do.

## Decision

We record significant architecture decisions as ADRs in `docs/adr/`, one
Markdown file per decision, numbered sequentially (`NNNN-title.md`).

Each ADR has: Status, Date, Context, Decision, Consequences. An ADR that
replaces another is marked `Superseded by NNNN` rather than deleted.

## Consequences

- New contributors can read the reasoning behind the repo layout.
- Changing a recorded decision means writing a new ADR, not editing history.
