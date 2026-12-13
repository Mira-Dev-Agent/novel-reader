/**
 * The signer's private settings, read from one SSM Parameter Store `SecureString` parameter (JSON) whose
 * name is the function's only configuration (`SETTINGS_PARAMETER`). Reading the function configuration
 * therefore reveals no secret.
 *
 * Settings are cached for at most five minutes and their age is checked before every signature. An expired
 * cache is refreshed; if the refresh fails, the cache is emptied and the caller answers 503, so a signer
 * never keeps signing with settings it can no longer confirm (for example after a channel key is retired).
 * Each read has a time limit and one retry, both well inside the Worker's own timeout for a signer call.
 *
 * The read is a signed `AmazonSSM.GetParameter` call with `WithDecryption`, made with aws4fetch and the
 * execution role's credentials from the Lambda environment.
 */
import { AwsClient } from "aws4fetch";
import { z } from "zod";
import { KEY_ID_PATTERN } from "@/shared/signerChannel.ts";

export const SETTINGS_TTL_MS = 5 * 60 * 1000;
const READ_TIMEOUT_MS = 1500;

const Base64Url32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "a base64url 32-byte key");

/** The parameter's JSON. Unknown fields are rejected so a mistyped name can't silently drop a setting. */
export const SignerSettings = z.strictObject({
  /** Access team origin, `https://<team>.cloudflareaccess.com`. */
  teamOrigin: z.url({ protocol: /^https$/ }),
  /** Access application audience (AUD) tag. */
  accessAud: z.string().min(1),
  /**
   * No longer read: who may sign in is the Access policy's decision. Still accepted so the settings
   * document written for the previous signer loads unchanged (and a rollback can restore it).
   */
  ownerEmails: z.array(z.string().min(3)).optional(),
  /** Client IDs of the Access service tokens accepted as a subject; absent or empty accepts none. */
  serviceClientIds: z.array(z.string().min(1)).optional(),
  bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  /** Channel keys by key ID; two during a rotation. */
  channelKeys: z
    .record(z.string().regex(KEY_ID_PATTERN), Base64Url32)
    .refine((keys) => Object.keys(keys).length > 0, "at least one channel key"),
});
export type SignerSettings = z.infer<typeof SignerSettings>;

/** Execution-role credentials and Region, from the Lambda environment. */
export interface AwsEnvironment {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
}

export function awsEnvironment(env: NodeJS.ProcessEnv): AwsEnvironment | null {
  const { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN, AWS_REGION } = env;
  if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY || !AWS_REGION || !/^[a-z0-9-]+$/.test(AWS_REGION))
    return null;
  return {
    accessKeyId: AWS_ACCESS_KEY_ID,
    secretAccessKey: AWS_SECRET_ACCESS_KEY,
    ...(AWS_SESSION_TOKEN ? { sessionToken: AWS_SESSION_TOKEN } : {}),
    region: AWS_REGION,
  };
}

/** Reads and validates the parameter once (no cache). Throws on any failure. */
export type SettingsReader = () => Promise<SignerSettings>;

/** `credentials` is called for each read, so rotated execution-role credentials are picked up. */
export function ssmSettingsReader(
  name: string,
  credentials: () => AwsEnvironment | null,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): SettingsReader {
  const readOnce = async (): Promise<SignerSettings> => {
    const aws = credentials();
    if (!aws) throw new Error("AWS environment missing");
    const client = new AwsClient({ ...aws, service: "ssm" });
    const request = await client.sign(`https://ssm.${aws.region}.amazonaws.com/`, {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": "AmazonSSM.GetParameter",
      },
      body: JSON.stringify({ Name: name, WithDecryption: true }),
    });
    const response = await fetchImpl(request, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`SSM GetParameter: HTTP ${String(response.status)}`);
    }
    const body = (await response.json()) as { Parameter?: { Type?: unknown; Value?: unknown } };
    // A plaintext String parameter holding channel keys is a provisioning mistake; refuse it.
    if (body.Parameter?.Type !== "SecureString") throw new Error("SSM GetParameter: not a SecureString");
    const value = body.Parameter.Value;
    if (typeof value !== "string") throw new Error("SSM GetParameter: no value");
    // The parsed JSON and any validation issue stay inside this function: messages name fields, never values.
    const parsed = SignerSettings.safeParse(JSON.parse(value));
    if (!parsed.success) throw new Error("Signer settings are invalid");
    return parsed.data;
  };
  return async () => {
    try {
      return await readOnce();
    } catch {
      // One retry covers a dropped connection or a throttled read.
      return readOnce();
    }
  };
}

/**
 * Settings with a cache of at most `SETTINGS_TTL_MS`. `get` returns the cached value while it is young
 * enough, refreshes it otherwise (concurrent callers share one read), and returns null when the refresh
 * fails, leaving nothing cached.
 */
export class SettingsCache {
  private value: { settings: SignerSettings; loadedAt: number } | null = null;
  private inFlight: Promise<SignerSettings | null> | null = null;

  constructor(
    private readonly read: SettingsReader,
    private readonly now: () => number = Date.now,
  ) {}

  get(): Promise<SignerSettings | null> {
    const cached = this.value;
    if (cached && this.now() - cached.loadedAt < SETTINGS_TTL_MS) return Promise.resolve(cached.settings);
    this.value = null;
    this.inFlight ??= this.read()
      .then((settings) => {
        this.value = { settings, loadedAt: this.now() };
        return settings;
      })
      .catch(() => null)
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }
}
