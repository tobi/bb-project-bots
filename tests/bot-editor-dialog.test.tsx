// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotEditorDialog } from "../components/bot-editor-dialog";
import type { BotRecordDto } from "../contract";
import { coordinators, projectBots } from "../scripts/screenshots/fixtures";

afterEach(cleanup);

async function saveEdit(bot: BotRecordDto) {
  const onUpdateBot = vi.fn<ComponentProps<typeof BotEditorDialog>["onUpdateBot"]>().mockResolvedValue(undefined);
  const onClose = vi.fn();
  render(
    <BotEditorDialog
      target={{ mode: "edit", bot }}
      coordinators={coordinators}
      onClose={onClose}
      onCreateCoordinator={vi.fn()}
      onCreateThreadBot={vi.fn()}
      onUpdateBot={onUpdateBot}
      onDeleteBot={vi.fn()}
    />,
  );
  fireEvent.change(screen.getByLabelText("Bot role"), { target: { value: "Updated role" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(onUpdateBot).toHaveBeenCalledOnce();
  return onUpdateBot.mock.calls[0][0];
}

describe("BotEditorDialog updates", () => {
  it("omits projectId when saving a coordinator", async () => {
    const update = await saveEdit(coordinators[0]);
    expect(update).toMatchObject({ kind: "coordinator", role: "Updated role" });
    expect(update).not.toHaveProperty("projectId");
  });

  it("preserves projectId when saving a project bot", async () => {
    const bot = projectBots[0];
    expect(await saveEdit(bot)).toHaveProperty("projectId", bot.projectId);
  });
});
