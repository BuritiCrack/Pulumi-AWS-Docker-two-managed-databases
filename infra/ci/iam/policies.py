"""Deterministic baseline, not a generated-minimum or runtime completeness claim."""
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPOSITORY = "BuritiCrack/Pulumi-AWS-Docker-two-managed-databases"
ISSUER = "token.actions.githubusercontent.com"
BUCKET = "prestashop-pulumi-state-e16207d96f49-us-east-1"
TAGS = [{"Key": "Repository", "Value": REPOSITORY},
        {"Key": "ManagedBy", "Value": "github-oidc-cicd"}]
VERSION = "2012-10-17"


def load(name):
    return json.loads((HERE / name).read_text(encoding="utf-8"))


def document(statements):
    return {"Version": VERSION, "Statement": statements}


def statement(actions, resources, conditions=None):
    result = {"Effect": "Allow", "Action": sorted(set(actions)), "Resource": sorted(set(resources))}
    if conditions:
        result["Condition"] = conditions
    return result


def coalesce(statements):
    """Union actions only when every other authorization field is identical."""
    grouped = {}
    for item in statements:
        fields = {key: value for key, value in item.items() if key != "Action"}
        fields["Resource"] = sorted(set(fields["Resource"]))
        key = json.dumps(fields, sort_keys=True, separators=(",", ":"))
        actions = [*grouped[key]["Action"], *item["Action"]] if key in grouped else item["Action"]
        grouped[key] = {**statement(actions, fields["Resource"], fields.get("Condition")), **fields}
    return list(grouped.values())


def _validated_subject_prefix(subject_prefix):
    if subject_prefix is None:
        subject_prefix = "repo:" + REPOSITORY
    owner, repository = REPOSITORY.split("/")
    immutable = rf"repo:{re.escape(owner)}@[1-9][0-9]*/{re.escape(repository)}@[1-9][0-9]*"
    if subject_prefix != "repo:" + REPOSITORY and not re.fullmatch(immutable, subject_prefix):
        raise ValueError("invalid OIDC subject prefix")
    return subject_prefix


def _operation_actions(service, modes, mode, sar):
    """Expand declared operations, retaining the graph's SAR variant exclusions."""
    actions = set()
    for kind in (["read"] if mode == "preview" else ["read", "write"]):
        for operation in modes[kind].split():
            for item in sar[service]["operations"][operation]:
                # SAR includes pull-through-cache import variants on normal image
                # reads. This graph creates its own repository, never a cache rule.
                if service == "ecr" and operation in {"BatchGetImage", "GetDownloadUrlForLayer"} and item["Name"] in {
                    "BatchImportUpstreamImage", "CreateRepository", "TagResource"}:
                    continue
                if item["Service"] == service:
                    actions.add(item["Name"])
    # Single-tenant MySQL does not use the RDS multi-tenant Oracle variant.
    actions.discard("CreateTenantDatabase")
    return actions


def _role_statements(actions, role_arns, mode, scopes, boundary):
    """Keep read, boundary, attachment, tagging and PassRole grants separate."""
    reads = {action for action in actions if action.startswith(("Get", "List"))}
    statements = [statement(["iam:" + action for action in reads], role_arns)]
    if mode == "deploy":
        bounded = {action for action in actions - reads
                   if "iam:PermissionsBoundary" in scopes["iam"]["actions"][action]["conditions"]}
        boundary_condition = {"iam:PermissionsBoundary": boundary} if boundary else {}
        statements.append(statement(
            ["iam:" + action for action in bounded - {"AttachRolePolicy", "DetachRolePolicy"}],
            role_arns, {"StringEquals": boundary_condition} if boundary else None))
        statements.append(statement(
            ["iam:AttachRolePolicy", "iam:DetachRolePolicy"], [role_arns[0]],
            {"StringEquals": {**boundary_condition,
                "iam:PolicyARN": "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"}}))
        statements.append(statement(["iam:TagRole", "iam:UntagRole"], role_arns))
        statements.append(statement(
            ["iam:PassRole"], role_arns,
            {"StringEquals": {"iam:PassedToService": "ecs-tasks.amazonaws.com"}}))
    return statements


def _backend_statements(account, mode):
    """Separate backend reads and deploy-only writes, never metadata writes."""
    bucket = "arn:aws:s3:::" + BUCKET
    backend_condition = {"StringEquals": {"s3:ResourceAccount": account}}
    statements = [statement(
        ["s3:GetBucketLocation", "s3:ListBucket"], [bucket], backend_condition)]
    stack_files = [f".pulumi/stacks/prestashop/dev{suffix}"
                   for suffix in [".json", ".json.gz", ".json.bak", ".json.gz.bak"]]
    state_paths = stack_files + [
        ".pulumi/history/prestashop/dev/*", ".pulumi/backups/prestashop/dev/*",
        ".pulumi/locks/organization/prestashop/dev/*"]
    statements.append(statement(
        ["s3:GetObject"], [bucket + "/" + path for path in [".pulumi/meta.yaml", *state_paths]],
        backend_condition))
    if mode == "deploy":
        statements.append(statement(
            ["s3:PutObject", "s3:DeleteObject"], [bucket + "/" + path for path in state_paths],
            backend_condition))
    return statements


