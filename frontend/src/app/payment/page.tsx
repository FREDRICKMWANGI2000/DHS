import { Suspense } from "react";
import { PaymentPage } from "@/components/account-pages";

type SearchParams = Promise<{ [key: string]: string | string[] | undefined }>;

async function PaymentWithSelectedPlan({ searchParams }: { searchParams: SearchParams }) {
  const { plan } = await searchParams;
  return <PaymentPage planName={typeof plan === "string" ? plan : undefined} />;
}

export default function Page({ searchParams }: { searchParams: SearchParams }) {
  // The static shell shows the default plan; the selected plan streams in per request.
  return (
    <Suspense fallback={<PaymentPage />}>
      <PaymentWithSelectedPlan searchParams={searchParams} />
    </Suspense>
  );
}
