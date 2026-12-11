/// <reference path="./.sst/platform/config.d.ts" />

// The Tesserix CMS (Payload, multi-tenant: tesserix.app and YES Hospital) on AWS, in the platform
// account (ap-south-1): the Payload server on OpenNext (CloudFront + Lambda) at cms.tesserix.app,
// its media in a private S3 bucket behind its own CloudFront at media.cms.tesserix.app, and its
// database `cms` on the shared platform Postgres.
//   npx sst deploy --stage production   (automatic from main via CI, behind the production
//                                         environment's reviewer). One stage only.
// See README.md for the SSM parameters and the one-time steps.

const ACCOUNTS: Record<string, string> = {
  production: "916521377677",
};

const DOMAIN = "cms.tesserix.app";
const MEDIA_DOMAIN = `media.${DOMAIN}`;

export default $config({
  app(input) {
    const stage = input?.stage ?? "";
    if (!ACCOUNTS[stage]) throw new Error(`unknown stage "${stage}": use ${Object.keys(ACCOUNTS).join(" or ")}`);
    return {
      name: "tesserix-cms",
      home: "aws",
      removal: "retain",
      protect: true,
      providers: {
        aws: {
          region: "ap-south-1",
          // Refuses to run against the wrong account, whatever credentials are loaded.
          allowedAccountIds: [ACCOUNTS[stage]],
        },
        // tesserix.app is a Cloudflare zone: the certificate validation records and the CNAMEs
        // (CLOUDFLARE_API_TOKEN, DNS edit on the zone).
        cloudflare: "6.15.0",
      },
    };
  },

  async run() {
    const stage = $app.stage;
    const region = "ap-south-1";
    const account = ACCOUNTS[stage];
    const prefix = `/tesserix-cms/${stage}`;
    const paramArn = (name: string) => `arn:aws:ssm:${region}:${account}:parameter${prefix}/${name}`;

    // aws-foundation's outputs: the VPC and the shared Postgres.
    const foundation = (name: string) => aws.ssm.getParameterOutput({ name: `/platform/${name}` }).value;
    const vpc = {
      privateSubnets: foundation("network/private-subnet-ids").apply((v) => v.split(",")),
      // The cms client group, the only way past the database's group on 5432. Created by an
      // aws-foundation PR: until it is applied this lookup fails the deploy (README).
      securityGroups: [foundation("postgres/clients/cms/security-group-id")],
    };
    const adminSecretArn = foundation("postgres/admin-secret-arn");
    // The connection both Lambdas build their URL from (payload.config.ts databaseUrl,
    // functions/db-bootstrap.ts). The password is never env: it comes from SSM_ENV.
    // TLS is verified: Node 20+ Lambda runtimes ship the RDS CAs in /var/runtime/ca-cert.pem but
    // load them only when NODE_EXTRA_CA_CERTS names that file. A wrong CA fails DbBootstrapRun,
    // so the deploy stops before the server changes.
    const dbEnv = {
      DB_HOST: foundation("postgres/endpoint"),
      DB_PORT: foundation("postgres/port"),
      DB_NAME: "cms",
      DB_USER: "cms_app",
      DB_SSLMODE: "verify-full",
      NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
    };

    // Secrets are SSM SecureStrings created before the first deploy (README). Each Lambda gets the
    // names it lists in SSM_ENV and reads them through the Parameters and Secrets extension at
    // start (src/lib/ssm-env.ts); never plain env, never an output. "?name" is optional: missing,
    // the app runs without that feature.
    const ssmLayer = aws.ssm.getParameterOutput({
      name: "/aws/service/aws-parameters-and-secrets-lambda-extension/arm64/latest",
    }).value;
    const asLambdaSsm = (s: Record<string, string>) => ({
      SSM_ENV: Object.entries(s)
        .map(([k, v]) => (v.startsWith("?") ? `${k}=?${prefix}/${v.slice(1)}` : `${k}=${prefix}/${v}`))
        .join(","),
    });
    const ssmRead = (s: Record<string, string>) => [
      { actions: ["ssm:GetParameter"], resources: [...new Set(Object.values(s).map((v) => v.replace(/^\?/, "")))].map(paramArn) },
      // SecureStrings use the account's aws/ssm key; decrypt only through SSM.
      {
        actions: ["kms:Decrypt"],
        resources: ["*"],
        conditions: [{ test: "StringEquals", variable: "kms:ViaService", values: [`ssm.${region}.amazonaws.com`] }],
      },
    ];

    // sst@4.17.2's Cloudflare adapter has no `override`: an existing record for a host makes the
    // CNAME create fail, so the GKE-era record is deleted by hand first (README). Zone by name,
    // so the deploy needs no CLOUDFLARE_DEFAULT_ACCOUNT_ID.
    const dns = sst.cloudflare.dns({
      zone: cloudflare.getZonesOutput({ name: "tesserix.app" }).results.apply((z) => z[0].id),
    });

    // ─── Database: role cms_app and database cms ────────────────────────
    const bootstrapSecrets = { DB_PASSWORD: "db/app-password" };
    const bootstrap = new sst.aws.Function("DbBootstrap", {
      handler: "functions/db-bootstrap.handler",
      runtime: "nodejs22.x",
      architecture: "arm64",
      timeout: "1 minute",
      vpc,
      layers: [ssmLayer],
      nodejs: { esbuild: { external: ["pg-native"] } },
      environment: { ...dbEnv, ADMIN_SECRET_ARN: adminSecretArn, ...asLambdaSsm(bootstrapSecrets) },
      permissions: [
        ...ssmRead(bootstrapSecrets),
        // Read through the same extension (its Secrets Manager endpoint).
        { actions: ["secretsmanager:GetSecretValue"], resources: [adminSecretArn] },
      ],
    });
    // Runs on every deploy (the trigger changes each time), before the server takes new code: it
    // sets cms_app's password from db/app-password, so rotating is "update the parameter, deploy".
    // A FunctionError fails `sst deploy`. dependsOn the component so its role policy exists first.
    const bootstrapRun = new aws.lambda.Invocation(
      "DbBootstrapRun",
      { functionName: bootstrap.name, input: "{}", triggers: { deploy: Date.now().toString() } },
      { dependsOn: [bootstrap] },
    );

    // ─── Media: private bucket behind CloudFront ────────────────────────
    // Objects keep the GCS layout, `<tenant-slug>/<filename>` (Media.ts `prefix`), so the GCS
    // objects copy in unchanged. Payload writes them and generates their URLs under
    // MEDIA_PUBLIC_URL (disablePayloadAccessControl): the sites load files from this CDN.
    const media = new sst.aws.Bucket("Media", { access: "cloudfront" });
    const mediaCdn = new sst.aws.Router("MediaCdn", { domain: { name: MEDIA_DOMAIN, dns } });
    mediaCdn.routeBucket("/", media);

    // ─── Payload (OpenNext on CloudFront) ───────────────────────────────
    // In the private subnets with the cms client group for Postgres; S3, SSM, Resend and the
    // sites' revalidate endpoints through the NAT. Plain default protection (public function URL
    // behind CloudFront): OAC signing needs a Lambda@Edge function in us-east-1, which the org
    // SCP refuses for now. REVALIDATE_TIMEOUT_MS and EMAIL_FROM keep their code defaults (5 s,
    // cms@tesserix.app).
    const serverSecrets = {
      PAYLOAD_SECRET: "payload-secret",
      DB_PASSWORD: "db/app-password",
      RESEND_API_KEY: "?resend-api-key", // optional: without it mail is logged, not sent
    };
    const cms = new sst.aws.Nextjs("Cms", {
      path: "../..",
      openNextVersion: "4.2.2", // 3.x image optimizer breaks on Next >=16.2.6 (sst#6867)
      domain: { name: DOMAIN, dns },
      // SST ignores server.install for Next.js (the bundle is prebuilt), so Payload's image sizes
      // would have no sharp. Install the linux-arm64 build into a temp dir and merge it in without
      // overwriting (rsync: BSD cp -n exits 1 on a skip): npm --prefix on the bundle itself prunes
      // every other package. As mark8ly's storefront; keep the version in step with package.json.
      buildCommand:
        "npx --yes @opennextjs/aws@4.2.2 build && T=$(mktemp -d) && " +
        "npm install --no-save --no-package-lock --prefix $T --os=linux --cpu=arm64 --libc=glibc sharp@0.35.5 && " +
        "rsync -a --ignore-existing $T/node_modules/ .open-next/server-functions/default/node_modules/ && rm -rf $T",
      vpc,
      // Payload's cold start (and on a new release, its migrations) needs the CPU of the larger size.
      server: { architecture: "arm64", layers: [ssmLayer], memory: "2048 MB", timeout: "30 seconds" },
      environment: {
        PAYLOAD_PUBLIC_SERVER_URL: `https://${DOMAIN}`,
        MEDIA_BUCKET: media.name,
        MEDIA_PUBLIC_URL: `https://${MEDIA_DOMAIN}`,
        ...dbEnv,
        ...asLambdaSsm(serverSecrets),
      },
      permissions: [
        ...ssmRead(serverSecrets),
        // Object access only (put, read, delete): the bucket's own policy and settings stay out of reach.
        { actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], resources: [$interpolate`${media.arn}/*`] },
      ],
      transform: {
        // On the inner aws.lambda.Function: Pulumi does not pass a component's dependsOn down.
        server: (args) => {
          args.transform = {
            ...args.transform,
            function: (_fn: unknown, opts: $util.CustomResourceOptions) => {
              opts.dependsOn = [bootstrapRun];
            },
          };
        },
      },
    });

    return {
      url: cms.url,
      mediaUrl: mediaCdn.url,
      mediaBucket: media.name,
      bootstrap: bootstrap.name,
    };
  },
});
