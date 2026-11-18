import mongoose from "mongoose";
import User from "@/models/auth/User";
import AdminTask from "@/models/admin/Task";
import Vendor from "@/models/admin/Vendor";
import ActivityLog from "@/models/admin/ActivityLog";
import { lookupTool } from "../lookup";
import { text, exists, type BrainModule } from "../tools";

const users = { model: User, search: ["name", "email"] };

const taskFields = {
  title: text("Task title"),
  description: text("Task description"),
  priority: { type: "string", enum: ["low", "medium", "high", "urgent"], description: "Priority" },
  status: { type: "string", enum: ["todo", "in_progress", "review", "done"], description: "Status, default todo" },
  dueDate: text("Due date (YYYY-MM-DD)"),
  assignee: text("Assignee user name or email (in this workspace)"),
};

/**
 * Admin reads and writes, gated like /api/admin (admin, master-admin). Never exposes passwords, phone numbers, IP
 * addresses or user agents. Role changes (destructive; the admin chat's own confirmed flow) and organization settings
 * (billing, modules, plan) are deliberately not Brain tools.
 */
export const admin: BrainModule = {
  module: "admin",
  write: {
    create_admin_task: {
      action: "create_admin_task",
      exportedProperties: ["id", "title"],
      describeDependent: (args, refLabel) => {
        const ref = Object.values(args).map(refLabel).find(Boolean);
        return `Create admin task "${args.title || "Task"}"${ref ? ` linked to ${ref}` : ""}${args.priority ? `, priority ${args.priority}` : ""}.`;
      },
      async precheck(args) {
        if (!args.title || !String(args.title).trim()) return { ask: "What is the task's title?" };
        return undefined;
      },
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const t = await AdminTask.findOne({ _id: id, tenantId }).select("title priority status").lean<any>();
        if (!t || !t.title) return false;
        if (args.title && t.title.trim() !== String(args.title).trim()) return false;
        if (args.priority && t.priority !== String(args.priority).toLowerCase()) return false;
        return true;
      },
      spec: {
        name: "create_admin_task",
        description: "Create an admin task (the Admin Tasks board) with optional description, priority, status, due date and assignee. Requires explicit confirmation.",
        parameters: { type: "object", properties: taskFields, required: ["title"], additionalProperties: false },
      },
    },
    update_admin_task: {
      action: "update_admin_task",
      async precheck(args) {
        if (!args.task && !args.taskId) return { ask: "Which task should be updated?" };
        return undefined;
      },
      verify: async (id, args, tenantId) => {
        if (!mongoose.isValidObjectId(id)) return false;
        const t = await AdminTask.findOne({ _id: id, tenantId }).select("status priority").lean<{ status?: string; priority?: string }>();
        if (!t) return false;
        if (args.status && t.status !== String(args.status).toLowerCase().replace(/\s+/g, "_")) return false;
        return !args.priority || t.priority === String(args.priority).toLowerCase();
      },
      spec: {
        name: "update_admin_task",
        description: "Update an existing task on the Admin Tasks board (not a CRM task): title, description, priority, status, due date or assignee. Pass the task title exactly as the user gave it; no lookup is needed first. Requires explicit confirmation.",
        parameters: {
          type: "object",
          properties: { task: text("Exact title of the task to update"), taskId: text("Task id, if known from a lookup"), ...taskFields, title: text("New title, only if renaming") },
          additionalProperties: false,
        },
      },
    },
  },
  read: {
    admin_lookup: lookupTool("admin_lookup", "For the Activity Log or audit log (what users and the AI did, changed or created) use entity activity with dateFrom and dateTo; AI actions have \"AI\" in name search. List or count workspace users (name, email, role, department, status), Admin Tasks board tasks (entity admin_task; CRM follow-up tasks are in crm_lookup), vendors and the user activity log.", {
      user: {
        model: User, search: ["name", "email", "department", "designation"], statusField: "status", dateField: "createdAt",
        fields: { name: "name", email: "email", role: "role", orgRole: "userRole", department: "department", designation: "designation", status: "status" },
      },
      admin_task: {
        model: AdminTask, search: ["title", "description"], statusField: "status", dateField: "dueDate",
        fields: { title: "title", description: "description", status: "status", priority: "priority", dueDate: "dueDate", assignmentType: "assignmentType", department: "assignedDepartment" },
        links: { assigneeId: "assignee" },
      },
      vendor: {
        model: Vendor, search: ["name", "category", "contactEmail"], dateField: "createdAt",
        fields: { name: "name", category: "category", email: "contactEmail", state: "state", country: "country", paymentTerms: "paymentTerms", rating: "aiAnalysis.rating" },
      },
      activity: {
        model: ActivityLog, search: ["activity", "details", "userName"], dateField: "timestamp", sort: { timestamp: -1 }, timestamps: ["at"],
        fields: { user: "userName", role: "userRole", activity: "activity", details: "details", at: "timestamp" },
        links: { userId: "userId" },
      },
    }, { assigneeId: users, userId: users }),
  },
};
