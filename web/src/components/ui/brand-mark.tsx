import { resolveAppUrl } from "@/lib/app-url";

export function BrandMark() {
  return <img src={resolveAppUrl("/brand-mark.svg")} alt="" width="28" height="28" className="shrink-0" />;
}
