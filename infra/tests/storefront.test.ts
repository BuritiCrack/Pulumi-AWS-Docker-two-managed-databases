import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
const resources: pulumi.runtime.MockResourceArgs[] = [];
const registrations: pulumi.ResourceTransformationArgs[] = [];
pulumi.runtime.setMocks({
  newResource: args => { resources.push(args); return { id: args.name + "-id", state: {
    ...args.inputs, arn: "arn:aws:mock:" + args.name, name: args.name,
    arnSuffix: args.type.includes("targetGroup") ? "targetgroup/shop/123" : "app/shop/456",
    dnsName: "shop.example.test", repositoryUrl: "123.dkr.ecr.us-east-1.amazonaws.com/shop",
    imageName: "shop@sha256:test", repoDigest: "shop@sha256:test",
  } }; },
  call: args => args.token.includes("getAuthorizationToken")
    ? { authorizationToken: "QVdTOnRlc3Q=", proxyEndpoint: "https://123.dkr.ecr.us-east-1.amazonaws.com", userName: "AWS", password: "test" }
    : args.inputs,
}, "prestashop", "test", false);
test("Storefront restricts ingress, injects secrets, persists files and avoids concurrent installers", async () => {
  const { Storefront } = await import("../components/storefront");
  const shop = new Storefront("shop", {
    vpcId: "vpc-test", publicSubnetIds: ["public-a", "public-b"],
    dataSubnetIds: ["data-a", "data-b"], applicationSecurityGroupId: "sg-app",
    databaseHost: "mysql.internal", databaseName: "prestashop", databaseUser: "prestashop_admin",
    databasePasswordSecretArn: "arn:aws:secretsmanager:db", cacheHost: "redis.internal",
    cacheTokenSecretArn: "arn:aws:secretsmanager:redis", adminEmail: "admin@example.test",
    adminPassword: pulumi.secret("AdminPassword123!"), allowedCidrs: ["203.0.113.4/32"],
    region: "us-east-1", labMode: true,
  }, { transformations: [args => {
    registrations.push(args);
    return undefined;
  }] });
  await new Promise(resolve => shop.serviceName.apply(resolve));
  assert.equal(await new Promise(resolve => shop.loadBalancerArnSuffix.apply(resolve)), "app/shop/456");
  assert.equal(await new Promise(resolve => shop.targetGroupArnSuffix.apply(resolve)), "targetgroup/shop/123");
  assert.equal(await new Promise(resolve => shop.fileSystemId.apply(resolve)), "shop-id");
  assert.equal(await new Promise(resolve => shop.logGroupName.apply(resolve)), "shop");
  const service = resources.find(r => r.type === "aws:ecs/service:Service")!;
  assert.equal(service.inputs.desiredCount, 1);
  assert.equal(service.inputs.deploymentMaximumPercent, 100);
  assert.equal(service.inputs.deploymentMinimumHealthyPercent, 0);
  assert.equal(service.inputs.networkConfiguration.assignPublicIp, true);
  const task = resources.find(r => r.type === "aws:ecs/taskDefinition:TaskDefinition")!;
  const container = JSON.parse(task.inputs.containerDefinitions)[0];
  assert.deepEqual(container.secrets.map((s: { name: string }) => s.name).sort(), ["ADMIN_PASSWD", "DB_PASSWD", "REDIS_AUTH"]);
  assert.equal(container.environment.some((e: { name: string }) => /PASSWD|AUTH/.test(e.name)), false);
  // Keep persistent shop files on the original encrypted, IAM-authorized EFS root.
  assert.deepEqual(container.mountPoints, [
    { sourceVolume: "shop", containerPath: "/var/www/html", readOnly: false },
    { sourceVolume: "symfony-cache", containerPath: "/var/www/html/var/cache", readOnly: false },
  ]);
  const filesystem = resources.find(r => r.type === "aws:efs/fileSystem:FileSystem")!;
  const access = resources.find(r => r.type === "aws:efs/accessPoint:AccessPoint")!;
  assert.deepEqual(task.inputs.volumes, [
    { name: "shop", efsVolumeConfiguration: {
      fileSystemId: filesystem.name + "-id", transitEncryption: "ENABLED",
      authorizationConfig: { accessPointId: access.name + "-id", iam: "ENABLED" },
    } },
    { name: "symfony-cache" },
  ]);
  assert.deepEqual(access.inputs.posixUser, { uid: 0, gid: 0 });
  assert.deepEqual(access.inputs.rootDirectory, {
    path: "/prestashop", creationInfo: { ownerUid: 33, ownerGid: 33, permissions: "0775" },
  });
  assert.equal(filesystem.inputs.encrypted, true);
  // Storage isolation must not change installation, health, secrets or capacity.
  assert.deepEqual(Object.fromEntries(container.environment.map((e: { name: string; value: string }) => [e.name, e.value])), {
    DB_SERVER: "mysql.internal", DB_NAME: "prestashop", DB_USER: "prestashop_admin", DB_PORT: "3306",
    PS_DOMAIN: "shop.example.test", PS_INSTALL_AUTO: "1", PS_ERASE_DB: "0", PS_INSTALL_DB: "0",
    PS_DEV_MODE: "0", PS_ENABLE_SSL: "0", PS_FOLDER_ADMIN: "backoffice", ADMIN_MAIL: "admin@example.test",
    REDIS_HOST: "redis.internal", REDIS_PREFIX: "shop:",
  });
  assert.deepEqual(container.secrets.map((s: { valueFrom: string }) => s.valueFrom), [
    "arn:aws:secretsmanager:db", "arn:aws:secretsmanager:redis", "arn:aws:mock:shop-admin",
  ]);
  assert.equal(task.inputs.cpu, "512");
  assert.equal(task.inputs.memory, "1024");
  assert.equal(task.inputs.ephemeralStorage, undefined);
  assert.equal(service.inputs.healthCheckGracePeriodSeconds, 1800);
  assert.deepEqual(service.inputs.deploymentCircuitBreaker, { enable: true, rollback: true });
  const target = resources.find(r => r.type === "aws:lb/targetGroup:TargetGroup")!;
  assert.deepEqual(target.inputs.healthCheck, { path: "/health.php", matcher: "200", interval: 60, timeout: 10 });
  const ingress = resources.find(r => r.type === "aws:ec2/securityGroupRule:SecurityGroupRule")!;
  assert.equal(ingress.inputs.fromPort, 80);
  assert.equal(ingress.inputs.securityGroupId, "sg-app");
  assert.ok(ingress.inputs.sourceSecurityGroupId);
  const lb = resources.find(r => r.type === "aws:ec2/securityGroup:SecurityGroup" && r.name.endsWith("-lb-access"))!;
  assert.deepEqual(lb.inputs.ingress[0].cidrBlocks, ["203.0.113.4/32"]);
  assert.deepEqual(lb.inputs.egress, [{
    protocol: "tcp", fromPort: 80, toPort: 80, securityGroups: ["sg-app"],
  }]);
  assert.equal(await new Promise(resolve => shop.url.apply(resolve)), "http://shop.example.test");
  assert.equal(await new Promise(resolve => shop.clusterName.apply(resolve)), "shop");
  assert.equal(await pulumi.isSecret(shop.url), false);

  // Execution permissions are separate from the task's EFS-only permissions.
  const roles = resources.filter(r => r.type === "aws:iam/role:Role");
  assert.deepEqual(roles.map(r => r.name).sort(), ["shop-execution", "shop-task"]);
  for (const role of roles) {
    assert.deepEqual(role.inputs.assumeRolePolicy, {
      Version: "2012-10-17", Statement: [{
        Action: "sts:AssumeRole", Effect: "Allow",
        Principal: { Service: "ecs-tasks.amazonaws.com" }, Sid: "AllowAssumeRole",
      }],
    });
  }
  const attachment = resources.find(r => r.type === "aws:iam/rolePolicyAttachment:RolePolicyAttachment")!;
  assert.deepEqual(attachment.inputs, {
    role: "shop-execution", policyArn: "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy",
  });
  const policies = resources.filter(r => r.type === "aws:iam/rolePolicy:RolePolicy");
  assert.deepEqual(policies.map(r => r.name).sort(), ["shop-files", "shop-secrets"]);
  const secretsPolicy = policies.find(r => r.name === "shop-secrets")!;
  assert.equal(secretsPolicy.inputs.role, "shop-execution-id");
  assert.deepEqual(JSON.parse(secretsPolicy.inputs.policy), {
    Version: "2012-10-17", Statement: [{ Effect: "Allow",
      Action: ["secretsmanager:GetSecretValue"], Resource: [
        "arn:aws:secretsmanager:db", "arn:aws:secretsmanager:redis", "arn:aws:mock:shop-admin",
      ],
    }],
  });
  const filesPolicy = policies.find(r => r.name === "shop-files")!;
  assert.equal(filesPolicy.inputs.role, "shop-task-id");
  assert.deepEqual(JSON.parse(filesPolicy.inputs.policy), {
    Version: "2012-10-17", Statement: [{ Effect: "Allow",
      Action: ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite", "elasticfilesystem:ClientRootAccess"],
      Resource: "arn:aws:mock:shop", Condition: {
        StringEquals: { "elasticfilesystem:AccessPointArn": "arn:aws:mock:shop" },
        Bool: { "aws:SecureTransport": "true" },
      },
    }],
  });
  assert.equal(task.inputs.family, "shop");
  assert.equal(task.inputs.executionRoleArn, "arn:aws:mock:shop-execution");
  assert.equal(task.inputs.taskRoleArn, "arn:aws:mock:shop-task");
  assert.equal(task.inputs.networkMode, "awsvpc");
  assert.deepEqual(task.inputs.requiresCompatibilities, ["FARGATE"]);
  assert.equal(container.image, "shop@sha256:test");
  assert.equal(container.essential, true);
  assert.deepEqual(container.portMappings, [{ containerPort: 80, protocol: "tcp" }]);
  assert.deepEqual(container.logConfiguration, { logDriver: "awslogs", options: {
    "awslogs-group": "shop", "awslogs-region": "us-east-1", "awslogs-stream-prefix": "prestashop",
  } });
  assert.equal(resources.find(r => r.type === "aws:cloudwatch/logGroup:LogGroup")!.inputs.retentionInDays, 7);
  assert.equal(service.inputs.cluster, "arn:aws:mock:shop");
  assert.equal(service.inputs.taskDefinition, "arn:aws:mock:shop");
  assert.equal(service.inputs.launchType, "FARGATE");
  assert.equal(service.inputs.platformVersion, "1.4.0");
  assert.deepEqual(service.inputs.networkConfiguration, {
    subnets: ["public-a", "public-b"], assignPublicIp: true, securityGroups: ["sg-app"],
  });
  assert.deepEqual(service.inputs.loadBalancers, [{
    targetGroupArn: "arn:aws:mock:shop", containerName: "prestashop", containerPort: 80,
  }]);

  // Constructor extraction must preserve registration order, parenting and readiness gates.
  assert.deepEqual(registrations.map(r => `${r.type}::${r.name}`), [
    "prestashop:compute:Storefront::shop",
    "prestashop:compute:ContainerImage::shop-image",
    "aws:ecr/repository:Repository::shop-image",
    "docker:index/image:Image::shop-image",
    "aws:ec2/securityGroup:SecurityGroup::shop-lb-access",
    "aws:ec2/securityGroupRule:SecurityGroupRule::shop-http",
    "aws:lb/loadBalancer:LoadBalancer::shop",
    "aws:lb/targetGroup:TargetGroup::shop",
    "aws:lb/listener:Listener::shop",
    "aws:ec2/securityGroup:SecurityGroup::shop-files-access",
    "aws:efs/fileSystem:FileSystem::shop",
    "aws:efs/accessPoint:AccessPoint::shop",
    "aws:efs/mountTarget:MountTarget::shop-files-0",
    "aws:efs/mountTarget:MountTarget::shop-files-1",
    "aws:iam/role:Role::shop-execution",
    "aws:iam/rolePolicyAttachment:RolePolicyAttachment::shop-execution",
    "aws:secretsmanager/secret:Secret::shop-admin",
    "aws:secretsmanager/secretVersion:SecretVersion::shop-admin",
    "aws:iam/rolePolicy:RolePolicy::shop-secrets",
    "aws:iam/role:Role::shop-task",
    "aws:iam/rolePolicy:RolePolicy::shop-files",
    "aws:cloudwatch/logGroup:LogGroup::shop",
    "aws:ecs/cluster:Cluster::shop",
    "aws:ecs/taskDefinition:TaskDefinition::shop",
    "aws:ecs/service:Service::shop",
  ]);
  const storefrontUrn = await new Promise(resolve => shop.urn.apply(resolve));
  for (const registration of registrations.slice(1)) {
    const parentUrn = await new Promise(resolve => registration.opts.parent!.urn.apply(resolve));
    assert.equal(parentUrn, registration.type.startsWith("docker:") || registration.type.startsWith("aws:ecr/")
      ? "urn:pulumi:test::prestashop::prestashop:compute:Storefront$prestashop:compute:ContainerImage::shop-image"
      : storefrontUrn);
  }
  const serviceOptions = registrations.find(r => r.type === "aws:ecs/service:Service")!.opts;
  const dependencies = serviceOptions.dependsOn as pulumi.Resource[];
  const dependencyUrns = await Promise.all(dependencies.map(resource =>
    new Promise(resolve => resource.urn.apply(resolve))));
  assert.deepEqual(dependencyUrns, [
    "aws:efs/mountTarget:MountTarget::shop-files-0",
    "aws:efs/mountTarget:MountTarget::shop-files-1",
    "aws:lb/listener:Listener::shop",
    "aws:ec2/securityGroupRule:SecurityGroupRule::shop-http",
    "aws:iam/rolePolicyAttachment:RolePolicyAttachment::shop-execution",
    "aws:iam/rolePolicy:RolePolicy::shop-secrets",
    "aws:iam/rolePolicy:RolePolicy::shop-files",
    "aws:secretsmanager/secretVersion:SecretVersion::shop-admin",
  ].map(identity => `urn:pulumi:test::prestashop::prestashop:compute:Storefront$${identity}`));
  const version = resources.find(r => r.type === "aws:secretsmanager/secretVersion:SecretVersion")!;
  assert.deepEqual(version.inputs.secretString, {
    "4dabf18193072939515e22adb298388d": "1b47061264138c4ac30d75fd1eb44270", value: "AdminPassword123!",
  });
});
