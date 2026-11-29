import type { ClerkProviderProps } from "@clerk/react";

import { IS_R3_CODE } from "../branding";
import { clerkAppearance } from "../components/clerk/clerkAppearance";

/**
 * T3's Clerk instance sends OAuth and passkeys only to official T3 Code: its `t3code://` scheme and
 * its signed app. Email codes need neither, so R3 signs in to T3 Connect with those alone.
 */
const r3ClerkAppearance = {
  ...clerkAppearance,
  elements: { ...clerkAppearance.elements, socialButtonsRoot: "hidden", dividerRow: "hidden" },
} satisfies NonNullable<ClerkProviderProps["appearance"]>;

export const desktopClerkAppearance = IS_R3_CODE ? r3ClerkAppearance : clerkAppearance;

/** Clerk offers passkey sign-in only where these report support. */
export const desktopClerkPasskeys = <
  P extends {
    readonly isSupported: () => boolean;
    readonly isAutoFillSupported: () => Promise<boolean>;
    readonly isPlatformAuthenticatorSupported: () => Promise<boolean>;
  },
>(
  passkeys: P,
): P =>
  IS_R3_CODE
    ? {
        ...passkeys,
        isSupported: () => false,
        isAutoFillSupported: async () => false,
        isPlatformAuthenticatorSupported: async () => false,
      }
    : passkeys;
