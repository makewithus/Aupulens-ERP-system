"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import { useSession, signOut } from "next-auth/react";
import { toast } from "sonner";
import { Copy, Loader2, RefreshCw, Upload } from "lucide-react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import {
  DASHBOARD_ACTION_BUTTON_CLASS,
  DashboardActionGroup,
  PAGE_EYEBROW_CLASS,
  PAGE_SUBTITLE_CLASS,
  PAGE_TITLE_CLASS,
} from "@/components/dashboard/DashboardActionGroup";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { adminSidebarConfig } from "@/config/sidebar/admin";
import { cardSurfaceClass, inputClass, money, selectClass, today } from "@/components/finance/statements/shared";
import { formatBusinessDate } from "@/lib/accounting/reportDate";
import {
  CONNECTION_MODES, REPLAYABLE, SETTING_LABELS, WIZARD_STEPS, healthTiles, type ConnectionHealth,
} from "@/components/integrations/connectHealth";

/**
 * Aupulens Connect v2 (INT-11, PRD §64.9–64.11): catalogue for the workspace's country pack, a 3-step wizard
 * (catalogue + 3 = 4 screens, AC-INT-11a) with accounts pre-filled from the chart, per-connection health exactly
 * as `/api/integrations/health` returns it (AC-INT-11b), mode and cutover controls, statement upload, events with
 * their journals (replay / reverse), recon runs and the shadow diff. Every number comes from the server.
 */

interface CredField { key: string; label: string; secret: boolean; placeholder?: string }
interface Connector {
  id: string; name: string; category: string; blurb: string; credentials: CredField[];
  hasWebhook: boolean; fileUpload: boolean; accountSettings: string[];
}
interface Account { id: string; code: string; name: string }
interface Catalogue { country: string; connectors: Connector[]; accounts: Account[]; suggestions: Record<string, string | null> }
interface Connection {
  _id: string; connectorId: string; connectorName: string; name: string; status: string; mode: string;
  cutoverAt: string | null; settings: Record<string, string | null>; webhookUrl: string | null; lastError?: string;
}
interface Journal { _id: string; name: string; status: string }
interface Canonical { _id: string; type: string; state: string; amountMinor: number | null; currency: string | null; note: string | null; journals: Journal[] }
interface RawEventRow {
  _id: string; eventType: string; objectId: string | null; origin: string; status: string; attempts: number;
  lastError: string | null; receivedAt: string; canonical: Canonical[];
}
interface ReconRow { _id: string; check: string; key: string; status: string; expectedMinor: number | null; matchedMinor: number | null; residualMinor: number | null; runAt: string }
interface ShadowRow { canonicalId: string; objectId: string; type: string; occurredAt: string; status: string }

const istMidnight = (d: string) => (d ? `${d}T00:00:00+05:30` : null);
const dayOf = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) : "");
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });

