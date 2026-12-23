"use client";

// Developer reference: every shared container, navigation pattern and UI primitive used across the ERP,
// rendered from the real components (not copies). Import paths are shown next to each demo.
import { useEffect, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import Image from "next/image";
import { toast } from "sonner";
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from "framer-motion";
import { Cell, Pie, PieChart, ResponsiveContainer, Tooltip } from "recharts";
import {
  Boxes, Building2, ChevronDown, ChevronRight, FileText, Inbox, LayoutDashboard, MoreHorizontal, Plus, Receipt,
  RotateCcw, Settings, ShoppingCart, TrendingUp, Users, Wallet, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DateField } from "@/components/ui/date-field";
import { DateRangePicker } from "@/components/ui/date-range-picker";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { StatsRowSkeleton, TableSkeleton } from "@/components/ui/loading-skeletons";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { SearchInput } from "@/components/SearchInput";
import { DashboardSidebar, type SidebarSection } from "@/components/dashboard/DashboardSidebar";
import { ModuleTabs } from "@/components/dashboard/ModuleTabs";
import { StatCard as FinanceStatCard } from "@/components/finance/StatCard";
import { ThemeToggle } from "@/components/ThemeToggle";
import { Logo } from "@/components/Logo";
import { useThemeStore, type Accent, type DarkMode } from "@/store/themeStore";
import { cn } from "@/lib/utils";
// ERP patterns (added): workflow, transactions and extra primitives
import { Check, Copy, Download, Paperclip, Printer, Trash2 } from "lucide-react";
import { TableFooter } from "@/components/ui/table";
import { Tooltip as UiTooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Progress } from "@/components/ui/progress";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { voucherTotals } from "@/lib/voucher";
import { DitherScene } from "@/components/preloader/DitherScene";
import { SeasonsLoader } from "@/components/preloader/SeasonsLoader";
import { SCENES, type SceneId } from "@/components/preloader/scenes";

// Chart builds its dataset from the local clock/timezone, so render it client-only to avoid hydration mismatches.
const AnalyticsExplorerChart = dynamic(
  () => import("@/components/charts/AnalyticsExplorerChart").then((m) => m.AnalyticsExplorerChart),
  { ssr: false, loading: () => <Skeleton className="h-[640px] w-full rounded-none" /> },
);

const TOC = [
  ["brand", "Brandbook"],
  ["tokens", "Theme tokens"],
  ["dark-modes", "Dark modes"],
  ["color-themes", "Colour themes"],
  ["navigation", "Navigation"],
  ["containers", "Containers & layout"],
  ["actions", "Buttons & badges"],
  ["forms", "Forms"],
  ["overlays", "Overlays & feedback"],
  ["data", "Data display"],
  ["workflow", "Workflow & approvals"],
  ["transactions", "Transactions"],
  ["primitives", "More primitives"],
  ["charts", "Charts & analytics"],
  ["pie", "Pie chart"],
  ["motion", "Motion · entrance"],
  ["interaction", "Motion · interaction"],
  ["preloader", "Preloader"],
] as const;

const SIDEBAR: SidebarSection[] = [
  { items: [{ title: "Dashboard", href: "/ui-kit", icon: LayoutDashboard }] },
  {
    title: "Finance",
    items: [
      { title: "Invoices", href: "/ui-kit#invoices", icon: Receipt, badge: 12 },
      { title: "Payments", href: "/ui-kit#payments", icon: Wallet },
      { title: "Reports", href: "/ui-kit#reports", icon: FileText },
    ],
  },
  {
    title: "Operations",
    items: [
      { title: "Inventory", href: "/ui-kit#inventory", icon: Boxes },
      { title: "Purchase", href: "/ui-kit#purchase", icon: ShoppingCart },
      { title: "Settings", href: "/ui-kit#settings", icon: Settings, disabled: true },
    ],
  },
];

const MODULES = [
  { id: "finance", title: "Finance", href: "finance" },
  { id: "sales", title: "Sales", href: "sales" },
  { id: "crm", title: "CRM", href: "crm" },
  { id: "inventory", title: "Inventory", href: "inventory" },
  { id: "hr", title: "HR", href: "hr" },
];

const INVOICES = [
  { no: "INV-2026-0142", party: "Northstar Retail Pvt Ltd", date: "18 Nov 2026", amount: 248500, status: "Paid" },
  { no: "INV-2026-0141", party: "Kavya Textiles", date: "16 Nov 2026", amount: 96200, status: "Overdue" },
  { no: "INV-2026-0140", party: "Bluepeak Logistics", date: "12 Nov 2026", amount: 1312000, status: "Draft" },
  { no: "INV-2026-0139", party: "Arora & Sons", date: "09 Nov 2026", amount: 54750, status: "Paid" },
];
const STATUS_TONE: Record<string, string> = {
  Paid: "border-(--positive)/40 text-(--positive)",
  Overdue: "border-(--negative)/40 text-(--negative-text)",
  Draft: "border-border text-muted-foreground",
};
const inr = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });

export default function UiKitPage() {
  const [moduleId, setModuleId] = useState("finance");
  const [search, setSearch] = useState("");
  const [analyticsTab, setAnalyticsTab] = useState<"overview" | "modules" | "flows">("modules");

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b border-border px-4 py-8 sm:px-8">
        <div className="flex items-center justify-between gap-4">
          <Logo width={110} height={28} />
          <div className="flex items-center gap-3 font-mono text-[12px] text-muted-foreground">
            {/* CSS-driven label so the server render (dark default) never mismatches a persisted light theme */}
            <span className="dark:hidden">Light mode</span><span className="hidden dark:inline">Dark mode</span>
            <ThemeToggle />
          </div>
        </div>
        <p className="mt-8 font-mono text-[11px] uppercase text-muted-foreground">Aupulens ERP · Developer reference</p>
        <h1 className="mt-2 text-4xl tracking-[-0.05em]">UI Kit</h1>
        <p className="mt-2 max-w-3xl font-mono text-sm text-muted-foreground">
          Every shared container, navigation pattern and primitive used in the ERP, rendered from the real components.
          Copy the import path shown under each block.
        </p>
      </header>

      <div className="lg:grid lg:grid-cols-[220px_1fr]">
        {/* In-page navigation: sticky rail on desktop, scrolling strip on mobile */}
        <nav aria-label="UI kit sections" className="sticky top-0 z-10 border-b border-border bg-background lg:h-screen lg:border-b-0 lg:border-r">
          <ul className="flex gap-1 overflow-x-auto px-4 py-3 font-mono text-[13px] lg:flex-col lg:px-4 lg:py-6">
            {TOC.map(([id, label]) => (
              <li key={id}>
                <a href={`#${id}`} className="block whitespace-nowrap px-3 py-2 text-muted-foreground hover:bg-muted hover:text-foreground">{label}</a>
              </li>
            ))}
          </ul>
        </nav>

        <main className="min-w-0 space-y-16 px-4 py-10 sm:px-8">
          {/* ───────────────────────── Brandbook ───────────────────────── */}
          <Section id="brand" title="Brandbook" note="From brandbook/aupulens-branding.pdf (2025). The brand palette below is fixed and is the dark-surface identity; it does not change with the theme toggle.">
            <BrandBook />
          </Section>

          {/* ───────────────────────── Theme tokens ───────────────────────── */}
          <Section id="tokens" title="Theme tokens" note="What developers actually use. Semantic classes switch between light and dark automatically (toggle at the top of the page). Never hard-code brand hex in components — light mode uses the brand off-white #F2F2F2 canvas and darkened accents to stay readable.">
            <ThemeTokens />
            <div className="space-y-3 border border-border p-6">
              <p className="font-sans text-4xl tracking-[-0.05em]">Page title · Roboto 400 · 36px</p>
              <p className="font-sans text-2xl tracking-[-0.05em]">Section title · Roboto 400 · 24px</p>
              <p className="font-sans text-lg tracking-[-0.05em]">Card title · Roboto 400 · 18px</p>
              <p className="font-mono text-sm">Body · Roboto Mono 400 · 14px — descriptions and paragraphs.</p>
              <p className="font-mono text-sm font-medium tabular-nums">₹ 12,48,500.00 · Roboto Mono 500 for amounts</p>
              <p className="font-mono text-[11px] uppercase text-muted-foreground">Compact label · Roboto Mono · 11px uppercase</p>
            </div>
          </Section>

          {/* ───────────────────────── Dark modes ───────────────────────── */}
          <Section id="dark-modes" title="Dark modes" note="Per-user setting (also in header Appearance menu). Saved in theme-storage and applied as <html data-dark>. Picking one switches to dark. Midnight is the brand default; Long hours and Dusk are lower-glare surfaces.">
            <DarkModes />
          </Section>

          {/* ───────────────────────── Colour themes ───────────────────────── */}
          <Section id="color-themes" title="Colour themes" note="Per-user interaction colour (<html data-accent>). Recolours primary buttons, focus rings and active navigation only. Status colours stay fixed across light and every dark mode.">
            <ColorThemes />
          </Section>

          {/* ───────────────────────── Navigation ───────────────────────── */}
          <Section id="navigation" title="Navigation">
            <Demo label="Module sidebar" path="@/components/dashboard/DashboardSidebar">
              <div className="h-[420px] w-full max-w-[280px] overflow-hidden border border-border">
                <DashboardSidebar sections={SIDEBAR} />
              </div>
            </Demo>
            <Demo label="Top module tabs (header)" path="@/components/dashboard/ModuleTabs" note="Hidden below lg, like in the real header.">
              <div className="border border-border px-4">
                <ModuleTabs modules={MODULES} activeModule={moduleId} onNavigate={setModuleId} />
              </div>
            </Demo>
            <Demo label="Breadcrumbs" path="pattern (inline)">
              <nav aria-label="Breadcrumb" className="flex items-center gap-2 font-mono text-[13px] text-muted-foreground">
                <a href="#navigation" className="hover:text-foreground">Finance</a><ChevronRight className="h-3.5 w-3.5" />
                <a href="#navigation" className="hover:text-foreground">Accounting</a><ChevronRight className="h-3.5 w-3.5" />
                <span aria-current="page" className="text-foreground">Journal entries</span>
              </nav>
            </Demo>
            <Demo label="Page tabs" path="@/components/ui/tabs">
              <Tabs defaultValue="summary">
                <TabsList>
                  <TabsTrigger value="summary">Summary</TabsTrigger>
                  <TabsTrigger value="ledger">Ledger</TabsTrigger>
                  <TabsTrigger value="audit">Audit log</TabsTrigger>
                </TabsList>
                <TabsContent value="summary" className="font-mono text-sm text-muted-foreground">Summary panel content.</TabsContent>
                <TabsContent value="ledger" className="font-mono text-sm text-muted-foreground">Ledger panel content.</TabsContent>
                <TabsContent value="audit" className="font-mono text-sm text-muted-foreground">Audit log content.</TabsContent>
              </Tabs>
            </Demo>
            <Demo label="Analytics section tabs" path="pattern (used above charts, see Charts)">
              <UnderlineTabs value={analyticsTab} onChange={setAnalyticsTab} />
            </Demo>
            <Demo label="Pagination" path="pattern (inline)">
              <div className="flex items-center justify-between font-mono text-[13px] text-muted-foreground">
                <span>Showing 1–20 of 248</span>
                <div className="flex border border-border">
                  {["‹", "1", "2", "3", "…", "13", "›"].map((p, i) => (
                    <button key={i} type="button" aria-current={p === "1" ? "page" : undefined}
                      className={cn("h-8 min-w-8 border-l border-border px-2 first:border-l-0 hover:bg-muted", p === "1" && "bg-muted text-foreground")}>{p}</button>
                  ))}
                </div>
              </div>
            </Demo>
          </Section>

          {/* ───────────────────────── Containers ───────────────────────── */}
          <Section id="containers" title="Containers & layout">
            <Demo label="Page header" path="pattern (top of every module page)">
              <div className="flex flex-col gap-4 border-b border-border pb-6 sm:flex-row sm:items-end sm:justify-between">
                <div>
                  <p className="font-mono text-[11px] uppercase text-muted-foreground">Finance · Receivables</p>
                  <h2 className="mt-1 text-3xl tracking-[-0.05em]">Invoices</h2>
                  <p className="mt-1 font-mono text-sm text-muted-foreground">Track billing, collections and overdue accounts.</p>
                </div>
                <div className="flex gap-2">
                  <Button variant="outline" size="sm">Export</Button>
                  <Button size="sm"><Plus className="mr-1.5 h-4 w-4" />New invoice</Button>
                </div>
              </div>
            </Demo>
            <Demo label="Stat cards row" path="@/components/finance/StatCard">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                <FinanceStatCard title="Revenue (MTD)" value="₹ 48.2L" icon={TrendingUp} change={{ value: "+12.4%", isPositive: true }} accentColor="success" />
                <FinanceStatCard title="Receivables" value="₹ 16.9L" icon={Wallet} change={{ value: "-3.1%", isPositive: false }} accentColor="warning" />
                <FinanceStatCard title="Active customers" value="1,284" icon={Users} accentColor="primary" />
                <FinanceStatCard title="Branches" value="6" icon={Building2} accentColor="muted" />
              </div>
            </Demo>
            <Demo label="Card" path="@/components/ui/card">
              <div className="grid gap-4 md:grid-cols-2">
                <Card>
                  <CardHeader><CardTitle>Cash position</CardTitle><CardDescription>Across 4 bank accounts</CardDescription></CardHeader>
                  <CardContent className="font-mono text-2xl tabular-nums">₹ 1,24,80,200</CardContent>
                  <CardFooter className="justify-between font-mono text-xs text-muted-foreground"><span>Updated 2 min ago</span><Button variant="link" size="sm" className="px-0">View ledger</Button></CardFooter>
                </Card>
                <div className="border border-border bg-card p-6">
                  <p className="font-mono text-[11px] uppercase text-muted-foreground">Plain panel</p>
                  <p className="mt-2 font-mono text-sm">bg-card + border-border. Use for grouped content that is not a Card (filters, side info).</p>
                </div>
              </div>
            </Demo>
            <Demo label="Grid layouts" path="Tailwind grid">
              <div className="space-y-3 font-mono text-[11px] text-muted-foreground">
                {[2, 3, 4].map((n) => (
                  <div key={n} className={cn("grid gap-3", n === 2 ? "grid-cols-2" : n === 3 ? "grid-cols-3" : "grid-cols-2 sm:grid-cols-4")}>
                    {Array.from({ length: n }, (_, i) => <div key={i} className="border border-dashed border-border p-4">{n}-col · {i + 1}</div>)}
                  </div>
                ))}
                <div className="grid gap-3 lg:grid-cols-[2fr_1fr]">
                  <div className="border border-dashed border-border p-4">Main (2fr) — tables, charts</div>
                  <div className="border border-dashed border-border p-4">Aside (1fr) — summary, activity</div>
                </div>
              </div>
            </Demo>
            <Demo label="Resizable split view" path="@/components/ui/resizable">
              <div className="h-48 border border-border">
                <ResizablePanelGroup direction="horizontal">
                  <ResizablePanel defaultSize={35} className="p-4 font-mono text-sm text-muted-foreground">List</ResizablePanel>
                  <ResizableHandle withHandle />
                  <ResizablePanel defaultSize={65} className="p-4 font-mono text-sm text-muted-foreground">Detail — drag the handle</ResizablePanel>
                </ResizablePanelGroup>
              </div>
            </Demo>
          </Section>

          {/* ───────────────────────── Actions ───────────────────────── */}
          <Section id="actions" title="Buttons & badges">
            <Demo label="Button variants" path="@/components/ui/button">
              <div className="flex flex-wrap gap-3">
                <Button>Default</Button><Button variant="secondary">Secondary</Button><Button variant="outline">Outline</Button>
                <Button variant="ghost">Ghost</Button><Button variant="link">Link</Button><Button variant="destructive">Delete</Button>
                <Button disabled>Disabled</Button>
              </div>
            </Demo>
            <Demo label="Button sizes" path="@/components/ui/button">
              <div className="flex flex-wrap items-center gap-3">
                <Button size="sm">Small</Button><Button>Default</Button><Button size="lg">Large</Button>
                <Button size="icon" variant="outline" aria-label="More actions"><MoreHorizontal className="h-4 w-4" /></Button>
              </div>
            </Demo>
            <Demo label="Badges & status pills" path="@/components/ui/badge">
              <div className="flex flex-wrap gap-3">
                <Badge>Default</Badge><Badge variant="secondary">Secondary</Badge><Badge variant="outline">Outline</Badge><Badge variant="destructive">Destructive</Badge>
                {Object.entries(STATUS_TONE).map(([s, cls]) => <Badge key={s} variant="outline" className={cls}>{s}</Badge>)}
              </div>
            </Demo>
          </Section>

          {/* ───────────────────────── Forms ───────────────────────── */}
          <Section id="forms" title="Forms">
            <div className="grid gap-x-8 gap-y-6 border border-border p-6 md:grid-cols-2">
              <Field label="Customer name" path="@/components/ui/input"><Input placeholder="Northstar Retail Pvt Ltd" /></Field>
              <Field label="GSTIN (error state)" path="@/components/ui/input">
                <Input aria-invalid defaultValue="27AAAC" className="border-(--negative)" />
                <p className="font-mono text-[11px] text-(--negative-text)">GSTIN must be 15 characters.</p>
              </Field>
              <Field label="Payment terms" path="@/components/ui/select">
                <Select defaultValue="net30">
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="due">Due on receipt</SelectItem><SelectItem value="net15">Net 15</SelectItem>
                    <SelectItem value="net30">Net 30</SelectItem><SelectItem value="net60">Net 60</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Invoice date" path="@/components/ui/date-field"><DateField defaultValue="2026-11-21" /></Field>
              <Field label="Period" path="@/components/ui/date-range-picker"><DateRangePicker onUpdate={() => {}} className="[&_button]:w-full" /></Field>
              <Field label="Search" path="@/components/SearchInput"><SearchInput value={search} onChange={setSearch} placeholder="Search invoices..." /></Field>
              <Field label="Notes" path="@/components/ui/textarea" className="md:col-span-2"><Textarea placeholder="Internal notes for this invoice" /></Field>
              <Field label="Options" path="@/components/ui/checkbox · switch">
                <div className="space-y-3 font-mono text-sm">
                  <label className="flex items-center gap-2"><Checkbox defaultChecked /> Send copy to customer</label>
                  <label className="flex items-center gap-2"><Switch defaultChecked /> Auto-reminders</label>
                </div>
              </Field>
              <Field label="Tax treatment" path="@/components/ui/radio-group">
                <RadioGroup defaultValue="intra" className="font-mono text-sm">
                  <label className="flex items-center gap-2"><RadioGroupItem value="intra" /> Intra-state (CGST + SGST)</label>
                  <label className="flex items-center gap-2"><RadioGroupItem value="inter" /> Inter-state (IGST)</label>
                </RadioGroup>
              </Field>
            </div>
          </Section>

          {/* ───────────────────────── Overlays ───────────────────────── */}
          <Section id="overlays" title="Overlays & feedback">
            <div className="flex flex-wrap gap-3">
              <Dialog>
                <DialogTrigger asChild><Button variant="outline">Dialog</Button></DialogTrigger>
                <DialogContent>
                  <DialogHeader><DialogTitle>Record payment</DialogTitle><DialogDescription>Apply a receipt against INV-2026-0141.</DialogDescription></DialogHeader>
                  <Input placeholder="Amount" />
                  <DialogFooter><Button>Save</Button></DialogFooter>
                </DialogContent>
              </Dialog>
              <AlertDialog>
                <AlertDialogTrigger asChild><Button variant="outline">Confirm dialog</Button></AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader><AlertDialogTitle>Void this invoice?</AlertDialogTitle><AlertDialogDescription>The ledger entries will be reversed. This cannot be undone.</AlertDialogDescription></AlertDialogHeader>
                  <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction>Void invoice</AlertDialogAction></AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
              <Sheet>
                <SheetTrigger asChild><Button variant="outline">Side sheet</Button></SheetTrigger>
                <SheetContent><SheetHeader><SheetTitle>Invoice details</SheetTitle><SheetDescription>Drawer used for record previews and filters.</SheetDescription></SheetHeader></SheetContent>
              </Sheet>
              <DropdownMenu>
                <DropdownMenuTrigger asChild><Button variant="outline">Dropdown menu</Button></DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuLabel>Invoice</DropdownMenuLabel><DropdownMenuSeparator />
                  <DropdownMenuItem>Duplicate<DropdownMenuShortcut>⌘D</DropdownMenuShortcut></DropdownMenuItem>
                  <DropdownMenuItem>Download PDF</DropdownMenuItem>
                  <DropdownMenuItem className="text-(--negative-text)">Void</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Popover>
                <PopoverTrigger asChild><Button variant="outline">Popover</Button></PopoverTrigger>
                <PopoverContent className="font-mono text-sm">Inline help, quick filters or a small form.</PopoverContent>
              </Popover>
              <Button variant="outline" onClick={() => toast.success("Invoice saved", { description: "INV-2026-0143 created." })}>Toast: success</Button>
              <Button variant="outline" onClick={() => toast.error("Payment failed", { description: "Bank rejected the mandate." })}>Toast: error</Button>
            </div>
            <Demo label="Inline alerts" path="pattern (inline)">
              <div className="space-y-2 font-mono text-sm">
                {[["var(--info)", "Info", "GST returns for October are ready to file."], ["var(--warning)", "Warning", "3 invoices are due in 2 days."], ["var(--negative-text)", "Error", "Bank feed disconnected. Re-authenticate to resume sync."]].map(([c, t, m]) => (
                  <div key={t} role={t === "Error" ? "alert" : "status"} className="border border-border border-l-2 bg-card px-4 py-3" style={{ borderLeftColor: c }}>
                    <span style={{ color: c }}>{t}</span> <span className="text-muted-foreground">— {m}</span>
                  </div>
                ))}
              </div>
            </Demo>
          </Section>

          {/* ───────────────────────── Data display ───────────────────────── */}
          <Section id="data" title="Data display">
            <Demo label="Data table" path="@/components/ui/table" note="Right-align amounts; use tabular-nums.">
              <div className="border border-border">
                <Table>
                  <TableHeader>
                    <TableRow><TableHead>Invoice</TableHead><TableHead>Customer</TableHead><TableHead>Date</TableHead><TableHead className="text-right">Amount</TableHead><TableHead>Status</TableHead></TableRow>
                  </TableHeader>
                  <TableBody className="font-mono text-[13px]">
                    {INVOICES.map((r) => (
                      <TableRow key={r.no}>
                        <TableCell>{r.no}</TableCell><TableCell>{r.party}</TableCell><TableCell className="text-muted-foreground">{r.date}</TableCell>
                        <TableCell className="text-right tabular-nums">{inr.format(r.amount)}</TableCell>
                        <TableCell><Badge variant="outline" className={STATUS_TONE[r.status]}>{r.status}</Badge></TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </Demo>
            <Demo label="Avatars, separators, key-value list" path="@/components/ui/avatar · separator">
              <div className="flex flex-wrap items-center gap-6 font-mono text-sm">
                <div className="flex -space-x-2">{["AS", "RK", "MP"].map((i) => <Avatar key={i} className="border border-background"><AvatarFallback>{i}</AvatarFallback></Avatar>)}</div>
                <Separator orientation="vertical" className="h-10" />
                <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1">
                  <dt className="text-muted-foreground">Owner</dt><dd>Accounts team</dd>
                  <dt className="text-muted-foreground">Due</dt><dd>30 Nov 2026</dd>
                </dl>
              </div>
            </Demo>
            <Demo label="Loading skeletons" path="@/components/ui/loading-skeletons">
              <div className="space-y-4"><StatsRowSkeleton count={4} /><TableSkeleton rows={3} columns={4} /></div>
            </Demo>
            <Demo label="Empty state" path="pattern (inline)">
              <div className="flex flex-col items-center border border-dashed border-border px-6 py-12 text-center">
                <Inbox className="h-6 w-6 text-muted-foreground" />
                <p className="mt-3 font-sans text-lg tracking-[-0.05em]">No invoices yet</p>
                <p className="mt-1 max-w-sm font-mono text-sm text-muted-foreground">Create your first invoice or import from Tally to see it here.</p>
                <Button size="sm" className="mt-4"><Plus className="mr-1.5 h-4 w-4" />New invoice</Button>
              </div>
            </Demo>
          </Section>

          {/* ───────────────────────── Workflow ───────────────────────── */}
          <Section id="workflow" title="Workflow & approvals" note="Every ERP document moves through states. Show where it is, who touched it, and what the current user can do next.">
            <WorkflowDemos />
          </Section>

          {/* ───────────────────────── Transactions ───────────────────────── */}
          <Section id="transactions" title="Transactions" note="Line-item entry and bulk actions on lists. Amounts are right-aligned Roboto Mono with tabular-nums.">
            <TransactionDemos />
          </Section>

          {/* ───────────────────────── More primitives ───────────────────────── */}
          <Section id="primitives" title="More primitives">
            <PrimitiveDemos />
          </Section>

          {/* ───────────────────────── Charts ───────────────────────── */}
          <Section id="charts" title="Charts & analytics" note="Stock-chart style explorer with dummy data (3 years of inter-module transactions). Scroll to zoom, drag to pan, use the navigator strip to jump through history.">
            <div>
              <p className="font-mono text-[12px] text-muted-foreground">Charts &amp; Analytics</p>
              <UnderlineTabs value={analyticsTab} onChange={setAnalyticsTab} large />
            </div>
            <Demo label="Analytics explorer" path="@/components/charts/AnalyticsExplorerChart · data/logic: @/lib/charts/flowExplorer">
              <AnalyticsExplorerChart key={analyticsTab} defaultType={analyticsTab === "overview" ? "line" : analyticsTab === "flows" ? "area" : "bar"} />
            </Demo>
          </Section>

          {/* ───────────────────────── Pie chart ───────────────────────── */}
          <Section id="pie" title="Pie chart" note="Part-to-whole only, at most 5–6 slices; group the rest into “Others”. Colours come from --chart-1…5 so they switch with the theme. Always pair the chart with a legend that shows exact values.">
            <Demo label="Donut with legend" path="recharts · PieChart + Pie + Cell · colours: var(--chart-1…5)" note="Hover a slice or a legend row to focus it.">
              <ExpensePie />
            </Demo>
          </Section>

          {/* ───────────────────────── Motion · entrance ───────────────────────── */}
          <Section id="motion" title="Motion · entrance & status" note="CSS utilities from app/globals.css. Entrances use cubic-bezier(0.16, 1, 0.3, 1) over 750ms with 60–80ms staggers. Motion is skipped when the OS asks for reduced motion.">
            <MotionEntrance />
          </Section>

          {/* ───────────────────────── Motion · interaction ───────────────────────── */}
          <Section id="interaction" title="Motion · interaction" note="framer-motion for state changes. Keep UI transitions at 150–250ms; indicators use the ModuleTabs spring (stiffness 450, damping 36, mass 0.7). Wrapped in <MotionConfig reducedMotion=&quot;user&quot;>.">
            <MotionConfig reducedMotion="user">
              <MotionInteraction />
            </MotionConfig>
          </Section>

          {/* ───────────────────────── Preloader ───────────────────────── */}
          <Section id="preloader" title="Preloader" note="App start splash, shown once while the workspace boots. Fixed dark brand surface (like the brandbook plates). Default scene Seasons: the loader footage (tree, swing and lake through winter, summer and autumn) rebuilt in code, every frame of its 133×146 LED dot grid stored as palette-indexed deltas (components/preloader/seasonsData.ts, ~650 KB, loaded with the loader) and drawn at 30 fps through the dot mask measured from the footage; after autumn it dissolves back into winter in soft blobs, so the 16.5s loop has no seam. Also four slow, looping scenes, painted procedurally on canvas (components/preloader/scenes.ts, no video or image files): Hills, Dock yard, Harbour and Factory. Pick one per product area or rotate them. Each frame is drawn at one pixel per 2px cell and every channel is quantised to 4 levels against an 8×8 Bayer pattern (lib/dither.ts), which turns the soft painted gradients into the dithered texture. Runs at 30 fps and pauses with the tab. The status line names the current step and a 1px bar tracks progress. With reduced motion each scene shows a still frame and progress shows complete.">
            <Demo label="Start-up splash" path="pattern (inline) · brand palette, not theme tokens">
              <Preloader />
            </Demo>
          </Section>
        </main>
      </div>
    </div>
  );
}

function Section({ id, title, note, children }: { id: string; title: string; note?: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20 space-y-6">
      <div className="border-b border-border pb-3">
        <h2 className="text-2xl tracking-[-0.05em]">{title}</h2>
        {note && <p className="mt-1 max-w-3xl font-mono text-[13px] text-muted-foreground">{note}</p>}
      </div>
      {children}
    </section>
  );
}

function Demo({ label, path, note, children }: { label: string; path: string; note?: string; children: ReactNode }) {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-sans text-lg tracking-[-0.05em]">{label}</p>
        <code className="font-mono text-[11px] text-muted-foreground">{path}</code>
      </div>
      {note && <p className="font-mono text-[12px] text-muted-foreground">{note}</p>}
      {children}
    </div>
  );
}

function Field({ label, path, className, children }: { label: string; path: string; className?: string; children: ReactNode }) {
  return (
    <div className={cn("space-y-2", className)}>
      <div className="flex items-baseline justify-between gap-2">
        <Label className="font-mono text-[12px]">{label}</Label>
        <code className="truncate font-mono text-[10px] text-muted-foreground">{path}</code>
      </div>
      {children}
    </div>
  );
}

type AnalyticsTab = "overview" | "modules" | "flows";
function UnderlineTabs({ value, onChange, large }: { value: AnalyticsTab; onChange: (v: AnalyticsTab) => void; large?: boolean }) {
  const tabs: [AnalyticsTab, string][] = [["overview", "Overview"], ["modules", "Modules"], ["flows", "Module Flows"]];
  return (
    <div role="tablist" className="flex items-center overflow-x-auto">
      {tabs.map(([k, label], i) => (
        <span key={k} className="flex items-center">
          {i > 0 && <span className="mx-5 h-5 w-px bg-border" />}
          <button type="button" role="tab" aria-selected={value === k} onClick={() => onChange(k)}
            className={cn("whitespace-nowrap font-sans tracking-[-0.05em] transition-colors", large ? "text-3xl" : "text-xl",
              value === k ? "text-foreground" : "text-muted-foreground hover:text-foreground")}>
            {label}
          </button>
        </span>
      ))}
    </div>
  );
}

// ───────────────────────── Brandbook (brandbook/aupulens-branding.pdf) ─────────────────────────
const LOGO_RATIO = 890 / 228; // public/logo-white.png & logo-dark.png
const EMBLEM_RATIO = 428 / 397; // public/logo.png

const BRAND_COLORS: { group: string; items: [string, string, string, string][] }[] = [
  { group: "A/ Text", items: [["Primary", "#F2F2F2", "242, 242, 242", "0, 0%, 94.9%"], ["Secondary", "#757575", "117, 117, 117", "0, 0%, 45.9%"], ["Tertiary", "#525252", "82, 82, 82", "0, 0%, 32.2%"]] },
  { group: "B/ Background", items: [["Primary", "#0A0A0A", "10, 10, 10", "0, 0%, 3.9%"], ["Secondary", "#161616", "22, 22, 22", "0, 0%, 8.6%"]] },
  { group: "C/ Lines", items: [["Primary", "#272727", "39, 39, 39", "0, 0%, 15.3%"]] },
  {
    group: "D/ Code / Accent", items: [
      ["Yellow", "#F1DF38", "241, 223, 56", "54.2, 86.9%, 58.2%"], ["Red", "#F56868", "245, 104, 104", "0, 87.6%, 68.4%"],
      ["Purple", "#A77DFF", "167, 125, 255", "259.4, 100%, 74.5%"], ["Blue", "#6CADF5", "108, 173, 245", "211.5, 87.3%, 69.2%"],
      ["Green", "#8AE06C", "138, 224, 108", "104.5, 65.2%, 65.1%"],
    ],
  },
];

const KW = "#A77DFF", STR = "#6CADF5", FN = "#F56868", TXT = "#F2F2F2", CMT = "#757575", PUN = "#525252";
const CODE: [string, string][][] = [
  [["// Post a sales invoice to the ledger", CMT]],
  [["import", KW], [" { postVoucher } ", TXT], ["from", KW], [" \"@/lib/finance\"", STR], [";", PUN]],
  [["export async function", KW], [" postInvoice", FN], ["(", PUN], ["id: string", TXT], [") {", PUN]],
  [["  const", KW], [" total = ", TXT], ["await", KW], [" sumLines", FN], ["(", PUN], ["id", TXT], [");", PUN]],
  [["  return", KW], [" postVoucher", FN], ["({ ", PUN], ["type: ", TXT], ["\"sales\"", STR], [", ", PUN], ["total", TXT], [" });", PUN]],
  [["}", PUN]],
];

function Plate({ label, light, children, className }: { label: string; light?: boolean; children: ReactNode; className?: string }) {
  return (
    <figure className="border border-border">
      <div className={cn("flex min-h-40 items-center justify-center p-8", light ? "bg-[#F2F2F2]" : "bg-[#0A0A0A]", className)}>{children}</div>
      <figcaption className="border-t border-border px-4 py-3 font-mono text-[11px] uppercase text-muted-foreground">{label}</figcaption>
    </figure>
  );
}

function BrandLogo({ h, light }: { h: number; light?: boolean }) {
  return <Image src={light ? "/logo-dark.png" : "/logo-white.png"} alt="Aupulens" height={h} width={Math.round(h * LOGO_RATIO)} unoptimized />;
}

const TYPE_SPECS: { name: string; use: string; spec: string; sample: ReactNode }[] = [
  { name: "A/ Roboto", use: "Headlines", spec: "Regular only · letter spacing −5%", sample: <p className="font-sans text-4xl tracking-[-0.05em]">Planning systems</p> },
  { name: "B/ Roboto Mono", use: "Description, paragraphs, code", spec: "Regular & Medium · letter spacing 0%", sample: <p className="font-mono text-sm">Make data-driven decisions <span className="font-medium">faster</span>.</p> },
  { name: "C/ Roboto Mono (caps)", use: "Small headings, buttons, highlights", spec: "Regular & Medium · letter spacing 0%", sample: <p className="font-mono text-sm font-medium uppercase">Post voucher</p> },
];

function BrandBook() {
  return (
    <div className="space-y-12">
      <p className="max-w-3xl font-mono text-sm text-muted-foreground">
        Aupulens is an AI-native ERP: <span className="text-foreground">powerful and user-friendly</span>. The identity is restrained and
        technical — near-black surfaces, near-white type, thin lines and small, meaningful accents.
      </p>

      <Demo label="Logo versions" path="public/logo-white.png · logo-dark.png · logo.png — <Logo /> picks by theme">
        <div className="grid gap-4 md:grid-cols-3">
          <Plate label="A/ Logo · white on dark (primary)"><BrandLogo h={40} /></Plate>
          <Plate label="A/ Logo · black on off-white" light><BrandLogo h={40} light /></Plate>
          <Plate label="B/ Emblem · avatars only"><Image src="/logo.png" alt="Aupulens emblem" height={64} width={Math.round(64 * EMBLEM_RATIO)} unoptimized /></Plate>
        </div>
        <ul className="grid gap-x-8 gap-y-1 font-mono text-[13px] text-muted-foreground md:grid-cols-2">
          <li>— Use the full logo first; the emblem only where the name cannot fit (e.g. social avatar).</li>
          <li>— White logo on black/dark surfaces; black logo on white/light surfaces.</li>
          <li>— No effects, shadows, gradients or opacity changes.</li>
          <li>— Never outline, recolour, stretch or redraw the logo.</li>
        </ul>
      </Demo>

      <div className="grid gap-8 lg:grid-cols-2">
        <Demo label="Safe zone" path="brandbook p.5">
          <Plate label="Clear space = letters “a” / “l” of the wordmark">
            <div className="border border-dashed border-[#757575] p-5"><div className="outline outline-1 outline-[#525252]"><BrandLogo h={40} /></div></div>
          </Plate>
          <p className="font-mono text-[12px] text-muted-foreground">In code: keep at least half the logo height free on every side (implementation approximation).</p>
        </Demo>
        <Demo label="Minimum size" path="brandbook p.6">
          <Plate label="Logo ≥ 24px · Emblem ≥ 16px" className="flex-col items-start gap-5">
            {[40, 32, 24].map((h) => (
              <div key={h} className="flex items-center gap-4 font-mono text-[11px] text-[#757575]">
                <span className="w-14">{h}px</span><BrandLogo h={h} />
              </div>
            ))}
            <div className="flex items-end gap-4 font-mono text-[11px] text-[#757575]">
              <span className="w-14">emblem</span>
              {[32, 24, 16].map((h) => <Image key={h} src="/logo.png" alt="" height={h} width={Math.round(h * EMBLEM_RATIO)} unoptimized />)}
            </div>
          </Plate>
        </Demo>
      </div>

      <Demo label="Typography" path="brandbook p.8 · fonts loaded in app/fonts.ts">
        <div className="grid gap-4 lg:grid-cols-3">
          {TYPE_SPECS.map(({ name, use, spec, sample }) => (
            <div key={name} className="space-y-4 border border-border bg-card p-6">
              <p className="font-mono text-[11px] uppercase text-muted-foreground">{name}</p>
              <div className="min-h-12">{sample}</div>
              <div className="font-mono text-[12px]"><p>{use}</p><p className="text-muted-foreground">{spec}</p></div>
            </div>
          ))}
        </div>
      </Demo>

      <Demo label="Typography colour" path="brandbook p.9–10">
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-4 border border-border bg-[#0A0A0A] p-6">
            <p className="font-mono text-[11px] uppercase text-[#757575]">A/ Headlines</p>
            <p className="font-sans text-3xl tracking-[-0.05em] text-[#F2F2F2]">Powering the <span className="text-[#757575]">planning systems</span></p>
            <p className="font-mono text-[12px] text-[#757575]">#F2F2F2 for the headline · #757575 to highlight a word · #525252 when a darker gray is needed.</p>
          </div>
          <div className="space-y-4 border border-border bg-[#0A0A0A] p-6">
            <p className="font-mono text-[11px] uppercase text-[#757575]">B/ Paragraphs</p>
            <p className="font-mono text-sm leading-relaxed text-[#757575]">
              Aupulens ERP integrates with the tools you rely on<span className="text-[#525252]">:</span> connect <span className="text-[#F2F2F2]">Excel</span> for
              imports<span className="text-[#525252]">,</span> <span className="text-[#F2F2F2]">Razorpay</span> for payments <span className="text-[#525252]">(</span>secure<span className="text-[#525252]">)</span> and
              Google Drive for documents<span className="text-[#525252]">.</span>
            </p>
            <p className="font-mono text-[12px] text-[#757575]">Gray #757575 is the paragraph colour · white #F2F2F2 highlights words · dark gray #525252 only for punctuation.</p>
          </div>
        </div>
      </Demo>

      <Demo label="Code" path="brandbook p.11">
        <pre className="overflow-x-auto border border-border bg-[#0A0A0A] p-5 font-mono text-[13px] leading-6">
          {CODE.map((line, i) => (
            <div key={i}><span className="mr-5 inline-block w-4 select-none text-right text-[#525252]">{i + 1}</span>{line.map(([t, c], j) => <span key={j} style={{ color: c }}>{t}</span>)}</div>
          ))}
        </pre>
        <p className="font-mono text-[12px] text-muted-foreground">String #6CADF5 · keyword #A77DFF · function #F56868 · text #F2F2F2 · comment #757575 · line number &amp; punctuation #525252.</p>
      </Demo>

      <Demo label="Digital colours" path="brandbook p.12">
        <div className="space-y-6">
          {BRAND_COLORS.map(({ group, items }) => (
            <div key={group}>
              <p className="mb-2 font-mono text-[11px] uppercase text-muted-foreground">{group}</p>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
                {items.map(([name, hex, rgb, hsl]) => (
                  <div key={group + name} className="border border-border">
                    <div className="h-16 border-b border-border" style={{ background: hex }} />
                    <div className="space-y-0.5 p-3 font-mono text-[11px]">
                      <p className="text-foreground">{name}</p>
                      <p className="text-muted-foreground">HEX {hex}</p>
                      <p className="text-muted-foreground">RGB {rgb}</p>
                      <p className="text-muted-foreground">HSL {hsl}</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Demo>
    </div>
  );
}

// Values mirror app/globals.css (:root = light, .dark = dark). Light accents are darkened for contrast on white.
const TOKENS: [string, string, string, string, string][] = [
  ["bg-background", "--background", "Canvas (off-white in light)", "#F2F2F2", "#0A0A0A"],
  ["bg-card", "--card", "Panels, popovers", "#FAFAFA", "#161616"],
  ["bg-muted", "--muted", "Hover, subtle fill", "#E8E8E8", "#161616"],
  ["border-border", "--border", "Lines, dividers", "#DCDCDC", "#272727"],
  ["text-foreground", "--foreground", "Primary text", "#0A0A0A", "#F2F2F2"],
  ["text-muted-foreground", "--muted-foreground", "Secondary text", "#6B6B6B", "#757575"],
  ["text-(--tertiary-foreground)", "--tertiary-foreground", "Tertiary, punctuation", "#525252", "#525252"],
  ["text-(--positive)", "--positive", "Success, gains", "#2E6F1F", "#8AE06C"],
  ["text-(--warning)", "--warning", "Warnings", "#8A6D00", "#F1DF38"],
  ["text-(--negative-text)", "--negative-text", "Errors, losses", "#B3261E", "#F56868"],
  ["text-(--info)", "--info", "Information", "#1F5FA8", "#6CADF5"],
  ["text-(--ai)", "--ai", "AI features", "#6B46C9", "#A77DFF"],
];

function ThemeTokens() {
  return (
    <div className="overflow-x-auto border border-border">
      <Table>
        <TableHeader>
          <TableRow><TableHead>Live</TableHead><TableHead>Class</TableHead><TableHead>Role</TableHead><TableHead>Light</TableHead><TableHead>Dark</TableHead></TableRow>
        </TableHeader>
        <TableBody className="font-mono text-[13px]">
          {TOKENS.map(([cls, v, role, light, dark]) => (
            <TableRow key={v}>
              <TableCell><span className="block h-6 w-10 border border-border" style={{ background: `var(${v})` }} /></TableCell>
              <TableCell><code>{cls}</code></TableCell>
              <TableCell className="text-muted-foreground">{role}</TableCell>
              {[light, dark].map((hex, i) => (
                <TableCell key={i}><span className="flex items-center gap-2"><span className="h-3 w-3 border border-border" style={{ background: hex }} />{hex}</span></TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

const DARK_OPTIONS: { id: DarkMode; name: string; note: string; swatch: string[] }[] = [
  { id: "midnight", name: "Midnight", note: "Brand default. Near-black canvas, crispest text (17.7:1).", swatch: ["#0A0A0A", "#161616", "#272727", "#757575", "#F2F2F2"] },
  { id: "long", name: "Long hours", note: "Warm neutral, text 13.3:1. Less glare across a full working day.", swatch: ["#161614", "#1F1F1C", "#2F2F2B", "#9A9890", "#DEDDD8"] },
  { id: "dusk", name: "Dusk", note: "Lifted charcoal, text 12.4:1. Gentlest step from a bright office.", swatch: ["#21211F", "#2A2A27", "#3A3A36", "#A3A199", "#E3E2DD"] },
];
const ACCENT_OPTIONS: { id: Accent; name: string; note: string; light: string; dark: string }[] = [
  { id: "ink", name: "Ink", note: "Brand neutral (default)", light: "#0A0A0A", dark: "#F2F2F2" },
  { id: "blue", name: "Blue", note: "Brand blue", light: "#1F5FA8", dark: "#6CADF5" },
  { id: "teal", name: "Teal", note: "Proposed, clear of all status hues", light: "#00756C", dark: "#36AEA4" },
  { id: "purple", name: "Purple", note: "Brand purple; avoid if AI is marked purple", light: "#6B46C9", dark: "#A77DFF" },
];

function useMounted() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}

function OptionCard({ id, checked, children }: { id: string; checked: boolean; children: ReactNode }) {
  return (
    <Label htmlFor={id} className={cn("flex cursor-pointer items-start gap-3 border bg-card p-4 font-normal", checked ? "border-foreground" : "border-border hover:bg-muted")}>
      <RadioGroupItem id={id} value={id.split(":")[1]} className="mt-0.5" />
      <span className="min-w-0 flex-1 space-y-2">{children}</span>
    </Label>
  );
}

function DarkModes() {
  const mounted = useMounted();
  const { darkMode, setDarkMode } = useThemeStore();
  return (
    <Demo label="Dark mode picker" path="@/store/themeStore · setDarkMode()">
      <RadioGroup aria-label="Dark mode" value={mounted ? darkMode : ""} onValueChange={(v) => setDarkMode(v as DarkMode)} className="grid gap-3 md:grid-cols-3">
        {DARK_OPTIONS.map((o) => (
          <OptionCard key={o.id} id={`dark:${o.id}`} checked={mounted && darkMode === o.id}>
            <span className="block font-sans text-lg tracking-[-0.05em]">{o.name}</span>
            <span className="block font-mono text-xs text-muted-foreground">{o.note}</span>
            <span className="flex h-3 border border-border" aria-hidden="true">
              {o.swatch.map((c) => <span key={c} className="flex-1" style={{ background: c }} />)}
            </span>
          </OptionCard>
        ))}
      </RadioGroup>
    </Demo>
  );
}

function ColorThemes() {
  const mounted = useMounted();
  const { accent, setAccent } = useThemeStore();
  return (
    <Demo label="Colour theme picker" path="@/store/themeStore · setAccent()">
      <RadioGroup aria-label="Colour theme" value={mounted ? accent : ""} onValueChange={(v) => setAccent(v as Accent)} className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {ACCENT_OPTIONS.map((o) => (
          <OptionCard key={o.id} id={`accent:${o.id}`} checked={mounted && accent === o.id}>
            <span className="flex items-center gap-2">
              <span className="h-4 w-4 border border-border" style={{ background: o.light }} aria-hidden="true" />
              <span className="h-4 w-4 border border-border" style={{ background: o.dark }} aria-hidden="true" />
              <span className="font-sans text-lg tracking-[-0.05em]">{o.name}</span>
            </span>
            <span className="block font-mono text-xs text-muted-foreground">{o.note}</span>
            <span className="block font-mono text-[11px] text-muted-foreground">Light {o.light} · Dark {o.dark}</span>
          </OptionCard>
        ))}
      </RadioGroup>
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Button>Send reminders</Button>
        <Button variant="outline">Export</Button>
        <Input aria-label="Focus ring sample" placeholder="Tab here to see the focus ring" className="w-64" />
        <Badge variant="outline" className="border-(--positive)/40 text-(--positive)">Paid · status stays fixed</Badge>
      </div>
    </Demo>
  );
}

// ───────────────────────── Pie chart ─────────────────────────
const EXPENSES = [
  { name: "Payroll", value: 1840000, color: "var(--chart-4)" },
  { name: "Inventory", value: 1260000, color: "var(--chart-1)" },
  { name: "Rent & utilities", value: 420000, color: "var(--chart-2)" },
  { name: "Marketing", value: 310000, color: "var(--chart-5)" },
  { name: "Logistics", value: 270000, color: "var(--chart-3)" },
];
const EXPENSE_TOTAL = EXPENSES.reduce((s, e) => s + e.value, 0);

function ExpensePie() {
  const [active, setActive] = useState<number | null>(null);
  const reduce = useReducedMotion();
  const dim = (i: number) => (active === null || active === i ? 1 : 0.3);
  return (
    <div className="grid items-center gap-6 border border-border bg-card p-6 lg:grid-cols-[280px_1fr]">
      <div role="img" aria-label={`Expenses by category, total ${inr.format(EXPENSE_TOTAL)}`} className="relative mx-auto h-[260px] w-full max-w-[280px]">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie data={EXPENSES} dataKey="value" nameKey="name" innerRadius="62%" outerRadius="92%" paddingAngle={1}
              stroke="var(--card)" strokeWidth={2} startAngle={90} endAngle={-270} isAnimationActive={!reduce}
              onMouseEnter={(_, i) => setActive(i)} onMouseLeave={() => setActive(null)}>
              {EXPENSES.map((e, i) => <Cell key={e.name} fill={e.color} fillOpacity={dim(i)} />)}
            </Pie>
            <Tooltip content={({ active: on, payload }) => on && payload?.[0] ? (
              <div className="border border-border bg-card px-3 py-2 font-mono text-[13px] text-card-foreground">
                <span className="text-muted-foreground">{payload[0].name}:</span> {inr.format(Number(payload[0].value))}
              </div>
            ) : null} />
          </PieChart>
        </ResponsiveContainer>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
          <p className="font-mono text-[11px] uppercase text-muted-foreground">Total · Nov</p>
          <p className="font-mono text-lg font-medium tabular-nums">{inr.format(EXPENSE_TOTAL)}</p>
        </div>
      </div>
      <ul className="font-mono text-[13px]" onMouseLeave={() => setActive(null)}>
        {EXPENSES.map((e, i) => (
          <li key={e.name} onMouseEnter={() => setActive(i)} style={{ opacity: dim(i) }}
            className="grid grid-cols-[1fr_auto_auto] items-center gap-x-6 border-b border-border py-2.5 transition-opacity last:border-b-0">
            <span className="flex items-center gap-2"><span className="h-2.5 w-2.5 shrink-0" style={{ background: e.color }} />{e.name}</span>
            <span className="text-right tabular-nums text-muted-foreground">{((e.value / EXPENSE_TOTAL) * 100).toFixed(1)}%</span>
            <span className="text-right tabular-nums">{inr.format(e.value)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ───────────────────────── Motion ─────────────────────────
// Literal class names so the delays stay greppable next to app/globals.css.
const DELAYS = ["chart-delay-1", "chart-delay-2", "chart-delay-3", "chart-delay-4", "chart-delay-5", "chart-delay-6"];

function MotionEntrance() {
  const [run, setRun] = useState(0);
  const reduce = useReducedMotion();
  return (
    <>
      <Demo label="Staggered entrance" path=".chart-animate-in + .chart-delay-1…6" note="Use for cards and charts on first paint, never on every re-render.">
        <Button variant="outline" size="sm" onClick={() => setRun((r) => r + 1)}><RotateCcw className="mr-1.5 h-4 w-4" />Replay</Button>
        <div key={run} className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {DELAYS.map((d, i) => (
            <div key={d} className={cn("border border-border bg-card p-4", !reduce && cn("chart-animate-in", d))}>
              <p className="font-mono text-[11px] uppercase text-muted-foreground">Card {i + 1}</p>
              <p className="mt-2 font-mono text-[11px] text-muted-foreground">{d}</p>
            </div>
          ))}
        </div>
      </Demo>
      <div className="grid gap-8 lg:grid-cols-2">
        <Demo label="Live status beacon" path=".chart-beacon">
          <div className="flex items-center gap-3 border border-border bg-card px-4 py-3 font-mono text-sm">
            <span className="relative flex h-2.5 w-2.5">
              <span className={cn("absolute inset-0 bg-(--positive)", !reduce && "chart-beacon")} />
              <span className="relative h-2.5 w-2.5 bg-(--positive)" />
            </span>
            Bank feed syncing <span className="text-muted-foreground">— HDFC ••4021</span>
          </div>
        </Demo>
        <Demo label="AI accent sweep" path=".chart-shimmer-border" note="Reserved for AI-generated content.">
          <div className={cn("border border-border bg-card px-4 py-3 font-mono text-sm", !reduce && "chart-shimmer-border")}>
            <span className="text-(--ai)">AI</span> <span className="text-muted-foreground">— Receivables are 3.1% lower than last month.</span>
          </div>
        </Demo>
      </div>
    </>
  );
}

const SEGMENTS = ["Day", "Week", "Month", "Quarter"] as const;
const SAMPLE_LINES = ["Cotton fabric · 120 m", "Zip fasteners · 500 pcs", "Packaging boxes · 80 pcs", "Thread spools · 40 pcs"];

function MotionInteraction() {
  const [segment, setSegment] = useState<(typeof SEGMENTS)[number]>("Week");
  const [lines, setLines] = useState([{ id: 1, item: SAMPLE_LINES[0] }, { id: 2, item: SAMPLE_LINES[1] }]);
  const [open, setOpen] = useState(false);
  const addLine = () => setLines((ls) => {
    const id = Math.max(0, ...ls.map((l) => l.id)) + 1;
    return [...ls, { id, item: SAMPLE_LINES[(id - 1) % SAMPLE_LINES.length] }];
  });
  return (
    <>
      <Demo label="Sliding indicator" path="framer-motion · layoutId (same spring as ModuleTabs)">
        <div role="tablist" aria-label="Period" className="inline-flex border border-border font-mono text-[13px]">
          {SEGMENTS.map((s) => (
            <button key={s} type="button" role="tab" aria-selected={segment === s} onClick={() => setSegment(s)}
              className={cn("relative px-4 py-2 transition-colors", segment === s ? "text-foreground" : "text-muted-foreground hover:text-foreground")}>
              {segment === s && <motion.span layoutId="ui-kit-segment" className="absolute inset-x-0 bottom-0 h-[2px] bg-primary" transition={{ type: "spring", stiffness: 450, damping: 36, mass: 0.7 }} />}
              {s}
            </button>
          ))}
        </div>
      </Demo>
      <div className="grid gap-8 lg:grid-cols-2">
        <Demo label="List enter / exit" path="framer-motion · AnimatePresence">
          <div className="border border-border bg-card">
            <ul className="font-mono text-[13px]">
              <AnimatePresence initial={false}>
                {lines.map((l) => (
                  <motion.li key={l.id} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }} className="overflow-hidden">
                    <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
                      <span>{l.item}</span>
                      <button type="button" aria-label={`Remove ${l.item}`} onClick={() => setLines((ls) => ls.filter((x) => x.id !== l.id))}
                        className="text-muted-foreground hover:text-foreground"><X className="h-4 w-4" /></button>
                    </div>
                  </motion.li>
                ))}
              </AnimatePresence>
            </ul>
            <div className="p-3"><Button variant="ghost" size="sm" onClick={addLine}><Plus className="mr-1.5 h-4 w-4" />Add line</Button></div>
          </div>
        </Demo>
        <Demo label="Expand / collapse" path="framer-motion · height auto">
          <div className="border border-border bg-card font-mono text-[13px]">
            <button type="button" aria-expanded={open} aria-controls="ui-kit-collapse" onClick={() => setOpen((o) => !o)}
              className="flex w-full items-center justify-between px-4 py-3 hover:bg-muted">
              <span>INV-2026-0141 · Kavya Textiles</span>
              <motion.span animate={{ rotate: open ? 180 : 0 }} transition={{ duration: 0.2 }}><ChevronDown className="h-4 w-4 text-muted-foreground" /></motion.span>
            </button>
            <AnimatePresence initial={false}>
              {open && (
                <motion.div id="ui-kit-collapse" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }} className="overflow-hidden">
                  <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 border-t border-border px-4 py-3">
                    <dt className="text-muted-foreground">Amount</dt><dd className="tabular-nums">{inr.format(96200)}</dd>
                    <dt className="text-muted-foreground">Due</dt><dd className="text-(--negative-text)">Overdue by 8 days</dd>
                  </dl>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </Demo>
      </div>
    </>
  );
}

// ───────────────────────── Preloader ─────────────────────────
const BOOT_STEPS = ["Initializing workspace…", "Reading preferences…", "Loading modules: Finance, Sales, CRM…", "Syncing ledgers…", "Connecting bank feeds…", "Ready"];
function Preloader() {
  const [p, setP] = useState(0);
  const [scene, setScene] = useState<SceneId | "seasons">("seasons");
  const reduce = useReducedMotion();
  const shown = reduce ? 100 : p;
  useEffect(() => {
    if (reduce || p >= 100) return;
    const t = setTimeout(() => setP((v) => Math.min(100, v + 1)), 90); // ~9s boot
    return () => clearTimeout(t);
  }, [p, reduce]);
  const step = BOOT_STEPS[Math.floor((shown / 100) * (BOOT_STEPS.length - 1))];
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Tabs value={scene} onValueChange={(v) => { setScene(v as SceneId | "seasons"); setP(0); }}>
          <TabsList aria-label="Preloader scene">
            <TabsTrigger value="seasons" className="font-mono text-[12px]">Seasons</TabsTrigger>
            {Object.entries(SCENES).map(([id, s]) => <TabsTrigger key={id} value={id} className="font-mono text-[12px]">{s.label}</TabsTrigger>)}
          </TabsList>
        </Tabs>
        <Button variant="outline" size="sm" onClick={() => setP(0)}><RotateCcw className="mr-1.5 h-4 w-4" />Replay</Button>
      </div>
      <div className="mx-auto max-w-[360px] border border-[#272727] bg-[#0A0A0A]">
        <div className="relative h-[420px] overflow-hidden border-b border-[#272727]" aria-hidden>
          {scene === "seasons" ? <SeasonsLoader /> : <DitherScene scene={scene} />}
        </div>
        <div className="space-y-6 p-6">
          <div className="flex items-end justify-between gap-4">
            <BrandLogo h={28} />
            <p className="font-mono text-[11px] uppercase text-[#757575]">ERP · 2026.11</p>
          </div>
          <div className="space-y-2">
            <div className="flex justify-between gap-4 font-mono text-[12px]">
              <span className="truncate text-[#757575]" aria-live="polite">{step}</span>
              <span className="tabular-nums text-[#F2F2F2]">{shown}%</span>
            </div>
            <div role="progressbar" aria-label="Starting Aupulens" aria-valuemin={0} aria-valuemax={100} aria-valuenow={shown} className="h-px bg-[#272727]">
              <div className="h-px bg-[#F2F2F2]" style={{ width: `${shown}%` }} />
            </div>
          </div>
          <p className="font-mono text-[11px] text-[#525252]">© 2026 Aupulens. Powering the planning systems.</p>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── Workflow & approvals ─────────────────────────
const DOC_STEPS = ["Draft", "Submitted", "Approved", "Posted"];
const ACTIVITY = [
  { at: "21 Nov · 14:32", who: "Meera P.", what: "approved the invoice", tone: "var(--positive)" },
  { at: "21 Nov · 11:05", who: "Rahul K.", what: "submitted for approval", tone: "var(--info)" },
  { at: "20 Nov · 17:48", who: "Aupulens AI", what: "flagged GSTIN mismatch, then auto-corrected", tone: "var(--ai)" },
  { at: "20 Nov · 17:40", who: "Rahul K.", what: "created the draft", tone: "var(--tertiary-foreground)" },
];

function WorkflowDemos() {
  const [step, setStep] = useState(2);
  return (
    <>
      <Demo label="Document status stepper" path="pattern (inline)" note="Click a step to preview states. Completed steps get a check; the current step is marked with aria-current.">
        <ol className="grid grid-cols-2 border border-border font-mono text-[13px] sm:grid-cols-4">
          {DOC_STEPS.map((s, i) => (
            <li key={s} aria-current={i === step ? "step" : undefined} className="border-b border-r border-border last:border-r-0 sm:border-b-0">
              <button type="button" onClick={() => setStep(i)}
                className={cn("flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted", i === step && "bg-muted")}>
                <span className={cn("flex h-6 w-6 shrink-0 items-center justify-center border text-[11px]",
                  i < step ? "border-(--positive)/40 text-(--positive)" : i === step ? "border-foreground text-foreground" : "border-border text-muted-foreground")}>
                  {i < step ? <Check className="h-3.5 w-3.5" /> : i + 1}
                </span>
                <span className={i <= step ? "text-foreground" : "text-muted-foreground"}>{s}</span>
              </button>
            </li>
          ))}
        </ol>
      </Demo>
      <div className="grid gap-8 lg:grid-cols-2">
        <Demo label="Activity / audit timeline" path="pattern (inline)">
          <ol className="border border-border bg-card px-4 py-2 font-mono text-[13px]">
            {ACTIVITY.map((a) => (
              <li key={a.at} className="relative border-l border-border py-3 pl-5">
                <span className="absolute -left-[4px] top-[18px] h-[7px] w-[7px]" style={{ background: a.tone }} />
                <p><span className="text-foreground">{a.who}</span> <span className="text-muted-foreground">{a.what}</span></p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">{a.at}</p>
              </li>
            ))}
          </ol>
        </Demo>
        <Demo label="Approval action bar" path="pattern (inline) · sticky to the bottom of record pages">
          <div className="flex flex-col gap-3 border border-border bg-card px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="font-mono text-[13px]">
              <p className="text-[11px] uppercase text-(--warning)">Pending your approval</p>
              <p className="mt-0.5">INV-2026-0142 · <span className="tabular-nums">{inr.format(248500)}</span></p>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => toast.error("Invoice rejected", { description: "Sent back to Rahul K. with comments." })}>Reject</Button>
              <Button size="sm" onClick={() => toast.success("Invoice approved", { description: "Ready to post to the ledger." })}>Approve</Button>
            </div>
          </div>
        </Demo>
      </div>
    </>
  );
}

// ───────────────────────── Transactions ─────────────────────────
const ACCOUNTS = ["Cash in hand", "HDFC Current ••4021", "Sales — Domestic", "Output CGST 9%", "Output SGST 9%", "Sundry Debtors"];
type JvLine = { id: number; account: string; debit: string; credit: string };
const JV_START: JvLine[] = [
  { id: 1, account: "Sundry Debtors", debit: "11800", credit: "" },
  { id: 2, account: "Sales — Domestic", debit: "", credit: "10000" },
  { id: 3, account: "Output CGST 9%", debit: "", credit: "900" },
  { id: 4, account: "Output SGST 9%", debit: "", credit: "" },
];
const inr2 = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2 });

function JournalVoucher() {
  const [lines, setLines] = useState(JV_START);
  const t = voucherTotals(lines);
  // A line carries either a debit or a credit, never both: typing one clears the other.
  const set = (id: number, patch: Partial<JvLine>) => setLines((ls) => ls.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  const add = () => setLines((ls) => [...ls, { id: Math.max(0, ...ls.map((l) => l.id)) + 1, account: ACCOUNTS[0], debit: "", credit: "" }]);
  return (
    <div className="border border-border">
      <div className="overflow-x-auto">
        <Table className="min-w-[640px]">
          <TableHeader>
            <TableRow><TableHead className="w-10">#</TableHead><TableHead>Account</TableHead><TableHead className="w-40 text-right">Debit</TableHead><TableHead className="w-40 text-right">Credit</TableHead><TableHead className="w-10" /></TableRow>
          </TableHeader>
          <TableBody className="font-mono text-[13px]">
            {lines.map((l, i) => (
              <TableRow key={l.id}>
                <TableCell className="text-muted-foreground">{i + 1}</TableCell>
                <TableCell>
                  <Select value={l.account} onValueChange={(account) => set(l.id, { account })}>
                    <SelectTrigger aria-label={`Account, line ${i + 1}`}><SelectValue /></SelectTrigger>
                    <SelectContent>{ACCOUNTS.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}</SelectContent>
                  </Select>
                </TableCell>
                {(["debit", "credit"] as const).map((side) => (
                  <TableCell key={side}>
                    <Input type="number" step="0.01" inputMode="decimal" aria-label={`${side}, line ${i + 1}`} value={l[side]} placeholder="0.00"
                      className="text-right tabular-nums"
                      onChange={(e) => set(l.id, side === "debit" ? { debit: e.target.value, credit: e.target.value ? "" : l.credit } : { credit: e.target.value, debit: e.target.value ? "" : l.debit })} />
                  </TableCell>
                ))}
                <TableCell>
                  <Button variant="ghost" size="icon" aria-label={`Remove line ${i + 1}`} disabled={lines.length <= 2}
                    onClick={() => setLines((ls) => ls.filter((x) => x.id !== l.id))}><Trash2 className="h-4 w-4" /></Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
          <TableFooter className="font-mono text-[13px]">
            <TableRow>
              <TableCell colSpan={2} className="text-muted-foreground">Total</TableCell>
              <TableCell className="text-right font-medium tabular-nums">{inr2.format(t.debit)}</TableCell>
              <TableCell className="text-right font-medium tabular-nums">{inr2.format(t.credit)}</TableCell>
              <TableCell />
            </TableRow>
          </TableFooter>
        </Table>
      </div>
      <div className="flex flex-col gap-3 border-t border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <Button variant="ghost" size="sm" onClick={add}><Plus className="mr-1.5 h-4 w-4" />Add line</Button>
        <div className="flex items-center gap-4">
          <p role="status" className={cn("font-mono text-[13px] tabular-nums", t.balanced ? "text-(--positive)" : "text-(--negative-text)")}>
            {t.balanced ? "Balanced" : t.debit === 0 && t.credit === 0 ? "Enter amounts" : `Difference ${inr2.format(Math.abs(t.difference))} ${t.difference > 0 ? "Dr" : "Cr"}`}
          </p>
          <Button size="sm" disabled={!t.balanced} onClick={() => toast.success("Voucher posted", { description: `JV-2026-0318 · ${inr2.format(t.debit)}` })}>Post voucher</Button>
        </div>
      </div>
    </div>
  );
}

const STATUSES = ["Paid", "Overdue", "Draft"];

function InvoiceList() {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const rows = INVOICES.filter((r) => (status.length === 0 || status.includes(r.status)) && (r.no + r.party).toLowerCase().includes(q.toLowerCase()));
  // Bulk actions only apply to rows the user can currently see.
  const picked = rows.filter((r) => selected.has(r.no));
  const all = rows.length > 0 && picked.length === rows.length;
  const toggle = (no: string) => setSelected((s) => { const n = new Set(s); if (n.has(no)) n.delete(no); else n.add(no); return n; });
  return (
    <div className="border border-border">
      <div className="flex flex-col gap-3 border-b border-border p-3 lg:flex-row lg:items-center">
        <SearchInput value={q} onChange={setQ} placeholder="Search invoice or customer..." className="lg:max-w-xs" />
        <div role="group" aria-label="Filter by status" className="flex flex-wrap items-center gap-2 font-mono text-[12px]">
          {STATUSES.map((s) => {
            const on = status.includes(s);
            return (
              <button key={s} type="button" aria-pressed={on} onClick={() => setStatus((v) => (on ? v.filter((x) => x !== s) : [...v, s]))}
                className={cn("flex h-7 items-center gap-1.5 border px-2.5 transition-colors", on ? "border-foreground text-foreground" : "border-border text-muted-foreground hover:text-foreground")}>
                {s}{on && <X className="h-3 w-3" />}
              </button>
            );
          })}
          {(status.length > 0 || q) && <Button variant="link" size="sm" className="h-7 px-1" onClick={() => { setStatus([]); setQ(""); }}>Clear filters</Button>}
        </div>
      </div>
      {picked.length > 0 && (
        <div role="region" aria-label="Bulk actions" className="flex flex-wrap items-center gap-3 border-b border-border bg-muted px-4 py-2 font-mono text-[13px]">
          <span>{picked.length} selected</span>
          <Separator orientation="vertical" className="h-4" />
          <Button variant="ghost" size="sm" onClick={() => toast.success(`Reminder sent for ${picked.length} invoice(s)`)}>Send reminder</Button>
          <Button variant="ghost" size="sm" onClick={() => toast.success(`Exported ${picked.length} invoice(s)`)}>Export</Button>
          <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setSelected(new Set())}>Clear</Button>
        </div>
      )}
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-10">
                <Checkbox aria-label="Select all visible invoices" checked={all ? true : picked.length > 0 ? "indeterminate" : false}
                  onCheckedChange={() => setSelected((s) => { const n = new Set(s); rows.forEach((r) => (all ? n.delete(r.no) : n.add(r.no))); return n; })} />
              </TableHead>
              <TableHead>Invoice</TableHead><TableHead>Customer</TableHead><TableHead className="text-right">Amount</TableHead><TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody className="font-mono text-[13px]">
            {rows.map((r) => (
              <TableRow key={r.no} data-state={selected.has(r.no) ? "selected" : undefined}>
                <TableCell><Checkbox aria-label={`Select ${r.no}`} checked={selected.has(r.no)} onCheckedChange={() => toggle(r.no)} /></TableCell>
                <TableCell>{r.no}</TableCell><TableCell>{r.party}</TableCell>
                <TableCell className="text-right tabular-nums">{inr.format(r.amount)}</TableCell>
                <TableCell><Badge variant="outline" className={STATUS_TONE[r.status]}>{r.status}</Badge></TableCell>
              </TableRow>
            ))}
            {rows.length === 0 && (
              <TableRow><TableCell colSpan={5} className="py-8 text-center text-muted-foreground">No invoices match these filters.</TableCell></TableRow>
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

function TransactionDemos() {
  return (
    <>
      <Demo label="Journal voucher entry" path="pattern (inline) · totals: @/lib/voucher" note="Post stays disabled until debits equal credits. Totals are summed in paise to avoid float drift.">
        <JournalVoucher />
      </Demo>
      <Demo label="Filterable list with bulk actions" path="pattern (inline) · SearchInput + Checkbox + Table">
        <InvoiceList />
      </Demo>
    </>
  );
}

// ───────────────────────── More primitives ─────────────────────────
const BUDGET = [
  { head: "Payroll", spent: 1840000, budget: 2000000 },
  { head: "Marketing", spent: 310000, budget: 430000 },
  { head: "Travel", spent: 162000, budget: 150000 },
];
const fmtSize = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="border border-border px-1.5 font-mono text-[11px] text-muted-foreground">{children}</kbd>;
}

function Attachments() {
  const [files, setFiles] = useState<File[]>([]);
  const [over, setOver] = useState(false);
  const addFiles = (list: FileList | null) => list && setFiles((f) => [...f, ...Array.from(list)]);
  return (
    <div className="space-y-2">
      <label onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); addFiles(e.dataTransfer.files); }}
        className={cn("flex cursor-pointer flex-col items-center border border-dashed px-6 py-8 text-center font-mono text-[13px] transition-colors focus-within:ring-1 focus-within:ring-ring",
          over ? "border-foreground bg-muted" : "border-border hover:bg-muted")}>
        <Paperclip className="h-5 w-5 text-muted-foreground" />
        <span className="mt-2">Drop bills or receipts, or <span className="underline underline-offset-4">browse</span></span>
        <span className="mt-1 text-[11px] text-muted-foreground">PDF, PNG or JPG</span>
        <input type="file" multiple accept="application/pdf,image/png,image/jpeg" className="sr-only" onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
      </label>
      {files.length > 0 && (
        <ul className="border border-border font-mono text-[13px]">
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`} className="flex items-center justify-between gap-3 border-b border-border px-3 py-2 last:border-b-0">
              <span className="truncate">{f.name}</span>
              <span className="flex shrink-0 items-center gap-3 text-muted-foreground">
                {fmtSize(f.size)}
                <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles((fs) => fs.filter((_, j) => j !== i))} className="hover:text-foreground"><X className="h-4 w-4" /></button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PrimitiveDemos() {
  return (
    <>
      <div className="grid gap-8 lg:grid-cols-2">
        <Demo label="Tooltips & keyboard shortcuts" path="@/components/ui/tooltip" note="Icon-only buttons always get an aria-label and a tooltip.">
          <TooltipProvider delayDuration={200}>
            <div className="flex items-center gap-2">
              {([[Printer, "Print", "⌘P"], [Download, "Download PDF", "⌘S"], [Copy, "Duplicate", "⌘D"]] as const).map(([Icon, label, key]) => (
                <UiTooltip key={label}>
                  <TooltipTrigger asChild><Button variant="outline" size="icon" aria-label={label}><Icon className="h-4 w-4" /></Button></TooltipTrigger>
                  <TooltipContent className="flex items-center gap-2">{label} <Kbd>{key}</Kbd></TooltipContent>
                </UiTooltip>
              ))}
            </div>
          </TooltipProvider>
          <p className="font-mono text-[12px] text-muted-foreground">Inline: press <Kbd>/</Kbd> to search, <Kbd>N</Kbd> for a new invoice.</p>
        </Demo>
        <Demo label="Budget vs actual" path="@/components/ui/progress" note="Bar turns red once spend passes the budget.">
          <div className="space-y-4 border border-border bg-card p-4 font-mono text-[13px]">
            {BUDGET.map((b) => {
              const pct = Math.round((b.spent / b.budget) * 100);
              return (
                <div key={b.head} className="space-y-1.5">
                  <div className="flex justify-between gap-4">
                    <span>{b.head}</span>
                    <span className={cn("tabular-nums", pct > 100 ? "text-(--negative-text)" : "text-muted-foreground")}>{inr.format(b.spent)} / {inr.format(b.budget)} · {pct}%</span>
                  </div>
                  <Progress value={pct} aria-label={`${b.head} budget used`} indicatorClassName={pct > 100 ? "bg-(--negative)" : undefined} />
                </div>
              );
            })}
          </div>
        </Demo>
      </div>
      <div className="grid gap-8 lg:grid-cols-2">
        <Demo label="Accordion" path="@/components/ui/accordion" note="Group long settings forms; one section open at a time.">
          <Accordion type="single" collapsible defaultValue="numbering" className="border border-border bg-card">
            <AccordionItem value="numbering"><AccordionTrigger>Numbering series</AccordionTrigger><AccordionContent>INV-{"{YYYY}"}-{"{####}"} · resets every financial year (April).</AccordionContent></AccordionItem>
            <AccordionItem value="tax"><AccordionTrigger>Tax defaults</AccordionTrigger><AccordionContent>GST 18% on services, place of supply from the billing address.</AccordionContent></AccordionItem>
            <AccordionItem value="approval"><AccordionTrigger>Approval rules</AccordionTrigger><AccordionContent>Invoices above ₹1,00,000 need a finance manager’s approval.</AccordionContent></AccordionItem>
          </Accordion>
        </Demo>
        <Demo label="Attachments" path="pattern (inline) · native file input + drag & drop">
          <Attachments />
        </Demo>
      </div>
    </>
  );
}
