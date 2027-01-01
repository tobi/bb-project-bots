// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AvatarAppearance } from "../components/avatar-appearance";
import { BotIcon } from "../components/bot-icon";
import { TooltipProvider } from "../components/ui/tooltip";
import type { BotAvatar } from "../lib/appearance";

vi.mock("../lib/resize-avatar-image", () => ({ resizeAvatarImage: async () => "cGljdHVyZQ==" }));
afterEach(cleanup);

const face: BotAvatar = { color: "#6d5efc", shape: "cloud", expression: "curious", motion: "calm" };
const image = `${"a".repeat(32)}.webp`;

function Editor({ onUploadImage }: { onUploadImage: (base64: string) => Promise<string> }) {
  const [avatar, setAvatar] = useState(face);
  return (
    <TooltipProvider>
      <output data-keys={Object.keys(avatar).join()}>{JSON.stringify(avatar)}</output>
      <AvatarAppearance avatar={avatar} onChange={setAvatar} onUploadImage={onUploadImage} />
    </TooltipProvider>
  );
}
const current = () => JSON.parse(screen.getByRole("status").textContent!) as BotAvatar;
const choose = () => {
  fireEvent.click(screen.getByRole("button", { name: "Picture" }));
  fireEvent.change(screen.getByLabelText("Avatar picture"), { target: { files: [new File(["x"], "me.png", { type: "image/png" })] } });
};

it("uploads a picture as a circle and restores the drawn face when it is removed", async () => {
  const onUploadImage = vi.fn(async () => image);
  render(<Editor onUploadImage={onUploadImage} />);
  choose();
  await waitFor(() => expect(current()).toEqual({ ...face, shape: "round", image }));
  expect(onUploadImage).toHaveBeenCalledWith("cGljdHVyZQ==");
  expect(screen.queryByRole("button", { name: "Expression" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Remove picture" }));
  expect(current()).toEqual({ ...face, shape: "round" });
  // An undefined value would be rejected by the RPC client on save.
  expect(screen.getByRole("status").dataset.keys).not.toContain("image");
  expect(screen.getByRole("button", { name: "Expression" })).toBeTruthy();
});

it("shows why an upload failed and keeps the avatar", async () => {
  render(<Editor onUploadImage={async () => { throw new Error("Too big"); }} />);
  choose();
  expect((await screen.findByRole("alert")).textContent).toBe("Too big");
  expect(current()).toEqual(face);
});

it("draws the picture in the bot's shape and falls back to the face when it cannot load", () => {
  const { container } = render(<BotIcon avatar={{ ...face, image }} />);
  const picture = container.querySelector("image")!;
  expect(picture.getAttribute("href")).toContain(image);
  expect(container.querySelector(".bot-eyes")).toBeNull();
  fireEvent.error(picture);
  expect(container.querySelector("image")).toBeNull();
  expect(container.querySelector(".bot-eyes")).not.toBeNull();
});
