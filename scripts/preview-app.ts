/**
 * Node-side pieces of the local servers' app download routes (the `local-content` plugin in vite.config.ts):
 * an object reader over a local folder laid out like the bucket, and the conversions between Node's HTTP
 * objects and the web `Request`/`Response` types the shared handlers (shared/appRoutes.ts) use.
 */
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { ObjectReader } from "../shared/appRoutes.ts";

/** Whether `target` is `root` itself or lies inside it; both are real (link-free) absolute paths. */
function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Object reader over a local folder laid out like the bucket: a key's slash-separated parts are joined under
 * `root`. Without a folder every object is missing.
 *
 * Symbolic links and junctions are resolved before anything is opened: the root and the file are each turned
 * into their real path, and a file whose real path lies outside the real root counts as missing, so a link
 * inside the folder can't serve a file from elsewhere on the disk. The file is then opened once, and that one
 * handle gives both its size and its bytes, so the size describes the same file that is streamed.
 *
 * After opening, the path is resolved again and compared with the open file's identity (device and inode), so
 * a link swapped in between the first resolution and the open is caught too.
 */
export function folderReader(root: string | undefined): ObjectReader {
  return async (key, method) => {
    if (!root) return { kind: "missing" };
    let realRoot: string;
    let realFile: string;
    let joined: string;
    try {
      realRoot = await realpath(root);
      joined = path.join(realRoot, ...key.split("/"));
      realFile = await realpath(joined);
    } catch {
      return { kind: "missing" };
    }
    if (!isInside(realRoot, realFile)) return { kind: "missing" };
    let handle: FileHandle;
    try {
      handle = await open(realFile, "r");
    } catch {
      return { kind: "missing" };
    }
    try {
      const info = await handle.stat({ bigint: true });
      // The key's path resolved once more, now that the file is open: if it still leads inside the root to
      // the very file that was opened, no link was swapped in between.
      const again = await realpath(joined);
      const now = await stat(again, { bigint: true });
      if (!info.isFile() || !isInside(realRoot, again) || now.dev !== info.dev || now.ino !== info.ino) {
        await handle.close();
        return { kind: "missing" };
      }
      const size = Number(info.size);
      if (method === "HEAD") {
        await handle.close();
        return { kind: "found", body: null, size };
      }
      // The stream owns the handle from here and closes it when it ends, fails or is cancelled.
      const stream = handle.createReadStream();
      // Node's web stream type is structurally the DOM one the handlers expect; the libraries name them apart.
      const body = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
      return { kind: "found", body, size };
    } catch {
      await handle.close().catch(() => undefined);
      return { kind: "missing" };
    }
  };
}

/** A Node request's headers as web `Headers`; repeated headers keep each value. */
export function webHeaders(headers: IncomingHttpHeaders): Headers {
  const out = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) out.append(name, item);
  }
  return out;
}

/**
 * Writes a web `Response` to a Node server response, streaming the body. `pipeline` destroys the body when
 * the response ends early (the client went away), which cancels the web stream and with it the file read
 * behind it, so an abandoned download doesn't keep a file handle open. That early close is the client's
 * choice, not a server failure, so it resolves quietly; any other error is passed on.
 */
export async function sendResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    res.setHeader(name, value);
  });
  if (!response.body) {
    res.end();
    return;
  }
  const body = Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>);
  try {
    await pipeline(body, res);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ERR_STREAM_PREMATURE_CLOSE" && !res.writableFinished) return;
    throw error;
  }
}
