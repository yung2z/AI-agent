# Application plan implementation status

## Verification checkpoint — 8 November 2026

Full Cloud.ru publication remains incomplete. The service account
`deployment-agent` consistently receives HTTP 403 when listing PostgreSQL
clusters. Operator intervention is required to correct service access.

- Automated checks passed with 207 tests, typecheck and build. Six optional
  external checks are skipped by default.
- The GitHub project `HugoDF/express-postgres-starter` passed Railpack build,
  its own tests, migration against disposable PostgreSQL, and local HTTP checks.
  Its older XO dependency required Node.js 22. The resulting runtime was verified
  as Node.js 22.23.4.
- Actual Compute requests confirmed that `cloud_init` requires Base64-encoded
  UTF-8 and is mutually exclusive with `image_metadata`. The client was fixed.
- Two test VMs reached running state. TCP 22 remained unreachable with both custom
  bootstrap and the provider image's default bootstrap, despite a ready interface,
  public IP and assigned SSH security group. The cause remains unresolved.
- Both test VMs, boot disks and public IPs were deleted and their absence verified
  through provider GET responses. The web security group and published application
  image remain available for continuation.
- Attachment identities persist before subsequent polling. Read-only transient
  checks retry within limits. Cleanup waits for an already-deleting VM.
- Remaining acceptance checks cover Cloud.ru new/existing PostgreSQL, SSH
  bootstrap, the public application and DB routes, rendered-site verification,
  and completion/recovery through those cloud stages.

The goal is blocked on access and VM reachability. No full-readiness claim has
been made. Resume the same deployment after these external conditions change.

Updated 8 November 2026. This records implemented behavior and remaining limits;
it does not claim a successful live VM/PostgreSQL deployment. A parent-agent
Cloud.ru verification is in progress. No Vault or Cloud.ru Secret Management
integration is included.

## Implemented

- Source inspection gathers bounded, non-secret dependency evidence from
  manifests, Compose files, and configuration names. PostgreSQL package evidence
  is weak; explicit Compose PostgreSQL or connection configuration is stronger.
- A deterministic application plan preserves the current single HTTP service
  path when extra services are not indicated. Compose with multiple services is
  detected and warned about, but is not executed.
- The interactive CLI offers existing or managed PostgreSQL when evidence is
  probable or explicit. Non-interactive runs must specify the database choice in
  the deployment settings JSON. Both database paths use a VM; Container Apps is
  not selected for them.
- Managed infrastructure is pinned by the owner configuration file to one
  project, subnet, zone, VM flavor/image/disk, and PostgreSQL specification.
  Provider responses are checked against the configured resource properties.
  Deployment policy limits projects, registries, and monthly estimates; missing
  tariff lines block approval. The review shows estimated charges and assumptions
  before image publication or resource creation.
- Resource intent and IDs are recorded in a durable job journal. Provisioning
  creates PostgreSQL before the VM and reconciles uncertain creates by job
  ownership. Runtime credentials are omitted from plans, reports, and journals;
  interactive secrets are collected separately. Existing-database values are
  requested as hidden runtime input. Managed PostgreSQL credentials are generated
  and kept in a locally protected job file so retries reuse them.
- VM bootstrap uses pinned SSH host keys and sends runtime settings over SSH
  standard input. Migration intent is durably marked before execution. An
  interrupted migration is stopped for manual review instead of being rerun.
- `infrastructure-status`, `infrastructure-resume`, and
  `infrastructure-cleanup` commands support reconciliation. Cleanup removes a
  verified VM and its recorded attachments while preserving PostgreSQL data.
- Deployment source input is limited to a local project directory or a GitHub
  repository URL. It does not accept free-form instructions as a project source.
- Focused tests cover source evidence, plan creation, API payload/ownership
  checks, cost parsing and estimates, journal recovery, CLI routing, cancellation,
  secret redaction, and migration retry behavior. Recent targeted checks and
  TypeScript build pass; consult the parent run for the full-suite result.

## Remaining limits

- Multi-service execution is available through the local Compose and local
  Kubernetes targets. Cloud VM orchestration for multiple services and
  persistent object storage remain separate work. See `deployment.md`.
- PostgreSQL selection is offered interactively only when evidence is probable
  or explicit. Weak package evidence does not automatically add a database.
- Monthly estimates are approval limits, not hard provider billing caps. Actual
  traffic and provider charges can differ from estimates.
- A live VM/PostgreSQL deployment has not yet been confirmed in this document.
  Provider lifecycle, public HTTPS, recovery, and cleanup still need the parent
  agent's live verification.

## Owner configuration

Copy [`../examples/cloudru-infrastructure.example.json`](../examples/cloudru-infrastructure.example.json),
replace every example UUID and capacity with values verified in the target
Cloud.ru project, then set `CLOUDRU_INFRASTRUCTURE_FILE` to the local file path.
The managed PostgreSQL option requires the `postgres` object, including its
database name, product type, compute/storage sizing, and optional dedicated WAL storage (Business only). Keep this file
owner-controlled; do not derive it from repository contents or model output.

## Verification boundary

Cloud API clients were implemented against the locally saved official Compute
and PostgreSQL OpenAPI specifications and checked with mocked API tests. Those
checks establish request/response handling, not provider-side success. No Vault
work, commits, or unapproved cloud writes are part of this implementation.
