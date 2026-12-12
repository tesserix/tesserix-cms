# infra/aws: the CMS on AWS

The `tesserix-cms` SST app, production stage only, in the platform account (916521377677, ap-south-1):

- **Cms**: Payload on OpenNext (`sst.aws.Nextjs`): CloudFront, a public server function URL behind it, and an arm64 server Lambda in the platform VPC's private subnets with the `cms` Postgres client security group. Served at `https://cms.tesserix.app`.
- **Media**: a private S3 bucket. CloudFront (the `MediaCdn` router) serves it at `https://media.cms.tesserix.app`. Payload writes objects as `<tenant-slug>/<filename>` (the `prefix` field in `src/collections/Media.ts`), the GCS layout, and its file URLs point at that CDN (`MEDIA_PUBLIC_URL`). The server can put, get and delete objects, nothing else.
- **DbBootstrap**: a Node Lambda that every `sst deploy` invokes (`DbBootstrapRun`) before the server takes new code. It reads the RDS admin secret (`/platform/postgres/admin-secret-arn`) and then, idempotently:
  - creates role `cms_app` if missing;
  - sets the role's password from `db/app-password` on every run;
  - creates database `cms`, owned by `cms_app`, if missing.

  A failure fails the deploy.
- **Schema**: Payload applies `src/migrations` itself when a production server starts (`prodMigrations`). `npm run migrate` still works locally against `DATABASE_URL`.

Secrets reach the Lambdas through `SSM_ENV` and the Parameters and Secrets extension layer (`src/lib/ssm-env.ts`, loaded by `src/instrumentation.ts`). They are never plain env. The server builds its database URL from `DB_HOST`, `DB_PORT`, `DB_NAME` and `DB_USER` (env) plus `DB_PASSWORD` (SSM), with `sslmode=verify-full`. The certificate is checked against the RDS CAs that the Lambda runtime ships in `/var/runtime/ca-cert.pem` (`NODE_EXTRA_CA_CERTS`).

## Before the first deploy

1. **Foundation.** The aws-foundation PR that adds the `cms` Postgres client must be applied. Until `/platform/postgres/clients/cms/security-group-id` exists, the deploy fails at that lookup (`ParameterNotFound`). That failure is deliberate.
2. **GitHub.** Set these on the repository:
   - the `production` environment, with a required reviewer and deployments limited to `main`. Create it first: GitHub creates a missing environment on first use with no protection.
   - variable `AWS_DEPLOY_ROLE_ARN` = `arn:aws:iam::916521377677:role/github-deploy`. Until it is set, the deploy job is skipped.
   - secret `CLOUDFLARE_API_TOKEN`: DNS edit and Zone read on the `tesserix.app` zone. The workflow names the account in `CLOUDFLARE_DEFAULT_ACCOUNT_ID`, since a zone-scoped token cannot read it.
3. **Cloudflare.** Delete the GKE-era record for `cms.tesserix.app`, and `media.cms.tesserix.app` if there is one. sst@4.17.2's Cloudflare DNS adapter has no `override`, so creating the CNAME fails while either record exists. Expect a short outage between the delete and the deploy (the host already answers 530).
4. **SSM parameters.** Create these as SecureStrings in ap-south-1, under `/tesserix-cms/production/`. Pipe each value through stdin so it stays out of shell history:

   ```sh
   put() { aws ssm put-parameter --region ap-south-1 --type SecureString --name "/tesserix-cms/production/$1" --value file:///dev/stdin; }
   openssl rand -hex 32 | tr -d '\n' | put db/app-password
   ```

| Parameter | Read by | Value |
| --- | --- | --- |
| `payload-secret` | server | Payload signs sessions with it. Copy the GKE value (OpenBao, the CMS's `PAYLOAD_SECRET`) to keep editors signed in. A new value also works (`openssl rand -hex 32 \| tr -d '\n'`), but everyone has to sign in again. |
| `db/app-password` | DbBootstrap (sets it on `cms_app`), server | A new value: `openssl rand -hex 32 \| tr -d '\n'`. To rotate it, update the parameter and deploy. The bootstrap sets the new password before the server picks it up, so cold starts in between fail until the deploy finishes. |
| `resend-api-key` | server | The Resend API key (copy the GKE `RESEND_API_KEY`). Optional, marked `?` in `SSM_ENV`: without it, approver emails and password resets are logged instead of sent. |

There are no revalidation secrets here. The CMS signs each site's revalidation webhook with that tenant's `webhookSecret`, a field on the tenant record in the database (super-admins only), not env. Those secrets travel with the data copy.

## First deploy

One deploy creates everything: the bucket and its CDN, the certificates, the DNS records, the database and role, and the server. The first request to the server runs the four migrations on the empty `cms` database. Then do the following:

- **Data.** Copy the GKE database into `cms` (as `cms_app`, so it owns the tables), and copy the 57 media objects from GCS into the bucket. Keys are unchanged, for example:

  ```sh
  gsutil -m cp -r gs://tesserix-cms-media-prod-in/* /tmp/cms-media/
  aws s3 sync /tmp/cms-media/ s3://<mediaBucket output>/
  ```

- **Tenants.** On each tenant record, set `revalidateUrl` to the site's public `https://` endpoint (for example `https://tesserix.app/api/revalidate`). The validator now accepts only https, so the GKE in-cluster `http://*.svc.cluster.local` URLs no longer work and must be replaced.
- **Sites.** Each site must allow `media.cms.tesserix.app`:
  - tesserix.app's CSP already allows `https://*.tesserix.app`.
  - YES Hospital reads it at build time from its `CMS_MEDIA_HOST` repository variable. Set that to `media.cms.tesserix.app`.
- **Smoke test.**
  - `curl -i https://cms.tesserix.app/api/users/me` answers `{"user":null}`. This also starts Payload, so any pending migrations run.
  - Sign in to `/admin` and upload an image. The response's `url` and `sizes.*.url` should be under `https://media.cms.tesserix.app/<tenant>/` and should load.
  - In CloudWatch, search the DbBootstrap and server log groups for the values of `db/app-password` and `payload-secret`. Neither may appear.

## Known limits

- **Uploads of about 6 MB or more fail.** A Lambda request payload is capped at 6 MB, and the whole multipart request has to fit. The Media collection allows at most 5 MB per file, which fits. Raising that limit needs client-side uploads straight to S3 (the S3 plugin's `clientUploads`, plus a bucket CORS rule for `PUT` from `cms.tesserix.app`). That is a follow-up.
- **Concurrent cold starts and migrations.** When a release adds a migration, the first cold starts can race to apply it. Each migration runs in a transaction, so the loser's request fails once and the next one finds the migration applied. Hitting `/api/users/me` once right after the deploy avoids the race.
- **Function URL.** The server's function URL is public (plain default protection, no OAC). Lambda@Edge signing in us-east-1 is held back by the org SCP (aws-foundation#8).
