import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
const resources: pulumi.runtime.MockResourceArgs[] = [];
pulumi.runtime.setMocks({
  newResource: args => {
    resources.push(args);
    return { id: args.name + "-id", state: {
      ...args.inputs, name: args.inputs.name ?? args.name, arn: "arn:aws:mock:" + args.name,
      address: "mysql.internal", primaryEndpointAddress: "redis.internal",
    } };
  },
  call: args => args.inputs,
}, "prestashop", "test", false);
test("Managed data is private, encrypted and restricted to application tasks", async () => {
  const { Database } = await import("../components/database");
  const { Cache } = await import("../components/cache");
  await pulumi.runtime.runInPulumiStack(async () => {
    const shared = { vpcId: "vpc-test", subnetIds: ["data-a", "data-b"], applicationSecurityGroupId: "sg-app" };
    const db = new Database("mysql", { ...shared, password: pulumi.secret("TestPassword123456789!"), labMode: true });
    const cache = new Cache("redis", { ...shared, authToken: pulumi.secret("RedisPassword123456789!"), labMode: true });
    assert.equal(await pulumi.isSecret(db.passwordSecretArn), false);
    await new Promise(resolve => db.host.apply(resolve));
    await new Promise(resolve => cache.host.apply(resolve));
    await new Promise(resolve => db.passwordSecretArn.apply(resolve));
    await new Promise(resolve => cache.authTokenSecretArn.apply(resolve));
  });
  const db = resources.find(r => r.type === "aws:rds/instance:Instance")!;
  assert.equal(db.inputs.engine, "mysql");
  assert.equal(db.inputs.identifier, undefined, "Omitted identifier retains provider naming");
  assert.equal(db.inputs.enabledCloudwatchLogsExports, undefined, "No named-log dependency for provider-autonamed callers");
  assert.equal(db.inputs.publiclyAccessible, false);
  assert.equal(db.inputs.storageEncrypted, true);
  assert.equal(db.inputs.skipFinalSnapshot, true);
  const redis = resources.find(r => r.type === "aws:elasticache/replicationGroup:ReplicationGroup")!;
  assert.equal(redis.inputs.engine, "redis");
  assert.equal(redis.inputs.transitEncryptionEnabled, true);
  assert.equal(redis.inputs.atRestEncryptionEnabled, true);
  assert.equal(redis.inputs.numCacheClusters, 1);
  assert.equal(redis.inputs.applyImmediately, true);
  const engineLog = resources.find(r => r.type === "aws:cloudwatch/logGroup:LogGroup" && r.name === "redis-engine");
  assert.equal(engineLog?.inputs.retentionInDays, 7);
  assert.deepEqual(redis.inputs.logDeliveryConfigurations, [{ destination: "redis-engine", destinationType: "cloudwatch-logs", logFormat: "json", logType: "engine-log" }]);
  assert.equal(redis.inputs.replicationGroupId, undefined);
  const groups = resources.filter(r => r.type === "aws:ec2/securityGroup:SecurityGroup");
  assert.equal(groups.length, 2);
  for (const group of groups) {
    assert.deepEqual(group.inputs.ingress[0].securityGroups, ["sg-app"]);
    assert.equal(group.inputs.ingress[0].cidrBlocks, undefined);
  }
  assert.equal(resources.filter(r => r.type === "aws:secretsmanager/secretVersion:SecretVersion").length, 2);
});

test("Database forwards an explicit physical identifier without changing other inputs", async () => {
  const { Database } = await import("../components/database");
  const db = new Database("fixed-mysql", {
    vpcId: "vpc-test", subnetIds: ["data-a", "data-b"], applicationSecurityGroupId: "sg-app",
    password: pulumi.secret("TestPassword123456789!"), labMode: true, identifier: "shop-mysql-dev",
  });
  await new Promise(resolve => db.host.apply(resolve));
  await new Promise(resolve => db.passwordSecretArn.apply(resolve));
  const instance = resources.find(r => r.type === "aws:rds/instance:Instance" && r.name === "fixed-mysql")!;
  assert.equal(instance.inputs.identifier, "shop-mysql-dev");
  assert.deepEqual(instance.inputs.enabledCloudwatchLogsExports, ["error"]);
  const logs = resources.find(r => r.type === "aws:cloudwatch/logGroup:LogGroup" && r.name === "fixed-mysql-error")!;
  assert.equal(logs.inputs.name, "/aws/rds/instance/shop-mysql-dev/error");
  assert.equal(logs.inputs.retentionInDays, 7);
  assert.ok(resources.indexOf(logs) < resources.indexOf(instance), "Named group is registered before enabling exports");
  assert.equal(await new Promise(resolve => db.errorLogGroupName!.apply(resolve)), logs.inputs.name);
  assert.equal(await new Promise(resolve => db.identifier.apply(resolve)), "shop-mysql-dev");
  assert.equal(await new Promise(resolve => db.allocatedStorage.apply(resolve)), 20);
  assert.equal(instance.inputs.engine, "mysql");
  assert.equal(instance.inputs.publiclyAccessible, false);
  assert.equal(instance.inputs.storageEncrypted, true);
});
