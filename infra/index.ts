import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import { loadSettings } from "./config";
import { Network } from "./components/network";
import { Database } from "./components/database";
import { Cache } from "./components/cache";
import { Storefront } from "./components/storefront";
import { Observability } from "./components/observability";

export = async () => {
  const settings = loadSettings();
  const region = aws.config.region;
  if (!region) throw new Error("Set aws:region before previewing");
  const provider = new aws.Provider("aws", {
    region,
    defaultTags: { tags: {
      Project: "prestashop", Stack: pulumi.getStack(), ManagedBy: "Pulumi",
    } },
  });
  const componentOptions = { providers: [provider] };
  const availableZones = await aws.getAvailabilityZones({ state: "available" }, { provider });
  if (availableZones.names.length < 2) throw new Error("Two available availability zones are required");

  const network = new Network("shop-network", {
    availabilityZones: [availableZones.names[0], availableZones.names[1]],
  }, componentOptions);
  const managedDataArgs = {
    vpcId: network.vpcId,
    subnetIds: network.dataSubnetIds,
    applicationSecurityGroupId: network.applicationSecurityGroupId,
    labMode: settings.labMode,
  };
  const database = new Database("shop-mysql", {
    ...managedDataArgs,
    password: settings.dbPassword,
    identifier: `shop-mysql-${pulumi.getStack()}`,
  }, componentOptions);
  const cache = new Cache("shop-redis", {
    ...managedDataArgs, authToken: settings.redisToken,
  }, componentOptions);

  const storefront = new Storefront("shop", {
    ...settings,
    vpcId: network.vpcId,
    publicSubnetIds: network.publicSubnetIds,
    dataSubnetIds: network.dataSubnetIds,
    applicationSecurityGroupId: network.applicationSecurityGroupId,
    databaseHost: database.host,
    databaseName: database.databaseName,
    databaseUser: database.username,
    databasePasswordSecretArn: database.passwordSecretArn,
    cacheHost: cache.host,
    cacheTokenSecretArn: cache.authTokenSecretArn,
    region,
  }, componentOptions);
  const observability = new Observability("shop-observability", {
    region,
    clusterName: storefront.clusterName,
    serviceName: storefront.serviceName,
    loadBalancer: storefront.loadBalancerArnSuffix,
    targetGroup: storefront.targetGroupArnSuffix,
    fileSystemId: storefront.fileSystemId,
    applicationLogGroup: storefront.logGroupName,
    databaseIdentifier: database.identifier,
    allocatedStorage: database.allocatedStorage,
    databaseLogGroup: database.errorLogGroupName!,
    cacheClusterIds: cache.memberClusters,
    cacheLogGroup: cache.engineLogGroupName,
  }, componentOptions);

  return {
    url: storefront.url,
    adminUrl: pulumi.interpolate`${storefront.url}/backoffice`,
    clusterName: storefront.clusterName,
    serviceName: storefront.serviceName,
    dashboardUrl: observability.dashboardUrl,
  };
};
