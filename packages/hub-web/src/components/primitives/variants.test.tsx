import { render } from "@testing-library/react";
import type { VariantProps } from "class-variance-authority";
import { twMerge } from "tailwind-merge";
import { describe, expect, it } from "vitest";
import { Badge, badgeVariants } from "./badge";
import { Button, buttonVariants } from "./button";

type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>;
type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>["size"]>;
type BadgeVariant = NonNullable<VariantProps<typeof badgeVariants>["variant"]>;

const buttonVariantNames: Record<ButtonVariant, true> = {
  default: true, outline: true, secondary: true, ghost: true, destructive: true, link: true,
};
const buttonSizeNames: Record<ButtonSize, true> = {
  default: true, xs: true, sm: true, lg: true, icon: true, "icon-xs": true, "icon-sm": true, "icon-lg": true,
};
const badgeVariantNames: Record<BadgeVariant, true> = {
  default: true, secondary: true, destructive: true, outline: true, ghost: true, link: true,
};

const buttonVariantList = Object.keys(buttonVariantNames) as ButtonVariant[];
const buttonSizeList = Object.keys(buttonSizeNames) as ButtonSize[];
const badgeVariantList = Object.keys(badgeVariantNames) as BadgeVariant[];

// Classes are joined as written at runtime, so any class tailwind-merge would drop is a conflict.
function expectNoConflicts(classes: string, label: string) {
  const kept = new Set(twMerge(classes).split(" "));
  expect(classes.split(" ").filter(name => !kept.has(name)), label).toEqual([]);
}

describe("primitive variant classes", () => {
  it("has no conflicting classes for any button size and variant", () => {
    for (const variant of buttonVariantList) {
      for (const size of buttonSizeList) {
        expectNoConflicts(buttonVariants({ variant, size }), `button ${variant} ${size}`);
      }
    }
  });

  it("has no conflicting classes for any badge variant", () => {
    for (const variant of badgeVariantList) {
      expectNoConflicts(badgeVariants({ variant }), `badge ${variant}`);
    }
  });

  it("keeps the default classes when no variant or size is given", () => {
    expect(buttonVariants()).toBe(buttonVariants({ variant: "default", size: "default" }));
    expectNoConflicts(buttonVariants(), "default button");
    const button = render(<Button>Save</Button>).container.firstElementChild!;
    expectNoConflicts(button.className, "rendered default button");
    expect([...button.classList]).toEqual(expect.arrayContaining([
      "border-transparent", "focus-visible:border-ring", "focus-visible:ring-ring/35",
      "rounded-lg", "text-sm", "[&_svg:not([class*='size-'])]:size-4",
    ]));

    expect(badgeVariants()).toBe(badgeVariants({ variant: "default" }));
    expectNoConflicts(badgeVariants(), "default badge");
    const badge = render(<Badge>New</Badge>).container.firstElementChild!;
    expectNoConflicts(badge.className, "rendered default badge");
    expect([...badge.classList]).toEqual(expect.arrayContaining(["border-transparent", "focus-visible:ring-ring/50"]));
  });
});
