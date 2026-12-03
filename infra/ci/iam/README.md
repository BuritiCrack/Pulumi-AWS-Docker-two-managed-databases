# CI IAM baseline and parent-only bootstrap

This unit supports ODD `github-oidc-cicd.md` T1 / S1–S7 and T9 / S10. It does not provision
GitHub secrets, run Pulumi, deploy application resources, or change LabRole.
Rendering is offline and deterministic; **only `--apply` invokes AWS CLI**.
Python 3.10+ stdlib only; no SDK, installer, login, profile changes, or shell.

## Original application graph and trusted-main risk

By default, application IAM creation/policy mutation does **not** require a new
permissions boundary. The original graph creates execution/task roles even in
labMode, without setting a boundary. S7 defers application changes and additional
boundary hardening; AWS does not mandate that extra boundary for role creation.

**This is not hard least privilege.** Scoped role creation, arbitrary inline/trust
policy updates and ECS PassRole can permit effective privilege escalation through
application tasks. Prefix scoping does not cap an application's effective access.
Only trusted, reviewed main changes may deploy; repository protection/publication
remain separate future work, not configured here. No global AdministratorAccess
or PowerUser policy is attached as a shortcut.

For compatibility, explicit `--app-boundary` retains the previous constrained
rendering and validates the same exact ARN. It is opt-in, NOT a prerequisite for
the original graph. Using it requires separately authorized app integration and
an existing parent-vetted policy; this bootstrap neither creates nor verifies
that boundary's contents. Do not enable it against the unchanged application.

## Public commands (repository root)

Replace angle-bracket placeholders with parent-verified nonsecret values.
`FINGERPRINT` is the lowercase SHA256 of the expected account's 12 ASCII digits,
not a credential or the hash of an access key. Account/fingerprint agreement is
checked even for offline rendering. Region is fixed to the workflow's us-east-1.

Offline render to stdout, no AWS process, file output, or credential discovery:

```text
python -B infra/ci/iam/bootstrap.py --account <ACCOUNT> --account-fingerprint <FINGERPRINT> --profile <EXISTING_PROFILE> --region us-east-1
```

### Explicit OIDC subject prefix (S10)

For the API-observed immutable prefix, the minimal offline invocation is:

```text
python -B infra/ci/iam/bootstrap.py --account <ACCOUNT> --account-fingerprint <FINGERPRINT> --profile <EXISTING_PROFILE> --region us-east-1 --oidc-subject-prefix repo:BuritiCrack@65743671/Pulumi-AWS-Docker-two-managed-databases@1457370075
```

Pass the actual GitHub API-issued `sub_claim_prefix` as configuration. This CLI
never fetches GitHub metadata or reads a JWT. `use_default=true` does **not** imply
legacy subjects when `use_immutable_subject=true`. Omitting the option preserves
legacy `repo:BuritiCrack/Pulumi-AWS-Docker-two-managed-databases`; that same prefix
is also accepted explicitly. Immutable form requires the exact configured owner
and repository names, each followed by `@` and a positive decimal ID without
leading zeros. IDs are supplied by the parent, not verified against GitHub offline.
Empty/foreign/malformed prefixes, wildcards and appended contexts fail with
`IAM bootstrap: invalid OIDC subject prefix` (exit 1, no output or AWS process).

Only `StringEquals.sub` changes: preview appends `:pull_request` and deployment
appends `:ref:refs/heads/main`. Principal, audience and permission policies stay
unchanged. Existing-role trust drift still refuses apply; **there is no automatic
trust migration**. The parent separately owns authorized live subject-only updates.
The observed legacy/immutable mismatch is consistent with the failed federation,
not proof of the historical failed JWT's subject (that JWT was not recovered).
Offline tests do not prove live OIDC integration or a successful Pulumi preview.

Parent-only apply uses the identical arguments (including the prefix when needed) plus:

```text
--apply --output-dir <ABSOLUTE_FRESH_PRIVATE_DIRECTORY> --private-output-confirmed
```

Output parent must already exist and have private ACLs/encrypted storage. Inside
this checkout, choose a fresh child of ignored `infra/ci/iam/.evidence/`;
outside the checkout, output is inherently outside version control. Symlink
ancestors and pre-existing destinations are rejected. Windows ACL privacy is
parent-attested, not proved by Python chmod. POSIX files/directories are created
0600/0700. Never select a shared directory or put output into a GitHub artifact.
Native AWS CLI must already be installed/configured by the parent. Optional
`--aws-cli <EXECUTABLE>` chooses it explicitly; `.cmd`/`.bat` are rejected.
An explicit `.py` transport exists only for synthetic tests, not as a fallback.

