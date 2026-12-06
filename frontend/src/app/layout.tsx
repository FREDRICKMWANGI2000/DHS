import type { Metadata } from "next";
import { Poppins } from "next/font/google";
import "./globals.css";

// Self-hosted at build time by next/font: no render-blocking request to Google and no visitor IPs sent to a third party.
// Poppins is the single site-wide typeface; only the four weights the design uses are shipped.
const poppins = Poppins({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-poppins", display: "swap" });

export const metadata: Metadata = {
  title: "Digital Services Hub | Connect • Create • Get Things Done",
  description: "High-speed Wi-Fi, professional document creation, and digital cyber services.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${poppins.variable} h-full antialiased`} data-scroll-behavior="smooth">
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
