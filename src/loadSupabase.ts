import { readdir, readFile } from "node:fs/promises";
import { createClient } from "@supabase/supabase-js";
import type { Medicine } from "./buildMedicines.ts"; // type only: doesn't run that script
import { isEmptyValue } from "./text.ts";

const BATCH_SIZE = 500;

// ---------- setup ----------
const url = process.env.SUPABASE_URL;
const secretKey = process.env.SUPABASE_SECRET_KEY;
if (!url || !secretKey) {
  console.error("Missing SUPABASE_URL or SUPABASE_SECRET_KEY in .env");
  process.exit(1);
}
// The secret key skips Row Level Security, which is what lets this script write.
const supabase = createClient(url, secretKey, {
  auth: { persistSession: false },
});

// ---------- helpers ----------
/** Empty Greenbook values ("", "NA", "nil", "-") become null. */
function clean(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return isEmptyValue(text) ? null : text;
}

let unparsedDates = 0;
const unparsedSamples = new Set<string>();

/** Keep a date only if it's clearly YYYY-MM-DD; count anything else so we can look at it. */
function toDate(value: unknown): string | null {
  const text = clean(value);
  if (!text) return null;
  const match = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  unparsedDates++;
  if (unparsedSamples.size < 5) unparsedSamples.add(text);
  return null;
}

/** Newest data/medicines-<date>.json */
async function latestMedicinesFile(): Promise<string> {
  const files = (await readdir("data"))
    .filter((f) => /^medicines-.*\.json$/.test(f))
    .sort();
  const latest = files.at(-1);
  if (!latest)
    throw new Error(
      "No data/medicines-*.json found. Run pnpm medicines first.",
    );
  return `data/${latest}`;
}

function toRow(m: Medicine, refreshId: number, now: string) {
  return {
    product_id: String(m.productId),
    nafdac_no: clean(m.nafdacNo),
    product_name: String(m.productName),
    applicant: clean(m.applicant),
    status: clean(m.status),
    product_name_display: m.productNameDisplay,
    applicant_display: clean(m.applicantDisplay),
    active_ingredient: clean(m.activeIngredient),
    synonym: clean(m.synonym),
    strength: clean(m.strength),
    form: clean(m.form),
    route: clean(m.route),
    pack_size: clean(m.packSize),
    composition: clean(m.composition),
    atc_code: clean(m.atcCode),
    smpc: clean(m.smpc),
    category: clean(m.category),
    category_missing: Boolean(m.categoryMissing),
    approval_date: toDate(m.approvalDate),
    expiry_date: toDate(m.expiryDate),
    quality_notes: m.qualityNotes ?? [],
    raw: m,
    last_seen_at: now,
    refresh_id: refreshId,
  };
}

// ---------- main ----------
async function main() {
  const file = await latestMedicinesFile();
  const parsed = JSON.parse(await readFile(file, "utf8"));

  // buildMedicines may save a bare list or { ..., medicines: [...] }. Accept both.
  const medicines: Medicine[] = Array.isArray(parsed)
    ? parsed
    : (parsed.medicines ?? parsed.data ?? []);

  // A load that finds almost nothing is broken, not "successful".
  const MIN_EXPECTED = 5000;
  if (!Array.isArray(medicines) || medicines.length < MIN_EXPECTED) {
    console.error(
      `Expected at least ${MIN_EXPECTED} medicines in ${file}, found ${medicines.length ?? 0}.`,
      "Top-level keys:",
      Array.isArray(parsed) ? "(array)" : Object.keys(parsed),
    );
    process.exit(1);
  }
  console.log(`Loading ${medicines.length} medicines from ${file}`);

  // Compare with the last successful load: NAFDAC changes a little each day, not by 10%.
  const { data: last, error: lastError } = await supabase
    .from("data_refreshes")
    .select("medicines_total")
    .eq("status", "success")
    .order("finished_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (lastError) throw lastError;

  const previous = last?.medicines_total ?? 0;
  if (previous > 0 && medicines.length < previous * 0.9) {
    console.error(
      `Only ${medicines.length} medicines, down from ${previous} in the last load (more than 10% drop).`,
      "Probably a broken scrape, so nothing was loaded.",
    );
    process.exit(1);
  }

  // 1. Record that a load has started.
  const { data: refresh, error: startError } = await supabase
    .from("data_refreshes")
    .insert({ status: "running", note: file })
    .select("id")
    .single();
  if (startError) throw startError;
  const refreshId = refresh.id as number;
  const now = new Date().toISOString();

  try {
    // 2. Upsert in batches: insert new products, update existing ones (matched by product_id).
    for (let i = 0; i < medicines.length; i += BATCH_SIZE) {
      const batch = medicines
        .slice(i, i + BATCH_SIZE)
        .map((m) => toRow(m, refreshId, now));
      const { error } = await supabase
        .from("medicines")
        .upsert(batch, { onConflict: "product_id" });
      if (error) throw error;
      console.log(
        `  ${Math.min(i + BATCH_SIZE, medicines.length)} / ${medicines.length}`,
      );
    }

    // 3a. Count what's really in the table, not what we think we sent.
    const { count, error: countError } = await supabase
      .from("medicines")
      .select("*", { count: "exact", head: true });
    if (countError) throw countError;
    if ((count ?? 0) < MIN_EXPECTED) {
      throw new Error(`Only ${count} medicines in the table after loading.`);
    }

    // 3b. Mark the load as successful.
    const { error: finishError } = await supabase
      .from("data_refreshes")
      .update({
        status: "success",
        finished_at: new Date().toISOString(),
        medicines_total: medicines.length,
      })
      .eq("id", refreshId);
    if (finishError) throw finishError;

    console.log(`Done. Load #${refreshId} succeeded.`);
    if (unparsedDates > 0) {
      console.log(
        `Note: ${unparsedDates} dates weren't YYYY-MM-DD, kept in raw only. Examples:`,
        [...unparsedSamples],
      );
    }
  } catch (err) {
    // 4. On any failure, record it, so the app keeps showing the last good load.
    const message = err instanceof Error ? err.message : JSON.stringify(err);
    await supabase
      .from("data_refreshes")
      .update({
        status: "failed",
        finished_at: new Date().toISOString(),
        note: message,
      })
      .eq("id", refreshId);
    console.error(`Load #${refreshId} failed:`, message);
    process.exit(1);
  }
}

main();