def _trust_document(provider, subject_prefix, subject):
    return document([{
        "Effect": "Allow", "Principal": {"Federated": provider},
        "Action": "sts:AssumeRoleWithWebIdentity", "Condition": {"StringEquals": {
            ISSUER + ":aud": "sts.amazonaws.com",
            ISSUER + ":sub": f"{subject_prefix}:{subject}"}}}])


def _managed_policies(account, mode, statements):
    # Customer-managed policies have a 6,144-character document limit. Split at
    # statement boundaries; never weaken a statement to meet a quota.
    chunks = [[]]
    for item in statements:
        candidate = document([*chunks[-1], item])
        if len(json.dumps(candidate, separators=(",", ":"))) > 6144:
            chunks.append([])
        chunks[-1].append(item)
    managed = []
    for index, chunk in enumerate(chunks, 1):
        name = f"prestashop-github-{mode}-{index:02}"
        doc = document(chunk)
        if len(json.dumps(doc, separators=(",", ":"))) > 6144:
            raise ValueError("single statement exceeds managed policy quota")
        managed.append({
            "name": name,
            "arn": f"arn:aws:iam::{account}:policy/prestashop/github-oidc-cicd/{name}",
            "document": doc})
    if len(managed) > 10:
        raise ValueError("rendered policy exceeds attachment quota")
    return managed


def render(account, region, boundary=None, subject_prefix=None):
    subject_prefix = _validated_subject_prefix(subject_prefix)
    operations, sar, scopes, resources = [load(name + ".json") for name in
                                        ["operations", "sar", "scopes", "resources"]]
    provider = f"arn:aws:iam::{account}:oidc-provider/{ISSUER}"
    result = {"provider": provider, "tags": TAGS}
    role_arns = [f"arn:aws:iam::{account}:{suffix}" for suffix in resources["iam"]["role"]]
    for mode, subject in [("preview", "pull_request"), ("deploy", "ref:refs/heads/main")]:
        statements = []
        discovery_reads = []
        unscoped_statements = []
        unscoped_position = None
        for service, modes in operations.items():
            if service == "s3":
                continue  # Backend permissions are separated from application permissions below.
            actions = _operation_actions(service, modes, mode, sar)
            if service == "iam":
                statements.extend(_role_statements(actions, role_arns, mode, scopes, boundary))
                continue
            # All configured ARN types stay within the graph's resource families. Actions
            # which do not support resource scoping must be in a separate '*' statement.
            regional = {"StringEquals": {"aws:RequestedRegion": region}}
            if service == "elasticache" and mode == "deploy":
                discovery_reads.append(statement(["elasticache:CreateReplicationGroup"],
                    [f"arn:aws:elasticache:{region}:{account}:parametergroup:*"], regional))
            scoped, unscoped = [], []
            cloudwatch_statements = []
            for action in sorted(actions):
                # Observed identifier-less discovery authorizes against db:*, not
                # the configured DB ID. Keep this read separate from RDS writes.
                if service == "rds" and action == "DescribeDBInstances":
                    discovery_reads.append(statement(["rds:DescribeDBInstances"],
                        [f"arn:aws:rds:{region}:{account}:db:*"], regional))
                    continue
                metadata = scopes[service]["actions"][action]
                if service == "cloudwatch":
                    # Dashboard ARNs are global; alarms are regional. Never union
                    # the two families across actions with different SAR scopes.
                    for kind in metadata["resources"]:
                        arn_region = "" if kind == "dashboard" else region
                        arn = f"arn:aws:cloudwatch:{arn_region}:{account}:{resources[service][kind]}"
                        cloudwatch_statements.append(statement(["cloudwatch:" + action], [arn], regional))
                    continue
                (scoped if metadata["resources"] else unscoped).append(service + ":" + action)
            statements.extend(coalesce(cloudwatch_statements))
            if scoped:
                arns = []
                for suffixes in resources[service].values():
                    for suffix in suffixes if isinstance(suffixes, list) else [suffixes]:
                        arns.append(f"arn:aws:{service}:{region}:{account}:{suffix}")
                # Logs authorization may require the trailing :* log-group form.
                if service == "logs":
                    arns += [arn + ":*" for arn in arns]
                statements.append(statement(scoped, arns, regional))
            if unscoped:
                if unscoped_position is None:
                    unscoped_position = len(statements)
                unscoped_statements.append(statement(unscoped, ["*"], regional))
        # Keep the combined group at its first occurrence: appending it at the
        # end fragments the statement-boundary packing when a boundary is set.
        # Only resource-less service statements are grouped; scoped grants stay
        # separate, including all IAM and application write resource families.
        if unscoped_position is not None:
            statements[unscoped_position:unscoped_position] = coalesce(unscoped_statements)
        statements.extend(_backend_statements(account, mode))
        trust = _trust_document(provider, subject_prefix, subject)
        # Keep the DB-family exception separate from every non-target grant.
        # Coalescing resource-less statements above preserves the two-policy size
        # contract, not byte-identical chunk contents or statement positions.
        statements.extend(discovery_reads)
        policy = document(statements)
        managed = _managed_policies(account, mode, statements)
        result[mode] = {"name": "prestashop-github-" + mode, "trust": trust,
                        "permissions": policy, "managed_policies": managed}
    return result
