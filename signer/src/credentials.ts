/**
 * Issues the signer's read credentials: an STS `AssumeRole` on the origin-read role named by the
 * `ORIGIN_ROLE_ARN` environment variable, for `CREDENTIAL_LIFETIME_SECONDS`, with a session policy that
 * limits the session to `s3:GetObject` on the reader's objects.
 *
 * The session policy repeats the role's own policy on purpose: a session's permissions are the intersection
 * of the two, so a mistake widening either one alone still leaves the other as the limit. IAM's `*` matches
 * across `/`, so each pattern covers every object under its prefix; the Worker's own key checks decide which
 * of those it actually fetches.
 *
 * The STS client is the AWS SDK v3 client bundled into the signer (scripts/build-signer.ts), so nothing
 * depends on the SDK version the Lambda runtime ships. A client is made per call with the execution role's
 * current credentials; calls happen about once per Worker isolate every ten minutes, so connection reuse
 * doesn't matter. The client makes one attempt, limited to `STS_TIMEOUT_MS` or the caller's remaining time
 * budget if that is shorter (handler.ts). The client has no logger, so neither the request nor the answer
 * reaches the logs.
 */
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { CREDENTIAL_LIFETIME_SECONDS } from "@/shared/signerChannel.ts";
import type { AwsEnvironment } from "@/signer/src/settings.ts";

/**
 * Object key patterns the session may read: the content shapes and the Android update objects. Both APK keys
 * are listed so a Worker reading either `Arcanum.apk` (APP_APK_KEY) or the earlier `Library.apk` keeps working
 * while a deployment switches between them; the earlier key is removed once its object is deleted.
 */
export const READABLE_PATTERNS = [
  "library.json",
  "novels/*/novel.json",
  "novels/*/chapters/*",
  "novels/*/covers/*",
  "app/android/latest.json",
  "app/android/Arcanum.apk",
  "app/android/Library.apk",
] as const;

const STS_TIMEOUT_MS = 2000;
const SESSION_NAME = "novel-reader-signer";

export interface IssuedCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
}

/** Assumes `roleArn` with `policy` as the session policy within `timeoutMs`; throws on any failure. */
export type AssumeRole = (
  aws: AwsEnvironment,
  request: { roleArn: string; policy: string; timeoutMs: number },
) => Promise<IssuedCredentials>;

/** The session policy for `bucket`, as the JSON text STS expects. */
export function sessionPolicy(bucket: string): string {
  return JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: "s3:GetObject",
        Resource: READABLE_PATTERNS.map((pattern) => `arn:aws:s3:::${bucket}/${pattern}`),
      },
    ],
  });
}

/** The real `AssumeRole`, through STS's regional endpoint for the execution role's Region. */
export const stsAssumeRole: AssumeRole = async (aws, { roleArn, policy, timeoutMs }) => {
  const limit = Math.min(STS_TIMEOUT_MS, timeoutMs);
  const client = new STSClient({
    region: aws.region,
    credentials: {
      accessKeyId: aws.accessKeyId,
      secretAccessKey: aws.secretAccessKey,
      ...(aws.sessionToken ? { sessionToken: aws.sessionToken } : {}),
    },
    maxAttempts: 1,
    requestHandler: { requestTimeout: limit, connectionTimeout: limit },
  });
  try {
    const answer = await client.send(
      new AssumeRoleCommand({
        RoleArn: roleArn,
        RoleSessionName: SESSION_NAME,
        DurationSeconds: CREDENTIAL_LIFETIME_SECONDS,
        Policy: policy,
      }),
      { abortSignal: AbortSignal.timeout(limit) },
    );
    const c = answer.Credentials;
    if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken || !(c.Expiration instanceof Date))
      throw new Error("AssumeRole: incomplete credentials");
    return {
      accessKeyId: c.AccessKeyId,
      secretAccessKey: c.SecretAccessKey,
      sessionToken: c.SessionToken,
      expiration: c.Expiration,
    };
  } finally {
    client.destroy();
  }
};