## What apply does

1. Validate inputs and offline render; require a private fresh output destination.
2. Call regional STS GetCallerIdentity using the explicit profile and region.
   Require the expected account in both Account and caller ARN. No credential,
   AWS config, DPAPI, encrypted stack config, or application secret file is read
   by this Python program. The parent-invoked AWS CLI uses its normal credential
   resolution; metadata fallback and configured custom endpoints are disabled.
3. Inventory **all** CI objects before the first mutation or journal creation.
   Only explicit IAM `NoSuchEntity` means missing; denied/invalid responses abort.
4. Reuse the exact GitHub issuer/audience provider without changing its audience,
   thumbprints, or tags. Explicit external-management markers reject reuse.
   Untagged compatible shared providers are reused unchanged, never adopted.
5. Existing roles must carry this repository/task's ownership tags, exact trust,
   root path, 3600-second maximum session, and exactly the rendered attachments;
   boundaries, instance profiles, inline policies, foreign attachments and drift
   reject reuse. Existing managed policies require matching ownership/content,
   no foreign user/group/role use, and no boundary use. No overwrite/adoption.
6. Save `before.json` and `rendered.json`; journal every mutation intent/result in
   `journal.json`. Create missing CI provider, CI managed policies, and CI roles;
   attach only those policies. Managed policies split at statement boundaries
   below 6144 characters; at most ten attachments per role. No inline quota bypass.

Partial failures retain backups and a failed journal. There is no automatic
rollback, deletion, overwrite, or retry. A partially created role fails strict
reuse on the next run; the parent must inspect and authorize recovery. A timeout
or interrupted journal intent means outcome unknown: independently inspect it.
Concurrent control-plane modification between inventory and mutation is not
transactionally prevented. The parent must serialize bootstrap ownership.
The CLI never updates a shared provider, uploads GitHub secrets, or manages an
application role/policy itself. CI roles cannot manage these CI IAM objects.

## Policy provenance and scope

- `operations.json`: declared graph lifecycle/read operation inventory, including
  provider availability-zone lookup, ECS/ECR/Docker, and current labMode=true.
- `sar.json`: original extracted official API-to-AuthorizedActions records for 182
  operations, with original full-document SHA256 per service. Manual ELB and
  observability supplements below are recorded separately, not covered by those hashes.
  Original source pattern:
  `https://servicereference.us-east-1.amazonaws.com/v1/<service>/<service>.json`.
  This is the official machine Service Authorization Reference, not account APIs.
- `scopes.json`: relevant official action/resource/condition metadata.
- `resources.json`: declarative application ARN families; `policies.py` renders
  one baseline, not a fabricated generated-minimum policy. Pulumi IaC is excluded
  from SDK-source Autopilot inputs; no runtime SDK source/Terraform plan exists.

Application reads and backend reads/writes are separate statements. Preview has
no application writes, IAM mutations, ECR authorization/push, or backend writes.
It models Secrets Manager GetSecretValue because provider resource refresh may
need version contents; tests never invoke that API (the fake rejects it).
These are potential reads of the three named secrets, not permission to upload
secrets to GitHub. Pulumi's encrypted checkpoint read is separately scoped.

Deployment includes application lifecycle actions, ECR image upload/delete, and
backend stack checkpoint/history/backup/lock writes. It excludes metadata writes,
old-version deletion, bucket management, KMS administration, CI-role mutation,
managed Administrator/PowerUser/ReadOnlyAccess, and all wildcard action names.
PassRole is limited to shop-execution/task role ARNs and ecs-tasks.amazonaws.com.
The execution managed-policy attachment is limited to the AWS ECS execution policy.
IAM inline/trust modifications and creation target only those application roles.
No boundary condition is imposed by default; the trusted-main risk above remains.
There is no permission to remove/change a boundary or mint managed policies.

SAR variant exclusions are deliberate: ECR pull-through-cache import/create/tag
variants on image reads are not used; RDS multi-tenant Oracle CreateTenantDatabase
is not MySQL; optional S3 Object Lambda, ACL, retention, tagging and historical
version actions are not used. RDS optional PassRole variants have no corresponding
role in this graph; only actual ECS passing is allowed. These exclusions are not
silent missing action guesses. The original SAR mappings remain inspectable.

