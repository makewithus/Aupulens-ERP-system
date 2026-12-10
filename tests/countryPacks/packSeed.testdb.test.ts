/** D17(7a) pack seeder: dry run writes nothing; apply inserts the missing documents once; drift is reported, never overwritten. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import CountryPack from "@/models/finance/CountryPack";
import CountryPackRate from "@/models/finance/CountryPackRate";
import StatementTemplate from "@/models/finance/StatementTemplate";
import ClassificationRuleSet from "@/models/finance/ClassificationRuleSet";
import CoaArchetype from "@/models/finance/CoaArchetype";
import { applyPackSeed, planPackSeed } from "@/lib/country-packs/seed";
import { listNoteTemplates, listSoceTemplates, listTemplates } from "@/lib/accounting/statements/templates";

const run = process.env.QA_RUN_DB_TESTS === "1";
const MODELS = [CountryPack, CountryPackRate, StatementTemplate, ClassificationRuleSet, CoaArchetype] as const;
const wipe = () => Promise.all(MODELS.map((m) => (m as typeof CountryPack).deleteMany({})));

describe.skipIf(!run)("country pack seeder", () => {
  beforeAll(async () => {
    await connectDB();
    expect(mongoose.connection.name).toMatch(/^aupulens_test_/);
    await Promise.all(MODELS.map((m) => (m as typeof CountryPack).init()));
    await wipe();
  }, 120_000);
  afterAll(wipe);

  it("plans, applies once, then reports stored drift without overwriting it", async () => {
    const dry = await planPackSeed();
    expect(dry.map((p) => [p.collection, p.same, p.drift.length])).toEqual([["country_packs", 0, 0], ["country_pack_rates", 0, 0], ["statement_templates", 0, 0], ["classification_rules", 0, 0], ["coa_archetypes", 0, 0]]);
    const templateCount = listTemplates().length + listSoceTemplates().length + listNoteTemplates().length;
    expect(dry[2].missing).toHaveLength(templateCount);
    expect(dry[3].missing).toEqual(["in.classification/1"]);
    expect(dry[4].missing).toHaveLength(8); // base + 7 additions (§62.3.2 archetypes)
    expect(await StatementTemplate.countDocuments()).toBe(0); // dry run wrote nothing

    const inserted = await applyPackSeed();
    expect(inserted).toEqual({ country_packs: dry[0].missing.length, country_pack_rates: dry[1].missing.length, statement_templates: templateCount, classification_rules: 1, coa_archetypes: 8 });
    const after = await planPackSeed();
    expect(after.map((p) => [p.missing.length, p.drift])).toEqual([[0, []], [0, []], [0, []], [0, []], [0, []]]);
    expect(await applyPackSeed()).toEqual({ country_packs: 0, country_pack_rates: 0, statement_templates: 0, classification_rules: 0, coa_archetypes: 0 });

    await StatementTemplate.updateOne({ templateId: "IN-S3-DIV2-BS" }, { $set: { "definition.verify": true } });
    const drift = await planPackSeed();
    expect(drift[2].drift).toEqual([expect.stringMatching(/^IN-S3-DIV2-BS\/\d+$/)]);
    await applyPackSeed();
    expect((await StatementTemplate.findOne({ templateId: "IN-S3-DIV2-BS" }).lean<any>()).definition.verify).toBe(true);
  });
});
