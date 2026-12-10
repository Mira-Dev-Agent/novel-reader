/**
 * The signer: a Lambda function behind a Function URL that returns one presigned S3 URL per request.
 *
 * Only the Worker can use it. Each POST carries a JSON `SignRequest` (shared/signerChannel.ts) whose HMAC,
 * made with a channel key both sides hold, proves it came from the Worker. The signer then checks the owner's
 * Cloudflare Access assertion itself, so the URL is only ever issued for a signed-in owner, and signs only
 * the keys and operations `isSignable` allows.
 *
 * Order of checks, cheapest first:
 * 1. method POST and a body of at most `MAX_REQUEST_BYTES`;
 * 2. the request's shape and timestamp window (`parseSignRequest`);
 * 3. settings, from the cache or SSM (503 when they can't be read);
 * 4. the channel key for the key ID and the MAC;
 * 5. the assertion (401 when invalid, 403 for a non-owner, 503 when the Access keys can't be fetched);
 * 6. the key and operation (403 when not signable);
 * then the URL is signed.
 *
 * Answers are JSON with `Cache-Control: no-store`: 200 `{ url, expiresAt }`, or `{ error }` with 401
 * `channel` (any channel failure, without detail), 401 `unauthenticated`, 403 `forbidden`, 405, or 503
 * `unavailable`. Logs hold the outcome code and timing only: never the assertion, URL, headers or settings.
 */
import { AccessJwtVerifier } from "@/shared/accessJwt.ts";
import {
  MAX_REQUEST_BYTES,
  importChannelKey,
  isSignable,
  parseSignRequest,
  verifyRequestMac,
  type SignResponse,
  type SignerError,
} from "@/shared/signerChannel.ts";
import { presign } from "@/signer/src/presign.ts";
import {
  SettingsCache,
  awsEnvironment,
  ssmSettingsReader,
  type AwsEnvironment,
  type SettingsReader,
} from "@/signer/src/settings.ts";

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
  now: () => number;
  log: (entry: Record<string, unknown>) => void;
}

function reply(status: number, body: SignResponse | { error: SignerError | "method_not_allowed" }) {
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
  const done = (outcome: string, result: FunctionUrlResult) => {
    deps.log({ outcome, status: result.statusCode, ms: deps.now() - started });
    return result;
  };
  if (event.requestContext?.http?.method !== "POST")
    return done("method", reply(405, { error: "method_not_allowed" }));

  const request = parseSignRequest(readBody(event), deps.now());
  if (!request) return done("channel_shape", reply(401, { error: "channel" }));

  const settings = await deps.settings.get();
  if (!settings || !deps.aws) return done("settings_unavailable", reply(503, { error: "unavailable" }));

  const secret = settings.channelKeys[request.keyId];
  const channelKey = secret ? await importChannelKey(secret, "verify") : null;
  if (!channelKey || !(await verifyRequestMac(request, channelKey)))
    return done("channel_mac", reply(401, { error: "channel" }));

  const access = await deps.verifier.verify(request.assertion, {
    teamOrigin: settings.teamOrigin,
    audience: settings.accessAud,
    ownerEmails: settings.ownerEmails,
  });
  if (!access.ok) {
    if (access.reason === "unavailable")
      return done("access_unavailable", reply(503, { error: "unavailable" }));
    if (access.reason === "not_owner") return done("not_owner", reply(403, { error: "forbidden" }));
    return done("unauthenticated", reply(401, { error: "unauthenticated" }));
  }

  if (!isSignable(request.key, request.op)) return done("not_signable", reply(403, { error: "forbidden" }));

  try {
    const signed = await presign(deps.aws, settings.bucket, request.key, request.op, deps.now());
    return done("signed", reply(200, signed));
  } catch {
    return done("sign_failed", reply(503, { error: "unavailable" }));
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
  return {
    settings: new SettingsCache(read),
    verifier: new AccessJwtVerifier(),
    aws,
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
