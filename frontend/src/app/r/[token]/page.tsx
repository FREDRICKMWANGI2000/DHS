import type { Metadata } from "next";
import { ReceiptPageFrame } from "@/components/customer-flow";

// The link in the SMS is the only key to a receipt: keep it out of search engines and referrers.
export const metadata: Metadata = {
  title: "Your receipt | DSH",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function Page() {
  return <ReceiptPageFrame />;
}
