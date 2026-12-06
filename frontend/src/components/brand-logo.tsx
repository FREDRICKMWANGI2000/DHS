import Image from "next/image";

export function BrandLogo() {
  return <Image
    className="brand-logo-image"
    src="/dsh-logo.png"
    width={64}
    height={48}
    alt=""
    priority
  />;
}
