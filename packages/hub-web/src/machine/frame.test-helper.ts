import { screen, within } from "@testing-library/react";
import type userEvent from "@testing-library/user-event";

export async function chooseRepo(user: ReturnType<typeof userEvent.setup>, name: string | RegExp) {
  await user.click(screen.getByRole("button", { name: /^Repo switcher:/u }));
  await user.click(within(screen.getByRole("menu", { name: "Repos" })).getByRole("menuitem", { name }));
}
