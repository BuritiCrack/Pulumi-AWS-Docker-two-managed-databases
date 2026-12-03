import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";

export interface ObservabilityArgs {
  region: string;
  clusterName: pulumi.Input<string>;
  serviceName: pulumi.Input<string>;
  loadBalancer: pulumi.Input<string>;
  targetGroup: pulumi.Input<string>;
  databaseIdentifier: pulumi.Input<string>;
  allocatedStorage: pulumi.Input<number>;
  cacheClusterIds: pulumi.Input<pulumi.Input<string>[]>;
  fileSystemId: pulumi.Input<string>;
  applicationLogGroup: pulumi.Input<string>;
  databaseLogGroup: pulumi.Input<string>;
  cacheLogGroup: pulumi.Input<string>;
}

type DashboardValues = pulumi.Unwrap<ObservabilityArgs> & { alarmArns: string[] };

/** Native service telemetry only: no agents, custom metrics or notification workflow. */
export class Observability extends pulumi.ComponentResource {
  readonly dashboardUrl: pulumi.Output<string>;

  constructor(name: string, args: ObservabilityArgs, opts?: pulumi.ComponentResourceOptions) {
    super("prestashop:operations:Observability", name, {}, opts);
    const child = { parent: this };
    const alarms = provisionAlarms(name, args, child);
    const alarmArns = alarms.map(alarm => alarm.arn);
    const dashboard = new aws.cloudwatch.Dashboard(name, {
      dashboardName: name,
      dashboardBody: pulumi.output({ ...args, alarmArns }).apply(renderDashboardBody),
    }, child);
    this.dashboardUrl = dashboard.dashboardName.apply(dashboardName =>
      `https://${args.region}.console.aws.amazon.com/cloudwatch/home?region=${args.region}#dashboards:name=${encodeURIComponent(dashboardName)}`);
    this.registerOutputs({ dashboardUrl: this.dashboardUrl });
  }
}

function provisionAlarms(
  name: string,
  args: ObservabilityArgs,
  child: pulumi.CustomResourceOptions,
): aws.cloudwatch.MetricAlarm[] {
  const ecsDimensions = { ClusterName: args.clusterName, ServiceName: args.serviceName };
  // Require every minute to breach. Missing telemetry is not evidence of zero
  // healthy targets/high utilization; gaps do not count as breaches.
  const defaults = {
    period: 60,
    treatMissingData: "notBreaching",
    actionsEnabled: false,
    alarmActions: [],
    okActions: [],
    insufficientDataActions: [],
  };
  const health = new aws.cloudwatch.MetricAlarm(`${name}-availability`, {
    ...defaults,
    namespace: "AWS/ApplicationELB",
    metricName: "HealthyHostCount",
    dimensions: { LoadBalancer: args.loadBalancer, TargetGroup: args.targetGroup },
    statistic: "Maximum",
    comparisonOperator: "LessThanThreshold",
    threshold: 1,
    evaluationPeriods: 2,
    datapointsToAlarm: 2,
    alarmDescription: "Zero healthy application-path targets for 2 consecutive one-minute periods.",
  }, child);
  const utilization = ["CPUUtilization", "MemoryUtilization"].map(metricName =>
    new aws.cloudwatch.MetricAlarm(`${name}-${metricName}`, {
      ...defaults,
      namespace: "AWS/ECS",
      metricName,
      dimensions: ecsDimensions,
      statistic: "Average",
      comparisonOperator: "GreaterThanThreshold",
      threshold: 80,
      evaluationPeriods: 5,
      datapointsToAlarm: 5,
      alarmDescription: `${metricName} >80% for 5 consecutive one-minute periods.`,
    }, child));
  const storage = new aws.cloudwatch.MetricAlarm(`${name}-storage`, {
    ...defaults,
    namespace: "AWS/RDS",
    metricName: "FreeStorageSpace",
    dimensions: { DBInstanceIdentifier: args.databaseIdentifier },
    statistic: "Average",
    comparisonOperator: "LessThanThreshold",
    threshold: pulumi.output(args.allocatedStorage).apply(gib => gib * 1024 ** 3 * 0.2),
    evaluationPeriods: 5,
    datapointsToAlarm: 5,
    alarmDescription: "MySQL free storage <20% of allocated bytes for 5 consecutive one-minute periods.",
  }, child);
  return [health, ...utilization, storage];
}

