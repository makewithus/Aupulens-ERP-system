import mongoose from "mongoose";
import Project from "@/models/shared/Project";
import User from "@/models/auth/User";
import AdminTask from "@/models/admin/Task";
import { TASK_STATUS_VALUES } from "@/lib/constants/statuses";
import { assertProjectWriteAllowed, projectUpdatePlan, CommandActionError } from "@/lib/ai/commandActions";
import { escapeRegex } from "@/lib/ai/erpQuery";
import { businessDate } from "@/lib/accounting/reportDate";
import { lookupTool } from "../lookup";
import { text, readResult, REF_NOTE, isStepRef, type BrainModule } from "../tools";

/** A refusal from the project rules becomes the planner's answer; other errors keep their normal path. */
async function subRoleRefusal(check: () => Promise<unknown>) {
  try {
    await check();
    return undefined;
  } catch (error) {
    if (error instanceof CommandActionError && /^Unauthorized:/.test(error.message)) return { ask: error.message };
    if (error instanceof CommandActionError) return undefined; // e.g. no changes: buildPreview reports it
    throw error;
  }
}

export const projects: BrainModule = {
  module: "projects",
  write: {
    create_project: {
      action: "create_project",
      exportedProperties: ["id", "name", "status", "priority", "ownerId"],
      describeDependent: (args, refLabel) => {
        const ref = Object.values(args).map(refLabel).find(Boolean);
        return `Create project "${args.name || args.projectName}"${ref ? ` linked to ${ref}` : ""} (status: ${args.status || "planning"}).`;
      },
      async precheck(args, scope) {
        const denied = await subRoleRefusal(() => assertProjectWriteAllowed(scope.tenantId, scope.userId));
        if (denied) return denied;
        if (!args.name && !args.projectName) {
          return { ask: "What is the name of the project you would like to create?" };
        }
        const name = String(args.name || args.projectName).trim();
        if (name.length < 2) {
          return { ask: "Please provide a valid project name (at least 2 characters)." };
        }
        if (args.status) {
          const s = String(args.status).toLowerCase().trim();
          if (!["planning", "active", "on_hold", "completed", "cancelled"].includes(s)) {
            return { ask: `Invalid status "${args.status}". Allowed values: planning, active, on_hold, completed, cancelled.` };
          }
        }
        if (args.priority) {
          const p = String(args.priority).trim().toLowerCase();
          if (!["low", "medium", "high"].includes(p)) {
            return { ask: `Invalid priority "${args.priority}". Allowed values: Low, Medium, High.` };
          }
        }
        if (args.progress !== undefined && args.progress !== null && args.progress !== "") {
          const num = Number(args.progress);
          if (Number.isNaN(num) || num < 0 || num > 100) {
            return { ask: "Progress must be a percentage between 0 and 100." };
          }
        }
        return undefined;
      },
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const p = await Project.findOne({ _id: id, tenantId }).select("name status priority").lean<any>();
        if (!p || !p.name) return false;
        if (args.name && p.name.trim().toLowerCase() !== String(args.name).trim().toLowerCase()) return false;
        if (args.status && p.status !== String(args.status).toLowerCase()) return false;
        return true;
      },
      spec: {
        name: "create_project",
        description: "Create a new project in the workspace with initial status, priority, progress percentage, description, timeline dates, and assigned owner and team members. Requires explicit confirmation before creation.",
        parameters: {
          type: "object",
          properties: {
            name: text("Project name (required, at least 2 characters)"),
            description: text("Project scope, deliverables or description"),
            status: {
              type: "string",
              enum: ["planning", "active", "on_hold", "completed", "cancelled"],
              description: "Initial project status, default planning",
            },
            priority: {
              type: "string",
              enum: ["Low", "Medium", "High"],
              description: "Project priority level, default Medium",
            },
            progress: {
              type: "number",
              description: "Initial completion percentage (0-100), default 0",
            },
            startDate: text("Project start date (YYYY-MM-DD)"),
            dueDate: text("Target completion or due date (YYYY-MM-DD)"),
            owner: text("Project owner name, email, or user ID"),
            ownerId: text(`Owner user ID, if known. ${REF_NOTE}`),
            members: {
              type: "array",
              items: { type: "string" },
              description: "List of team member names, emails, or user IDs to assign",
            },
          },
          required: ["name"],
          additionalProperties: false,
        },
      },
    },
    update_project: {
      action: "update_project",
      describeDependent: (args, refLabel) => {
        const proj = refLabel(args.projectId) ?? refLabel(args.project) ?? "the project from step 1";
        return `Update project ${proj} with proposed changes.`;
      },
      async precheck(args, scope) {
        if (!args.project && !args.projectId && !args.name && !args.projectName) {
          return { ask: "Which project would you like to update? Please specify the project name or ID." };
        }
        const denied = await subRoleRefusal(async () => assertProjectWriteAllowed(scope.tenantId, scope.userId, await projectUpdatePlan(args, scope.tenantId)));
        if (denied) return denied;
        const hasAnyField =
          args.newName !== undefined ||
          args.description !== undefined ||
          args.status !== undefined ||
          args.priority !== undefined ||
          args.progress !== undefined ||
          args.startDate !== undefined ||
          args.dueDate !== undefined ||
          args.owner !== undefined ||
          args.ownerId !== undefined ||
          args.members !== undefined;
        if (!hasAnyField) {
          return { ask: "What changes would you like to make to the project? (e.g., update progress, status, priority, description, or due date)" };
        }
        if (args.status) {
          const s = String(args.status).toLowerCase().trim();
          if (!["planning", "active", "on_hold", "completed", "cancelled"].includes(s)) {
            return { ask: `Invalid status "${args.status}". Allowed values: planning, active, on_hold, completed, cancelled.` };
          }
        }
        if (args.priority) {
          const p = String(args.priority).trim().toLowerCase();
          if (!["low", "medium", "high"].includes(p)) {
            return { ask: `Invalid priority "${args.priority}". Allowed values: Low, Medium, High.` };
          }
        }
        if (args.progress !== undefined && args.progress !== null && args.progress !== "") {
          const num = Number(args.progress);
          if (Number.isNaN(num) || num < 0 || num > 100) {
            return { ask: "Progress must be a percentage between 0 and 100." };
          }
        }
        return undefined;
      },
      verify: async (id, _args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const p = await Project.findOne({ _id: id, tenantId }).select("name status progress").lean<{ name?: string; status?: string; progress?: number }>();
        return Boolean(p && p.name);
      },
      spec: {
        name: "update_project",
        description: "Update an existing project's status, progress percentage, priority, description, timeline dates, or team assignments. Requires explicit confirmation before applying changes.",
        parameters: {
          type: "object",
          properties: {
            project: text("Project name or ID to update"),
            projectId: text(`Project ID, if known. ${REF_NOTE}`),
            newName: text("Updated project name"),
            description: text("Updated project description"),
            status: {
              type: "string",
              enum: ["planning", "active", "on_hold", "completed", "cancelled"],
              description: "Updated project status (e.g. active, completed, on_hold)",
            },
            priority: {
              type: "string",
              enum: ["Low", "Medium", "High"],
              description: "Updated priority level (Low, Medium, High)",
            },
            progress: {
              type: "number",
              description: "Updated completion percentage (0-100)",
            },
            startDate: text("Updated start date (YYYY-MM-DD), or empty string to clear"),
            dueDate: text("Updated due date (YYYY-MM-DD), or empty string to clear"),
            owner: text("Updated project owner name, email, or user ID"),
            ownerId: text(`Updated owner user ID. ${REF_NOTE}`),
            members: {
              type: "array",
              items: { type: "string" },
              description: "Updated list of team member names, emails, or user IDs",
            },
          },
          additionalProperties: false,
        },
      },
    },
    create_project_task: {
      action: "create_project_task",
      exportedProperties: ["id", "title", "status", "priority", "projectId", "dueDate", "assigneeId"],
      describeDependent: (args, refLabel) => {
        const proj = refLabel(args.projectId) ?? refLabel(args.project) ?? "the project from step 1";
        const title = args.title ? `"${args.title}"` : "task";
        const assignee = args.assignee ? ` assigned to ${args.assignee}` : args.assigneeId ? ` assigned to ${refLabel(args.assigneeId) ?? args.assigneeId}` : "";
        const due = args.dueDate ? ` (due ${args.dueDate})` : "";
        const priority = args.priority ? `, priority ${args.priority}` : "";
        return `Create task ${title} for project ${proj}${assignee}${priority}${due}.`;
      },
      async precheck(args, scope) {
        const denied = await subRoleRefusal(() => assertProjectWriteAllowed(scope.tenantId, scope.userId));
        if (denied) return denied;
        if (!args.title || !String(args.title).trim()) {
          return { ask: "What is the task's title?" };
        }
        const title = String(args.title).trim();
        if (title.length > 200) {
          return { ask: "The task title must be 200 characters or fewer." };
        }
        if (!args.projectId && !args.project && !args.projectName) {
          return { ask: "Which project is this task for? Please provide a project name or ID." };
        }
        if (args.projectId && !isStepRef(args.projectId)) {
          if (!mongoose.isValidObjectId(args.projectId)) {
            return { ask: "No project matching that ID was found in your workspace." };
          }
          const proj = await Project.findOne({ _id: args.projectId, tenantId: scope.tenantId }).select("name status").lean<any>();
          if (!proj) return { ask: "No project matching that ID was found in your workspace." };
          if (proj.status === "completed" || proj.status === "cancelled") {
            return { ask: `Cannot add tasks to a ${proj.status} project ("${proj.name}").` };
          }
        }
        if (args.assigneeId && !isStepRef(args.assigneeId)) {
          if (!mongoose.isValidObjectId(args.assigneeId) || !(await User.exists({ _id: args.assigneeId, tenantId: scope.tenantId }))) {
            return { ask: "Assignee user not found in your workspace." };
          }
        }
        if (args.priority) {
          const p = String(args.priority).trim().toLowerCase();
          if (!["low", "medium", "high", "urgent"].includes(p)) {
            return { ask: `Invalid priority "${args.priority}". Allowed values: low, medium, high, urgent.` };
          }
        }
        if (args.status) {
          const s = String(args.status).trim().toLowerCase().replace(/\s+/g, "_");
          if (!(TASK_STATUS_VALUES as readonly string[]).includes(s)) {
            return { ask: `Invalid status "${args.status}". Allowed values: ${TASK_STATUS_VALUES.join(", ")}.` };
          }
        }
        return undefined;
      },
      verify: async (id, args, tenantId) => {
        if (!id || !mongoose.isValidObjectId(id)) return false;
        const t = await AdminTask.findOne({ _id: id, tenantId }).select("title project priority status assignee").lean<any>();
        if (!t || !t.title) return false;
        if (args.title && t.title.trim() !== String(args.title).trim()) return false;
        if (args.projectId && mongoose.isValidObjectId(args.projectId) && String(t.project) !== String(args.projectId)) return false;
        if (args.priority && t.priority !== String(args.priority).toLowerCase()) return false;
        if (args.assigneeId && mongoose.isValidObjectId(args.assigneeId) && String(t.assignee) !== String(args.assigneeId)) return false;
        return true;
      },
      spec: {
        name: "create_project_task",
        description: "Create a task linked to an existing project in the workspace with optional title, description, priority, status, due date, and assigned team member. Requires explicit confirmation before creation.",
        parameters: {
          type: "object",
          properties: {
            title: text("Task title (required, at most 200 characters)"),
            project: text("Project name or ID this task belongs to"),
            projectId: text(`Project ID, if known from lookup or previous step. ${REF_NOTE}`),
            description: text("Optional detailed task description"),
            priority: {
              type: "string",
              enum: ["low", "medium", "high", "urgent"],
              description: "Task priority level, default medium",
            },
            status: {
              type: "string",
              enum: [...TASK_STATUS_VALUES],
              description: "Task workflow status, default todo",
            },
            dueDate: text("Target completion date (YYYY-MM-DD)"),
            assignee: text("Assigned user name or email"),
            assigneeId: text(`Assigned user ID, if known. ${REF_NOTE}`),
          },
          required: ["title"],
          additionalProperties: false,
        },
      },
    },
  },
  read: {
    project_lookup: lookupTool(
      "project_lookup",
      "List, count or total projects with their status, priority, progress percentage, owner, and due dates.",
      {
        project: {
          model: Project,
          search: ["name", "description"],
          statusField: "status",
          dateField: "dueDate",
          amountField: "progress",
          sort: { dueDate: 1, createdAt: -1 },
          fields: {
            name: "name",
            description: "description",
            status: "status",
            priority: "priority",
            progress: "progress",
            startDate: "startDate",
            dueDate: "dueDate",
          },
          links: {
            ownerId: "ownerId",
            members: "members",
          },
        },
      },
      {
        ownerId: { model: User, search: ["name", "email"] },
        members: { model: User, search: ["name", "email"] },
      }
    ),
    project_summary: {
      spec: {
        name: "project_summary",
        description: "Get portfolio overview of projects in this workspace: total projects, count by status (planning, active, on_hold, completed, cancelled), average progress percentage, and overdue project count.",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
      async run(_args, scope) {
        const now = new Date();
        const [
          totalProjects,
          planningProjects,
          activeProjects,
          onHoldProjects,
          completedProjects,
          cancelledProjects,
          overdueProjects,
          activeProjectsList,
        ] = await Promise.all([
          Project.countDocuments({ tenantId: scope.tenantId }),
          Project.countDocuments({ tenantId: scope.tenantId, status: "planning" }),
          Project.countDocuments({ tenantId: scope.tenantId, status: { $in: ["active", "in_progress"] } }),
          Project.countDocuments({ tenantId: scope.tenantId, status: "on_hold" }),
          Project.countDocuments({ tenantId: scope.tenantId, status: "completed" }),
          Project.countDocuments({ tenantId: scope.tenantId, status: "cancelled" }),
          Project.countDocuments({
            tenantId: scope.tenantId,
            status: { $in: ["active", "in_progress", "planning", "on_hold"] },
            dueDate: { $ne: null, $lt: now },
          }),
          Project.find({
            tenantId: scope.tenantId,
            status: { $nin: ["completed", "cancelled"] },
          }).select("progress").lean<{ progress?: number }[]>(),
        ]);

        const avgProgress = activeProjectsList.length > 0
          ? Math.round(activeProjectsList.reduce((sum, p) => sum + (p.progress || 0), 0) / activeProjectsList.length)
          : 0;

        const row = {
          id: "project_summary",
          totalProjects,
          activeProjects,
          planningProjects,
          onHoldProjects,
          completedProjects,
          cancelledProjects,
          overdueProjects,
          averageProgress: avgProgress,
        };

        return readResult("project_summary", [row]);
      },
    },
    // PLT-11 (CM03 p. 15): one project's status with its task counts.
    get_project_status: {
      spec: {
        name: "get_project_status",
        description: "Status of one project by name or projectId: status, priority, progress %, start and due dates, whether it is overdue, and its task counts (open, done, overdue).",
        parameters: { type: "object", properties: { project: text("Project name"), projectId: text("Project id") }, additionalProperties: false },
      },
      async run(args, scope) {
        const filter: Record<string, unknown> = { tenantId: scope.tenantId };
        if (args.projectId) {
          if (!mongoose.isValidObjectId(args.projectId)) return { error: "projectId must be an id from an earlier lookup." };
          filter._id = args.projectId;
        } else if (args.project) filter.name = { $regex: escapeRegex(String(args.project).slice(0, 100)), $options: "i" };
        else return { error: "Which project? Give its name." };
        const found = await Project.find(filter).select("name status priority progress startDate dueDate").limit(5).maxTimeMS(5000).lean<any[]>();
        const now = new Date();
        const rows = await Promise.all(found.map(async (p) => {
          const tasks = { tenantId: scope.tenantId, project: p._id };
          const [openTasks, doneTasks, overdueTasks] = await Promise.all([
            AdminTask.countDocuments({ ...tasks, status: { $ne: "done" } }),
            AdminTask.countDocuments({ ...tasks, status: "done" }),
            AdminTask.countDocuments({ ...tasks, status: { $ne: "done" }, dueDate: { $ne: null, $lt: now } }),
          ]);
          return {
            id: String(p._id), name: p.name, status: p.status, priority: p.priority, progress: p.progress ?? 0,
            startDate: businessDate(p.startDate), dueDate: businessDate(p.dueDate),
            overdue: Boolean(p.dueDate && p.dueDate < now && !["completed", "cancelled"].includes(p.status)),
            openTasks, doneTasks, overdueTasks,
          };
        }));
        return readResult("project_status", rows);
      },
    },
  },
};
