/**
 * The signer: a Lambda function behind a Function URL that hands out short-lived, read-only S3 credentials.
 *
 * Only the Worker can use it. Each POST carries a JSON credentials request (shared/signerChannel.ts) whose
 * HMAC, made with a channel key both sides hold, proves it came from the Worker. The signer then checks the
 * Cloudflare Access assertion itself (the same rules as the Worker: a current application token for a person, or
 * for a configured service token), so credentials are only ever issued for a signed-in session, and
 * assumes the origin-read role (credentials.ts) with a session policy limited to the reader's objects.
 *
 * Order of checks, cheapest first:
 * 1. method POST and a body of at most `MAX_REQUEST_BYTES`;
 * 2. the request's exact shape and timestamp window (`parseSignRequest`);
 * 3. settings, from the cache or SSM, and the role ARN (503 when either is missing);
 * 4. the channel key for the key ID and the MAC;
 * 5. the assertion (401 when invalid, 503 when the Access keys can't be fetched);
 * then STS issues the credentials (503 when it fails or the time budget is spent).
 *
 * The whole call runs against `BUDGET_MS`, which stays below the Worker's own wait for the signer: SSM (two
 * attempts), a cold Access key fetch and STS each have their own limits, and STS gets only what is left of
 * the budget, so a slow dependency ends in a 503 the Worker still receives rather than in a Worker timeout.
 *
 * Answers are JSON with `Cache-Control: no-store`: 200 `CredentialsResponse`, or `{ error }` with 401
 * `channel` (any channel failure, without detail), 401 `unauthenticated`, 403 `forbidden`, 405, or 503
 * `unavailable`. Logs hold the outcome code and timing only: never the request, assertion, credentials or
 * settings. Besides the total (`ms`), each log entry carries the time of every phase that ran: `settingsMs`
 * (settings cache or SSM), `macMs` (channel key import and MAC check), `accessMs` (assertion check, including
 * a cold Access key fetch) and `stsMs` (the STS call, logged whether it succeeded or failed). A phase that
 * didn't run is left out, so a slow cold call shows which dependency it waited on.
 */
import { AccessJwtVerifier } from "arcanum-accounts/access";
import {
  MAX_REQUEST_BYTES,
  importChannelKey,
  parseSignRequest,
  verifyRequestMac,
  type CredentialsResponse,
  type SignerError,
} from "@/shared/signerChannel.ts";
import { sessionPolicy, stsAssumeRole, type AssumeRole } from "@/signer/src/credentials.ts";
import {
  SettingsCache,
  awsEnvironment,
  ssmSettingsReader,
  type AwsEnvironment,
  type SettingsReader,
} from "@/signer/src/settings.ts";

/** Time budget for one call, in milliseconds; see the file summary. */
export const BUDGET_MS = 7000;
/** STS isn't called with less than this left of the budget. */
const MIN_STS_MS = 300;

/** The parts of a Function URL (payload format 2.0) event the signer reads. */
export interface FunctionUrlEvent {
  body?: string;
  isBase64Encoded?: boolean;
  requestContext?: { http?: { method?: string } };
}

export interface FunctionUrlResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

export interface SignerDeps {
  settings: SettingsCache;
  verifier: AccessJwtVerifier;
  aws: AwsEnvironment | null;
  /** The origin-read role to assume (`ORIGIN_ROLE_ARN`); null when unset. */
  roleArn: string | null;
  assumeRole: AssumeRole;
  now: () => number;
  log: (entry: Record<string, unknown>) => void;
}

function reply(status: number, body: CredentialsResponse | { error: SignerError | "method_not_allowed" }) {
  return {
    statusCode: status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
    body: JSON.stringify(body),
  };
}

/** Decodes the body within the size limit; null when it is missing, too large or not valid UTF-8 JSON. */
function readBody(event: FunctionUrlEvent): unknown {
  const raw = event.body;
  if (typeof raw !== "string") return null;
  let bytes: Uint8Array;
  // A string is never shorter in UTF-8 bytes than in UTF-16 code units, so a longer string is over the limit
  // before it is encoded.
  if (raw.length > Math.ceil(MAX_REQUEST_BYTES / 3) * 4) return null;
  if (event.isBase64Encoded) {
    bytes = Buffer.from(raw, "base64");
  } else {
    if (raw.length > MAX_REQUEST_BYTES) return null;
    bytes = new TextEncoder().encode(raw);
  }
  if (bytes.byteLength > MAX_REQUEST_BYTES) return null;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return null;
  }
}