function renderDashboardBody(values: DashboardValues): string {
  return JSON.stringify({
    start: "-PT3H",
    periodOverride: "inherit",
    widgets: [
      {
        type: "alarm", x: 0, y: 0, width: 24, height: 3,
        properties: {
          title: "Alarm state — select an alarm for history",
          alarms: values.alarmArns,
        },
      },
      {
        type: "text", x: 0, y: 3, width: 24, height: 3,
        properties: {
          markdown:
            `ALB /health.php probes MySQL + Redis: application-path proxy, not browser or checkout uptime. ` +
            `No external notifications or incident management. [Native alarm history](https://${values.region}.console.aws.amazon.com/cloudwatch/home?region=${values.region}#alarmsV2:). ` +
            `Missing data does not count as a breach; inspect gaps. All logs retained 7 days.`,
        },
      },
      ...metricWidgets(values),
      ...logWidgets(values),
    ],
  });
}

function metricWidgets(values: DashboardValues) {
  const ecs = ["ClusterName", values.clusterName, "ServiceName", values.serviceName];
  const target = ["LoadBalancer", values.loadBalancer, "TargetGroup", values.targetGroup];
  const db = ["DBInstanceIdentifier", values.databaseIdentifier];
  const bytes = values.allocatedStorage * 1024 ** 3;
  const panels = [
    {
      title: "Application-path health (targets)", metrics: [
        ["AWS/ApplicationELB", "HealthyHostCount", ...target],
        ["AWS/ApplicationELB", "UnHealthyHostCount", ...target],
      ],
    },
    {
      title: "ALB requests", stat: "Sum", metrics: [
        ["AWS/ApplicationELB", "RequestCount", "LoadBalancer", values.loadBalancer],
      ],
    },
    {
      title: "ECS CPU / memory (%)", metrics: [
        ["AWS/ECS", "CPUUtilization", ...ecs],
        ["AWS/ECS", "MemoryUtilization", ...ecs],
      ],
    },
    { title: "MySQL CPU (%)", metrics: [["AWS/RDS", "CPUUtilization", ...db]] },
    { title: "MySQL free memory (bytes)", metrics: [["AWS/RDS", "FreeableMemory", ...db]] },
    { title: "MySQL connections", metrics: [["AWS/RDS", "DatabaseConnections", ...db]] },
    {
      title: "MySQL storage (bytes)", metrics: [
        ["AWS/RDS", "FreeStorageSpace", ...db, { id: "free" }],
        [{ expression: `${bytes}-free`, label: "Used (allocated minus free)", id: "used" }],
        [{ expression: `TIME_SERIES(${bytes})`, label: "Allocated", id: "allocated" }],
      ],
    },
    {
      title: "Redis CPU / memory (%)",
      metrics: values.cacheClusterIds.flatMap((id, clusterIndex) =>
        ["EngineCPUUtilization", "DatabaseMemoryUsagePercentage"].map((metric, metricIndex) => [{
          expression: `SEARCH('{AWS/ElastiCache,CacheClusterId,CacheNodeId} MetricName="${metric}" AND CacheClusterId="${id}"', 'Average', 60)`,
          id: `redis_${clusterIndex}_${metricIndex}`,
        }])),
    },
    {
      title: "EFS stored bytes (15-minute samples)", period: 900, metrics: [
        ["AWS/EFS", "StorageBytes", "FileSystemId", values.fileSystemId, "StorageClass", "Total"],
      ],
    },
  ];
  return panels.map((properties, i) => ({
    type: "metric",
    x: i % 2 * 12,
    y: 6 + Math.floor(i / 2) * 6,
    width: 12,
    height: 6,
    properties: { region: values.region, view: "timeSeries", stat: "Average", period: 60, ...properties },
  }));
}

function logWidgets(values: DashboardValues) {
  const groups = [values.applicationLogGroup, values.databaseLogGroup, values.cacheLogGroup];
  return groups.map((group, i) => ({
    type: "log", x: 0, y: 36 + i * 6, width: 24, height: 6,
    properties: {
      region: values.region,
      title: ["Application logs", "MySQL errors", "Redis engine logs"][i],
      view: "table",
      query: `SOURCE '${group}' | fields @timestamp, @message | sort @timestamp desc | limit 50`,
    },
  }));
}
