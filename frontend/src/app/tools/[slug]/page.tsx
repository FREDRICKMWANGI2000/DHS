import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ToolPageFrame } from "@/components/customer-flow";
import { DSH_TOOLS, getTool } from "@/lib/tools/catalog";

// Every kit-based tool is prerendered at build time; standalone tools keep their own static routes.
export function generateStaticParams() {
  return DSH_TOOLS.filter((tool) => !tool.standalone).map((tool) => ({ slug: tool.slug }));
}

export async function generateMetadata({ params }: PageProps<"/tools/[slug]">): Promise<Metadata> {
  const tool = getTool((await params).slug);
  return tool ? { title: `${tool.name} | DSH Tools`, description: `${tool.description}. Free, private, and processed on your device.` } : {};
}

export default async function Page({ params }: PageProps<"/tools/[slug]">) {
  const { slug } = await params;
  const tool = getTool(slug);
  if (!tool || tool.standalone) notFound();
  return <ToolPageFrame slug={slug} />;
}
