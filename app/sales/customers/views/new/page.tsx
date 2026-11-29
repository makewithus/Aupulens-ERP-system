"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { toast } from "sonner";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { salesSidebarConfig } from "@/config/sidebar/sales";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Star, Trash2, Plus, GripVertical } from "lucide-react";
import { DragDropContext, Droppable, Draggable, type DropResult } from "@hello-pangea/dnd";
import { AVAILABLE_CUSTOMER_COLUMNS } from "@/lib/sales/customerViews";
import { SALES_VIEW_VISIBILITY } from "@/lib/constants/statuses";
import { cachedFetch } from "@/lib/api/cachedFetch";

const CRITERIA_FIELDS = [
  { key: "displayName", label: "Display Name" },
  { key: "companyName", label: "Company Name" },
  { key: "email", label: "Email" },
  { key: "phone", label: "Phone" },
  { key: "customerType", label: "Customer Type" },
  { key: "currency", label: "Currency" },
  { key: "gstin", label: "GSTIN" },
  { key: "pan", label: "PAN" },
  { key: "openingBalance", label: "Opening Balance" },
  { key: "isActive", label: "Active" },
  { key: "portalEnabled", label: "Portal Enabled" },
];

const COMPARATORS = [
  { key: "equals", label: "is" },
  { key: "not_equals", label: "is not" },
  { key: "contains", label: "contains" },
  { key: "greater_than", label: "greater than" },
  { key: "less_than", label: "less than" },
  { key: "is_empty", label: "is empty" },
  { key: "is_not_empty", label: "is not empty" },
];

interface Criterion {
  field: string;
  comparator: string;
  value: string;
}

