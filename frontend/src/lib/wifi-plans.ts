/**
 * Wi-Fi passes shown on the website. These are display prices only: there is no package API or
 * online checkout yet, so keep them in step with the prices the DSH desk actually charges.
 */
export type Plan = { name: string; price: number; duration: string; detail: string; featured?: boolean };
export const plans: Plan[] = [
  { name: "Quick Connect", price: 20, duration: "1 hour", detail: "A quick check-in" },
  { name: "Standard", price: 30, duration: "2 hours", detail: "Browse and get things done", featured: true },
  { name: "Extended", price: 50, duration: "4 hours", detail: "A little more room" },
  { name: "Day Pass", price: 80, duration: "8 hours", detail: "Your full workday" },
  { name: "Full Day", price: 100, duration: "24 hours", detail: "Stay connected all day" },
];
