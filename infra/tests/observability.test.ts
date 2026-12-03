import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
const resources: pulumi.runtime.MockResourceArgs[] = [];
pulumi.runtime.setMocks({
  newResource: args => { resources.push(args); return { id: args.name + "-id", state: {
    ...args.inputs, arn: "arn:aws:cloudwatch:us-east-1:123456789012:alarm:" + args.name,
  } }; }, call: args => args.inputs,
}, "prestashop", "test", false);

test("Native dashboard uses exact resource metrics, bounded logs and four actionless alarms", async () => {
  const { Observability } = await import("../components/observability");
  const view = new Observability("shop-observability", {
    region: "us-east-1", clusterName: "actual-cluster", serviceName: "actual-service",
    loadBalancer: "app/actual-lb/123", targetGroup: "targetgroup/actual-target/456",
    databaseIdentifier: "actual-db", allocatedStorage: 20, cacheClusterIds: ["actual-redis-001", "actual-redis-002"],
    fileSystemId: "fs-actual", applicationLogGroup: "actual-app", databaseLogGroup: "/aws/rds/instance/actual-db/error",
    cacheLogGroup: "actual-engine",
  });
  assert.equal(await new Promise(resolve => view.dashboardUrl.apply(resolve)),
    "https://us-east-1.console.aws.amazon.com/cloudwatch/home?region=us-east-1#dashboards:name=shop-observability");
  const dashboards = resources.filter(r => r.type === "aws:cloudwatch/dashboard:Dashboard");
  assert.equal(dashboards.length, 1);
  // Captured from the complete pre-refactor mock rendering. Hash the original
  // string, not parsed JSON: whitespace, property order and every widget matter.
  assert.equal(createHash("sha256").update(dashboards[0].inputs.dashboardBody).digest("hex"),
    "3fc564fa1f8815ded26938cc3b0ff25a12129df59d4df6ed0e81e7e83b7ee646");
  assert.equal(dashboards[0].name, "shop-observability");
  assert.equal(dashboards[0].inputs.dashboardName, "shop-observability");
  const body = JSON.parse(dashboards[0].inputs.dashboardBody);
  assert.equal(body.periodOverride, "inherit");
  const panels = body.widgets.filter((w: any) => w.type === "metric");
  const panel = (title: string) => panels.find((w: any) => w.properties.title === title).properties;
  const target = ["LoadBalancer", "app/actual-lb/123", "TargetGroup", "targetgroup/actual-target/456"];
  assert.deepEqual(panel("Application-path health (targets)").metrics, [
    ["AWS/ApplicationELB", "HealthyHostCount", ...target], ["AWS/ApplicationELB", "UnHealthyHostCount", ...target],
  ]);
  assert.equal(panel("ALB requests").stat, "Sum");
  assert.deepEqual(panel("ALB requests").metrics, [["AWS/ApplicationELB", "RequestCount", "LoadBalancer", "app/actual-lb/123"]]);
  assert.deepEqual(panel("ECS CPU / memory (%)").metrics, ["CPUUtilization", "MemoryUtilization"].map(metric =>
    ["AWS/ECS", metric, "ClusterName", "actual-cluster", "ServiceName", "actual-service"]));
  assert.deepEqual(panel("MySQL CPU (%)").metrics, [["AWS/RDS", "CPUUtilization", "DBInstanceIdentifier", "actual-db"]]);
  assert.deepEqual(panel("MySQL free memory (bytes)").metrics, [["AWS/RDS", "FreeableMemory", "DBInstanceIdentifier", "actual-db"]]);
  assert.deepEqual(panel("MySQL connections").metrics, [["AWS/RDS", "DatabaseConnections", "DBInstanceIdentifier", "actual-db"]]);
  assert.deepEqual(panel("MySQL storage (bytes)").metrics, [
    ["AWS/RDS", "FreeStorageSpace", "DBInstanceIdentifier", "actual-db", { id: "free" }],
    [{ expression: "21474836480-free", label: "Used (allocated minus free)", id: "used" }],
    [{ expression: "TIME_SERIES(21474836480)", label: "Allocated", id: "allocated" }],
  ]);
  const redisMetrics = panel("Redis CPU / memory (%)").metrics;
  assert.deepEqual(redisMetrics, ["actual-redis-001", "actual-redis-002"].flatMap((id, clusterIndex) =>
    ["EngineCPUUtilization", "DatabaseMemoryUsagePercentage"].map((metric, metricIndex) => [{
      expression: `SEARCH('{AWS/ElastiCache,CacheClusterId,CacheNodeId} MetricName="${metric}" AND CacheClusterId="${id}"', 'Average', 60)`,
      id: `redis_${clusterIndex}_${metricIndex}`,
    }])));
  const redisExpressionIds = redisMetrics.map(([expression]) => expression.id);
  assert.equal(new Set(redisExpressionIds).size, 4);
  assert.ok(redisExpressionIds.every((id: string) => /^[a-z][a-zA-Z0-9_]*$/.test(id)));
  assert.doesNotMatch(JSON.stringify(redisMetrics), /CacheNodeId="0001"/);
  assert.deepEqual(panel("EFS stored bytes (15-minute samples)").metrics,
    [["AWS/EFS", "StorageBytes", "FileSystemId", "fs-actual", "StorageClass", "Total"]]);
  assert.equal(panel("EFS stored bytes (15-minute samples)").period, 900);
  for (const p of panels) {
    assert.equal(p.properties.region, "us-east-1");
    assert.equal(p.properties.period, p.properties.title.startsWith("EFS") ? 900 : 60);
    assert.equal(p.properties.stat, p.properties.title === "ALB requests" ? "Sum" : "Average");
  }
  const logs = body.widgets.filter((w: any) => w.type === "log");
  assert.equal(logs.length, 3);
  assert.deepEqual(logs.map((w: any) => w.properties.query), ["actual-app", "/aws/rds/instance/actual-db/error", "actual-engine"].map(group =>
    `SOURCE '${group}' | fields @timestamp, @message | sort @timestamp desc | limit 50`));
  const alarms = resources.filter(r => r.type === "aws:cloudwatch/metricAlarm:MetricAlarm");
  assert.equal(alarms.length, 4);
  // Pin the complete ordered registrations, including descriptions, every input,
  // logical names and provider options; subset assertions below explain intent.
  assert.equal(createHash("sha256").update(JSON.stringify(alarms)).digest("hex"),
    "4598a0c6e49894ebc352f3d27586ad87366c74197be040378a38e28ffacd6490");
  const expected = [
    ["HealthyHostCount", "AWS/ApplicationELB", { LoadBalancer: "app/actual-lb/123", TargetGroup: "targetgroup/actual-target/456" }, "Maximum", "LessThanThreshold", 1, 2],
    ["CPUUtilization", "AWS/ECS", { ClusterName: "actual-cluster", ServiceName: "actual-service" }, "Average", "GreaterThanThreshold", 80, 5],
    ["MemoryUtilization", "AWS/ECS", { ClusterName: "actual-cluster", ServiceName: "actual-service" }, "Average", "GreaterThanThreshold", 80, 5],
    ["FreeStorageSpace", "AWS/RDS", { DBInstanceIdentifier: "actual-db" }, "Average", "LessThanThreshold", 4294967296, 5],
  ];
  assert.deepEqual(alarms.map(a => { const p = a.inputs; return [p.metricName, p.namespace, p.dimensions, p.statistic,
    p.comparisonOperator, p.threshold, p.evaluationPeriods]; }), expected);
  for (const a of alarms) {
    assert.equal(a.inputs.period, 60);
    assert.equal(a.inputs.datapointsToAlarm, a.inputs.evaluationPeriods);
    assert.equal(a.inputs.treatMissingData, "notBreaching");
    assert.equal(a.inputs.actionsEnabled, false);
    assert.deepEqual(a.inputs.alarmActions, []);
    assert.deepEqual(a.inputs.okActions, []);
    assert.deepEqual(a.inputs.insufficientDataActions, []);
  }
  const status = body.widgets.find((w: any) => w.type === "alarm");
  assert.equal(status.properties.alarms.length, 4);
  const text = body.widgets.find((w: any) => w.type === "text").properties.markdown;
  assert.match(text, /health.php/);
  assert.match(text, /not.*browser|not.*checkout/i);
  assert.match(text, /alarmsV2/);
  assert.doesNotMatch(JSON.stringify(body), /ContainerInsights|RunningTaskCount|ReplicationGroupId/);
});
