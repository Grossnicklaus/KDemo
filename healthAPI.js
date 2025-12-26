#!/usr/bin/env node
import { setTimeout as sleep } from "node:timers/promises";
const DEFAULT_BASE_URL = "https://assessment.ksensetech.com/api";
const DEFAULT_LIMIT = 20;
const USER_AGENT = "demomed-assessment/1.0 (+node fetch)";
function parseArgs(argv) {
  const out = { baseUrl: DEFAULT_BASE_URL, limit: DEFAULT_LIMIT, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--api-key" || a === "-k") out.apiKey = argv[++i];
    else if (a === "--base-url" || a === "-b") out.baseUrl = argv[++i];
    else if (a === "--limit" || a === "-l") out.limit = Number(argv[++i]);
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--help" || a === "-h") out.help = true;
  }
  if (!out.apiKey) out.apiKey = process.env.DEMOMED_API_KEY;
  if (!Number.isFinite(out.limit) || out.limit < 1) out.limit = DEFAULT_LIMIT;
  if (out.limit > 20) out.limit = 20;
  return out;
}
function usage() {
  return [
    "DemoMed assessment runner",
    "",
    "node demomed.js --api-key <KEY> [--base-url <URL>] [--limit 1-20] [--dry-run]",
    "",
    "Examples:",
    "  node demomed.js --api-key ak_... --limit 20 --dry-run",
    "  DEMOMED_API_KEY=ak_... node demomed.js --limit 20",
  ].join("\n");
}
function isStrictNumberString(s) {
  return typeof s === "string" && /^[+-]?\d+(\.\d+)?$/.test(s.trim());
}
function isStrictIntString(s) {
  return typeof s === "string" && /^[+-]?\d+$/.test(s.trim());
}
function toFloatStrict(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const s = v.trim();
    if (!isStrictNumberString(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function toIntStrict(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isInteger(v) && Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const s = v.trim();
    if (!isStrictIntString(s)) return null;
    const n = Number(s);
    return Number.isInteger(n) && Number.isFinite(n) ? n : null;
  }
  return null;
}
function parseBloodPressure(bp) {
  if (bp === null || bp === undefined || bp === "") return null;
  const s = typeof bp === "string" ? bp.trim() : String(bp).trim();
  const parts = s.split("/");
  if (parts.length !== 2) return null;
  const sysStr = parts[0].trim();
  const diaStr = parts[1].trim();
  if (!sysStr || !diaStr) return null;
  if (!isStrictNumberString(sysStr) || !isStrictNumberString(diaStr)) return null;
  const sys = Number(sysStr);
  const dia = Number(diaStr);
  if (!Number.isFinite(sys) || !Number.isFinite(dia)) return null;
  return { sys, dia };
}
function bpScoreFromReadings(sys, dia) {
  let sysStage = 1;
  if (sys < 120) sysStage = 1;
  else if (sys <= 129) sysStage = 2;
  else if (sys <= 139) sysStage = 3;
  else sysStage = 4;
  let diaStage = 1;
  if (dia < 80) diaStage = 1;
  else if (dia <= 89) diaStage = 3;
  else diaStage = 4;
  return Math.max(sysStage, diaStage);
}
function temperatureScore(tempF) {
  if (tempF <= 99.5) return 0;
  if (tempF <= 100.9) return 1;
  return 2;
}
function ageScore(ageYears) {
  if (ageYears < 40) return 0;
  if (ageYears <= 65) return 1;
  return 2;
}
function normalizePatientId(p) {
  return p?.patient_id ?? p?.patientId ?? p?.patientID ?? p?.id ?? p?.ID ?? null;
}
function extractPatients(json) {
  if (!json) return [];
  if (Array.isArray(json)) return json;
  if (Array.isArray(json.data)) return json.data;
  if (Array.isArray(json.patients)) return json.patients;
  if (Array.isArray(json.results)) return json.results;
  return [];
}
function extractPagination(json) {
  const pg = json?.pagination ?? json?.pageInfo ?? json?.meta?.pagination ?? null;
  if (!pg || typeof pg !== "object") return null;
  const page = Number(pg.page ?? pg.currentPage ?? pg.index ?? NaN);
  const limit = Number(pg.limit ?? pg.pageSize ?? NaN);
  const total = Number(pg.total ?? pg.totalCount ?? NaN);
  const totalPages = Number(pg.totalPages ?? pg.pages ?? NaN);
  const hasNext = pg.hasNext ?? (Number.isFinite(totalPages) && Number.isFinite(page) ? page < totalPages : null);
  const hasPrevious = pg.hasPrevious ?? (Number.isFinite(page) ? page > 1 : null);
  return { page, limit, total, totalPages, hasNext, hasPrevious };
}
async function fetchJsonWithRetry(url, opts, cfg = {}) {
  const {
    maxAttempts = 7,
    baseDelayMs = 450,
    maxDelayMs = 8000,
    jitterMs = 250,
    timeoutMs = 15000,
  } = cfg;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...opts, signal: controller.signal });
      if (res.status === 429 || res.status === 500 || res.status === 503) {
        const retryAfter = res.headers.get("retry-after");
        const retryAfterMs =
          retryAfter && /^[0-9]+$/.test(retryAfter) ? Number(retryAfter) * 1000 : null;
        throw Object.assign(new Error(`Retryable HTTP ${res.status}`), {
          retryable: true,
          status: res.status,
          retryAfterMs,
        });
      }
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw Object.assign(new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`), {
          retryable: false,
          status: res.status,
        });
      }
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        const t2 = text?.trim();
        if (t2 && ((t2.startsWith("{") && t2.endsWith("}")) || (t2.startsWith("[") && t2.endsWith("]")))) {
          return JSON.parse(t2);
        }
        throw new Error(`Non-JSON response (first 200 chars): ${String(text).slice(0, 200)}`);
      }
    } catch (err) {
      lastErr = err;
      const retryable =
        err?.name === "AbortError" ||
        err?.code === "ECONNRESET" ||
        err?.code === "ETIMEDOUT" ||
        err?.retryable === true;
      if (!retryable || attempt === maxAttempts) break;
      const exp = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1)));
      const jitter = Math.floor(Math.random() * jitterMs);
      const waitMs = (err?.retryAfterMs ?? exp) + jitter;
      await sleep(waitMs);
    } finally {
      clearTimeout(t);
    }
  }
  throw lastErr ?? new Error("Unknown fetch failure");
}
async function fetchAllPatients({ baseUrl, apiKey, limit }) {
  const patients = [];
  let page = 1;
  const headers = {
    "x-api-key": apiKey,
    "accept": "application/json",
    "user-agent": USER_AGENT,
  };
  while (true) {
    const url = new URL(`${baseUrl.replace(/\/$/, "")}/patients`);
    url.searchParams.set("page", String(page));
    url.searchParams.set("limit", String(limit));
    const json = await fetchJsonWithRetry(url.toString(), { method: "GET", headers });
    const chunk = extractPatients(json);
    if (chunk.length > 0) patients.push(...chunk);
    const pg = extractPagination(json);
    if (pg?.hasNext === false) break;
    if (Number.isFinite(pg?.totalPages) && Number.isFinite(pg?.page) && pg.page >= pg.totalPages) break;
    if (chunk.length === 0) break;
    if (chunk.length < limit && pg && (pg.hasNext === null || pg.hasNext === undefined)) break;
    page += 1;
    await sleep(200 + Math.floor(Math.random() * 150));
  }
  return patients;
}
function buildAlertLists(patients) {
  const highRisk = new Set();
  const fever = new Set();
  const dataQuality = new Set();
  for (let idx = 0; idx < patients.length; idx++) {
    const p = patients[idx] ?? {};
    const id = normalizePatientId(p);
    if (!id) {
      continue;
    }
    let dq = false;
    const bpRaw = p.blood_pressure ?? p.bloodPressure ?? p.bp ?? null;
    const bp = parseBloodPressure(bpRaw);
    const bpPts = bp ? bpScoreFromReadings(bp.sys, bp.dia) : (dq = true, 0);
    const tempRaw = p.temperature ?? p.temp ?? p.temperature_f ?? null;
    const temp = toFloatStrict(tempRaw);
    const tempPts = temp === null ? (dq = true, 0) : temperatureScore(temp);
    const ageRaw = p.age ?? p.age_years ?? null;
    const age = toIntStrict(ageRaw);
    const agePts = age === null ? (dq = true, 0) : ageScore(age);
    const total = bpPts + tempPts + agePts;
    if (total >= 5) {
      highRisk.add(String(id));
    }
    if (temp !== null && temp >= 99.6) {
      fever.add(String(id));
    }
    if (dq) {
      dataQuality.add(String(id));
    }
  }
  const sortIds = (arr) =>
    Array.from(new Set(arr)).sort((a, b) => String(a).localeCompare(String(b)));
  return {
    high_risk_patients: sortIds(Array.from(highRisk)),
    fever_patients: sortIds(Array.from(fever)),
    data_quality_issues: sortIds(Array.from(dataQuality)),
  };
}
async function submitAssessment({ baseUrl, apiKey, payload }) {
  const url = `${baseUrl.replace(/\/$/, "")}/submit-assessment`;
  const headers = {
    "x-api-key": apiKey,
    "content-type": "application/json",
    "accept": "application/json",
    "user-agent": USER_AGENT,
  };
  return await fetchJsonWithRetry(
    url,
    { method: "POST", headers, body: JSON.stringify(payload) },
    { maxAttempts: 5, baseDelayMs: 600, timeoutMs: 20000 }
  );
}
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.apiKey) {
    console.log(usage());
    process.exit(args.apiKey ? 0 : 2);
  }
  const baseUrl = args.baseUrl || DEFAULT_BASE_URL;
  const patients = await fetchAllPatients({
    baseUrl,
    apiKey: args.apiKey,
    limit: args.limit,
  });
  const payload = buildAlertLists(patients);
  console.log(JSON.stringify(payload, null, 2));
  if (args.dryRun) return;
  const res = await submitAssessment({ baseUrl, apiKey: args.apiKey, payload });
  console.log("\nSubmission response:");
  console.log(JSON.stringify(res, null, 2));
}
main().catch((err) => {
  console.error("❌ Failed:", err?.message ?? err);
  process.exit(1);
});
