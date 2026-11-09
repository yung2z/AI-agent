# Security boundaries

The agent includes a CLI analyzer, advisory planner and a local Docker deployment
pipeline for HTTP projects built by Railpack. There is no deployment, shell,
file-write, MCP, or Cloud.ru tool available to the LLM. The operator's `deploy`
command builds an immutable snapshot, asks for approval, then runs a fixed
publication workflow. `cloudru-check` remains read-only.

## Enforced in code

- The planner accepts a bounded schema of project facts: enum-valued technologies,
  booleans and numeric runtime versions. Unknown fields, README prose, scripts,
  raw tool logs and preliminary explanations are not forwarded to the planner. Invalid known values
  fail before an API request. Retry feedback contains allowlisted error codes.
- The system message treats project facts as untrusted. This instruction is a
  secondary defense; the schema and absence of executable tools are the boundary.
- Model output has size, depth and entry limits. Terminal controls, bidi overrides
  and exact matches for configured secrets are blocked before candidate output
  enters graph state. Encoded or transformed secret detection is not guaranteed.
- A strict deployment-plan schema rejects command/tool fields. Plans are advisory,
  never executed. At most two planning attempts are made, including the first.
- API bodies are limited to 1 MiB; model output to 64 KiB; planning input to 32 KiB.
  Network requests have deadlines. HTTP redirects are rejected when sending keys.
- Production model configuration accepts only the documented Cloud.ru/GigaChat
  HTTPS endpoints. Global TLS bypass and GigaChat's TLS bypass are rejected.
  GigaChat's additional CA roots are scoped to that HTTPS client.
- Railpack receives no LLM/cloud credentials via its environment. Linux/WSL child
  environments ignore global mise configuration and enable paranoid mode.
- Local project preflight refuses symlinks/junctions, special files, mise and
  Railpack customization, nonnumeric version files, and dangerous package-manager
  or engine selectors. Manifest reads are bounded and verify opened-file identity.
  Directory scanning is bounded (10000 entries, depth 24), excluding dependency,
  build, Git and agent cache directories. These checks intentionally refuse some
  legitimate projects rather than running their custom analyzer configuration.
- `.dockerignore` excludes local credentials, caches and private key formats from
  the default future Docker build context. Do not treat extension checks as DLP.
- The analyzer uses UID 1000, read-only root, dropped capabilities,
  no-new-privileges, CPU/memory/PID limits and bounded tmpfs storage.
  The deployment builder is a separate rootless BuildKit 0.34.2 per job, pinned
  by digest, using Railpack 0.43.0's matching frontend. It has no privileged flag,
  host mounts, host Docker socket, published API ports or shared job cache.
  Rootless BuildKit requires unconfined seccomp/AppArmor/systempaths and retains
  its process sandbox. These exceptions do not apply to analyzer/runtime probes.
  Rootless fuse-overlayfs uses `/dev/fuse` in the builder only. Its executable tmpfs
  is bounded by the builder's storage and memory limits. The analyzer has no device.
  Full Railpack builds have network access and execute npm install hooks/native
  code. The former offline LocalDockerRunner remains only as a legacy adapter/test;
  its stronger offline claims do not describe the new deployment builder.
- Source archives are extracted as fresh regular files with traversal/link/size
  checks. The resulting app image is exported by BuildKit and loaded into Docker;
  its filesystem is not extracted/executed on the agent host. An isolated nonroot,
  read-only container without external networking tests HTTP readiness. A separate
  trusted probe joins its network namespace, so static images need no Node binary.
- Runtime settings have a strict schema and fixed resource profiles. Agent keys,
  loader variables and Docker/BuildKit/mise settings are forbidden as app env.
  Runtime values are not directly included in model prompts, job.json or approval reviews; only
  names are shown. A temporary runtime.env is removed during cleanup. VITE_ and
  REACT_APP_ values are public compile-time configuration and must not hold secrets.
  Build logs are bounded, untrusted local artifacts, never model instructions.
- Diagnostics are a separate advisory request with an 8 KB redacted log excerpt.
  Agent/runtime secret values, URL passwords, authorization values and terminal
  controls are filtered. This is not a guarantee against arbitrary committed or
  obfuscated secrets. Diagnostic output has a strict action schema and no commands,
  patches, tariff, project, budget or test-disable capability. A user must choose
  repairs. Execution stops before waiting for diagnosis. Rebuilds use the immutable
  snapshot, retain tests, and share the job deadline and owner retry limit.
  If application runtime env is configured, runtime logs and runtime-derived
  measurements are withheld from the external model entirely (to avoid relying
  on detecting arbitrary transformed secrets). Startup facts remain local.
  Model calls share an AsyncLocalStorage request/money budget and the abort signal.
  Before a paid call, a conservative byte-to-token input bound plus the 2000-token
  output cap is reserved at an owner-verified rate (24-hour freshness). Unknown
  paid pricing denies the call. Ultra/PERS zero cash pricing requires checking the
  provider's current Freemium-only documentation; no paid-model fallback or token
  purchase is implemented. This does not promise remaining free entitlement.