async function call(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) throw new Error(json.message || `Request failed (${res.status})`);
  return json.data;
}
const jsonInit = (method: string, body: unknown): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export default function IntegrationsPage() {
  const { data: session } = useSession();
  const [catalogue, setCatalogue] = useState<Catalogue | null>(null);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [health, setHealth] = useState<ConnectionHealth[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [wizard, setWizard] = useState<Connector | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [cat, conns, h] = await Promise.all([call("/api/integrations/connectors"), call("/api/integrations/connections"), call("/api/integrations/health")]);
      setCatalogue(cat); setConnections(conns); setHealth(h);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const current = connections.find((c) => c._id === selected) ?? null;
  const connectorOf = (id: string) => catalogue?.connectors.find((c) => c.id === id);

  return (
    <DashboardLayout
      sidebarSections={adminSidebarConfig}
      dashboardTitle="Admin"
      pageName="Aupulens Connect"
      breadcrumbs={[{ label: "Admin", href: "/admin/dashboard" }, { label: "Aupulens Connect" }]}
      userName={session?.user?.name || ""}
      userEmail={session?.user?.email || ""}
      userRole={(session?.user as { role?: string } | undefined)?.role}
      onSignOut={() => signOut({ callbackUrl: "/auth/admin" })}
      onRefresh={load}
    >
      <div className="p-4 sm:p-6 lg:p-8 max-w-6xl space-y-6 font-sans">
        <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
          <div>
            <div className={PAGE_EYEBROW_CLASS}>Admin · Integrations</div>
            <h1 className={PAGE_TITLE_CLASS}>Aupulens Connect</h1>
            <p className={PAGE_SUBTITLE_CLASS}>
              Payment gateways and bank statements post to the books by rule with vault-backed secrets and webhook signatures.
            </p>
          </div>
          <DashboardActionGroup count={1}>
            <Button variant="outline" size="sm" onClick={load} disabled={loading} className={DASHBOARD_ACTION_BUTTON_CLASS}>
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden /> Refresh
            </Button>
          </DashboardActionGroup>
        </div>

        <section className="space-y-3">
          <h2 className="font-mono text-xs uppercase tracking-wider text-muted-foreground">Your connections</h2>
          {loading && !connections.length ? (
            <div className="space-y-2">{[0, 1].map((i) => <Skeleton key={i} className="h-12 w-full rounded-none" />)}</div>
          ) : !connections.length ? (
            <div className={`${cardSurfaceClass} border-dashed p-6 text-sm text-muted-foreground`}>
              No connections yet. Select a connector from the catalogue below to get started.
            </div>
          ) : (
            <div className={`${cardSurfaceClass} divide-y divide-border`}>
              {connections.map((c) => (
                <button key={c._id} onClick={() => setSelected(selected === c._id ? null : c._id)}
                  className={`w-full flex items-center gap-3 px-4 py-3 text-left text-sm hover:bg-muted/40 transition-colors ${selected === c._id ? "bg-muted/60" : ""}`}>
                  <span className="flex-1 font-medium">{c.name} <span className="font-mono text-xs text-muted-foreground ml-2">{c.connectorName}</span></span>
                  <Badge variant="outline" className="rounded-none font-mono text-[11px] uppercase">{c.mode}</Badge>
                  <span className="font-mono text-xs text-muted-foreground w-24 text-right">{c.status}</span>
                </button>
              ))}
            </div>
          )}
        </section>

        {current && (
          <ConnectionPanel
            key={current._id}
            conn={current}
            connector={connectorOf(current.connectorId)}
            health={health.find((h) => h.connectionId === current._id)}
            onChanged={load}
            onDeleted={() => { setSelected(null); load(); }}
          />
        )}

        <section className="space-y-3">
          <h2 className="font-mono text-xs uppercase tracking-wider text-muted-foreground">
            Catalogue {catalogue && <Badge variant="outline" className="ml-2 rounded-none font-mono text-[11px] uppercase">Pack: {catalogue.country}</Badge>}
          </h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {catalogue?.connectors.map((c) => (
              <div key={c.id} className={`${cardSurfaceClass} p-4 flex flex-col gap-3`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{c.name}</span>
                  <span className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">{c.category}</span>
                </div>
                <p className="text-xs text-muted-foreground flex-1 leading-relaxed">{c.blurb}</p>
                <Button size="sm" className="rounded-none font-mono text-xs self-start" onClick={() => setWizard(c)}>Connect</Button>
              </div>
            ))}
          </div>
        </section>
      </div>

      {wizard && catalogue && (
        <Wizard connector={wizard} catalogue={catalogue} onClose={() => setWizard(null)}
          onCreated={(id) => { setWizard(null); setSelected(id); load(); }} />
      )}
    </DashboardLayout>
  );
}

function AccountSelect({ value, accounts, onChange }: { value: string; accounts: Account[]; onChange: (v: string) => void }) {
  return (
    <select className={`${selectClass} w-full`} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Not set</option>
      {accounts.map((a) => <option key={a.id} value={a.id}>{a.code ? `${a.code} · ` : ""}{a.name}</option>)}
    </select>
  );
}

function Wizard({ connector, catalogue, onClose, onCreated }: { connector: Connector; catalogue: Catalogue; onClose: () => void; onCreated: (id: string) => void }) {
  const [step, setStep] = useState(0);
  const [name, setName] = useState(connector.name);
  const [creds, setCreds] = useState<Record<string, string>>({});
  const [settings, setSettings] = useState<Record<string, string>>(() =>
    Object.fromEntries(connector.accountSettings.map((k) => [k, catalogue.suggestions[k] ?? ""])));
  const [cutover, setCutover] = useState(today());
  const [busy, setBusy] = useState(false);
  const accountName = (id: string) => catalogue.accounts.find((a) => a.id === id)?.name ?? "Not set";

  const create = async () => {
    setBusy(true);
    try {
      const data = await call("/api/integrations/connections", jsonInit("POST", {
        connectorId: connector.id, name, credentials: creds, cutoverAt: istMidnight(cutover),
        settings: Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, v || null])),
      }));
      toast.success(`${connector.name} connected in test mode`);
      onCreated(String(data._id));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div role="dialog" aria-label={`Connect ${connector.name}`} className={`${cardSurfaceClass} w-full max-w-lg p-5 font-sans`} onClick={(e) => e.stopPropagation()}>
        <h3 className="text-lg font-normal tracking-[-0.05em]">Connect {connector.name}</h3>
        <ol className="flex gap-3 font-mono text-[11px] uppercase my-3">
          {WIZARD_STEPS.map((s, i) => <li key={s} className={i === step ? "text-foreground" : "text-muted-foreground"}>{i + 1}. {s}</li>)}
        </ol>

        <form autoComplete="off" onSubmit={(e) => e.preventDefault()}>
          {step === 0 && (
            <div className="space-y-3">
              <Field label="Connection name">
                <input
                  id="integ-conn-name"
                  name={`conn-name-${connector.id}`}
                  autoComplete="off"
                  data-1p-ignore="true"
                  className={`${inputClass} w-full`}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </Field>
              {connector.credentials.map((f) => (
                <Field key={f.key} label={f.label + (f.secret ? " (kept in the vault)" : "")}>
                  <input
                    id={`cred-${connector.id}-${f.key}`}
                    name={`cred-${connector.id}-${f.key}`}
                    type={f.secret ? "password" : "text"}
                    autoComplete={f.secret ? "new-password" : "off"}
                    data-1p-ignore="true"
                    placeholder={f.placeholder}
                    className={`${inputClass} w-full`}
                    value={creds[f.key] ?? ""}
                    onChange={(e) => setCreds({ ...creds, [f.key]: e.target.value })}
                  />
                </Field>
              ))}
              {!connector.credentials.length && <p className="font-mono text-xs text-muted-foreground">No credentials needed: statements are uploaded on the connection.</p>}
            </div>
          )}

          {step === 1 && (
            <div className="space-y-3">
              {connector.accountSettings.map((k) => (
                <Field key={k} label={SETTING_LABELS[k] ?? k}>
                  <AccountSelect value={settings[k] ?? ""} accounts={catalogue.accounts} onChange={(v) => setSettings({ ...settings, [k]: v })} />
                </Field>
              ))}
              {!connector.accountSettings.length && <p className="font-mono text-xs text-muted-foreground">This connector does not post to the books.</p>}
              <Field label="Cutover (events before this day are recorded, never posted)">
                <input id="integ-wizard-cutover" name="cutover" type="date" className={inputClass} value={cutover} onChange={(e) => setCutover(e.target.value)} />
              </Field>
            </div>
          )}

          {step === 2 && (
            <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1 font-mono text-xs">
              <dt className="text-muted-foreground">Name</dt><dd>{name}</dd>
              <dt className="text-muted-foreground">Mode</dt><dd>test (change it on the connection)</dd>
              {connector.credentials.map((f) => <Fragment key={f.key}><dt className="text-muted-foreground">{f.label}</dt><dd>{creds[f.key] ? (f.secret ? "set" : creds[f.key]) : "not set"}</dd></Fragment>)}
              {connector.accountSettings.map((k) => <Fragment key={k}><dt className="text-muted-foreground">{SETTING_LABELS[k]}</dt><dd>{accountName(settings[k])}</dd></Fragment>)}
              <dt className="text-muted-foreground">Cutover</dt><dd>{cutover || "none"}</dd>
            </dl>
          )}

          <div className="flex justify-between mt-5">
            <Button type="button" variant="outline" size="sm" onClick={step ? () => setStep(step - 1) : onClose}>{step ? "Back" : "Cancel"}</Button>
            {step < WIZARD_STEPS.length - 1
              ? <Button type="button" size="sm" onClick={() => setStep(step + 1)}>Next</Button>
              : <Button type="button" size="sm" onClick={create} disabled={busy}>{busy && <Loader2 className="h-4 w-4 animate-spin mr-1" />}Create</Button>}
          </div>
        </form>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block"><span className="block font-mono text-xs mb-1">{label}</span>{children}</label>;
}

type Tab = "events" | "recon" | "shadow";

function ConnectionPanel({ conn, connector, health, onChanged, onDeleted }: {
  conn: Connection; connector?: Connector; health?: ConnectionHealth; onChanged: () => void; onDeleted: () => void;
}) {
  const [mode, setMode] = useState(conn.mode);
  const [cutover, setCutover] = useState(dayOf(conn.cutoverAt));
  const [busy, setBusy] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("events");
  const [events, setEvents] = useState<RawEventRow[] | null>(null);
  const [recon, setRecon] = useState<ReconRow[] | null>(null);
  const [shadow, setShadow] = useState<{ rows: ShadowRow[]; summary: Record<string, number> } | null>(null);

  const run = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    try {
      await fn();
      if (ok) toast.success(ok);
      onChanged();
      await loadTab(tab);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const loadTab = useCallback(async (t: Tab) => {
    try {
      if (t === "events") setEvents(await call(`/api/integrations/raw-events?connectionId=${conn._id}&limit=50`));
      if (t === "recon") setRecon(await call(`/api/integrations/recon?connectionId=${conn._id}`));
      if (t === "shadow") {
        const to = new Date();
        setShadow(await call(`/api/integrations/shadow-diff?connectionId=${conn._id}&from=${new Date(+to - 7 * 86_400_000).toISOString()}&to=${to.toISOString()}`));
      }
    } catch (e) {
      toast.error((e as Error).message);
    }
  }, [conn._id]);
  useEffect(() => { loadTab(tab); }, [tab, loadTab]);

  const patch = (body: object) => call(`/api/integrations/connections/${conn._id}`, jsonInit("PATCH", body));
  const upload = (file: File) => run("upload", async () => {
    const form = new FormData();
    form.append("file", file);
    const data = await call(`/api/integrations/connections/${conn._id}/statements`, { method: "POST", body: form });
    toast.success(`Statement accepted: ${data?.stored ?? 0} new lines`);
  });

  return (
    <section className={`${cardSurfaceClass} p-4 sm:p-5 space-y-4 font-sans`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-medium">{conn.name}</h2>
        {conn.lastError && <span className="font-mono text-xs text-[#F56868]">{conn.lastError}</span>}
      </div>

      {health ? (
        <dl className="grid grid-cols-2 sm:grid-cols-4 gap-px border border-border bg-border overflow-hidden">
          {healthTiles(health).map((t) => (
            <div key={t.key} className="bg-card p-3" data-health={t.key}>
              <dt className="font-mono text-[11px] uppercase text-muted-foreground">{t.label}</dt>
              <dd className="font-mono text-lg tabular-nums">{t.value}</dd>
            </div>
          ))}
        </dl>
      ) : <p className="font-mono text-xs text-muted-foreground">--</p>}

      <div className="flex flex-wrap items-end gap-3">
        <Field label="Mode">
          <select id={`conn-mode-${conn._id}`} name="mode" className={selectClass} value={mode} onChange={(e) => setMode(e.target.value)}>
            {CONNECTION_MODES.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </Field>
        <Field label="Cutover">
          <input id={`conn-cutover-${conn._id}`} name="cutover" type="date" className={inputClass} value={cutover} onChange={(e) => setCutover(e.target.value)} />
        </Field>
        <Button size="sm" variant="outline" className="rounded-none font-mono text-xs" disabled={!!busy || (mode === conn.mode && cutover === dayOf(conn.cutoverAt))}
          onClick={() => {
            if (mode === "live" && conn.mode !== "live" && !confirm("Go live? Automatic journals will post to the books.")) return;
            run("save", () => patch({ mode, cutoverAt: istMidnight(cutover) }), "Connection saved");
          }}>Save</Button>
        <Button size="sm" variant="outline" className="rounded-none font-mono text-xs" disabled={!!busy} onClick={() => run("test", async () => {
          const r = await call(`/api/integrations/connections/${conn._id}/test`, { method: "POST" });
          (r.ok ? toast.success : toast.error)(r.message);
        })}>{busy === "test" && <Loader2 className="h-3 w-3 animate-spin mr-1" />}Test</Button>
        {connector?.fileUpload && (
          <label className="inline-flex items-center gap-1 h-9 rounded-none border border-border px-3 font-mono text-xs cursor-pointer hover:bg-muted">
            {busy === "upload" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />} Upload statement
            <input type="file" className="sr-only" accept=".csv,.xls,.xlsx,.pdf,.sta,.txt,.mt940"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) upload(f); }} />
          </label>
        )}
        {conn.webhookUrl && (
          <Button size="sm" variant="outline" className="rounded-none font-mono text-xs" onClick={() => { navigator.clipboard.writeText(conn.webhookUrl!); toast.success("Webhook URL copied"); }}>
            <Copy className="h-3 w-3 mr-1" /> Webhook URL
          </Button>
        )}
        <Button size="sm" variant="outline" className="rounded-none font-mono text-xs text-[#F56868]" disabled={!!busy}
          onClick={() => confirm("Delete this connection? Raw events and journals are kept.") && run("delete", async () => {
            await call(`/api/integrations/connections/${conn._id}`, { method: "DELETE" });
            onDeleted();
          })}>Delete</Button>
      </div>

      <div className="flex items-center gap-1 border-b">
        {(["events", "recon", "shadow"] as Tab[]).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 font-mono text-xs uppercase border-b-2 -mb-px ${tab === t ? "border-foreground" : "border-transparent text-muted-foreground"}`}>
            {t === "events" ? "Events" : t === "recon" ? "Reconciliation" : "Shadow diff"}
          </button>
        ))}
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => loadTab(tab)} aria-label="Refresh"><RefreshCw className="h-3 w-3" /></Button>
      </div>

      {tab === "events" && (
        <Table head={["Received", "Event", "Origin", "Status", "Canonical", "Journals", ""]} empty={events?.length === 0} loading={!events}>
          {events?.map((e) => (
            <tr key={e._id} className="border-t align-top">
              <td className="p-2 whitespace-nowrap">{when(e.receivedAt)}</td>
              <td className="p-2">{e.eventType}<div className="text-muted-foreground">{e.objectId}</div></td>
              <td className="p-2">{e.origin}</td>
              <td className="p-2">{e.status}{e.lastError && <div className="text-[#F56868]">{e.lastError}</div>}</td>
              <td className="p-2">{e.canonical.map((c) => (
                <div key={c._id}>{c.type} · {c.state}{c.amountMinor !== null && <span className="tabular-nums"> · {money(c.amountMinor)} {c.currency}</span>}</div>
              ))}</td>
              <td className="p-2">{e.canonical.flatMap((c) => c.journals).map((j) => <div key={j._id}>{j.name} ({j.status})</div>)}</td>
              <td className="p-2 text-right whitespace-nowrap">
                {REPLAYABLE.includes(e.status) && (
                  <Button size="sm" variant="outline" disabled={!!busy} onClick={() => run(`replay${e._id}`, () => call(`/api/integrations/raw-events/${e._id}/replay`, { method: "POST" }), "Queued for replay")}>Replay</Button>
                )}
                {e.canonical.filter((c) => c.state === "posted").map((c) => (
                  <Button key={c._id} size="sm" variant="outline" className="ml-1" disabled={!!busy}
                    onClick={() => confirm(`Reverse the journals of ${c.type}?`) && run(`rev${c._id}`, () => call("/api/integrations/canonical-events/reverse", jsonInit("POST", { ids: [c._id] })), "Reversed")}>Reverse</Button>
                ))}
              </td>
            </tr>
          ))}
        </Table>
      )}

      {tab === "recon" && (
        <Table head={["Check", "Key", "Status", "Expected", "Matched", "Residual", "Run"]} empty={recon?.length === 0} loading={!recon}>
          {recon?.map((r) => (
            <tr key={r._id} className="border-t">
              <td className="p-2">{r.check}</td><td className="p-2">{r.key}</td>
              <td className={`p-2 ${r.status === "pass" ? "" : "text-[#F56868]"}`}>{r.status}</td>
              <td className="p-2 text-right tabular-nums">{money(r.expectedMinor)}</td>
              <td className="p-2 text-right tabular-nums">{money(r.matchedMinor)}</td>
              <td className="p-2 text-right tabular-nums">{money(r.residualMinor)}</td>
              <td className="p-2 whitespace-nowrap">{when(r.runAt)}</td>
            </tr>
          ))}
        </Table>
      )}

      {tab === "shadow" && (
        <>
          {shadow && <p className="font-mono text-xs text-muted-foreground">Last 7 days: {shadow.summary.same} same · {shadow.summary.different} different · {shadow.summary.missing} missing</p>}
          <Table head={["Occurred", "Type", "Object", "Result"]} empty={shadow?.rows.length === 0} loading={!shadow}>
            {shadow?.rows.map((r) => (
              <tr key={r.canonicalId} className="border-t">
                <td className="p-2 whitespace-nowrap">{formatBusinessDate(r.occurredAt)}</td><td className="p-2">{r.type}</td>
                <td className="p-2">{r.objectId}</td><td className={`p-2 ${r.status === "same" ? "" : "text-[#F56868]"}`}>{r.status}</td>
              </tr>
            ))}
          </Table>
        </>
      )}
    </section>
  );
}

function Table({ head, empty, loading, children }: { head: string[]; empty?: boolean; loading: boolean; children: React.ReactNode }) {
  if (loading) return <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>;
  if (empty) return <p className="text-sm text-muted-foreground">Nothing yet.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full font-mono text-xs">
        <thead><tr className="text-left text-muted-foreground uppercase">{head.map((h, i) => <th key={i} className="p-2 font-normal">{h}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
