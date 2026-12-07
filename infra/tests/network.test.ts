import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as pulumi from "@pulumi/pulumi";
const resources: pulumi.runtime.MockResourceArgs[] = [];
pulumi.runtime.setMocks({
  newResource: args => { resources.push(args); return { id: args.name + "-id", state: args.inputs }; },
  call: args => args.inputs,
}, "prestashop", "test", false);
test("Network isolates data subnets and exposes typed outputs", async () => {
  const { Network } = await import("../components/network");
  await pulumi.runtime.runInPulumiStack(async () => {
    const network = new Network("test", { availabilityZones: ["us-east-1a", "us-east-1b"] });
    const ids = await new Promise<string[]>(resolve => network.dataSubnetIds.apply(resolve));
    assert.deepEqual(ids, ["test-data-0-id", "test-data-1-id"]);
    assert.deepEqual(await new Promise(resolve => network.publicSubnetIds.apply(resolve)),
      ["test-public-0-id", "test-public-1-id"]);
    assert.equal(await new Promise(resolve => network.vpcId.apply(resolve)), "test-vpc-id");
    assert.equal(await new Promise(resolve => network.applicationSecurityGroupId.apply(resolve)),
      "test-application-id");
    // Public subnet readiness includes both route table associations, not just subnets.
    for (const index of [0, 1]) {
      assert.ok(resources.some(resource => resource.type === "aws:ec2/routeTableAssociation:RouteTableAssociation"
        && resource.name === `test-public-${index}`));
    }
  });
  const subnets = resources.filter(r => r.type === "aws:ec2/subnet:Subnet");
  assert.equal(subnets.length, 4);
  assert.equal(subnets.filter(r => r.inputs.mapPublicIpOnLaunch === true).length, 2);
  assert.equal(subnets.filter(r => r.inputs.mapPublicIpOnLaunch === false).length, 2);
  const routes = resources.filter(r => r.type === "aws:ec2/route:Route");
  assert.equal(routes.length, 1);
  assert.equal(routes[0].inputs.destinationCidrBlock, "0.0.0.0/0");
  assert.equal(resources.filter(r => r.type === "aws:ec2/natGateway:NatGateway").length, 0);
  const expected: { type: string; name: string; inputs: object }[] = [
    { type: "vpc:Vpc", name: "test-vpc", inputs: {
      cidrBlock: "10.42.0.0/16", enableDnsHostnames: true, enableDnsSupport: true,
    } },
    { type: "internetGateway:InternetGateway", name: "test-igw", inputs: { vpcId: "test-vpc-id" } },
    ...["public", "isolated"].map(name => ({
      type: "routeTable:RouteTable", name: `test-${name}`, inputs: { vpcId: "test-vpc-id" },
    })),
    { type: "route:Route", name: "test-internet", inputs: {
      routeTableId: "test-public-id", destinationCidrBlock: "0.0.0.0/0", gatewayId: "test-igw-id",
    } },
  ];
  for (const [index, availabilityZone] of ["us-east-1a", "us-east-1b"].entries()) {
    for (const tier of ["public", "data"]) {
      expected.push({ type: "subnet:Subnet", name: `test-${tier}-${index}`, inputs: {
        vpcId: "test-vpc-id", availabilityZone,
        cidrBlock: `10.42.${index + (tier === "data" ? 10 : 0)}.0/24`,
        mapPublicIpOnLaunch: tier === "public",
      } });
      expected.push({ type: "routeTableAssociation:RouteTableAssociation", name: `test-${tier}-${index}`, inputs: {
        subnetId: `test-${tier}-${index}-id`, routeTableId: `test-${tier === "public" ? "public" : "isolated"}-id`,
      } });
    }
  }
  expected.push({ type: "securityGroup:SecurityGroup", name: "test-application", inputs: {
    vpcId: "test-vpc-id", description: "PrestaShop tasks; ingress is owned by Storefront",
    egress: [
      { protocol: "tcp", fromPort: 443, toPort: 443, cidrBlocks: ["0.0.0.0/0"] },
      ...[3306, 6379, 2049].map(port => ({
        protocol: "tcp", fromPort: port, toPort: port,
        cidrBlocks: ["10.42.10.0/24", "10.42.11.0/24"],
      })),
    ],
  } });
  const byIdentity = (a: { type: string; name: string }, b: { type: string; name: string }) =>
    `${a.type}/${a.name}`.localeCompare(`${b.type}/${b.name}`);
  assert.deepEqual(resources.filter(resource => resource.type.startsWith("aws:ec2/")).map(resource => ({
    type: resource.type.slice("aws:ec2/".length), name: resource.name, inputs: resource.inputs,
  })).sort(byIdentity), expected.sort(byIdentity));
});
