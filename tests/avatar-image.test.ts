import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createProjectBotsServer, type BotRecordDto } from "../server";
import { AVATAR_IMAGE_MAX_BYTES } from "../lib/avatar-image";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const face = { color: "#6d5efc", shape: "round", expression: "curious", motion: "calm" } as const;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
  const rootDir = mkdtempSync(join(tmpdir(), "bb-project-bots-avatar-"));
  const { bb, harness } = createFakePluginHost({
    pluginId: "bb-project-bots",
    sdk: { projects: { list: async () => [] }, hosts: { list: async () => [] }, threads: { list: async () => [] } },
  });
  await createProjectBotsServer({ rootDir })(bb);
  cleanups.push(async () => {
    await harness.lifecycle.dispose();
    rmSync(rootDir, { recursive: true, force: true });
  });
  const upload = (bytes: Buffer) =>
    harness.behavior.callRpc("avatar_image_upload", { base64: bytes.toString("base64") }) as Promise<{ image: string }>;
  return { rootDir, upload, ...harness.behavior };
}

it("stores an uploaded picture once and serves it back", async () => {
  const { rootDir, upload, fetchHttp } = await setup();
  const { image } = await upload(PNG);
  expect(await upload(PNG)).toEqual({ image });
  expect(readdirSync(join(rootDir, "avatars"))).toEqual([image]);

  const response = await fetchHttp("GET", `/avatar?image=${image}`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG);
});

it("rejects other file types and oversized pictures", async () => {
  const { upload } = await setup();
  await expect(upload(Buffer.from("<svg onload='alert(1)'/>"))).rejects.toThrow(/PNG or WebP/);
  await expect(upload(Buffer.concat([PNG, Buffer.alloc(AVATAR_IMAGE_MAX_BYTES)]))).rejects.toThrow();
});

it("serves nothing outside the avatars directory", async () => {
  const { fetchHttp } = await setup();
  for (const name of ["", "../.state.json", "..%2F.state.json", `${"0".repeat(32)}.png`]) {
    expect((await fetchHttp("GET", `/avatar?image=${name}`)).status).toBe(404);
  }
});

it("keeps the picture with the bot until it is removed", async () => {
  const { upload, callRpc } = await setup();
  const { image } = await upload(PNG);
  const bot = (await callRpc("bot_create_coordinator", { name: "Chief", role: "", avatar: { ...face, image } })) as BotRecordDto;
  expect(bot.avatar.image).toBe(image);
  expect(readFileSync(bot.filePath, "utf8")).toContain(`avatarImage: ${image}`);

  const save = (avatar: BotRecordDto["avatar"]) =>
    callRpc("bot_update", { kind: "coordinator", botId: bot.id, name: "Boss", role: "", avatar, soul: "", memory: "" }) as Promise<BotRecordDto>;
  expect((await save(bot.avatar)).avatar.image).toBe(image);
  const removed = await save(face);
  expect(removed.avatar).toEqual(face);
  expect(readFileSync(bot.filePath, "utf8")).not.toContain("avatarImage");
});