export default function NewCustomerViewPage() {
  const { data: session } = useSession();
  const router = useRouter();
  const [name, setName] = useState("");
  const [isFavorite, setIsFavorite] = useState(false);
  const [criteria, setCriteria] = useState<Criterion[]>([{ field: "displayName", comparator: "contains", value: "" }]);
  const [selectedColumns, setSelectedColumns] = useState<string[]>(AVAILABLE_CUSTOMER_COLUMNS.slice(0, 3).map((c) => c.key));
  const [availableSearch, setAvailableSearch] = useState("");
  const [visibility, setVisibility] = useState<string>(SALES_VIEW_VISIBILITY.ONLY_ME);
  const [saving, setSaving] = useState(false);

  const availableColumns = AVAILABLE_CUSTOMER_COLUMNS.filter(
    (c) => !selectedColumns.includes(c.key) && c.label.toLowerCase().includes(availableSearch.toLowerCase()),
  );

  const addCriterion = () => setCriteria([...criteria, { field: "displayName", comparator: "contains", value: "" }]);
  const removeCriterion = (i: number) => setCriteria(criteria.filter((_, idx) => idx !== i));
  const updateCriterion = (i: number, patch: Partial<Criterion>) =>
    setCriteria(criteria.map((c, idx) => (idx === i ? { ...c, ...patch } : c)));

  const onDragEnd = (result: DropResult) => {
    const { source, destination } = result;
    if (!destination) return;

    if (source.droppableId === "available" && destination.droppableId === "selected") {
      const col = availableColumns[source.index];
      const next = [...selectedColumns];
      next.splice(destination.index, 0, col.key);
      setSelectedColumns(next);
    } else if (source.droppableId === "selected" && destination.droppableId === "selected") {
      const next = [...selectedColumns];
      const [moved] = next.splice(source.index, 1);
      next.splice(destination.index, 0, moved);
      setSelectedColumns(next);
    } else if (source.droppableId === "selected" && destination.droppableId === "available") {
      setSelectedColumns(selectedColumns.filter((_, idx) => idx !== source.index));
    }
  };

  const handleSave = async () => {
    if (!name.trim()) {
      toast.error("View name is required");
      return;
    }
    setSaving(true);
    try {
      const res = await cachedFetch("/api/sales/customer-views", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, isFavorite, criteria, columns: selectedColumns, visibility }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || "Failed to save view");
      toast.success("View created");
      router.push("/sales/customers");
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <DashboardLayout
      sidebarSections={salesSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Sales"
      pageName="New View"
      breadcrumbs={[
        { label: "Sales", href: "/sales/summary" },
        { label: "Customers", href: "/sales/customers" },
        { label: "New View" },
      ]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
    >
      <div className="max-w-4xl mx-auto p-6 space-y-8">
        <h1 className="font-sans text-3xl sm:text-4xl font-normal leading-tight tracking-[-0.04em] text-foreground">New View</h1>

        <div className="flex items-end gap-4 max-w-lg">
          <div className="flex-1 space-y-1.5">
            <Label>
              Name <span className="text-red-500">*</span>
            </Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <button
            onClick={() => setIsFavorite((v) => !v)}
            className="flex items-center gap-1 text-sm pb-2 text-muted-foreground"
          >
            <Star className={`w-4 h-4 ${isFavorite ? "fill-yellow-400 text-yellow-400" : ""}`} /> Mark as Favorite
          </button>
        </div>

        <div>
          <h2 className="font-mono text-[11px] uppercase tracking-widest text-muted-foreground mb-3">Define the criteria (if any)</h2>
          <div className="space-y-2">
            {criteria.map((c, i) => (
              <div key={i} className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground w-5">{i + 1}.</span>
                <Select value={c.field} onValueChange={(v) => updateCriterion(i, { field: v })}>
                  <SelectTrigger className="w-48">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CRITERIA_FIELDS.map((f) => (
                      <SelectItem key={f.key} value={f.key}>
                        {f.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={c.comparator} onValueChange={(v) => updateCriterion(i, { comparator: v })}>
                  <SelectTrigger className="w-40">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {COMPARATORS.map((op) => (
                      <SelectItem key={op.key} value={op.key}>
                        {op.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {!["is_empty", "is_not_empty"].includes(c.comparator) && (
                  <Input
                    className="w-56"
                    value={c.value}
                    onChange={(e) => updateCriterion(i, { value: e.target.value })}
                  />
                )}
                <button onClick={() => removeCriterion(i)}>
                  <Trash2 className="w-4 h-4 text-red-600" />
                </button>
              </div>
            ))}
          </div>
          <Button variant="outline" size="sm" className="mt-3" onClick={addCriterion}>
            <Plus className="w-4 h-4 mr-1" /> Add Criterion
          </Button>
        </div>

        <div>
          <h2 className="font-mono text-[11px] uppercase tracking-widest text-muted-foreground mb-3">Columns Preference</h2>
          <DragDropContext onDragEnd={onDragEnd}>
            <div className="grid grid-cols-2 gap-4">
              <div className="border border-border/40 rounded-none">
                <div className="p-2 border-b border-border/40 bg-muted/30 space-y-2">
                  <p className="text-xs font-semibold tracking-wide">AVAILABLE COLUMNS</p>
                  <Input
                    placeholder="Search columns"
                    value={availableSearch}
                    onChange={(e) => setAvailableSearch(e.target.value)}
                    className="h-8"
                  />
                </div>
                <Droppable droppableId="available">
                  {(provided) => (
                    <div ref={provided.innerRef} {...provided.droppableProps} className="min-h-[220px] p-2 space-y-1">
                      {availableColumns.map((col, i) => (
                        <Draggable key={col.key + i} draggableId={`avail-${col.key}-${i}`} index={i}>
                          {(dragProvided) => (
                            <div
                              ref={dragProvided.innerRef}
                              {...dragProvided.draggableProps}
                              {...dragProvided.dragHandleProps}
                              className="flex items-center gap-2 text-sm px-2 py-1.5 bg-background border border-border/40 rounded-none"
                            >
                              <GripVertical className="w-3.5 h-3.5 text-muted-foreground" />
                              {col.label}
                            </div>
                          )}
                        </Draggable>
                      ))}
                      {provided.placeholder}
                    </div>
                  )}
                </Droppable>
              </div>

              <div className="border border-border/40 rounded-none">
                <div className="p-2 border-b border-border/40 bg-muted/30">
                  <p className="text-xs font-semibold tracking-wide">SELECTED COLUMNS</p>
                </div>
                <Droppable droppableId="selected">
                  {(provided) => (
                    <div ref={provided.innerRef} {...provided.droppableProps} className="min-h-[220px] p-2 space-y-1">
                      <div className="flex items-center gap-2 text-sm px-2 py-1.5 bg-muted/50 border border-border/40 rounded-none font-medium">
                        Name <span className="text-red-500">*</span>
                        <span className="text-xs text-muted-foreground ml-auto">mandatory</span>
                      </div>
                      {selectedColumns.map((key, i) => {
                        const col = AVAILABLE_CUSTOMER_COLUMNS.find((c) => c.key === key);
                        return (
                          <Draggable key={key + i} draggableId={`sel-${key}-${i}`} index={i}>
                            {(dragProvided) => (
                              <div
                                ref={dragProvided.innerRef}
                                {...dragProvided.draggableProps}
                                {...dragProvided.dragHandleProps}
                                className="flex items-center gap-2 text-sm px-2 py-1.5 bg-background border border-border/40 rounded-none"
                              >
                                <GripVertical className="w-3.5 h-3.5 text-muted-foreground" />
                                {col?.label || key}
                              </div>
                            )}
                          </Draggable>
                        );
                      })}
                      {provided.placeholder}
                    </div>
                  )}
                </Droppable>
              </div>
            </div>
          </DragDropContext>
        </div>

        <div>
          <h2 className="font-mono text-[11px] uppercase tracking-widest text-muted-foreground mb-3">Visibility Preference</h2>
          <RadioGroup value={visibility} onValueChange={setVisibility} className="flex gap-6 text-sm">
            <label className="flex items-center gap-2">
              <RadioGroupItem value={SALES_VIEW_VISIBILITY.ONLY_ME} /> Only Me
            </label>
            <label className="flex items-center gap-2">
              <RadioGroupItem value={SALES_VIEW_VISIBILITY.SELECTED} /> Only Selected Users &amp; Roles
            </label>
            <label className="flex items-center gap-2">
              <RadioGroupItem value={SALES_VIEW_VISIBILITY.EVERYONE} /> Everyone
            </label>
          </RadioGroup>
        </div>

        <div className="flex items-center gap-3 pt-4 border-t border-border/40">
          <Button className="font-mono text-[11px] uppercase tracking-wider" onClick={handleSave} disabled={saving}>
            {saving ? "Saving..." : "Save"}
          </Button>
          <Button variant="outline" className="rounded-none border-border/40 font-mono text-[11px] uppercase tracking-wider" onClick={() => router.push("/sales/customers")}>
            Cancel
          </Button>
        </div>
      </div>
    </DashboardLayout>
  );
}
