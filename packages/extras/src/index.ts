import { clerkBird } from "./clerk-bird/index.ts";

/** An extra command: plain data, so `@clerk/cli-core` can add it to its tree. */
export interface Extra {
  readonly name: string;
  readonly description: string;
  readonly action: () => void | Promise<void>;
}

/**
 * Easter-egg / extra commands for the main Clerk CLI program.
 * Kept in a separate package so the core CLI stays focused on its real surface area.
 */
export const extras: readonly Extra[] = [
  {
    name: "bird",
    description: "Play Clerk Bird, a Flappy Bird game in your terminal",
    action: clerkBird,
  },
];
