export interface VendorOption {
  _id: string;
  header: { name: string };
}

async function readJson(res: Response, fallback: string) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || fallback);
  return data;
}

/** The vendors a purchase form may pick. Throws with the server's reason. */
export async function loadVendors(): Promise<VendorOption[]> {
  return (await readJson(await fetch("/api/v2/purchase/vendors", { cache: "no-store" }), "Could not load vendors")).items;
}
