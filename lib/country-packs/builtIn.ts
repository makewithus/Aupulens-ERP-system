import inPackJson from "@/packs/in/pack.json";
import usPackJson from "@/packs/us/pack.json";
import {
  type CountryPackDefinition,
  type CountryPackId,
  CountryPackError,
  isCountryPackId,
} from "./contract";

const BUILTIN_PACK_LIST: readonly CountryPackDefinition[] = [
  inPackJson as CountryPackDefinition,
  usPackJson as CountryPackDefinition,
];

const BUILTIN_BY_ID = new Map<CountryPackId, CountryPackDefinition>(
  BUILTIN_PACK_LIST.map((pack) => [pack.packId, pack]),
);

export function listBuiltInPacks(): CountryPackDefinition[] {
  return [...BUILTIN_PACK_LIST];
}

export function getBuiltInPack(packId: unknown): CountryPackDefinition {
  if (!isCountryPackId(packId)) {
    throw new CountryPackError(
      "INVALID_COUNTRY_PACK",
      422,
      `Unsupported country pack "${String(packId)}". Supported packs: IN, US.`,
    );
  }
  return BUILTIN_BY_ID.get(packId)!;
}

