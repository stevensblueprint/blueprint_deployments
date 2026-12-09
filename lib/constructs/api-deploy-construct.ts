import * as lambda from "aws-cdk-lib/aws-lambda";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as path from "path";
import * as codepipeline from "aws-cdk-lib/aws-codepipeline";
import * as iam from "aws-cdk-lib/aws-iam";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";

export interface ApiDeployConstructProps {
  deploymentSecret: secretsmanager.ISecret;
  pipeline: codepipeline.IPipeline;
  codePath: string;
  githubOauthTokenArn: secretsmanager.ISecret;
}

export default class ApiDeployConstruct extends Construct {
  constructor(scope: Construct, id: string, props: ApiDeployConstructProps) {
    super(scope, id);
    const apiLambdaFunction = new lambda.Function(this, "ApiLambdaFunction", {
      runtime: lambda.Runtime.PYTHON_3_11,
      code: lambda.Code.fromAsset(path.resolve(props.codePath)),
      handler: "main.handler",
      description: "API lambda function to trigger deployments",
      environment: {
        DEPLOYMENT_SECRET_ARN: props.deploymentSecret.secretArn,
        PIPELINE_NAME: props.pipeline.pipelineName,
        GITHUB_OAUTH_TOKEN_ARN: props.githubOauthTokenArn.secretArn,
      },
    });

    props.deploymentSecret.grantWrite(apiLambdaFunction);
    props.deploymentSecret.grantRead(apiLambdaFunction);
    props.githubOauthTokenArn.grantRead(apiLambdaFunction);

    apiLambdaFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "codepipeline:StartPipelineExecution",
          "codepipeline:GetPipelineState",
          "codepipeline:GetPipelineExecution",
          "codepipeline:ListActionExecutions",
        ],
        resources: [props.pipeline.pipelineArn],
      }),
    );

    apiLambdaFunction.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          "cloudformation:DeleteStack",
          "cloudformation:DescribeStacks",
        ],
        resources: [
          `arn:aws:cloudformation:${cdk.Stack.of(this).region}:${cdk.Stack.of(this).account}:stack/blueprint-*-website-stack/*`,
        ],
      }),
    );

    // Only signed-in members of the shared Blueprint user pool may call the API.
    // The Lambda also checks that the caller is in the deploy group.
    const userPool = cognito.UserPool.fromUserPoolArn(
      this,
      "BlueprintUserPool",
      cdk.Fn.importValue("blueprint-auth-stack-UserPoolArn"),
    );
    const authorizer = new apigateway.CognitoUserPoolsAuthorizer(
      this,
      "ApiDeployAuthorizer",
      { cognitoUserPools: [userPool] },
    );

    const api = new apigateway.RestApi(this, "ApiDeployGateway", {
      description: "API Gateway for deployment trigger",
      defaultMethodOptions: {
        authorizer,
        authorizationType: apigateway.AuthorizationType.COGNITO,
      },
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: apigateway.Cors.ALL_METHODS,
        allowHeaders: apigateway.Cors.DEFAULT_HEADERS,
      },
    });

    // Rejections from API Gateway itself (for example a missing token) need
    // CORS headers too, or the browser hides the real error from the site.
    for (const type of [
      apigateway.ResponseType.DEFAULT_4XX,
      apigateway.ResponseType.DEFAULT_5XX,
    ]) {
      api.addGatewayResponse(`ApiDeploy${type.responseType}`, {
        type,
        responseHeaders: {
          "Access-Control-Allow-Origin": "'*'",
          "Access-Control-Allow-Headers": `'${apigateway.Cors.DEFAULT_HEADERS.join(",")}'`,
        },
      });
    }

    const deployResource = api.root.addResource("deploy");
    const deploymentResource = api.root.addResource("deployment");
    const deploymentsResource = api.root.addResource("deployments");

    const requestModel = new apigateway.Model(this, "DeployRequestModel", {
      restApi: api,
      contentType: "application/json",
      schema: {
        schema: apigateway.JsonSchemaVersion.DRAFT4,
        title: "DeployRequest",
        type: apigateway.JsonSchemaType.OBJECT,
        properties: {
          name: { type: apigateway.JsonSchemaType.STRING },
          subdomain: { type: apigateway.JsonSchemaType.STRING },
          githubRepositoryName: { type: apigateway.JsonSchemaType.STRING },
          githubBranchName: { type: apigateway.JsonSchemaType.STRING },
          requiresAuth: { type: apigateway.JsonSchemaType.BOOLEAN },
          includeRootDomain: { type: apigateway.JsonSchemaType.BOOLEAN },
        },
        required: [
          "name",
          "subdomain",
          "githubRepositoryName",
          "githubBranchName",
          "requiresAuth",
          "includeRootDomain",
        ],
      },
    });

    const deleteRequestModel = new apigateway.Model(
      this,
      "DeleteDeployRequestModel",
      {
        restApi: api,
        contentType: "application/json",
        schema: {
          schema: apigateway.JsonSchemaVersion.DRAFT4,
          title: "DeleteDeployRequest",
          type: apigateway.JsonSchemaType.OBJECT,
          properties: {
            name: { type: apigateway.JsonSchemaType.STRING },
            githubRepositoryName: { type: apigateway.JsonSchemaType.STRING },
            subdomain: { type: apigateway.JsonSchemaType.STRING },
          },
          required: ["name", "githubRepositoryName", "subdomain"],
        },
      },
    );
    const updateRequestModel = new apigateway.Model(
      this,
      "UpdateDeployRequestModel",
      {
        restApi: api,
        contentType: "application/json",
        schema: {
          schema: apigateway.JsonSchemaVersion.DRAFT4,
          title: "UpdateDeployRequest",
          type: apigateway.JsonSchemaType.OBJECT,
          properties: {
            subdomain: { type: apigateway.JsonSchemaType.STRING },
          },
          required: ["subdomain"],
        },
      },
    );
    const deploymentById = deploymentResource.addResource("{executionId}");
    const deploymentStatusModel = new apigateway.Model(
      this,
      "DeploymentStatusModel",
      {
        restApi: api,
        contentType: "application/json",
        schema: {
          schema: apigateway.JsonSchemaVersion.DRAFT4,
          title: "DeploymentStatus",
          type: apigateway.JsonSchemaType.OBJECT,
          properties: {
            executionId: { type: apigateway.JsonSchemaType.STRING },
            status: { type: apigateway.JsonSchemaType.STRING },
            stages: {
              type: apigateway.JsonSchemaType.ARRAY,
              items: {
                type: apigateway.JsonSchemaType.OBJECT,
                properties: {
                  name: { type: apigateway.JsonSchemaType.STRING },
                  status: { type: apigateway.JsonSchemaType.STRING },
                  lastUpdate: { type: apigateway.JsonSchemaType.STRING },
                },
              },
            },
            url: { type: apigateway.JsonSchemaType.STRING },
            error: { type: apigateway.JsonSchemaType.STRING },
          },
          required: ["executionId", "status", "stages"],
        },
      },
    );

    const requestValidator = new apigateway.RequestValidator(
      this,
      "DeployRequestValidator",
      {
        restApi: api,
        validateRequestBody: true,
      },
    );

    deployResource.addMethod(
      "POST",
      new apigateway.LambdaIntegration(apiLambdaFunction),
      {
        requestModels: { "application/json": requestModel },
        requestValidator,
      },
    );

    deploymentResource.addMethod(
      "DELETE",
      new apigateway.LambdaIntegration(apiLambdaFunction),
      {
        requestModels: { "application/json": deleteRequestModel },
        requestValidator,
      },
    );

    deploymentsResource.addMethod(
      "GET",
      new apigateway.LambdaIntegration(apiLambdaFunction),
      {
        requestValidator: new apigateway.RequestValidator(
          this,
          "ListDeploymentsRequestValidator",
          {
            restApi: api,
            validateRequestBody: false,
            validateRequestParameters: false,
          },
        ),
        methodResponses: [{ statusCode: "200" }, { statusCode: "500" }],
      },
    );

    deploymentById.addMethod(
      "GET",
      new apigateway.LambdaIntegration(apiLambdaFunction),
      {
        requestParameters: {
          "method.request.path.executionId": true,
        },
        requestValidator: requestValidator,
        methodResponses: [
          {
            statusCode: "200",
            responseModels: {
              "application/json": deploymentStatusModel,
            },
          },
          { statusCode: "400" },
          { statusCode: "404" },
          { statusCode: "500" },
        ],
      },
    );

    deploymentById.addMethod(
      "PUT",
      new apigateway.LambdaIntegration(apiLambdaFunction),
      {
        requestParameters: {
          "method.request.path.executionId": true,
        },
        requestModels: { "application/json": updateRequestModel },
        requestValidator,
        methodResponses: [
          { statusCode: "200" },
          { statusCode: "400" },
          { statusCode: "404" },
          { statusCode: "500" },
        ],
      },
    );

    new cdk.CfnOutput(this, "ApiDeployUrl", {
      value: api.url,
    });

    new cdk.CfnOutput(this, "ApiDeployEndpoint", {
      value: `${api.url}deploy`,
    });

    new cdk.CfnOutput(this, "ApiDeploymentEndpoint", {
      value: `${api.url}deployment`,
    });

    new cdk.CfnOutput(this, "ApiDeploymentsEndpoint", {
      value: `${api.url}deployments`,
    });
  }
}
