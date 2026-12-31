import { clsx, type ClassValue } from "clsx";

// Joins classes without resolving Tailwind conflicts, so static variant classes must not conflict.
export function cn(...inputs: ClassValue[]) {
  return clsx(inputs);
}