- Price catalogs come from fixed official HTTPS sources. Parsing checks exact SKU
  names, units, effective dates and price/VAT consistency. Missing/stale prices
  fail closed. Integer arithmetic calculates scenarios; unpriced components and
  unverified free-tier balances are explicit, never assumed zero. The monthly
  owner limit covers per-deployment CPU/RAM/storage estimates, not the entire
  account bill, network traffic or unknown LLM/external-service costs.
- Owner deployment policy is read outside repository/model inputs. Project,
  registry, profiles and infrastructure budget are checked before publication.
  Approval receives a copy of the quote; tariffs and policy are checked again.
  Approval hashes bind source snapshot, job, settings, tariff schedule and policy.
- Infrastructure operations are confined to a configured project/registry and
  unique task names. Publishing requires approval or explicit `--yes`. Cloud health
  checks reject internal IPs and pin the resolved address while checking TLS.
- Crash recovery records publication/create intent before network writes, cleans
  owned services/images on failure and reports cleanup failures. Successfully
  deployed apps require explicit deletion. Local images can be deleted with
  deploy-cleanup. An independent cloud janitor is not implemented yet.
- Vitest discovers only the agent's own tests directory, never downloaded project
  tests or example tests on the host.

## Docker / Cloud.ru deployment requirements

The local Docker runner is implemented for a closed MVP. These are additional
requirements for a future public Cloud.ru service. There is no CloudruVmRunner,
public multi-user API or production orchestrator container image yet.

1. Run the orchestrator as an unprivileged user, with a read-only root filesystem,
   dropped Linux capabilities and `no-new-privileges`. Use writable temporary
   storage with explicit CPU, memory, PID, disk and execution-time limits.
2. Inject secrets at runtime using the platform's secret settings. Never bake
   `.env` into an image, pass credentials to the LLM, mount the host home directory
   or attach a privileged Docker socket to the agent.
3. Scan and build untrusted repositories in separate disposable workers with no
   agent/cloud/LLM secrets mounted or inherited. Restrict their network egress.
   A container running both the orchestrator and hostile build code shares its
   mounted secrets and is not sufficient isolation. WSL is not a sandbox either.
4. Do not grant a model arbitrary command execution or Cloud.ru API access. A
   future executor must accept typed operations, fixed project/registry scope,
   bounded resources and explicit permissions outside model-controlled data.
   A JSON-valid plan alone is not permission to spend money or change resources.
5. Use a separate service account scoped to the test project. Keep model-provider
   and infrastructure credentials separate. Limit concurrent resources and
   provide teardown; IAM roles do not enforce a monetary budget.
6. Authenticate and authorize any future HTTP interface, isolate per-user workspaces,
   and set request/concurrency limits before exposing it publicly.

Local preflight and ordinary Docker are defense in depth, not a guarantee against
parser or kernel exploits. Use selected, stable projects for the closed MVP.
Explicit legacy --wsl/--railpack-path analysis runs outside Docker and must only be
used with trusted local checkouts. Arbitrary hostile repository scanning/building
in a public service remains unsupported until disposable VM workers are implemented.

## Runtime and verification

Use a current patched Node.js release from a supported line. The minimum versions
recorded after the 2026-10-21 security release are 22.23.4, 24.22.1 and 26.12.1.
`engines` and `.nvmrc` specify this baseline; they do not update the host runtime.

Run `npm ci`, `npm audit`, `npm run typecheck`, `npm test` and `npm run build`.
Regression tests use mocked providers, malicious metadata, response bodies,
symlinks and unsafe project configs. They do not prove that a live LLM will resist
every semantic prompt injection or that Cloud.ru permissions include safe writes.

Verification includes real Railpack/BuildKit builds and HTTP readiness for
examples/node-http and examples/react-vite. Browser verification covered React
rendering, interaction, a nested SPA route and a public compile-time variable.
The gated Railpack integration test proves absence of agent credentials/control
sockets and failure-before-publication when project tests fail. The legacy runner
also has an offline network isolation test. Live Cloud.ru image push, service
creation, public HTTPS readiness and registry artifact deletion have been verified
using public React/Vite and Express GitHub projects. Ownership/rollback edge cases
remain covered by mocks. Runtime API payloads omit the platform-reserved PORT env
and use valid container names. Cloud.ru's exact 499 not-found reason is handled
without treating other 499 cancellations as absence.
VPN fake-IP fallback is restricted to containerapps.ru and a fixed HTTPS resolver;
its results still undergo public-IP validation and TLS destination pinning.
npm audit reported zero known dependency vulnerabilities. The host reported
Node.js 22.22.2; upgrading the host and keeping Docker Desktop patched remain required.

## Sources reviewed on 2026-11-05

- [OWASP prompt injection defenses](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html)
- [OWASP agent security](https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html)
- [Node.js security threat model](https://github.com/nodejs/node/blob/main/SECURITY.md)
- [Node.js October 2026 security release](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)
- [Railpack and mise configuration](https://railpack.com/config/mise)
- [Railpack BuildKit integration](https://railpack.com/platforms/running-railpack-in-production/)
- [BuildKit rootless container requirements](https://github.com/moby/buildkit/blob/master/docs/rootless.md)
- [BuildKit 0.34.2 security fixes](https://github.com/moby/buildkit/releases/tag/v0.34.2)
- [mise paranoid mode and settings](https://mise.jdx.dev/configuration/settings.html)
- [GigaChat certificates](https://developers.sber.ru/docs/ru/gigachat/certificates)