/** Handles one Function URL invocation with explicit dependencies; `handler` below supplies the real ones. */
export async function handle(event: FunctionUrlEvent, deps: SignerDeps): Promise<FunctionUrlResult> {
  const started = deps.now();
  const phases: Record<string, number> = {};
  // Runs one phase and records its duration under `<name>Ms`, also when it throws.
  const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const at = deps.now();
    try {
      return await run();
    } finally {
      phases[`${name}Ms`] = deps.now() - at;
    }
  };
  /** `kind` (person or service, never who) is logged on issuance, so a test can tell which kind was served. */
  const done = (outcome: string, result: FunctionUrlResult, kind?: string) => {
    deps.log({
      outcome,
      status: result.statusCode,
      ms: deps.now() - started,
      ...(kind ? { kind } : {}),
      ...phases,
    });
    return result;
  };
  if (event.requestContext?.http?.method !== "POST")
    return done("method", reply(405, { error: "method_not_allowed" }));

  const request = parseSignRequest(readBody(event), deps.now());
  if (!request) return done("channel_shape", reply(401, { error: "channel" }));

  const settings = await timed("settings", () => deps.settings.get());
  const aws = deps.aws;
  if (!settings || !aws || !deps.roleArn)
    return done("settings_unavailable", reply(503, { error: "unavailable" }));

  const secret = settings.channelKeys[request.keyId];
  const macOk = await timed("mac", async () => {
    const channelKey = secret ? await importChannelKey(secret, "verify") : null;
    return channelKey !== null && (await verifyRequestMac(request, channelKey));
  });
  if (!macOk) return done("channel_mac", reply(401, { error: "channel" }));

  const access = await timed("access", () =>
    deps.verifier.verify(request.assertion, {
      teamOrigin: settings.teamOrigin,
      audience: settings.accessAud,
      serviceClientIds: settings.serviceClientIds ?? [],
    }),
  );
  if (!access.ok) {
    if (access.reason === "unavailable")
      return done("access_unavailable", reply(503, { error: "unavailable" }));
    return done("unauthenticated", reply(401, { error: "unauthenticated" }));
  }

  const remaining = started + BUDGET_MS - deps.now();
  if (remaining < MIN_STS_MS) return done("budget_spent", reply(503, { error: "unavailable" }));
  try {
    const roleArn = deps.roleArn;
    const issued = await timed("sts", () =>
      deps.assumeRole(aws, {
        roleArn,
        policy: sessionPolicy(settings.bucket),
        timeoutMs: remaining,
      }),
    );
    return done(
      "issued",
      reply(200, {
        accessKeyId: issued.accessKeyId,
        secretAccessKey: issued.secretAccessKey,
        sessionToken: issued.sessionToken,
        expiresAt: Math.floor(issued.expiration.getTime() / 1000),
        bucket: settings.bucket,
        region: aws.region,
      }),
      access.identity.kind,
    );
  } catch {
    return done("sts_failed", reply(503, { error: "unavailable" }));
  }
}

/** Builds the dependencies from the Lambda environment; one set per execution environment. */
export function lambdaDeps(env: NodeJS.ProcessEnv, settingsReader?: SettingsReader): SignerDeps {
  const aws = awsEnvironment(env);
  const parameter = env.SETTINGS_PARAMETER;
  const read: SettingsReader =
    settingsReader ??
    (parameter
      ? ssmSettingsReader(parameter, () => awsEnvironment(env))
      : () => Promise.reject(new Error("SETTINGS_PARAMETER missing")));
  const roleArn = env.ORIGIN_ROLE_ARN?.trim();
  return {
    settings: new SettingsCache(read),
    verifier: new AccessJwtVerifier(),
    aws,
    roleArn: roleArn?.startsWith("arn:") ? roleArn : null,
    assumeRole: stsAssumeRole,
    now: Date.now,
    log: (entry) => {
      console.log(JSON.stringify(entry));
    },
  };
}

// Built on first use, so a warm execution environment keeps its settings, key and Access-key caches.
let deps: SignerDeps | null = null;

/** The Lambda entry point. Credentials rotate in the environment, so they are re-read on each call. */
export async function handler(event: FunctionUrlEvent): Promise<FunctionUrlResult> {
  deps ??= lambdaDeps(process.env);
  deps.aws = awsEnvironment(process.env);
  return handle(event, deps);
}
