/**
 * The pre-v2 webhook URL (connections created before INT-02 point here). It now runs ingress v2, so a verified
 * delivery is stored instead of being dropped (§64.2 I-01..I-03). INT-14 retires the old surfaces.
 */
export { POST } from "@/app/api/public/connect/webhooks/[connectionId]/[token]/route";
