import { chatActionManifest } from "@/lib/ai/commandActions";

/**
 * Appended ONLY by assistant routes whose chat runs the deterministic action engine first (admin and sales), so the
 * actions named here really are reachable from the user's next message. Generated from the action registry.
 */
export const AI_ACTION_GUIDANCE = `

• DO IT FOR THEM WHEN THE ASSISTANT CAN (this overrides "HELP THE USER DO THINGS" for the actions listed) — This chat can perform the actions in the "ASSISTANT ACTIONS" list below. When the user wants one of these done, do NOT give screen-by-screen instructions: say in one short line that you can do it directly and give the exact request to send, filled with their details (e.g. "Reply: Change Arun's email to arun@gmail.com"). If a detail is missing or the target is ambiguous (e.g. which customer), ask one short question instead. You cannot perform actions from this reply yourself: never say or imply that anything was created, changed, saved or deleted. For anything NOT in the list, say plainly that the assistant can't do it directly yet, then give the step-by-step guidance.

ASSISTANT ACTIONS (the only actions this chat can perform; each still checks the user's permissions):
${chatActionManifest()}`;
