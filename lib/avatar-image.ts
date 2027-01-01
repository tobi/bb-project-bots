/**
 * Custom avatar pictures. The browser scales the chosen file down before it is
 * uploaded; the server stores it under a name derived from its content.
 * Pure module: shared by the app, the contract, and the server.
 */

export const AVATAR_IMAGE_SIZE = 192;
export const AVATAR_IMAGE_MAX_BYTES = 256 * 1024;
export const AVATAR_IMAGE_NAME = /^[0-9a-f]{32}\.(?:png|webp)$/;

const MIME_BY_EXTENSION = { png: "image/png", webp: "image/webp" } as const;
export type AvatarImageExtension = keyof typeof MIME_BY_EXTENSION;

export function isAvatarImageName(value: unknown): value is string {
  return typeof value === "string" && AVATAR_IMAGE_NAME.test(value);
}

export function avatarImageMime(name: string): string {
  return MIME_BY_EXTENSION[name.slice(name.lastIndexOf(".") + 1) as AvatarImageExtension];
}

export function avatarImageUrl(name: string): string {
  return `/api/v1/plugins/bb-project-bots/http/avatar?image=${encodeURIComponent(name)}`;
}

/** The type comes from the bytes, never from what the caller says it is. */
export function avatarImageExtension(bytes: Uint8Array): AvatarImageExtension | null {
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes[0] === 0x89 && ascii(1, 8) === "PNG\r\n\x1a\n") return "png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "webp";
  return null;
}
