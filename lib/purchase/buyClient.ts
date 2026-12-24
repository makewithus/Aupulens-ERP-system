export interface VendorOption {
  _id: string;
  header: { name: string };
}

/** The body of a reply, or an Error with the server's reason. */
export async function readJson(res: Response, fallback: string) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || fallback);
  return data;
}

/** The vendors a purchase form may pick. Throws with the server's reason. */
export async function loadVendors(): Promise<VendorOption[]> {
  return (await readJson(await fetch("/api/v2/purchase/vendors", { cache: "no-store" }), "Could not load vendors")).items;
}

/** The products a purchase form may pick. Throws with the server's reason. */
export async function loadProducts(): Promise<any[]> {
  return (await readJson(await fetch("/api/v2/purchase/products", { cache: "no-store" }), "Could not load products")).items;
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

export async function createBuyDoc(docType: "purchase.requisition" | "purchase.rfq", data: Record<string, unknown>) {
  return (await readJson(await post(`/api/v2/docs/${docType}`, data), "Could not save")).doc;
}

/** Runs a document action and returns the document, with the server's `notice` when there is one. By default the key is the same for repeats of one action on one version of the document, so a double click or a retry runs it once. */
export async function runDocAction(
  docType: string,
  doc: { _id: string; updatedAt?: string },
  action: string,
  payload?: Record<string, unknown>,
  key = `ui:${docType}:${doc._id}:${action}:${doc.updatedAt ?? ""}`,
) {
  const data = await readJson(await post(`/api/v2/docs/${docType}/${doc._id}/actions/${action}`, payload ? { payload } : {}, { "Idempotency-Key": key }), `Could not ${action.replaceAll("_", " ")}`);
  return data.notice ? { ...data.doc, notice: data.notice } : data.doc;
}
