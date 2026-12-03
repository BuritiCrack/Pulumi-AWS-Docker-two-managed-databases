import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
const resources: pulumi.runtime.MockResourceArgs[] = [];
pulumi.runtime.setMocks({
  newResource: args => { resources.push(args); return { id: args.name + "-id", state: {
    ...args.inputs, arn: "arn:aws:mock:" + args.name, name: args.inputs.name ?? args.name,
    arnSuffix: args.type.includes("targetGroup") ? "targetgroup/actual/123" : "app/actual/456", memberClusters: ["shop-redis-001"],
    address: "mysql.internal", primaryEndpointAddress: "redis.internal",
    dnsName: "shop.example.test", repositoryUrl: "123.dkr.ecr.us-east-1.amazonaws.com/shop",
    registryId: "123", repoDigest: "shop@sha256:test",
  } }; },
  call: args => args.token.includes("getAvailabilityZones") ? { names: ["us-east-1a", "us-east-1b"], zoneIds: ["use1-az1", "use1-az2"] }
    : args.token.includes("getAuthorizationToken") ? { userName: "AWS", password: "test", proxyEndpoint: "https://123.dkr.ecr.us-east-1.amazonaws.com" }
    : args.inputs,
}, "prestashop", "test", false);
pulumi.runtime.setAllConfig({
  "aws:region": "us-east-1", "prestashop:adminEmail": "admin@example.test",
  "prestashop:allowedCidrs": '["203.0.113.4/32"]',
  "prestashop:dbPassword": "MysqlPassword123!", "prestashop:redisToken": "RedisPassword123!",
  "prestashop:adminPassword": "AdminPassword123!",
}, ["prestashop:dbPassword", "prestashop:redisToken", "prestashop:adminPassword"]);
test("Entry point composes all blocks and exports only operational outputs", async () => {
  const entrypoint = (await import("../index")).default;
  const result = await entrypoint();
  assert.deepEqual(Object.keys(result).sort(), ["adminUrl", "clusterName", "dashboardUrl", "serviceName", "url"]);
  await new Promise(resolve => result.dashboardUrl.apply(resolve));
  assert.equal(await new Promise(resolve => result.url.apply(resolve)), "http://shop.example.test");
  assert.equal(await new Promise(resolve => result.adminUrl.apply(resolve)), "http://shop.example.test/backoffice");
  assert.equal(await new Promise(resolve => result.clusterName.apply(resolve)), "shop");
  assert.equal(await new Promise(resolve => result.serviceName.apply(resolve)), "shop");
  assert.equal(await new Promise(resolve => result.dashboardUrl.apply(resolve)),
    "https://us-east-1.console.aws.amazon.com/cloudwatch/home?region=us-east-1#dashboards:name=shop-observability");
  for (const output of Object.values(result)) assert.equal(await pulumi.isSecret(output), false);
  const provider = resources.find(resource => resource.type === "pulumi:providers:aws")!;
  assert.equal(provider.name, "aws");
  assert.equal(provider.inputs.region, "us-east-1");
  assert.deepEqual(JSON.parse(provider.inputs.defaultTags), { tags: {
    Project: "prestashop", Stack: "test", ManagedBy: "Pulumi",
  } });
  const loadBalancerGroup = resources.find(resource => resource.name === "shop-lb-access")!;
  assert.deepEqual(loadBalancerGroup.inputs, {
    description: "Managed by Pulumi",
    vpcId: "shop-network-vpc-id",
    ingress: [{ protocol: "tcp", fromPort: 80, toPort: 80, cidrBlocks: ["203.0.113.4/32"] }],
    egress: [{ protocol: "tcp", fromPort: 80, toPort: 80, securityGroups: ["shop-network-application-id"] }],
  });
  const taskIngress = resources.find(resource => resource.name === "shop-http")!;
  assert.deepEqual(taskIngress.inputs, {
    type: "ingress", protocol: "tcp", fromPort: 80, toPort: 80,
    securityGroupId: "shop-network-application-id", sourceSecurityGroupId: "shop-lb-access-id",
  });
  const service = resources.find(resource => resource.type === "aws:ecs/service:Service")!;
  assert.deepEqual(service.inputs.networkConfiguration, {
    subnets: ["shop-network-public-0-id", "shop-network-public-1-id"],
    assignPublicIp: true, securityGroups: ["shop-network-application-id"],
  });
  for (const type of ["prestashop:network:Network", "prestashop:data:Database", "prestashop:data:Cache", "prestashop:compute:Storefront", "prestashop:compute:ContainerImage"]) {
    assert.equal(resources.filter(resource => resource.type === type).length, 1);
  }
  const database = resources.find(resource => resource.type === "aws:rds/instance:Instance")!;
  assert.equal(database.inputs.identifier, "shop-mysql-test");
  assert.deepEqual(database.inputs.enabledCloudwatchLogsExports, ["error"]);
  const dashboard = resources.find(r => r.type === "aws:cloudwatch/dashboard:Dashboard")!;
  const body = JSON.parse(dashboard.inputs.dashboardBody);
  assert.ok(JSON.stringify(body).includes("/aws/rds/instance/shop-mysql-test/error"));
  assert.equal(resources.filter(r => r.type === "aws:cloudwatch/logGroup:LogGroup").length, 3);
  assert.ok(resources.filter(r => r.type === "aws:cloudwatch/logGroup:LogGroup").every(r => r.inputs.retentionInDays === 7));
  const task = resources.find(resource => resource.type === "aws:ecs/taskDefinition:TaskDefinition")!;
  const definition = JSON.parse(task.inputs.containerDefinitions)[0];
  assert.equal(definition.environment.find((item: { name: string }) => item.name === "DB_SERVER").value, "mysql.internal");
  assert.equal(definition.environment.find((item: { name: string }) => item.name === "REDIS_HOST").value, "redis.internal");
});