Named resources use account/region and shop prefixes (explicit MySQL dev ID,
ECS task family shop). EC2/EFS generated IDs are unknown before creation: ARN
identifier wildcards remain within the selected graph resource types/account/
region. These are a coarser baseline, not tag-isolated protection of unrelated
same-account networks/filesystems. Resource-less Describe/List/provider calls,
ECR authorization, and ECS DeregisterTaskDefinition require Resource `*`; those
statements retain aws:RequestedRegion. No `service:*` actions are emitted.
Default service parameter groups are graph dependencies, not managed here; the
ElastiCache creation authorization exception below does not permit modifying them.

### Evidenced RDS discovery exception (S1–S2)

Human request (verbatim): "Continua con el fix, y amplia la politica, ademas revisa que no hayan casos similares para que no vuelva a fallar el deploy por algo similar."

The 2026-11-26T07:04:00Z CloudTrail event showed deployment-role
`rds:DescribeDBInstances` without a DB identifier, denied against `db:*`.
Both preview and deploy now render that single read action separately against
`arn:aws:rds:<REGION>:<ACCOUNT>:db:*`, retaining `aws:RequestedRegion` and the
configured account/us-east-1. This also covers the named DB. No other action,
write scope, trust, backend permission or declarative resource family changes.
The generic SAR renderer remains the default; this is not global Resource `*`.

The finite current-read audit found no other evidenced correction: ordinary
pinned Terraform AWS v6.0.0 RDS subnet-group, EFS filesystem and ElastiCache
cluster lookups pass identifiers. ELB, log-group, task-definition, DB-engine-version
and orderable-option discovery reads already use resource-less statements;
ECS conditional reads and ECR repository scopes stay unchanged. Parameter-group
and other discovery paths remain uncertain. The exact Pulumi AWS 7.24 bundled
provider source path was not proven; the event establishes the request, not its
internal caller. This does not guarantee future deployments cannot fail.

Preview planning passed but update failed; resources may be partially provisioned.
No deployment retry or live IAM update is performed here. Existing managed-policy
drift still refuses bootstrap apply; the parent separately owns any guarded
policy-version update, live readback and deployment decision. To retain exactly
two managed policies per role within 6144 characters each, resource-less service
statements are grouped only when Effect, Resource and Condition match exactly;
only their action sets are combined. Scoped statements, including the separate
RDS grant, are not merged into that group. This changes statement placement and
chunk contents, not non-target permissions. Without grouping, the no-boundary
deploy rendering would require a third, target-only policy. The pre-change
boundary-enabled deploy baseline already had three policies; the required
interface now uses deploy-01/02 in both boundary modes, preserving all grants.

Offline CLI tests pin complete non-target per-action/effect/resource/condition
grants, trust, backend, policy names/ARNs and other bundle metadata against
pre-change public-CLI fingerprints for all four legacy/immutable-prefix and
boundary-present/omitted configurations. The baseline normalization accounts
explicitly for the authorized boundary-enabled three-to-two attachment change;
no other non-permission metadata is excluded. Tests check two policies per role,
size limits, the whole target grant and named DB coverage. They do not promise
byte-identical chunks, verify live policies or establish deployment success.

### Evidenced ELB capacity read (elb-capacity-read S2–S3)

