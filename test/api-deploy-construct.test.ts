import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as codepipeline from "aws-cdk-lib/aws-codepipeline";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import ApiDeployConstruct from "../lib/constructs/api-deploy-construct";

function synth(): Template {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, "TestStack", {
    env: { account: "111111111111", region: "us-east-1" },
  });
  new ApiDeployConstruct(stack, "ApiDeployment", {
    deploymentSecret: new secretsmanager.Secret(stack, "DeploymentSecret"),
    pipeline: codepipeline.Pipeline.fromPipelineArn(
      stack,
      "Pipeline",
      "arn:aws:codepipeline:us-east-1:111111111111:example-pipeline",
    ),
    codePath: "lambda/deploy-api-function",
    githubOauthTokenArn: new secretsmanager.Secret(stack, "GithubToken"),
  });
  return Template.fromStack(stack);
}

test("every API method except CORS preflight requires a Cognito sign-in", () => {
  const methods = synth().findResources("AWS::ApiGateway::Method");
  const byVerb = Object.values(methods).map((m: any) => [
    m.Properties.HttpMethod,
    m.Properties.AuthorizationType,
  ]);
  const real = byVerb.filter(([verb]) => verb !== "OPTIONS");
  expect(real.length).toBe(5);
  for (const [, auth] of real) expect(auth).toBe("COGNITO_USER_POOLS");
  for (const [verb, auth] of byVerb)
    if (verb === "OPTIONS") expect(auth).toBe("NONE");
});

test("the authorizer uses the shared Blueprint user pool", () => {
  synth().hasResourceProperties("AWS::ApiGateway::Authorizer", {
    Type: "COGNITO_USER_POOLS",
    ProviderARNs: [{ "Fn::ImportValue": "blueprint-auth-stack-UserPoolArn" }],
  });
});

test("API Gateway error responses carry CORS headers", () => {
  const responses = synth().findResources("AWS::ApiGateway::GatewayResponse");
  const types = Object.values(responses).map(
    (r: any) => r.Properties.ResponseType,
  );
  expect(types.sort()).toEqual(["DEFAULT_4XX", "DEFAULT_5XX"]);
  for (const r of Object.values(responses) as any[])
    expect(
      r.Properties.ResponseParameters[
        "gatewayresponse.header.Access-Control-Allow-Origin"
      ],
    ).toBe("'*'");
});
