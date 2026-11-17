import { businessDate } from "@/lib/accounting/reportDate";
import mongoose from "mongoose";
import ManufacturingOrder from "@/models/manufacturing/ManufacturingOrder";
import BillOfMaterial from "@/models/manufacturing/BillOfMaterial";
import ItemBOM from "@/models/manufacturing/ItemBOM";
import Item from "@/models/manufacturing/Item";
import Product from "@/models/inventory/Product";
import User from "@/models/auth/User";
import { getOnHandQuantity } from "@/lib/inventory/stockGuard";
import { lookupTool } from "../lookup";
import { text, readResult, REF_NOTE, isStepRef, type BrainModule } from "../tools";
import { escapeRegex } from "@/lib/ai/erpQuery";
import {
  PRODUCTION_STATUS_LABELS,
  PRODUCTION_STATUS_VALUES,
  type ProductionStatus,
} from "@/lib/constants/statuses";

export const ACTIVE_WORK_ORDER_STATUSES: ProductionStatus[] = [
  "material_reserved",
  "material_issued",
  "in_production",
  "qc_pending",
  "rework",
  "qc_failed",
];

export const ACTIVE_WORK_ORDER_FILTER = {
  $or: [
    { productionStatus: { $in: ACTIVE_WORK_ORDER_STATUSES } },
    {
      productionStatus: { $nin: PRODUCTION_STATUS_VALUES },
      status: { $in: ["in_progress", "to_close"] },
    },
  ],
};

