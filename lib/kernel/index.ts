import { registerCoreDocTypes } from "./defs";

registerCoreDocTypes();

export {
  registerDocType,
  getDocType,
  listDocTypes,
  ensureKernelReady,
  createDocument,
  patchDocument,
  transition,
  assertDocTypeAccess,
  availableActions,
  getDocumentTimeline,
  translateLegacyTransition,
} from "./kernel";

export {
  KernelError,
  type ActorKind,
  type KernelActor,
  type KernelErrorCode,
  type SodRule,
  type PeriodCheckConfig,
  type TransitionContext,
  type TransitionDef,
  type DocTypeDef,
  type CreateDocumentInput,
  type PatchDocumentInput,
  type TransitionDocumentInput,
  type AvailableAction,
} from "./types";

