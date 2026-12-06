/**
 * Digital Services Hub (DSH) — Brand Design Tokens
 * Tagline: "Connect • Create • Get Things Done"
 */

/** Mirrors the CSS custom properties in src/app/globals.css — keep both in sync. */
export const DSH_COLORS = {
  charcoal: "#1D1D1F",
  orange: "#FF6115",
  orangeInk: "#C2410C",
  orangeSoft: "#FFF1E8",
  porcelain: "#FFFCF4",
  white: "#FFFFFF",
  muted: "#5F6368",
  line: "#ECE6DA",
  whatsappGreen: "#25D366",
} as const;

export const DSH_BRAND = {
  name: 'Digital Services Hub',
  shortName: 'DSH',
  tagline: 'Connect • Create • Get Things Done',
  description: 'High-speed Wi-Fi, professional document creation, and digital cyber services.',
  location: 'Kenya',
  /** The only public contact channel the business has configured. */
  whatsappNumber: '254794400999',
  whatsappDisplay: '0794 400 999',
  currency: 'KES',
} as const;

export type DshColorKey = keyof typeof DSH_COLORS;