The deployment denial evidences only
`elasticloadbalancing:DescribeCapacityReservation`. The official
[ELBv2 authorization table](https://docs.aws.amazon.com/service-authorization/latest/reference/list_elbv2.html#elbv2-DescribeCapacityReservation)
classifies it as **Read**, with no resource types or action-specific condition
keys; the [API reference](https://docs.aws.amazon.com/elasticloadbalancing/latest/APIReference/API_DescribeCapacityReservation.html)
identifies the matching operation. Its one-action mapping is a manual supplement
in `sar.json`, with both sources recorded in `supplemental_sources`; the original
machine-document hashes and all other metadata are retained, not refreshed.
`scopes.json` records Read classification and empty resources/conditions.

Only deploy receives this Allow on Resource `*`, retaining the global
`aws:RequestedRegion = us-east-1` condition. The existing `write` inventory bucket
means deploy-only operations, not AWS Write classification (it already includes
ECR GetAuthorizationToken). Keeping the new Read there preserves the entire
preview bundle; no preview denial was evidenced. No ModifyCapacityReservation
or other grant is added. Renderer, bootstrap and fake transport are unchanged.

Public-CLI tests cover all four boundary/prefix configurations, pin the entire
preview and complete non-target grants/trust/backend/metadata against pre-change
fingerprints, and retain two named policies per role within 6144 characters.
The prior RDS fingerprints remain unchanged: their normalization now excludes
this separately verified ELB addition, the exact cache creation grant below, and
the original RDS target.
Tests use fresh synthetic children of the explicitly authorized container
`C:/Users/jmbur/AppData/Local/Temp/gptBKFWX/gentle-elb-capacity-check01`, selected
through TMP/TEMP/TMPDIR before Python starts, and remove their children in teardown.
This source fix does not update live IAM or prove deployment success. Independent
verification and guarded policy-version updates remain parent-owned; no deployment
retry is authorized.

### Evidenced ElastiCache creation dependency (cache-parameter-group S1–S4)

The observed `CreateReplicationGroup` denial requires authorization against
`arn:aws:elasticache:us-east-1:<ACCOUNT>:parametergroup:*`, not only the already
allowed `parametergroup:default.redis7`. Deploy now receives a separate Allow
for **only `elasticache:CreateReplicationGroup`** on that parameter-group family,
within the configured account and region, with
`StringEquals: aws:RequestedRegion = us-east-1`. The generic service resource
union and every original grant (including this action's old resources) remain
intact. No other action receives the family wildcard; preview stays unchanged.

Public-CLI tests cover all four boundary/prefix configurations, preserve two
existing policy names per role and the 6144-character limit, and pin all original
grants/trust/backend/metadata. Prior RDS and ELB fingerprints remain unchanged:
normalization excludes only the exact new action/effect/resource/condition grant,
not the whole creation action. A temporary four-configuration differential also
compares against the pre-change public-CLI output, including the whole preview.
Tests select the explicitly authorized container
`C:/Users/jmbur/AppData/Local/Temp/gptBKFWX/gentle-cache-parameter-check01`
through TMP/TEMP/TMPDIR before Python starts; synthetic test children are removed
in teardown. No live AWS/GitHub API, deployment or publication is performed by
this fix. Independent verification and any guarded live IAM policy-version
update remain parent-owned and do not authorize a deployment retry.

## Observability lifecycle additions

Source-only: a parent-authorized live IAM policy update is still required before
an authorized shop deployment. Bootstrap refuses drift; it does not migrate the
existing policies automatically. Nothing here executes that update or a deploy.

- CloudWatch dashboard: `GetDashboard` in preview/deploy; `PutDashboard` and
  `DeleteDashboards` deploy-only. ARN is **region-empty**
  `arn:aws:cloudwatch::<ACCOUNT>:dashboard/shop-*`.
- Alarms: `DescribeAlarms` and `ListTagsForResource` in both modes;
  `PutMetricAlarm`, `DeleteAlarms`, `TagResource`, `UntagResource` deploy-only,
  regional `alarm:shop-*`. Dashboard and alarm resource families are never unioned.
  No metric/query/console-reader permissions are added to CI just to view widgets.
- Redis delivery: only the five [documented permission-only actions](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/Log_Delivery.html):
  `GetLogDelivery`/`ListLogDeliveries` in both modes, with create/update/delete
  deploy-only. AWS SAR supplies no resource type, so Resource `*` is unavoidable;
  every grant retains the existing `aws:RequestedRegion = us-east-1` condition.
- Named MySQL error logs: existing Logs lifecycle/tag/retention grants additionally
  cover only `/aws/rds/instance/shop-mysql-dev/error` (plain and trailing `:*`
  forms). Redis engine logs fit the existing `shop-*` family. No generic service
  union is broadened beyond those explicitly needed log groups.

### Renderer responsibilities

`policies.py` keeps the public `render(account, region, boundary=None,
subject_prefix=None)` entry point and bundle shape. Private helpers validate the
subject prefix, expand operation actions with the existing variant exclusions,
build application-role and backend statements, construct trust, and pack managed
policies. The render loop retains service scoping and discovery exceptions in
catalog order. All helpers reuse `document` and `statement`; `coalesce` remains
the only exact-field action-union implementation. Resource-less statements stay
at their first occurrence, and discovery grants remain after backend statements.
The offline CLI characterization pins the complete bundle in all four
boundary/subject-prefix configurations, including statement order and fragment
packing, without grant normalization or runtime Git-history access.

`operations -> SAR -> scopes -> policies` remains the pipeline. Manual, bounded
supplements cite the official [CloudWatch authorization table](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudwatch.html)
and [Logs authorization table](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudwatchlogs.html).
Original extracted mappings, full-document hashes and ELB provenance are retained;
no new machine-document hash is claimed for these supplements. New CloudWatch
statements reuse the existing exact-field coalescing helper; all other statement
shapes and the 6144-character statement-boundary packer remain unchanged.
Preview retains policies 01/02; deploy retains 01/02 and adds 03 in all four
boundary/prefix modes. Even maximal exact-field coalescing measured 12613 total
characters for boundary-enabled deploy, exceeding two documents' combined 12288
limit before document overhead. The parent authorized the existing packer's third
policy rather than wildcard widening, grant removal or a quota increase. Native
attachment limits and every per-policy size assertion remain enforced. Old
complete grant/trust fingerprints are preserved after
removing only independently asserted observability additions. RDS discovery,
ELB capacity read and the CreateReplicationGroup parameter-family exception
remain separately pinned. Tests are synthetic/public-CLI only and use the caller's
isolated TEMP/TMP directories, removing their own fixture children on teardown.
Console access, service-linked roles and native delivery success remain separate
operator/deployment prerequisites; no live validation is claimed.

## Preview backend evidence (pinned Pulumi 3.212.0)

Public upstream base: `https://github.com/pulumi/pulumi/blob/v3.212.0/pkg/backend/diy/`.
`backend.go` was downloaded directly. Parent verified the following remaining
source through a separate TLS-verifying researcher after this host's public
GitHub directory API failed issuer verification (no retries/trust bypass):

- `backend.go`: Preview -> apply(DryRun=true), no Lock; preview has no snapshot
  manager and skips addToHistory/backupStack. Update, unlike Preview, locks.
- `meta.go:43–105`: ensurePulumiMeta returns existing metadata without writes.
  Missing metadata initializes the layout and may WriteTo; `107–130` writes
  `.pulumi/meta.yaml` for v1. Missing metadata must fail closed for CI preview.
- `state.go:35–89`: newUpdate -> getTarget loads the snapshot/tags. Checkpoint
  persistence (`143–215`) and history persistence (`450–484`) are not this path.
- `lock.go:103–125`: Lock writes a lock object, but ordinary Preview does not call it.

Parent must confirm existing initialized metadata and project-scoped dev layout
before enabling CI. Policies scope the canonical bucket declared in Pulumi.yaml:
metadata plus prestashop/dev checkpoint/history/backup/lock paths. Bucket listing
is allowed for Pulumi discovery (names only); object reads exclude other stacks.
Neither role can initialize missing metadata, migrate state, or manage the bucket.
Parent-relayed Docker 4.10.0 evidence: image.ts:184 defaults buildOnPreview=false;
provider.go:367–379,444–457,766–768 and image.go:308–321 skip preview build/push.
This does not prove every plugin/version variant read-only or runtime completeness.
No real preview/up, provider call, policy simulation, or OIDC execution was run.
Service-linked roles and AWS-managed service dependencies must already exist;
this baseline cannot create them. labMode=false changes require another review.

## Local runcheck

```text
python -B -m unittest discover -s infra/ci/iam/tests -p "test_*.py"
python -B infra/ci/iam/bootstrap.py --help
```

Tests use public CLI subprocesses with `tests/fake_aws.py`, native argv, and fresh
system temporary directories removed by teardown. Rejected preflights assert
exact exit/stdout/stderr, unchanged fixture bytes/mutation counters, and no journal.
No real AWS/GitHub executable or credential/config/secret files are used.

The S7 simplification changes only CLI optionality, IAM conditions, regression
checks and these instructions; existing SAR evidence/mappings are retained rather
than regenerated or minified. Exact pre-simplification bytes and SHA256 manifest
are preserved in ignored `.evidence/pre-simplification/` (no credentials/config).

Original-unit review slicing proposal (>400 authored lines, no commits made): policy data,
renderer and policy/input tests with these usage/provenance sections; then guarded
bootstrap, fake transport, ownership/journal tests and apply/recovery sections.
Keep tests/docs with each behavior; machine-extracted SAR data is separately reviewable.
