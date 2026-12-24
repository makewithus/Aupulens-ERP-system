/** "in_progress" -> "In progress". */
export const stateLabel = (s: string | null | undefined) => (s ? s[0].toUpperCase() + s.slice(1).replace(/_/g, " ") : "Not set");

/** Any stored date as DD/MM/YYYY in Indian time; undefined when there is none. */
export const dateLabel = (d: string | null | undefined) => (d ? new Date(d).toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata" }) : undefined);
