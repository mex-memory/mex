import { isInaccessible, screen, within } from "@testing-library/react";
import type userEvent from "@testing-library/user-event";
import { expect } from "vitest";

export async function chooseRepo(user: ReturnType<typeof userEvent.setup>, name: string | RegExp) {
  await user.click(screen.getByRole("button", { name: /^Repo switcher:/u }));
  await user.click(within(screen.getByRole("menu", { name: "Repos" })).getByRole("menuitem", { name }));
}

// A named getByRole computes the accessible name of every candidate in scope.
// On the full fixture, locate one element by text or label and check only that element.
export function accessible(element: HTMLElement, role: string, name: string | RegExp) {
  expect(element).toHaveRole(role);
  expect(element).toBeVisible();
  expect(isInaccessible(element)).toBe(false);
  expect(element).toHaveAccessibleName(name);
  return element;
}
export const labelled = (role: string, name: string) => accessible(screen.getByLabelText(name), role, name);
