// domain/images.ts — moved verbatim from actions.ts (move-only refactor, stage 3).
import { type Ctx } from "@hatch/space-sdk";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import { type ImagePreviewOut } from "./schemas";

/* ---------------- 图片路径预览 ----------------
   Root cause of the repeated 「图片文件读不到」 (, twice):
   the privileged handler's filesystem is an isolated sandbox, not the
   owner's home — live privileged read returns empty in production
   (see header comment), so fs.open(~/workspace/your_files/xxx.jpg)
   always fails there while builder-sandbox direct tests (root, real
   home) pass. The only channel that can read host files is the
   owner's Muse agent (same as the memory snapshot push). So:
   cache hit -> serve blob URL instantly (zero AI); privileged direct
   read is still tried first on a miss (zero AI if a future runtime
   grants host fs); only then wake Muse once to push the bytes back
   via saveImagePreview, cached in ctx.blobs for every later preview. */

export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export const IMAGE_PENDING_TIMEOUT_MS = 4 * 60_000;

/** Canonical ~/… image path, or null when outside the previewable
    folders (mirrors client resolveImagePath + privileged whitelist). */
export function canonicalImagePath(candidate: string): string | null {
  let rel = candidate.trim().replace(/^[`'"]+|[`'"]+$/g, "").replace(/:\d+$/, "");
  if (rel.startsWith("your_files/")) rel = `workspace/${rel}`;
  rel = rel.replace(/^~\//, "").replace(/^\/+/, "");
  if (rel.includes("..")) return null;
  if (
    !/^(workspace\/your_files|workspace\/user|user\/media_library\/image)\/.+\.(jpe?g|png|gif|webp)$/i.test(rel)
  ) {
    return null;
  }
  return `~/${rel}`;
}

export function imageMimeForPath(path: string): string {
  const ext = (path.split(".").pop() ?? "").toLowerCase();
  return ext === "jpg" || ext === "jpeg"
    ? "image/jpeg"
    : ext === "png"
      ? "image/png"
      : ext === "gif"
        ? "image/gif"
        : "image/webp";
}

/** Magic-byte check so a wrong/renamed file never lands in the cache. */
export function imageMagicMatches(mimeType: string, b: Uint8Array): boolean {
  if (b.length < 12) return false;
  if (mimeType === "image/jpeg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (mimeType === "image/png")
    return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  if (mimeType === "image/gif") return b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46;
  // webp: RIFF....WEBP
  return (
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  );
}

async function imageBlobKey(path: string, generation: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${path}\n${generation}`),
  );
  const hex = [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, "0")).join("");
  const ext = (path.split(".").pop() ?? "jpg").toLowerCase();
  // Per-generation key: a stale agent write-back whose CAS loses
  // must not overwrite the blob a newer request already stored
  // under a deterministic per-path key.
  return `image-previews/${hex}.${ext}`;
}

export function decodeBase64(dataBase64: string): Uint8Array | null {
  try {
    const binary = atob(dataBase64);
    return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * Store verified image bytes in blobs + mark the cache row
 * ready. With `expectedToken` (agent write-back) the row
 * transition is a CAS on path + status=pending + token: if a
 * newer force-read replaced the pending token while this agent
 * was fetching, the stale bytes lose and null is returned
 * (their blob is orphaned under its generation key, never
 * served). Without a token (privileged direct read, serialized
 * per path by the caller) the row upserts unconditionally.
 */
export async function storeImagePreview(
  ctx: Ctx,
  path: string,
  bytes: Uint8Array,
  expectedToken?: string,
): Promise<ImagePreviewOut | null> {
  const mimeType = imageMimeForPath(path);
  const blobKey = await imageBlobKey(path, expectedToken ?? crypto.randomUUID());
  await ctx.blobs.put(blobKey, bytes, { contentType: mimeType });
  const db = ctx.db<typeof schema>();
  const now = new Date();
  if (expectedToken !== undefined) {
    const won = await db
      .update(schema.imagePreviews)
      .set({
        blobKey, mimeType, sizeBytes: bytes.length,
        status: "ready", error: "", token: "", updatedAt: now,
      })
      .where(
        and(
          eq(schema.imagePreviews.path, path),
          eq(schema.imagePreviews.status, "pending"),
          eq(schema.imagePreviews.token, expectedToken),
        ),
      )
      .returning({ path: schema.imagePreviews.path });
    if (won.length === 0) return null;
  } else {
    await db
      .insert(schema.imagePreviews)
      .values({
        path, blobKey, mimeType, sizeBytes: bytes.length,
        status: "ready", error: "", token: "", requestedAt: now, updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.imagePreviews.path,
        set: {
          blobKey, mimeType, sizeBytes: bytes.length,
          status: "ready", error: "", token: "", updatedAt: now,
        },
      });
  }
  return {
    path, status: "ready", url: await ctx.blobs.getUrl(blobKey),
    mimeType, sizeBytes: bytes.length, error: "",
  };
}

/** CAS a pending image row to failed, only for the exact token
 * generation observed: a stale timeout/spawn-failure/error
 * write-back must never fail a newer pending request for the
 * same path. Returns whether this call transitioned the row. */
export async function failImagePreviewCas(
  ctx: Ctx,
  path: string,
  token: string,
  error: string,
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const won = await db
    .update(schema.imagePreviews)
    .set({ status: "failed", error, token: "", updatedAt: new Date() })
    .where(
      and(
        eq(schema.imagePreviews.path, path),
        eq(schema.imagePreviews.status, "pending"),
        eq(schema.imagePreviews.token, token),
      ),
    )
    .returning({ path: schema.imagePreviews.path });
  return won.length > 0;
}

export async function loadImagePreviewRow(ctx: Ctx, path: string) {
  const db = ctx.db<typeof schema>();
  const [row] = await db
    .select()
    .from(schema.imagePreviews)
    .where(eq(schema.imagePreviews.path, path));
  return row ?? null;
}
