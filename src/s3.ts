/**
 * Upload the recorded video to VideoMule's S3 bucket WITHOUT holding any AWS
 * credentials — by reusing the dashboard's existing session-guarded presign route
 * exactly as the browser uploader does:
 *
 *   1. POST /api/upload { size, contentType }  → { presignedUrl, readUrl, fileKey }
 *   2. PUT the webm bytes to presignedUrl       (straight to the Remotion bucket)
 *
 * Both calls go through the logged-in context's APIRequestContext (browser.ts
 * `authedRequest`), so the NextAuth session cookie attaches automatically. The AWS
 * credentials stay server-side inside /api/upload; the bridge never sees them. The
 * returned readUrl/fileKey are what the seed payload passes as s3Url/s3Key.
 */

import { stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { basename } from "node:path";
import type { APIRequestContext } from "playwright-core";

export interface UploadedVideo {
  s3Key: string;
  s3Url: string;
}

interface PresignResponse {
  presignedUrl: string;
  readUrl: string;
  fileKey: string;
}

/** Read the whole file into a Buffer (recordings are tens of MB — fine for a PUT body). */
async function readFileBuffer(filePath: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of createReadStream(filePath)) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * Presign + PUT the recording. `request` is the session-cookie-bound APIRequestContext
 * from the logged-in VideoMule browser context; `dashboardBaseUrl` is the dashboard
 * origin the presign route lives on.
 */
export async function uploadVideo(
  request: APIRequestContext,
  dashboardBaseUrl: string,
  filePath: string,
  contentType = "video/webm"
): Promise<UploadedVideo> {
  const { size } = await stat(filePath);

  // 1. Ask the dashboard (session-authed) for a presigned PUT URL. No AWS creds here.
  const base = dashboardBaseUrl.replace(/\/$/, "");
  const presignRes = await request.post(`${base}/api/upload`, {
    headers: { "content-type": "application/json" },
    data: { size, contentType },
  });
  if (!presignRes.ok()) {
    const detail = await presignRes.text().catch(() => "");
    throw new Error(
      `Presign request to ${base}/api/upload failed (HTTP ${presignRes.status()}): ` +
        `${detail.slice(0, 300)}. Is the VideoMule session still valid? (run login)`
    );
  }
  const presign = (await presignRes.json()) as PresignResponse;
  if (!presign.presignedUrl || !presign.readUrl || !presign.fileKey) {
    throw new Error(
      `Presign response missing fields (got keys: ${Object.keys(presign).join(", ")}).`
    );
  }

  // 2. PUT the bytes straight to S3 via the presigned URL. The URL carries its own
  //    (temporary, scoped) authorization — no cookie, no AWS creds on this call.
  const body = await readFileBuffer(filePath);
  const putRes = await request.put(presign.presignedUrl, {
    headers: { "content-type": contentType },
    data: body,
  });
  if (!putRes.ok()) {
    const detail = await putRes.text().catch(() => "");
    throw new Error(
      `S3 upload (PUT ${basename(filePath)}) failed (HTTP ${putRes.status()}): ${detail.slice(0, 300)}`
    );
  }

  return { s3Key: presign.fileKey, s3Url: presign.readUrl };
}
