import { AVATAR_IMAGE_SIZE } from "./avatar-image";

/** Crops the picture to a centered square and returns it as base64. Browser only. */
export async function resizeAvatarImage(file: Blob): Promise<string> {
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error("This file could not be read as a picture.");
  });
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_IMAGE_SIZE;
    canvas.height = AVATAR_IMAGE_SIZE;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This browser cannot resize pictures.");
    context.imageSmoothingQuality = "high";
    context.drawImage(
      bitmap,
      (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side,
      0, 0, AVATAR_IMAGE_SIZE, AVATAR_IMAGE_SIZE,
    );
    // Browsers that cannot encode WebP return PNG here. Both are accepted.
    const dataUrl = canvas.toDataURL("image/webp", 0.9);
    return dataUrl.slice(dataUrl.indexOf(",") + 1);
  } finally {
    bitmap.close();
  }
}