export const manufacturing: BrainModule = {
  module: "manufacturing",
  write: {
    create_production_order: {
      action: "create_production_order",
      exportedProperties: ["id", "name", "productionStatus", "status", "productId"],
      describeDependent(args, refLabel) {
        const product = refLabel(args.productId) ?? (args.product ? `"${args.product}"` : "product (not given)");
        const qty = args.quantity !== undefined ? `${args.quantity} units of ` : "";
        const proj = args.projectId ? ` for project ${refLabel(args.projectId) ?? args.projectId}` : "";
        const date = args.scheduledDate ? `, scheduled for ${args.scheduledDate}` : "";
        return `Create a draft production order for ${qty}${product} in Demand / Forecast stage${proj}${date}. BOM requirements and components are resolved when the step runs.`;
      },
      async precheck(args, scope) {
        if (!args.product && !args.productId) {
          return { ask: "Which product would you like to produce? Please specify a product name, code or ID." };
        }
        if (args.productId && !isStepRef(args.productId)) {
          if (!mongoose.isValidObjectId(args.productId) || !(await Product.exists({ _id: args.productId, tenantId: scope.tenantId }))) {
            return { ask: "Product not found in your workspace." };
          }
        }
        if (args.quantity === undefined || args.quantity === null || args.quantity === "") {
          return { ask: "How many units would you like to produce?" };
        }
        const qty = Number(args.quantity);
        if (Number.isNaN(qty) || !Number.isFinite(qty) || qty <= 0) {
          return { ask: "Quantity must be a positive number greater than zero." };
        }
        if (args.scheduledDate) {
          const d = new Date(String(args.scheduledDate).trim());
          if (Number.isNaN(d.getTime())) {
            return { ask: `Invalid scheduled date: "${args.scheduledDate}". Please provide a valid date (YYYY-MM-DD).` };
          }
        }
        return undefined;
      },
      verify: async (id, args, tenantId) => {
        if (!id) return false;
        const filter: Record<string, unknown> = {
          tenantId,
          productionStatus: "demand_forecast",
        };
        if (mongoose.isValidObjectId(id)) {
          filter.$or = [{ _id: id }, { "header.name": id }];
        } else {
          filter["header.name"] = id;
        }
        const mo = await ManufacturingOrder.findOne(filter)
          .select("header.name header.productId header.quantity productionStatus status")
          .lean<any>();
        if (!mo || !mo.header?.name) return false;
        if (args.productId && mongoose.isValidObjectId(args.productId) && String(mo.header.productId) !== String(args.productId)) return false;
        if (args.quantity !== undefined && Number(mo.header.quantity) !== Number(args.quantity)) return false;
        return true;
      },
      spec: {
        name: "create_production_order",
        description: "Draft a new manufacturing production order in the Demand / Forecast stage using authoritative BOM recipes and tenant-scoped references. Pass the product name or code exactly as the user gave it: the product's active BOM is found automatically, so no BOM lookup is needed first. Does not reserve or issue stock. Requires explicit confirmation before creation.",
        parameters: {
          type: "object",
          properties: {
            product: text("Finished product name or default code to produce"),
            productId: text(`Finished product ID, if known from lookup. ${REF_NOTE}`),
            quantity: { type: "number", description: "Quantity of finished product to produce (must be > 0)" },
            bom: text("Bill of Materials (BOM) reference, if a specific recipe is desired"),
            bomId: text(`BOM ID, if known from lookup. ${REF_NOTE}`),
            scheduledDate: text("Scheduled production date (YYYY-MM-DD)"),
            responsible: text("Responsible user name or email"),
            responsibleId: text(`Responsible user ID, if known from lookup. ${REF_NOTE}`),
            notes: text("Optional production order notes or instructions"),
            source: text("Optional source reference (e.g. Sales Order, Project, or Forecast ID)"),
            projectId: text("Optional associated Project ID"),
          },
          required: ["quantity"],
          additionalProperties: false,
        },
      },
    },
    update_production_order: {
      action: "update_production_order",
      async precheck(args) {
        if (!args.order && !args.orderId) return { ask: "Which production order should be changed? Give its number (e.g. WH/MO/00001)." };
        if (![args.quantity, args.scheduledDate, args.responsible, args.responsibleId, args.notes, args.stage].some((v) => v !== undefined && v !== "")) {
          return { ask: "What should change on that production order? (quantity, scheduled date, responsible person, notes, or stage)" };
        }
        return undefined;
      },
      // Read-back: the order is in this workspace and shows the requested stage and quantity.
      verify: async (id, args, tenantId) => {
        if (!mongoose.isValidObjectId(id)) return false;
        const mo = await ManufacturingOrder.findOne({ _id: id, tenantId }).select("productionStatus header.quantity").lean<any>();
        if (!mo) return false;
        if (mo.productionStatus !== (args.stage ? String(args.stage) : "demand_forecast")) return false;
        return args.quantity === undefined || Number(mo.header?.quantity) === Number(args.quantity);
      },
      spec: {
        name: "update_production_order",
        description: "Change a production order that is still in the Demand / Forecast stage: quantity (components are recalculated from its BOM), scheduled date, responsible person or notes; or move it to Production Order, or cancel it. Never reserves, issues or moves stock; orders past Demand / Forecast can't be changed here (use the Manufacturing screen). Requires explicit confirmation.",
        parameters: {
          type: "object",
          properties: {
            order: text("Production order number, e.g. WH/MO/00001"),
            orderId: text(`Production order id, if known from a lookup. ${REF_NOTE}`),
            quantity: { type: "number", description: "New quantity to produce (> 0)" },
            scheduledDate: text("New scheduled date (YYYY-MM-DD)"),
            responsible: text("New responsible user name or email"),
            notes: text("Replacement production notes"),
            stage: { type: "string", enum: ["production_order", "cancelled"], description: "Move out of Demand / Forecast: confirm as a Production Order, or cancel" },
          },
          additionalProperties: false,
        },
      },
    },
  },
  read: {
    manufacturing_lookup: lookupTool(
      "manufacturing_lookup",
      "List, count or total manufacturing orders and bills of materials. Entity production_order is EVERY manufacturing order or work order, including draft and finished ones: use it by default. Entity shop_floor_order is only the orders active on the shop floor right now: use it only when the user says active or in progress. Also bom and item_bom for bills of materials.",
      {
        production_order: {
          model: ManufacturingOrder,
          search: ["header.name", "miscellaneous.source", "miscellaneous.notes", "miscellaneous.projectId"],
          statusField: "productionStatus",
          dateField: "header.scheduledDate",
          amountField: "header.quantity",
          sort: { createdAt: -1 },
          fields: {
            name: "header.name",
            quantity: "header.quantity",
            scheduledDate: "header.scheduledDate",
            status: "status",
            productionStatus: "productionStatus",
            source: "miscellaneous.source",
            projectId: "miscellaneous.projectId",
            notes: "miscellaneous.notes",
            isFullyReserved: "materialReservation.isFullyReserved",
            qcResult: "qcDetails.result",
            defectRate: "qcDetails.defectRate",
            reworkCount: "reworkCount",
            finishedAt: "finishedAt",
          },
          links: {
            productId: "header.productId",
            bomId: "header.bomId",
            responsibleId: "header.responsibleId",
          },
        },
        shop_floor_order: {
          model: ManufacturingOrder,
          filter: {
            $and: [ACTIVE_WORK_ORDER_FILTER],
          },
          search: ["header.name", "miscellaneous.source", "miscellaneous.notes", "miscellaneous.projectId"],
          statusField: "productionStatus",
          dateField: "header.scheduledDate",
          amountField: "header.quantity",
          sort: { createdAt: -1 },
          fields: {
            name: "header.name",
            quantity: "header.quantity",
            scheduledDate: "header.scheduledDate",
            status: "status",
            productionStatus: "productionStatus",
            source: "miscellaneous.source",
            projectId: "miscellaneous.projectId",
            notes: "miscellaneous.notes",
            isFullyReserved: "materialReservation.isFullyReserved",
            qcResult: "qcDetails.result",
            defectRate: "qcDetails.defectRate",
            reworkCount: "reworkCount",
            finishedAt: "finishedAt",
          },
          links: {
            productId: "header.productId",
            bomId: "header.bomId",
            responsibleId: "header.responsibleId",
          },
        },
        bom: {
          model: BillOfMaterial,
          search: ["header.reference", "miscellaneous.notes"],
          dateField: "createdAt",
          amountField: "header.quantity",
          sort: { createdAt: -1 },
          fields: {
            reference: "header.reference",
            bomType: "header.bomType",
            quantity: "header.quantity",
            flexibleConsumption: "miscellaneous.flexibleConsumption",
            manufLeadTime: "miscellaneous.manufLeadTime",
            batchSize: "miscellaneous.batchSize",
            active: "active",
          },
          links: {
            productId: "header.productId",
          },
        },
        item_bom: {
          model: ItemBOM,
          search: ["name", "bomNumber", "description"],
          dateField: "createdAt",
          amountField: "quantity",
          sort: { createdAt: -1 },
          fields: {
            name: "name",
            bomNumber: "bomNumber",
            quantity: "quantity",
            description: "description",
          },
          links: {
            itemToProduceId: "itemToProduceId",
            createdBy: "createdBy",
          },
        },
      },
      {
        productId: { model: Product, search: ["header.name", "tab_general_information.default_code"] },
        bomId: { model: BillOfMaterial, search: ["header.reference"] },
        responsibleId: { model: User, search: ["name", "email"] },
        itemToProduceId: { model: Item, search: ["name", "sku"] },
        createdBy: { model: User, search: ["name", "email"] },
      }
    ),

    manufacturing_summary: {
      spec: {
        name: "manufacturing_summary",
        description: "Get real-time operational overview of manufacturing: total orders, active work orders in production, demand forecast orders, QC pending count, rework/defects count, finished output, total BOMs, and quality pass rate.",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
      async run(_args, scope) {
        const now = new Date();
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

        const [
          totalOrders,
          activeWorkOrders,
          demandForecast,
          inProduction,
          qcPending,
          rework,
          finished,
          finishedThisMonth,
          totalBoms,
          totalProducts,
        ] = await Promise.all([
          ManufacturingOrder.countDocuments({ tenantId: scope.tenantId }),
          ManufacturingOrder.countDocuments({
            tenantId: scope.tenantId,
            ...ACTIVE_WORK_ORDER_FILTER,
          }),
          ManufacturingOrder.countDocuments({
            tenantId: scope.tenantId,
            $or: [
              { productionStatus: { $in: ["demand_forecast", "production_order"] } },
              { status: { $in: ["draft", "confirmed"] } },
            ],
          }),
          ManufacturingOrder.countDocuments({
            tenantId: scope.tenantId,
            $or: [
              { productionStatus: { $in: ["material_reserved", "material_issued", "in_production"] } },
              { status: "in_progress" },
            ],
          }),
          ManufacturingOrder.countDocuments({
            tenantId: scope.tenantId,
            $or: [
              { productionStatus: "qc_pending" },
              { status: "to_close" },
            ],
          }),
          ManufacturingOrder.countDocuments({
            tenantId: scope.tenantId,
            productionStatus: { $in: ["rework", "qc_failed"] },
          }),
          ManufacturingOrder.countDocuments({
            tenantId: scope.tenantId,
            $or: [
              { productionStatus: "finished" },
              { status: "done" },
            ],
          }),
          ManufacturingOrder.countDocuments({
            tenantId: scope.tenantId,
            $or: [
              { productionStatus: "finished" },
              { status: "done" },
            ],
            updatedAt: { $gte: startOfMonth },
          }),
          BillOfMaterial.countDocuments({ tenantId: scope.tenantId }),
          Product.countDocuments({ tenantId: scope.tenantId }),
        ]);

        const oee = totalOrders > 0 ? Number(((finished / totalOrders) * 100).toFixed(1)) : 0;
        const qualityRate = (finished + qcPending + rework) > 0
          ? Math.round((finished / (finished + rework + 0.001)) * 100)
          : 100;

        const row = {
          id: "manufacturing_summary",
          totalOrders,
          activeWorkOrders,
          demandForecast,
          inProduction,
          qcPending,
          rework,
          finished,
          finishedThisMonth,
          totalBoms,
          totalProducts,
          oeePercent: oee,
          qualityRatePercent: Math.min(100, Math.max(0, qualityRate)),
        };

        return readResult("manufacturing_summary", [row]);
      },
    },

    production_order_details: {
      spec: {
        name: "production_order_details",
        description: "Inspect full details of a specific manufacturing order including finished product, required components, material consumption, live on-hand stock for components (reported tenant-wide, not per-warehouse), QC inspection, and shortages. Search by order name or order ID.",
        parameters: {
          type: "object",
          properties: {
            order: text("Manufacturing order name (e.g. WH/MO/001) or order ID"),
            orderId: text("Order ID, if known from lookup"),
          },
          additionalProperties: false,
        },
      },
      async run(args, scope) {
        const query = String(args.orderId || args.order || "").trim();
        if (!query) {
          return { error: "Please specify a manufacturing order name (e.g. WH/MO/001) or ID to inspect." };
        }

        let orderDoc: any;
        if (mongoose.isValidObjectId(query)) {
          orderDoc = await ManufacturingOrder.findOne({ _id: query, tenantId: scope.tenantId }).lean();
        }
        if (!orderDoc) {
          const rxExact = new RegExp(`^${escapeRegex(query)}$`, "i");
          orderDoc = await ManufacturingOrder.findOne({ tenantId: scope.tenantId, "header.name": rxExact }).lean();
        }
        if (!orderDoc) {
          const rxPartial = new RegExp(escapeRegex(query), "i");
          const matches = await ManufacturingOrder.find({ tenantId: scope.tenantId, "header.name": rxPartial }).limit(5).lean();
          if (matches.length === 1) orderDoc = matches[0];
          else if (matches.length > 1) {
            const list = matches.map((m: any) => `"${m.header?.name}" (ID: ${m._id})`).join(", ");
            return { error: `Multiple orders match "${query}": ${list}. Please specify the full name or ID.` };
          }
        }

        if (!orderDoc) {
          return { error: `No manufacturing order matching "${query}" was found in your workspace.` };
        }

        // Resolve finished product
        let finishedProductName = "Unknown Product";
        let finishedProductCode = "";
        let finishedProductUnit = "Units";
        if (orderDoc.header?.productId) {
          const prod = await Product.findOne({ _id: orderDoc.header.productId, tenantId: scope.tenantId })
            .select("header.name tab_general_information.default_code tab_general_information.unit")
            .lean<any>();
          if (prod) {
            finishedProductName = prod.header?.name || finishedProductName;
            finishedProductCode = prod.tab_general_information?.default_code || "";
            finishedProductUnit = prod.tab_general_information?.unit || finishedProductUnit;
          }
        }

        // Resolve responsible user
        let responsibleName = "Unassigned";
        if (orderDoc.header?.responsibleId) {
          const u = await User.findOne({ _id: orderDoc.header.responsibleId, tenantId: scope.tenantId }).select("name email").lean<any>();
          if (u) responsibleName = `${u.name || u.email}`;
        }

        // Resolve BOM reference
        let bomReference = "None";
        if (orderDoc.header?.bomId) {
          const b = await BillOfMaterial.findOne({ _id: orderDoc.header.bomId, tenantId: scope.tenantId }).select("header.reference").lean<any>();
          if (b) bomReference = b.header?.reference || String(b._id);
        }

        // Resolve components with live on-hand quantities
        const components: Array<{
          productId: string;
          productName: string;
          productCode: string;
          toConsume: number;
          consumed: number;
          onHand: number;
          shortage: number;
          stockScope: string;
        }> = [];

        if (Array.isArray(orderDoc.components_tab)) {
          for (const comp of orderDoc.components_tab) {
            const cId = String(comp.productId);
            let cName = "Unknown Component";
            let cCode = "";
            let onHand = 0;
            if (mongoose.isValidObjectId(cId)) {
              const cp = await Product.findOne({ _id: cId, tenantId: scope.tenantId })
                .select("header.name tab_general_information.default_code")
                .lean<any>();
              if (cp) {
                cName = cp.header?.name || cName;
                cCode = cp.tab_general_information?.default_code || "";
              }
              onHand = await getOnHandQuantity(scope.tenantId, cId);
            }
            const toConsume = Number(comp.toConsume || 0);
            const consumed = Number(comp.consumed || 0);
            const remainingNeeded = Math.max(0, toConsume - consumed);
            const shortage = Math.max(0, remainingNeeded - onHand);

            components.push({
              productId: cId,
              productName: cName,
              productCode: cCode,
              toConsume,
              consumed,
              onHand,
              shortage,
              stockScope: "tenant_wide",
            });
          }
        }

        const statusLabel = PRODUCTION_STATUS_LABELS[orderDoc.productionStatus as ProductionStatus] || orderDoc.productionStatus || orderDoc.status;

        const row = {
          id: String(orderDoc._id),
          orderName: orderDoc.header?.name,
          finishedProduct: finishedProductName,
          productCode: finishedProductCode,
          quantity: orderDoc.header?.quantity,
          unit: finishedProductUnit,
          status: orderDoc.status,
          productionStatus: orderDoc.productionStatus,
          statusLabel,
          bomReference,
          responsible: responsibleName,
          scheduledDate: orderDoc.header?.scheduledDate ? businessDate(orderDoc.header.scheduledDate) : "Not scheduled",
          isFullyReserved: Boolean(orderDoc.materialReservation?.isFullyReserved),
          stockScope: "tenant_wide",
          stockScopeNote: "Component on-hand stock and shortages reflect aggregated tenant-wide inventory across all locations, as tracked by the ERP.",
          components,
          totalComponentsCount: components.length,
          componentsWithShortages: components.filter((c) => c.shortage > 0).length,
          qcResult: orderDoc.qcDetails?.result || "Pending inspection",
          defectRatePercent: orderDoc.qcDetails?.defectRate ?? 0,
          reworkCount: orderDoc.reworkCount || 0,
          notes: orderDoc.miscellaneous?.notes || "None",
        };

        return readResult("production_order_details", [row]);
      },
    },

    bom_details: {
      spec: {
        name: "bom_details",
        description: "Inspect full recipe / Bill of Materials (BOM) components and material requirements for a product with tenant-wide on-hand inventory. Search by BOM reference, finished product name, or BOM ID.",
        parameters: {
          type: "object",
          properties: {
            bom: text("BOM reference or finished product name"),
            bomId: text("BOM ID, if known from lookup"),
          },
          additionalProperties: false,
        },
      },
      async run(args, scope) {
        const query = String(args.bomId || args.bom || "").trim();
        if (!query) {
          return { error: "Please specify a Bill of Materials (BOM) reference, finished product name, or BOM ID." };
        }

        let bomDoc: any;
        if (mongoose.isValidObjectId(query)) {
          bomDoc = await BillOfMaterial.findOne({ _id: query, tenantId: scope.tenantId }).lean();
        }
        if (!bomDoc) {
          const rxExact = new RegExp(`^${escapeRegex(query)}$`, "i");
          bomDoc = await BillOfMaterial.findOne({ tenantId: scope.tenantId, "header.reference": rxExact }).lean();
        }
        if (!bomDoc) {
          // Check by finished product name
          const prods = await Product.find({ tenantId: scope.tenantId, "header.name": new RegExp(escapeRegex(query), "i") }).select("_id").limit(5).lean();
          if (prods.length > 0) {
            const pIds = prods.map((p) => p._id);
            const boms = await BillOfMaterial.find({ tenantId: scope.tenantId, "header.productId": { $in: pIds } }).limit(5).lean();
            if (boms.length === 1) bomDoc = boms[0];
            else if (boms.length > 1) {
              const list = boms.map((b: any) => `"${b.header?.reference || b._id}"`).join(", ");
              return { error: `Multiple BOMs found for "${query}": ${list}. Please specify the exact BOM reference or ID.` };
            }
          }
        }
        if (!bomDoc) {
          const rxPartial = new RegExp(escapeRegex(query), "i");
          const matches = await BillOfMaterial.find({ tenantId: scope.tenantId, "header.reference": rxPartial }).limit(5).lean();
          if (matches.length === 1) bomDoc = matches[0];
          else if (matches.length > 1) {
            const list = matches.map((b: any) => `"${b.header?.reference || b._id}"`).join(", ");
            return { error: `Multiple BOMs match "${query}": ${list}. Please specify the exact reference or ID.` };
          }
        }

        if (!bomDoc) {
          return { error: `No Bill of Materials matching "${query}" was found in your workspace.` };
        }

        let finishedProductName = "Unknown Product";
        let finishedProductCode = "";
        if (bomDoc.header?.productId) {
          const prod = await Product.findOne({ _id: bomDoc.header.productId, tenantId: scope.tenantId })
            .select("header.name tab_general_information.default_code")
            .lean<any>();
          if (prod) {
            finishedProductName = prod.header?.name || finishedProductName;
            finishedProductCode = prod.tab_general_information?.default_code || "";
          }
        }

        const components: Array<{
          productId: string;
          productName: string;
          productCode: string;
          quantityPerBatch: number;
          onHand: number;
          stockScope: string;
        }> = [];

        if (Array.isArray(bomDoc.components_tab)) {
          for (const comp of bomDoc.components_tab) {
            const cId = String(comp.productId);
            let cName = "Unknown Component";
            let cCode = "";
            let onHand = 0;
            if (mongoose.isValidObjectId(cId)) {
              const cp = await Product.findOne({ _id: cId, tenantId: scope.tenantId })
                .select("header.name tab_general_information.default_code")
                .lean<any>();
              if (cp) {
                cName = cp.header?.name || cName;
                cCode = cp.tab_general_information?.default_code || "";
              }
              onHand = await getOnHandQuantity(scope.tenantId, cId);
            }
            components.push({
              productId: cId,
              productName: cName,
              productCode: cCode,
              quantityPerBatch: Number(comp.quantity || 1),
              onHand,
              stockScope: "tenant_wide",
            });
          }
        }

        const row = {
          id: String(bomDoc._id),
          reference: bomDoc.header?.reference || `BOM-${String(bomDoc._id).slice(-6)}`,
          finishedProduct: finishedProductName,
          productCode: finishedProductCode,
          yieldQuantity: bomDoc.header?.quantity || 1,
          bomType: bomDoc.header?.bomType || "mrp",
          flexibleConsumption: bomDoc.miscellaneous?.flexibleConsumption || "allowed",
          manufLeadTimeDays: bomDoc.miscellaneous?.manufLeadTime || 0,
          batchSize: bomDoc.miscellaneous?.batchSize || 1,
          active: Boolean(bomDoc.active),
          stockScope: "tenant_wide",
          stockScopeNote: "Component on-hand stock reflects aggregated tenant-wide inventory across all locations, as tracked by the ERP.",
          components,
          totalComponentsCount: components.length,
        };

        return readResult("bom_details", [row]);
      },
    },
  },
};
