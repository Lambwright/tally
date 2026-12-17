// tally-worker
//
// One `submissions` row per emailed Employee Expense Form; many `line_items`
// (one per expense row); many `receipts` (one per attachment). TALLY parses the
// form PDF into line items, parses each receipt, matches lines to receipts, and
// derives the net (pre-tax) amount per line from the matched receipt. On approval
// a form becomes one Procore Direct Cost header + one line item per expense row.
//
// Routes:
//   POST   /intake                              (X-Tally-Service-Key) PA forwards one email + attachments;
//                                               returns 201 fast, parses the form + receipts in the background
//   POST   /submissions/upload                  (Einbau ID) same pipeline as /intake, for files dropped in the app
//   PATCH  /submissions/:id                     (Einbau ID) { expense_id?, employee_name?, project_number? } header corrections
//   DELETE /submissions/:id                     (Einbau ID) hard-delete (cascade + R2 cleanup) — frees the Expense ID
//   DELETE /submissions/:id/receipts/:receiptId (Einbau ID) remove one attachment (unmatches any line it backed)
//   POST   /submissions/:id/reparse             (Einbau ID) re-run the Claude parse against the already-stored attachments
//   POST   /submissions/:id/parse               (Einbau ID, also the submitter on their own row) run the first / a stalled parse inside the request, with live progress
//   GET    /submissions?status=                 (Einbau ID) queue list — per-form summary
//   GET    /submissions/:id                     (Einbau ID) { submission, line_items[], receipts[] }
//   GET    /submissions/:id/receipt?key=        (Einbau ID) stream an attachment from R2 (private bucket)
//   GET    /submissions/:id/cost-codes          (Einbau ID) project WBS codes + per-category defaults
//   POST   /submissions/:id/lines               (Einbau ID) add a line by hand
//   PATCH  /submissions/:id/lines/:lineId       (Einbau ID) edit a line { line_date?, description?, category?, gross_amount?, net_amount?, cost_code?, tax_code? }
//   DELETE /submissions/:id/lines/:lineId       (Einbau ID) remove a line
//   POST   /submissions/:id/lines/:lineId/match (Einbau ID) { receipt_id } -> attach a receipt, recompute net
//   POST   /submissions/:id/lines/:lineId/unmatch (Einbau ID) detach the receipt
//   POST   /submissions/:id/lines/:lineId/receipt-override (TALLY admin with the receipt_override tool permission) { override } waive the receipt requirement on one line
//   POST   /submissions/:id/approve[?dryRun=1]  (Einbau ID) build 1 DC header + N line items, post at net
//   POST   /submissions/:id/retry-attachments   (Einbau ID) re-upload the form + receipts to an already-created DC
//   POST   /submissions/:id/request-revision    (Einbau ID) { note } -> needs_revision + a copy-ready reply
//   POST   /submissions/:id/reject              (Einbau ID) { reason } -> rejected
//   GET    /me                                   (Einbau ID) { username, displayName, isReviewer, isPmSubmitter, isPmApprover, canOverrideReceipt }
//   GET    /projects                            (Einbau ID) cached active-project list
//   GET    /company-users                       (Einbau ID) live Procore company user list, for the employee picker
//   GET    /export?from=&to=&status=            (Einbau ID, reviewer) CSV, one row per line item -- payroll/period export
//
// Access: user.appRoles.TALLY from auth-worker -- 'admin' (reviewer + approver),
// 'submitter' (own expenses only), anything else -> 403. (No username lists in TALLY.)
// See resolveTier. Nobody approves their own expense (selfApprovalReason).
//
// PM self-serve: a submitter hits the same /submissions/upload with no PDF
// form; the row gets origin='pm_direct' and is scoped to their own view
// everywhere. Its Approve is blocked until an admin does it -- same Procore
// write, just gated.
//   POST   /admin/refresh-projects              (Einbau ID, admin) refresh projects_cache now
//   GET    /admin/procore-probe?path=           (Einbau ID, admin) proxy an arbitrary Procore GET (diagnostic)
//   scheduled (cron 0 */6 * * *)                refresh projects_cache from Procore
//
// Secrets: DATABASE_URL, ANTHROPIC_API_KEY, TALLY_SERVICE_KEY, PROCORE_CLIENT_ID, PROCORE_CLIENT_SECRET
//
// Design notes:
//  - Power Automate does intake ONLY. All parsing / validation / storage / the
//    Procore write live here.
//  - Claude is an accelerator, never a dependency: if the form parse fails, the
//    submission still lands (flag `claude_failed` / `form_parse_failed`) and the
//    reviewer builds the lines and matches receipts by hand.
//  - Claude reads the gross + tax printed on each receipt. FALLBACK_TAX_RATES is
//    a last resort for receipts that don't itemize tax — anything derived from it
//    is flagged `tax_estimated`.
//  - Procore receives the NET (pre-tax) amount. Tax is applied downstream in NetSuite.

import { neon } from "@neondatabase/serverless";
import { buildExpenseFormPdf, buildFormFromTemplate, TEMPLATE_KEY, mdy, expenseIdFor, torontoDate, GENERATED_FORM_NOTE } from "./expenseForm.js";
import {
  CATEGORY_TO_WBS_CODE,
  DIRECTCOST_VERIFIED,
  dedupToken,
  missingLineItems,
  isoDate,
  resolveWbsFromCodes,
  budgetedCodes,
  compareCodes,
  buildDirectCostHeader,
  buildDirectCostLineItem,
  listProjectWbsCodes,
  resolveWbsCodeId,
} from "./procore-directcost.js";

// Proven working on this Anthropic key in scout-worker. Bump when the suite moves.
const VISION_MODEL = "claude-sonnet-4-6";

// The two Procore stages that count as "not active" — identical to punch-worker's
// Stage Enforcer, on purpose.
const INACTIVE_STAGES = new Set(["On Hold", "Completed and Invoiced"]);

const LOW_CONFIDENCE_THRESHOLD = 0.75;
const MAX_RECEIPTS = 40; // receipts per submission (files are read FILE_BATCH at a time, so this just bounds the work)
const MAX_FILES = 40;

// The six columns on Einbau's Employee Expense Form.
const CATEGORIES = new Set(["parking", "materials", "fuel", "mileage", "per_diem", "other"]);
// Flat claim: no receipt, net = gross, no tax (per diem = daily allowance, mileage = km*rate).
const NO_RECEIPT_CATEGORIES = new Set(["per_diem", "mileage"]);
// Location should sit near the job site — applied only to these.
const SITE_TIED_CATEGORIES = new Set(["fuel", "parking", "per_diem", "mileage"]);

function normalizeCategory(raw) {
  const c = (raw || "").toLowerCase().trim().replace(/\s+/g, "_");
  const aliases = { gas: "fuel", fuel_$: "fuel", material: "materials", "per-diem": "per_diem", perdiem: "per_diem" };
  const mapped = aliases[c] || c;
  return CATEGORIES.has(mapped) ? mapped : "other";
}

// FALLBACK ONLY. Combined sales-tax rate (%) to back a net out of a gross when a
// receipt doesn't itemize tax. Province-level; deliberately coarse; always flagged.
const FALLBACK_TAX_RATES = {
  AB: 5, BC: 12, MB: 12, NB: 15, NL: 15, NS: 15, NT: 5,
  NU: 5, ON: 13, PE: 15, QC: 14.975, SK: 11, YT: 5,
};

// Category-specific exceptions to the blanket province rate above — CONFIRMED
// (Ben, 2026-09-17): BC exempts fuel from PST, so only GST (5%) applies there,
// not the province's combined 12%.
const FALLBACK_TAX_RATE_OVERRIDES = {
  BC: { fuel: 5 },
};

function fallbackTaxRate(province, category) {
  const override = FALLBACK_TAX_RATE_OVERRIDES[province]?.[category];
  return override != null ? override : FALLBACK_TAX_RATES[province] ?? null;
}

// province -> Procore tax_code_id, from the PROCORE_TAX_CODE_IDS var (JSON
// object string). CONFIRMED (Ben, 2026-09-16) off the Direct Cost line item's
// own Tax Code select options — all 13 provinces/territories mapped. A
// province missing from the map just means TALLY omits tax_code_id for it and
// flags the submission, not a guess at the id.
function taxCodeIdForProvince(env, province) {
  if (!province) return null;
  let map;
  try {
    map = JSON.parse(env.PROCORE_TAX_CODE_IDS || "{}");
  } catch {
    map = {};
  }
  return map[province] || null;
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*", // tighten to the GitHub Pages origin once live
    "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Tally-Service-Key",
    "Access-Control-Expose-Headers": "X-Refreshed-Token",
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}

function stripHtml(text) {
  if (!text) return "";
  return text
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// Fields /intake reads out of a JSON body — anchors for the salvage scan below
// (Power Automate often sends JSON that won't JSON.parse because raw HTML / quotes
// leak unescaped into string values).
const INTAKE_STRING_FIELDS = [
  "subject", "from", "body", "expense_id", "invoice_number",
  "employee_name", "employee_email", "province", "project_number",
];

function salvageByFieldBoundaries(raw) {
  const positions = [];
  for (const field of INTAKE_STRING_FIELDS) {
    const re = new RegExp(`"${field}"\\s*:\\s*"`, "g");
    let m;
    while ((m = re.exec(raw))) {
      positions.push({ field, keyStart: m.index, valueStart: m.index + m[0].length });
    }
  }
  if (positions.length === 0) return null;
  positions.sort((a, b) => a.valueStart - b.valueStart);

  const result = {};
  for (let i = 0; i < positions.length; i++) {
    const { field, valueStart } = positions[i];
    const nextKeyStart = i + 1 < positions.length ? positions[i + 1].keyStart : raw.length;
    let value = raw.slice(valueStart, nextKeyStart);
    value = value.replace(/[\s,}]*$/, "");
    if (value.endsWith('"')) value = value.slice(0, -1);
    value = value
      .replace(/\\r/g, "\r").replace(/\\n/g, "\n").replace(/\\t/g, "\t")
      .replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    result[field] = value;
  }
  return result.subject || result.body ? result : null;
}

async function parseBody(request) {
  const raw = await request.text();
  try {
    return JSON.parse(raw);
  } catch (e) {
    const salvaged = salvageByFieldBoundaries(raw);
    if (salvaged) return salvaged;
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch (e2) {
        /* fall through */
      }
    }
    throw new Error(`Could not parse request body: ${raw.slice(0, 200)}`);
  }
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

const NO_TALLY_ACCESS = "You don't have access to TALLY. Ask your administrator.";

// Turns an auth-worker user object (from /auth/verify) into TALLY's permission flags. Pure, no I/O,
// so it's unit-tested. Everything comes from HELM (auth-worker/README.md, "Role matrix"): appRoles.TALLY is
//   'admin'     -> reviewer + approver of everything (incl. PM-submitted expenses)
//   'submitter' -> submits own expenses, sees only their own
//   anything else (no_access, 'access', missing key, unrecognised) -> denied. There are no username
//   lists in TALLY any more: who is who is managed in HELM.
// `apps` fails closed: missing / non-array counts as [] (no access).
function resolveTier(user) {
  const denied = (reason) => ({ ok: false, status: 403, reason });
  const apps = Array.isArray(user?.apps) ? user.apps : [];
  if (!apps.includes("TALLY")) return denied(NO_TALLY_ACCESS);

  const level = user.appRoles && typeof user.appRoles === "object" ? user.appRoles.TALLY : undefined;
  if (level === "admin") return { ok: true, isReviewer: true, isPmSubmitter: false, isPmApprover: true, level };
  if (level === "submitter") return { ok: true, isReviewer: false, isPmSubmitter: true, isPmApprover: false, level };
  return denied(NO_TALLY_ACCESS);
}

// The visitor's details for auth-worker's own failed-verify rows (a service-binding call carries no IP of its
// own). Only on /auth/verify; empty ones are left out.
function visitorHeaders(request) {
  const cf = request.cf || {};
  const h = {
    "X-Einbau-Client-IP": request.headers.get("CF-Connecting-IP"),
    "X-Einbau-Client-Country": cf.country,
    "X-Einbau-Client-City": cf.city,
    "X-Einbau-Client-Org": cf.asOrganization,
    "X-Einbau-Client-UA": (request.headers.get("User-Agent") || "").slice(0, 200),
  };
  return Object.fromEntries(Object.entries(h).filter(([, v]) => v));
}

async function requireLogin(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return { ok: false, reason: "No session token was sent with the request." };
  try {
    // Service binding, not a public fetch — a Worker calling another Worker's
    // *.workers.dev URL directly is blocked with Cloudflare error 1042.
    const res = await env.AUTH_WORKER.fetch("https://auth.ben-a90.workers.dev/auth/verify", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Einbau-App": "TALLY", ...visitorHeaders(request) },
      body: "{}",
    });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => "(no body)");
      return { ok: false, reason: `auth-worker rejected the verify call (HTTP ${res.status}): ${bodyText.slice(0, 200)}` };
    }
    const data = await res.json();
    if (!data.valid) return { ok: false, reason: "Session is invalid or expired — please log in again." };
    if (!data.user) return { ok: false, reason: "auth-worker returned no user for this session." };

    const tier = resolveTier(data.user);
    if (!tier.ok) return { ...tier, username: data.user.username };
    return { ...tier, user: data.user, refreshedToken: data.refreshedToken || null };
  } catch (e) {
    return { ok: false, reason: `Couldn't reach auth-worker: ${e.message}` };
  }
}

// What a submitter-only user may NOT do on their own row. Review and anything
// that writes to Procore is admin-only; and once an expense is approved it's
// frozen for them. Returns { status, error, detail } or null.
const SUBMITTER_BLOCKED_ACTIONS = new Set(["approve", "reject", "request-revision", "reparse", "retry-attachments", "redraw-form"]);
function submitterDenial(method, seg, status) {
  if (method === "POST" && SUBMITTER_BLOCKED_ACTIONS.has(seg)) {
    return { status: 403, error: "forbidden", detail: "Only admins can do that." };
  }
  if (method !== "GET" && status === "approved") {
    return { status: 409, error: "already_approved", detail: "This expense is already approved — it can't be changed." };
  }
  return null;
}

// Ben's rule: nobody approves their own expense, admins included. Returns why
// this approver is blocked, or null. Either of these matching blocks it:
//  (a) the name Claude read off the form is the approver's name
//      (form_employee_name),
//  (b) the employee name currently on the submission — the one the Procore push
//      tags — is the approver's name (so renaming the employee away from
//      yourself to dodge (a) still trips (a)).
// Names compare case- and whitespace-insensitively against displayName and
// "firstName lastName". The email sender never counts, and neither does any
// email address: the employee form has no email field, and a forwarded form
// says who it belongs to by name.
function selfApprovalReason(user, sub) {
  const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
  const myNames = new Set(
    [user?.displayName, `${user?.firstName || ""} ${user?.lastName || ""}`].map(norm).filter(Boolean)
  );

  if (norm(sub?.form_employee_name) && myNames.has(norm(sub.form_employee_name))) {
    return "the employee on the form is you";
  }
  if (norm(sub?.employee_name) && myNames.has(norm(sub.employee_name))) {
    return "the employee on this expense is you";
  }
  return null;
}

// "Whose expense is this?" for a general user: the ones they created, plus the ones where THEY are the employee,
// even when it came in by email or somebody else submitted it for them. Matched by name (the same names-only rule as
// the self-approval check, case and spacing ignored) or by the Procore user id HELM links to them / the one picked
// in the employee dropdown. No migration: it works on expenses that already exist.
const normName = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
function viewerIdentity(user) {
  const names = [...new Set([user?.displayName, `${user?.firstName || ""} ${user?.lastName || ""}`].map(normName).filter(Boolean))];
  return { username: String(user?.username || "").toLowerCase(), names, procoreId: positiveInt(user?.fields?.procoreUser?.id) };
}
function isAboutViewer(viewer, sub) {
  if (!viewer || !sub) return false;
  const emp = [normName(sub.employee_name), normName(sub.form_employee_name)].filter(Boolean);
  if (emp.some((n) => viewer.names.includes(n))) return true;
  return !!viewer.procoreId && Number(sub.employee_procore_id) === viewer.procoreId;
}

function isServiceCaller(request, env) {
  const key = request.headers.get("X-Tally-Service-Key");
  return Boolean(key) && Boolean(env.TALLY_SERVICE_KEY) && key === env.TALLY_SERVICE_KEY;
}

// ---------------------------------------------------------------------------
// DB
// ---------------------------------------------------------------------------

function sqlFor(env) {
  return neon(env.DATABASE_URL);
}

// ---------------------------------------------------------------------------
// Claude — parse the form PDF + all receipts in one call
// ---------------------------------------------------------------------------

function extractJSON(text) {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`No JSON object found in Claude's response: ${text.slice(0, 200)}`);
  return JSON.parse(match[0]);
}

// One reader for every way an expense arrives (email, app upload, with or without the
// Einbau form). Nothing is decided by the sender: Claude looks at each FILE and says
// whether it is the expense form, one receipt, or several receipts (a photo of five
// parking stubs, a PDF of six invoices), and TALLY keeps one receipt record per
// receipt — several records may point at the same stored file.
const READ_PROMPT = `You are given one or more FILES, each labelled "FILE <n>:" (n starts at 0). Nobody has told you what they are. Each file is one of:
 - the Einbau "Employee Expense Form" (normally at most one, usually a PDF),
 - a single receipt or invoice,
 - several receipts or invoices in one file (a photo of a handful of parking stubs, a PDF holding a month of invoices, a long statement of separate charges),
 - something else (a cover note, a blank page) — ignore it.

Return ONLY a JSON object, no prose, no markdown fences:
{
  "form": null | {
    "file": number,                     // which FILE is the form
    "expense_id": string | null,        // the "Expense ID" field, format DDMMYY-JJJJJ-EEEE
    "employee_name": string | null,     // the "Name" field — the EMPLOYEE this expense belongs to, not whoever emailed/forwarded it
    "project_number": string | null,    // format YYYY_NNNN
    "province": string | null,          // 2-letter code (ON, QC, BC, AB, ...)
    "date_authorized": "YYYY-MM-DD" | null, // the "For Office Use Only" block's "Date Authorized" field, only if actually filled in
    "line_items": [
      { "row": number,                  // 1-based row order on the form
        "date": "YYYY-MM-DD" | null,
        "description": string,
        "category": "parking" | "materials" | "fuel" | "mileage" | "per_diem" | "other",
        "gross": number }               // amount entered in that column (tax-in)
    ]
  },
  "receipts": [                         // ONE entry per separate receipt/invoice, in the order you meet them
    { "file": number,                   // which FILE it is in
      "label": string | null,           // only when its file holds several: e.g. "3 of 5 - Green P, Sep 3"
      "pages": [number, number] | null, // PDFs: first and last page (1-based) of THIS receipt within its file, e.g. [5, 5] or [6, 8]; null for photos
      "vendor": string | null,
      "date": "YYYY-MM-DD" | null,
      "subtotal": number | null,        // pre-tax amount as printed
      "tax_lines": [ { "label": string, "amount": number } ],  // each printed tax line; [] if none
      "gross": number | null,           // total charged
      "currency": "CAD" | "USD" | string | null,
      "category": "parking" | "materials" | "fuel" | "other",  // what was bought
      "description": string,            // vendor + what it was for, short
      "confidence": number }            // 0..1 in the numbers above
  ],
  "matches": [
    { "row": number, "receipt_index": number | null, "confidence": number }
    // only when there is a form: best guess which receipts[] entry (0-based position in the
    // array above) backs each form row — amount first, then vendor vs the row description,
    // then date. null if unsure. mileage / per_diem never have one.
  ]
}

Rules:
- Read numbers exactly as printed. Never infer tax that isn't shown.
- A multi-page invoice is ONE receipt (use its overall total and tax lines), not one per page; its "pages" span all of its pages. Ignore $0.00 usage rows.
- Separate invoices/receipts inside one file are SEPARATE receipts entries, each with its own subtotal, tax and total.
- Form rows: one line_item per row the employee filled in — the amount is in exactly one of the six category columns (Parking $, Materials $, Fuel $, Mileage (KM), Per Diem $, Other $). IGNORE the "For Office Use Only" block (Subtotal / Net Total / Expense Total) and the "Authorized By" / "Date Authorized" fields.
- No form among the files: "form" is null.
- A receipt is never dated after today. Parking stubs' stamps usually print year, month, day: "26DEC08" is 2026-12-08, not the 26th. If the day itself is smudged, overprinted or missing, "date" is null: never put the year or another number in its place.
- A handwritten amount you are not certain of (0 / 6 / 8, 1 / 7): give your best reading and set "confidence" below 0.6.
- If a receipt is unreadable, still include its entry with nulls and confidence 0.`;

// Used when the files had to be read in several calls: the receipts are already read,
// so matching them to the form's rows needs only their text, not the images again.
const MATCH_PROMPT = `Above: the rows of an Einbau expense form (FORM ROWS) and the receipts read from its attachments (RECEIPTS, each with its "id"). Match each form row to the receipt that backs it: amount first, then vendor vs the row description, then date. A receipt backs at most one row. Leave a row out if unsure; mileage and per_diem rows never have a receipt.

Return ONLY a JSON object, no prose: { "matches": [ { "row": number, "receipt_index": number, "confidence": number } ] } — receipt_index is the receipt's "id".`;

function attBlock(a) {
  const b64 = String(a.base64 || "").replace(/^data:[^,]+,/, "").replace(/\s/g, "");
  if ((a.contentType || "").toLowerCase().includes("pdf")) {
    return { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } };
  }
  let mt = (a.contentType || "image/jpeg").toLowerCase();
  if (!/^image\/(jpe?g|png|gif|webp)$/.test(mt)) mt = "image/jpeg";
  return { type: "image", source: { type: "base64", media_type: mt, data: b64 } };
}

// [first, last] page numbers Claude gave for a receipt in a PDF -> { ps, pe }, or nulls when absent/invalid.
function pageRange(pages) {
  // Claude is asked for [first, last], but be forgiving: 5, "5", "5-7", [5], [5, 7], { start, end }
  const nums = [];
  const add = (v) => {
    if (typeof v === "number") nums.push(v);
    else if (typeof v === "string") for (const m of v.matchAll(/\d+/g)) nums.push(Number(m[0]));
    else if (Array.isArray(v)) v.forEach(add);
    else if (v && typeof v === "object") { add(v.start ?? v.first ?? v.from); add(v.end ?? v.last ?? v.to); }
  };
  add(pages);
  if (!nums.length) return { ps: null, pe: null };
  const first = Math.trunc(nums[0]);
  const last = Math.trunc(nums[nums.length - 1]);
  if (!(first >= 1) || !(last >= first)) return { ps: null, pe: null };
  return { ps: first, pe: last };
}

// Projects that should never show up in the project picker: Procore's project templates
// (no project number, "Template" in the name) and the per-region "AVAILABILITY" placeholders.
// Only the picker is filtered. Overhead projects people really expense to (Einbau Headquarters,
// the vans, the offices) stay, and an expense that already names one still validates normally.
function isPickableProject(p) {
  const number = String(p?.project_number || "").trim();
  const name = String(p?.name || "");
  if (!number) return false;
  if (/template/i.test(name) || /template/i.test(number)) return false;
  if (/availability/i.test(name) || /availability/i.test(number)) return false;
  return true;
}

// One call to Claude -> parsed JSON.
async function callClaude(env, content) {
  const body = JSON.stringify({ model: VISION_MODEL, max_tokens: 4096, messages: [{ role: "user", content }] });
  const key = env.ANTHROPIC_API_KEY || "";
  const send = () => fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body,
  });

  // A dropped connection never reaches Anthropic, so one retry is safe. If it still
  // fails, say what actually happened — the bare "Network connection lost" hid
  // whether it was the key, the payload, or the network. Key checks are booleans
  // and a length only; the key itself is never logged.
  let res;
  try {
    try {
      res = await send();
    } catch (first) {
      await new Promise((r) => setTimeout(r, 1000));
      res = await send();
    }
  } catch (e) {
    const keyShape = !key ? "missing"
      : /\s/.test(key) ? "contains whitespace"
      : /[^\x21-\x7e]/.test(key) ? "contains a non-ASCII character"
      : key.startsWith("sk-ant-") ? `looks well-formed (${key.length} chars)` : `doesn't start with sk-ant- (${key.length} chars)`;
    const detail = `${e.name || "Error"}: ${e.message}${e.cause ? ` (cause: ${e.cause.message || e.cause})` : ""} — request ${Math.round(body.length / 1024)} KB, API key ${keyShape}`;
    console.error("anthropic fetch failed:", detail);
    throw new Error(`couldn't reach the Anthropic API (${detail})`);
  }
  // Rate-limited or overloaded (429 / 5xx / 529): wait and try again — these are temporary.
  // Honours Retry-After, else 2s, 5s, 12s.
  for (const wait of [2000, 5000, 12000]) {
    if (res.ok || ![429, 500, 502, 503, 504, 529].includes(res.status)) break;
    const ra = Number(res.headers.get("retry-after"));
    await new Promise((r) => setTimeout(r, Number.isFinite(ra) && ra > 0 ? Math.min(ra, 20) * 1000 : wait));
    res = await send();
  }
  if (!res.ok) throw new Error(`Anthropic API error: ${res.status} ${await res.text()}`);
  const data = await res.json();
  const tb = (data.content || []).find((b) => b.type === "text");
  if (!tb) throw new Error("Anthropic returned no text block");
  return extractJSON(tb.text.replace(/```json|```/g, "").trim());
}

// Files go to Claude FILE_BATCH at a time (one reply is capped at 4096 tokens, and a
// bundle can be a dozen invoices), the batches run side by side, and the answers are
// stitched together with global file numbers and receipt positions. A failing batch
// fails the whole parse — a silent partial result would look complete.
const FILE_BATCH = 3;
const EMPTY_FORM = { file: null, expense_id: null, employee_name: null, project_number: null, province: null, date_authorized: null, line_items: [] };

// atts: [{ base64, contentType }] — every stored file, in a stable order.
// returns { form: {...EMPTY_FORM shape} | null, receipts: [{ file, ...}], matches: [{ row, receipt_index, confidence }] }
async function readAttachments(env, atts, onProgress = null) {
  const batches = [];
  for (let i = 0; i < atts.length; i += FILE_BATCH) batches.push(atts.slice(i, i + FILE_BATCH));

  let batchesDone = 0;
  const results = await Promise.all(batches.map((batch) => {
    const content = [];
    batch.forEach((a, i) => {
      content.push({ type: "text", text: `FILE ${i}:` });
      content.push(attBlock(a));
    });
    content.push({ type: "text", text: `Today is ${torontoDate()}.\n\n${READ_PROMPT}` });
    return callClaude(env, content).then((r) => {
      batchesDone += 1;
      if (onProgress) Promise.resolve(onProgress({ phase: "reading", done: batchesDone, total: batches.length })).catch(() => {});
      return r;
    });
  }));
  if (onProgress) await Promise.resolve(onProgress({ phase: "reading", done: batches.length, total: batches.length })).catch(() => {});

  let form = null;
  const receipts = [];
  const matches = [];
  results.forEach((r, bi) => {
    const fileOffset = bi * FILE_BATCH;
    (Array.isArray(r?.receipts) ? r.receipts : []).forEach((rc) => receipts.push({ ...rc, file: (Number(rc.file) || 0) + fileOffset }));
    // the form with the most rows wins if more than one file claims to be it
    if (r?.form && (!form || (r.form.line_items || []).length > (form.line_items || []).length)) {
      form = { ...EMPTY_FORM, ...r.form, file: (Number(r.form.file) || 0) + fileOffset };
      if (batches.length === 1) matches.push(...(Array.isArray(r.matches) ? r.matches : []));
    }
  });

  // Several calls: the form's rows and the receipts were read apart, so match them from text.
  if (batches.length > 1 && form && (form.line_items || []).length && receipts.length) {
    try {
      const rows = form.line_items.map((l) => ({ row: l.row, date: l.date, description: l.description, category: l.category, gross: l.gross }));
      const summaries = receipts.map((rc, id) => ({ id, vendor: rc.vendor, date: rc.date, subtotal: rc.subtotal, gross: rc.gross, description: rc.description }));
      const m = await callClaude(env, [
        { type: "text", text: `FORM ROWS:\n${JSON.stringify(rows)}\n\nRECEIPTS:\n${JSON.stringify(summaries)}` },
        { type: "text", text: MATCH_PROMPT },
      ]);
      matches.push(...(Array.isArray(m?.matches) ? m.matches : []));
    } catch (e) {
      // not fatal: the amount/vendor/date matcher still runs without Claude's hints
      console.error("match call failed:", e && e.message);
    }
  }
  return { form, receipts, matches };
}

// ---------------------------------------------------------------------------
// Procore
// ---------------------------------------------------------------------------

async function getProcoreToken(env) {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: env.PROCORE_CLIENT_ID,
    client_secret: env.PROCORE_CLIENT_SECRET,
  });
  const res = await fetch("https://login.procore.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error(`Procore token request failed: ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}

// How long to wait out a 429, from Procore's x-rate-limit-reset (epoch seconds); 5 s when it isn't sent.
function rateLimitWaitMs(res) {
  const resetAt = Number(res.headers?.get?.("x-rate-limit-reset"));
  return Number.isFinite(resetAt) && resetAt > 0 ? Math.max(1500, resetAt * 1000 - Date.now() + 500) : 5000;
}

// fetch() for the Uploads API and the attachment PATCH (they don't go through procoreFetch): waits out a
// short-window 429 and retries, otherwise hands back whatever Procore answered.
async function fetchWith429Retry(url, init) {
  let res;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(url, init);
    if (res.status !== 429 || attempt >= 3) return res;
    const wait = rateLimitWaitMs(res);
    if (wait > RATE_WAIT_MAX_MS) return res;
    await new Promise((r) => setTimeout(r, wait));
  }
}

// Every line item on one Direct Cost. The Direct Cost's own GET does NOT include its lines (only a
// line_items_count); they come from this nested list.
async function listDirectCostLines(env, token, projectId, dcId) {
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const rows = await procoreFetch(env, token, `/rest/v1.0/projects/${projectId}/direct_costs/${dcId}/line_items?per_page=100&page=${page}`);
    if (!Array.isArray(rows) || !rows.length) break;
    all.push(...rows);
    if (rows.length < 100) break;
  }
  return all;
}

// Procore allows a short burst (25 requests, a few seconds to a minute) and 600 an hour per app
// (PROCORE-RATE-LIMITS.md). A 429 whose reset is only seconds away is the short window: wait it out and
// retry (a refused request can't have done anything, so retrying even a POST is safe). If the reset is
// further off it is the hourly limit: fail fast with a clear message rather than make a person wait.
const RATE_WAIT_MAX_MS = 25000;
async function procoreFetch(env, token, path, { method = "GET", body } = {}) {
  let res, text;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${env.PROCORE_API_BASE}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "Procore-Company-Id": env.PROCORE_COMPANY_ID,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    text = await res.text();
    if (res.status !== 429) break;
    const waitMs = rateLimitWaitMs(res);
    if (attempt >= 3 || waitMs > RATE_WAIT_MAX_MS) {
      const err = new Error(`Procore is rate-limiting TALLY right now (${method} ${path}). ${waitMs > RATE_WAIT_MAX_MS ? `It resets in about ${Math.ceil(waitMs / 60000)} min.` : "Try again in a minute."}`);
      err.status = 429;
      err.body = { rateLimited: true };
      throw err;
    }
    await new Promise((r) => setTimeout(r, waitMs));
  }
  const parsed = text ? JSON.parse(text) : { success: res.ok, status: res.status };
  if (!res.ok) {
    const err = new Error(`Procore ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    err.body = parsed;
    throw err;
  }
  return parsed;
}

// Attach files to a Direct Cost — CHANGED 2026-09-17 after the old single-POST
// "/direct_costs/{id}/attachments" endpoint 404'd on live Procore. Replaced with
// Procore's documented two-step Uploads flow (developers.procore.com/documentation/
// tutorial-uploads): create an upload record, PUT the bytes to the storage URL it
// hands back, then reference the resulting uuid(s). The create-upload and
// storage-PUT steps are confirmed from Procore's own docs; what's NOT yet
// confirmed against a live Direct Cost is the final association step — Procore's
// example for this is a different resource (meeting_topics, `item.upload_ids`),
// so if THIS step throws, that's the one to probe/report back on.
async function procoreCreateAndUploadFile(env, token, projectId, { bytes, contentType, filename }) {
  const createRes = await fetchWith429Retry(`${env.PROCORE_API_BASE}/rest/v1.1/projects/${projectId}/uploads`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "Procore-Company-Id": env.PROCORE_COMPANY_ID,
    },
    body: JSON.stringify({ response_filename: filename, response_content_type: contentType || "application/octet-stream" }),
  });
  const createText = await createRes.text();
  if (!createRes.ok) {
    const err = new Error(`Procore create-upload POST -> ${createRes.status}: ${createText.slice(0, 300)}`);
    err.status = createRes.status;
    throw err;
  }
  const upload = createText ? JSON.parse(createText) : {};
  if (!upload.url || !upload.uuid) {
    throw new Error(`Procore create-upload returned no url/uuid: ${createText.slice(0, 300)}`);
  }

  // Storage-service leg — no Procore auth, whatever fields it hands back.
  const storageForm = new FormData();
  for (const [k, v] of Object.entries(upload.fields || {})) storageForm.append(k, v);
  storageForm.append("file", new Blob([bytes], { type: contentType || "application/octet-stream" }), filename);
  const storageRes = await fetch(upload.url, { method: "POST", body: storageForm });
  if (!storageRes.ok) {
    const text = await storageRes.text().catch(() => "");
    const err = new Error(`Procore storage upload -> ${storageRes.status}: ${text.slice(0, 300)}`);
    err.status = storageRes.status;
    throw err;
  }
  return upload.uuid;
}

// Associate already-uploaded file(s) with a Direct Cost in ONE call — batched
// so a second file's association doesn't blow away the first (upload_ids reads
// as a set-the-list field on PATCH, not an append).
async function procoreAttachUploadsToDirectCost(env, token, projectId, directCostId, uploadIds) {
  const res = await fetchWith429Retry(`${env.PROCORE_API_BASE}/rest/v1.0/projects/${projectId}/direct_costs/${directCostId}`, {
    method: "PATCH",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "Procore-Company-Id": env.PROCORE_COMPANY_ID,
    },
    body: JSON.stringify({ item: { upload_ids: uploadIds } }),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`Procore attach-uploads PATCH -> ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return text ? JSON.parse(text) : {};
}

// How many files the Direct Cost shows. Procore can answer 200 to an attach and still not link the files, so
// every attach is checked by reading this back.
async function directCostAttachmentCount(env, token, projectId, directCostId) {
  const dc = await procoreFetch(env, token, `/rest/v1.0/projects/${projectId}/direct_costs/${directCostId}`).catch(() => null);
  const n = Number(dc?.attachments_count ?? (Array.isArray(dc?.attachments) ? dc.attachments.length : NaN));
  return Number.isFinite(n) ? n : null;
}

// Strategy 1 (Procore's documented way): update the Direct Cost with the files themselves as multipart
// `attachments[]`. files: [{ bytes, contentType, filename }].
async function procoreAttachMultipart(env, token, projectId, directCostId, files) {
  const form = new FormData();
  for (const f of files) form.append("attachments[]", new Blob([f.bytes], { type: f.contentType || "application/octet-stream" }), f.filename);
  const res = await fetchWith429Retry(`${env.PROCORE_API_BASE}/rest/v1.0/projects/${projectId}/direct_costs/${directCostId}`, {
    method: "PATCH",
    headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "Procore-Company-Id": env.PROCORE_COMPANY_ID },
    body: form, // no Content-Type: fetch sets the multipart boundary itself
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`Procore multipart attach PATCH -> ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
}

// Upload every stored file for a submission and attach it to the Direct Cost, then CHECK that the Direct Cost
// really shows them. Two ways, in order: the files straight onto the Direct Cost (multipart), and if that doesn't
// show up, the Uploads API two-step (upload, then link by upload_ids). Whichever doesn't verify says why.
async function attachSubmissionFiles(env, token, projectId, directCostId, receiptRows) {
  const attachResults = [];
  // several receipt records can share one stored file: attach each file once
  const onePerFile = [...new Map(receiptRows.map((r) => [r.r2_key, r])).values()];
  const files = [];
  for (const r of onePerFile) {
    try {
      const obj = await env.RECEIPTS.get(r.r2_key);
      if (!obj) throw new Error("object missing from R2");
      files.push({
        key: r.r2_key, bytes: new Uint8Array(await obj.arrayBuffer()),
        contentType: obj.httpMetadata?.contentType, filename: r.r2_key.split("/").pop(),
      });
    } catch (e) {
      attachResults.push({ key: r.r2_key, ok: false, error: e.message });
    }
  }
  if (!files.length) return attachResults;

  const before = (await directCostAttachmentCount(env, token, projectId, directCostId)) ?? 0;
  const expected = before + files.length;
  const settle = () => new Promise((r) => setTimeout(r, Number(env.ATTACH_SETTLE_MS ?? 2000))); // Procore links files a moment after the call
  const failAll = (error) => files.forEach((f) => attachResults.push({ key: f.key, ok: false, error }));
  const okAll = () => files.forEach((f) => attachResults.push({ key: f.key, ok: true }));

  // 1. multipart
  let why1;
  try {
    await procoreAttachMultipart(env, token, projectId, directCostId, files);
    await settle();
    const shown = await directCostAttachmentCount(env, token, projectId, directCostId);
    if (shown === null || shown >= expected) { okAll(); return attachResults; }
    why1 = `multipart attach answered OK but the Direct Cost shows ${shown} file(s), expected ${expected}`;
  } catch (e) {
    why1 = e.message;
  }

  // 2. Uploads API + upload_ids
  const uploaded = [];
  for (const f of files) {
    try {
      uploaded.push({ key: f.key, uuid: await procoreCreateAndUploadFile(env, token, projectId, f) });
    } catch (e) {
      attachResults.push({ key: f.key, ok: false, error: `${e.message} (after: ${why1})` });
    }
  }
  if (!uploaded.length) return attachResults;
  try {
    await procoreAttachUploadsToDirectCost(env, token, projectId, directCostId, uploaded.map((u) => u.uuid));
    await settle();
    const shown = await directCostAttachmentCount(env, token, projectId, directCostId);
    if (shown === null || shown >= expected) {
      uploaded.forEach((u) => attachResults.push({ key: u.key, ok: true }));
    } else {
      uploaded.forEach((u) => attachResults.push({ key: u.key, ok: false, error: `Neither way attached the file. (1) ${why1}. (2) the upload-and-link way answered OK but the Direct Cost shows ${shown} file(s), expected ${expected}.` }));
    }
  } catch (e) {
    uploaded.forEach((u) => attachResults.push({ key: u.key, ok: false, error: `Neither way attached the file. (1) ${why1}. (2) ${e.message}` }));
  }
  return attachResults;
}

// ---------------------------------------------------------------------------
// Procore side panel: add files to a Direct Cost, including an ERP-locked one.
// The page is HELM's (?panel=erp-tools); TALLY's worker does the Procore work.
// ---------------------------------------------------------------------------

// A TALLY admin may attach. Anyone else needs "dc_attach", switched on per person in
// HELM -> Role Matrix -> Tool permissions. TALLY admin aside, this is deliberately NOT
// "any TALLY access": the panel writes to Direct Costs TALLY never made, so a submitter
// doesn't get it by default. Fails closed on a missing or malformed appExtras.
const DC_ATTACH_EXTRA = "dc_attach";
function canAttachToDirectCost(user, level) {
  if (level === "admin") return true;
  if (level !== "submitter") return false;
  const extras = user && user.appExtras && typeof user.appExtras === "object" ? user.appExtras.TALLY : undefined;
  return Array.isArray(extras) && extras.includes(DC_ATTACH_EXTRA);
}

const DC_ATTACH_MAX_FILES = 10;
const DC_ATTACH_MAX_BYTES = 20 * 1024 * 1024; // the whole upload, matching LEDGER's 20 MB batches
const procoreIdParam = (v) => (/^\d{1,20}$/.test(String(v ?? "")) ? String(v) : null);

// What the panel shows so a person can check it's the right Direct Cost before uploading.
function directCostSummary(dc) {
  return {
    id: String(dc.id),
    number: dc.invoice_number || null,
    status: dc.status || null,
    type: dc.direct_cost_type || null,
    vendor: dc.vendor_name || dc.vendor?.name || null,
    date: dc.direct_cost_date || null,
    description: dc.description || null,
    total: dc.grand_total ?? null,
    erpLinked: Boolean(dc.origin_id),
    attachments: (dc.attachments || []).map((a) => ({ id: String(a.id), name: a.name || a.filename || "(unnamed)" })),
  };
}

// Compare the Direct Cost's files before and after by id. Procore can answer 200 and link nothing, and a
// name can legitimately repeat, so only ids count. `lost` should always be empty: on 2026-11-06 a multipart
// PATCH added to the existing files, and this is what would catch that ever changing.
function compareAttachments(before, after, expected) {
  const ids = (dc) => (dc?.attachments || []).map((a) => String(a.id));
  const beforeIds = ids(before), afterIds = ids(after);
  const added = afterIds.filter((id) => !beforeIds.includes(id));
  const lost = beforeIds.filter((id) => !afterIds.includes(id));
  return { added: added.length, lost: lost.length, ok: added.length >= expected && lost.length === 0 };
}

const cleanFilename = (name) => String(name || "file").split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, "").slice(-180) || "file";

async function ensureDcAttachmentLog(sql) {
  await sql`create table if not exists dc_attachment_log (
    id bigserial primary key,
    created_at timestamptz not null default now(),
    finished_at timestamptz,
    username text not null,
    display_name text,
    project_id text not null,
    direct_cost_id text not null,
    direct_cost_number text,
    origin_id text,
    filename text not null,
    content_type text,
    size_bytes bigint,
    status text not null default 'pending',
    detail text
  )`;
}

function procorePanelError(e) {
  if (e.status === 404) return json({ error: "not_found", detail: "Procore can't find that Direct Cost." }, 404);
  if (e.status === 403) return json({ error: "procore_forbidden", detail: "TALLY's Procore account isn't allowed to open that Direct Cost." }, 502);
  return json({ error: "procore_error", detail: e.message.slice(0, 300) }, 502);
}

// GET /direct-cost-panel?project_id=&id=
async function handleDirectCostPanelRead(url, env) {
  const projectId = procoreIdParam(url.searchParams.get("project_id"));
  const id = procoreIdParam(url.searchParams.get("id"));
  if (!projectId || !id) return json({ error: "bad_request", detail: "A project and a Direct Cost are both needed." }, 400);
  try {
    const token = await getProcoreToken(env);
    const dc = await procoreFetch(env, token, `/rest/v1.0/projects/${projectId}/direct_costs/${id}`);
    return json({ directCost: directCostSummary(dc) });
  } catch (e) {
    return procorePanelError(e);
  }
}

// POST /direct-cost-panel/attach, multipart: project_id, id, files (one or more).
// Multipart attachments[] is the only method used: upload_ids answers 200 and links nothing on a Direct
// Cost, and this write never touches origin_id. The log row goes in BEFORE the upload because Procore only
// ever sees TALLY's service account, so no log means no upload.
async function handleDirectCostPanelAttach(request, env, sql, user) {
  if (Number(request.headers.get("Content-Length") || 0) > DC_ATTACH_MAX_BYTES + 1024 * 1024) {
    return json({ error: "too_large", detail: "That's over the 20 MB limit for one upload." }, 413);
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: "bad_request", detail: "The upload couldn't be read." }, 400);
  }
  const projectId = procoreIdParam(form.get("project_id"));
  const id = procoreIdParam(form.get("id"));
  const uploads = form.getAll("files").filter((f) => f && typeof f === "object" && f.size > 0);
  if (!projectId || !id) return json({ error: "bad_request", detail: "A project and a Direct Cost are both needed." }, 400);
  if (!uploads.length) return json({ error: "bad_request", detail: "No files were sent, or they were empty." }, 400);
  if (uploads.length > DC_ATTACH_MAX_FILES) return json({ error: "too_many", detail: `Up to ${DC_ATTACH_MAX_FILES} files at a time.` }, 400);
  if (uploads.reduce((n, f) => n + f.size, 0) > DC_ATTACH_MAX_BYTES) return json({ error: "too_large", detail: "That's over the 20 MB limit for one upload." }, 413);

  const dcPath = `/rest/v1.0/projects/${projectId}/direct_costs/${id}`;
  let token, before;
  try {
    token = await getProcoreToken(env);
    before = await procoreFetch(env, token, dcPath);
  } catch (e) {
    return procorePanelError(e);
  }

  const files = await Promise.all(uploads.map(async (f) => ({
    bytes: new Uint8Array(await f.arrayBuffer()),
    contentType: f.type || "application/octet-stream",
    filename: cleanFilename(f.name),
  })));

  const logIds = [];
  try {
    await ensureDcAttachmentLog(sql);
    for (const f of files) {
      const [row] = await sql`
        insert into dc_attachment_log (username, display_name, project_id, direct_cost_id, direct_cost_number, origin_id, filename, content_type, size_bytes)
        values (${user.username}, ${user.displayName || null}, ${projectId}, ${id}, ${before.invoice_number || null}, ${before.origin_id || null}, ${f.filename}, ${f.contentType}, ${f.bytes.length})
        returning id`;
      logIds.push(row.id);
    }
  } catch (e) {
    console.error("dc_attachment_log write failed:", e);
    return json({ error: "log_failed", detail: "Nothing was uploaded: the upload couldn't be logged. Try again in a minute." }, 503);
  }
  const finish = (status, detail) =>
    sql`update dc_attachment_log set status = ${status}, detail = ${detail}, finished_at = now() where id = any(${logIds})`
      .catch((e) => console.error("dc_attachment_log update failed:", e));

  try {
    await procoreAttachMultipart(env, token, projectId, id, files);
  } catch (e) {
    await finish("failed", e.message.slice(0, 500));
    return json({ error: "attach_failed", detail: "Procore refused the upload, so nothing was added.", procore: e.message.slice(0, 300) }, 502);
  }

  // Procore links files a moment after the call, so check twice before calling it a failure.
  let after = null, check = null;
  for (let i = 0; i < 2; i++) {
    await new Promise((r) => setTimeout(r, Number(env.ATTACH_SETTLE_MS ?? 2000)));
    try {
      after = await procoreFetch(env, token, dcPath);
      check = compareAttachments(before, after, files.length);
      if (check.ok) break;
    } catch (e) {
      console.error("dc attach read-back failed:", e);
    }
  }

  if (!check) {
    await finish("unverified", "Sent, but the Direct Cost couldn't be read back.");
    return json({ error: "unverified", detail: "The upload was sent, but it couldn't be confirmed. Check the Direct Cost before trying again." }, 502);
  }
  if (!check.ok) {
    const detail = check.lost
      ? `${check.lost} existing file(s) no longer show on the Direct Cost.`
      : `Procore accepted the upload, but only ${check.added} of ${files.length} file(s) show on the Direct Cost.`;
    await finish("failed", detail);
    return json({ error: "not_confirmed", detail: `${detail} Check the Direct Cost before trying again.`, directCost: directCostSummary(after) }, 502);
  }
  await finish("attached", null);
  return json({ ok: true, attached: files.map((f) => f.filename), directCost: directCostSummary(after) });
}

// ---------------------------------------------------------------------------
// Procore side panel: lock and unlock a record's ERP link (its origin_id).
// Blanking origin_id takes the NetSuite link off; writing it puts one on, for a
// record that synced across but never got its badge. Every path below was tested
// live on 2026-11-06 with TALLY's account, on Test Project records.
// ---------------------------------------------------------------------------

// Dedicated on purpose (Ben): being a TALLY admin is NOT enough. Switched on per person in
// HELM -> Role Matrix -> Tool permissions. Fails closed on a missing or malformed appExtras.
const ERP_LINK_EXTRA = "erp_link";
function canManageErpLinks(user) {
  const extras = user && user.appExtras && typeof user.appExtras === "object" ? user.appExtras.TALLY : undefined;
  return Array.isArray(extras) && extras.includes(ERP_LINK_EXTRA);
}

const vendorOf = (r) => r.vendor_name || (typeof r.vendor === "string" ? r.vendor : r.vendor?.name) || null;
const projectScoped = (name, wrapper, row) => ({
  list: (p) => `/rest/v1.0/${name}?project_id=${p}`,
  show: (p, id) => `/rest/v1.0/${name}/${id}?project_id=${p}`,
  patch: (p, id) => `/rest/v1.0/${name}/${id}?project_id=${p}`,
  body: (p, value) => ({ project_id: Number(p), [wrapper]: { origin_id: value } }),
  row,
});
const contractRow = (r) => ({ number: r.number ?? null, title: r.title || vendorOf(r), amount: r.grand_total ?? null });

const ERP_TYPES = {
  // A Direct Cost's lock and Synced badge come from `synced`, which only v1.1 shows and which ignores writes. It's on
  // while the header OR ANY LINE has an origin_id, and NetSuite puts its own IDs on the lines (111101_uk_390762). So an
  // unlock has to blank both, and a re-lock restores both. The header goes through /sync; origin_data stays, as it does
  // on DCs NetSuite unlinks. One per request, because the lines make each one a variable number of calls.
  direct_cost: {
    maxChanges: 1,
    list: (p) => `/rest/v1.0/projects/${p}/direct_costs?`,
    show: (p, id) => `/rest/v1.1/projects/${p}/direct_costs/${id}`,
    patch: (p) => `/rest/v1.0/projects/${p}/direct_costs/sync`,
    linePath: (p, id, lineId) => `/rest/v1.0/projects/${p}/direct_costs/${id}/line_items/${lineId}`,
    body: (p, value, id) => ({ updates: [{ id: Number(id), origin_id: value }] }),
    row: (r) => ({ number: r.invoice_number || null, title: vendorOf(r) || String(r.description || "").trim() || null, amount: r.grand_total ?? null }),
  },
  change_order: projectScoped("change_order_packages", "change_order", contractRow),
  work_order: projectScoped("work_order_contracts", "work_order_contract", contractRow),
  purchase_order: projectScoped("purchase_order_contracts", "purchase_order_contract", contractRow),
  sub_invoice: projectScoped("requisitions", "requisition", (r) => ({ number: r.invoice_number || r.number || null, title: vendorOf(r), amount: null })),
  // Show is singular here: /prime_contracts/{id} is a 404 even for reads.
  prime_contract: {
    ...projectScoped("prime_contracts", "prime_contract", contractRow),
    show: (p, id) => `/rest/v1.0/prime_contract/${id}?project_id=${p}`,
    patch: (p, id) => `/rest/v1.0/prime_contract/${id}?project_id=${p}`,
  },
  // Owner invoices have no project-wide list, and PATCH only works nested under the contract.
  owner_invoice: {
    needsParent: true,
    show: (p, id) => `/rest/v1.0/payment_applications/${id}?project_id=${p}`,
    patch: (p, id, parent) => `/rest/v1.0/prime_contracts/${parent}/payment_applications/${id}?project_id=${p}`,
    body: (p, value) => ({ project_id: Number(p), payment_application: { origin_id: value } }),
    row: (r) => ({ number: r.invoice_number || r.number || null, title: r.formatted_contract_company || null, amount: r.total_amount_accrued_this_period ?? null }),
  },
};

const ERP_MAX_ROWS = 500;
const ERP_MAX_CHANGES = 5; // per request: ~5 subrequests each, and this account's per-invocation ceiling is low
const ERP_MAX_LINES = 30; // linked lines on one Direct Cost, one call each, under that same ceiling
const ERP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_\-+.:#/ ]{0,99}$/;
const originOf = (r) => (r?.origin_id == null ? "" : String(r.origin_id));

async function ensureErpLinkLog(sql) {
  await sql`create table if not exists erp_link_log (
    id bigserial primary key,
    created_at timestamptz not null default now(),
    finished_at timestamptz,
    username text not null,
    display_name text,
    project_id text not null,
    record_type text not null,
    record_id text not null,
    record_number text,
    action text not null,
    old_origin_id text,
    new_origin_id text,
    reason text not null,
    status text not null default 'pending',
    detail text
  )`;
  await sql`alter table erp_link_log add column if not exists old_lines jsonb`;
}

// A Direct Cost's line items carry their own ERP IDs: { lineId: originId }, non-blank ones only.
const lineIdsOf = (r) => Object.fromEntries((r?.line_items || []).filter((l) => l.origin_id).map((l) => [String(l.id), String(l.origin_id)]));

// The line IDs saved by past unlocks of this record, newest winning, to put back when it's locked again.
async function pastLineIds(sql, projectId, type, id) {
  const rows = await sql`
    select old_lines from erp_link_log
    where project_id = ${projectId} and record_type = ${type} and record_id = ${id} and action = 'unlock' and old_lines is not null
    order by created_at`;
  return Object.assign({}, ...rows.map((r) => (typeof r.old_lines === "string" ? JSON.parse(r.old_lines) : r.old_lines)));
}

async function fetchErpPages(env, token, path) {
  const rows = [];
  const sep = path.endsWith("?") ? "" : "&";
  for (let page = 1; rows.length < ERP_MAX_ROWS; page++) {
    const batch = await procoreFetch(env, token, `${path}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) break;
    rows.push(...batch);
    if (batch.length < 100) break;
  }
  return rows;
}

function erpRow(type, r, parentId) {
  return { id: String(r.id), parentId: parentId || null, status: r.status || null, originId: originOf(r), synced: r.synced === true, ...ERP_TYPES[type].row(r) };
}

// The ID each record had when it was last unlocked here, to offer back when re-locking. A nicety: never block on it.
async function lastOriginIdsFor(sql, projectId, type) {
  const found = {};
  try {
    await ensureErpLinkLog(sql);
    const past = await sql`
      select distinct on (record_id) record_id, old_origin_id from erp_link_log
      where project_id = ${projectId} and record_type = ${type} and action = 'unlock' and status = 'done' and old_origin_id <> ''
      order by record_id, created_at desc`;
    for (const p of past) found[p.record_id] = p.old_origin_id;
  } catch (e) {
    console.error("erp_link_log read failed:", e);
  }
  return found;
}

// One record, by the id Procore gave the panel. A Prime Change Order page may give the CO's own id, but the
// link lives on its package (legacy_package_id), so a 404 there gets one more try through the CO.
async function readErpRecord(env, token, type, projectId, id) {
  const def = ERP_TYPES[type];
  try {
    return await procoreFetch(env, token, def.show(projectId, id));
  } catch (e) {
    if (e.status !== 404 || type !== "change_order") throw e;
  }
  const co = await procoreFetch(env, token, `/rest/v1.0/projects/${projectId}/prime_change_orders/${id}`);
  if (!co.legacy_package_id) {
    const err = new Error("That Change Order has no package.");
    err.status = 404;
    throw err;
  }
  return procoreFetch(env, token, def.show(projectId, String(co.legacy_package_id)));
}

// GET /erp-links?project_id=&type=          every record of that type
// GET /erp-links?project_id=&type=&id=      just the record open in Procore
async function handleErpLinkList(url, env, sql) {
  const projectId = procoreIdParam(url.searchParams.get("project_id"));
  const type = url.searchParams.get("type");
  if (!projectId || !Object.hasOwn(ERP_TYPES, type || "")) return json({ error: "bad_request", detail: "A project and a record type are both needed." }, 400);

  if (url.searchParams.has("id")) {
    const id = procoreIdParam(url.searchParams.get("id"));
    if (!id) return json({ error: "bad_request", detail: "That record id isn't valid." }, 400);
    let record;
    try {
      record = await readErpRecord(env, await getProcoreToken(env), type, projectId, id);
    } catch (e) {
      return procorePanelError(e);
    }
    const row = erpRow(type, record, ERP_TYPES[type].needsParent ? procoreIdParam(record.contract?.id) : null);
    const lastOriginIds = await lastOriginIdsFor(sql, projectId, type);
    return json({ row: { ...row, lastOriginId: lastOriginIds[row.id] || null } });
  }

  let rows = [];
  try {
    const token = await getProcoreToken(env);
    if (type === "owner_invoice") {
      const contracts = await fetchErpPages(env, token, ERP_TYPES.prime_contract.list(projectId));
      for (const c of contracts.slice(0, 10)) {
        const invoices = await fetchErpPages(env, token, `/rest/v1.0/prime_contracts/${c.id}/payment_applications?project_id=${projectId}`);
        rows.push(...invoices.map((r) => erpRow(type, r, String(c.id))));
      }
    } else {
      rows = (await fetchErpPages(env, token, ERP_TYPES[type].list(projectId))).map((r) => erpRow(type, r));
    }
  } catch (e) {
    return procorePanelError(e);
  }

  const lastOriginIds = await lastOriginIdsFor(sql, projectId, type);
  return json({ rows: rows.map((r) => ({ ...r, lastOriginId: lastOriginIds[r.id] || null })), truncated: rows.length >= ERP_MAX_ROWS });
}

// One record: read it, log the intent, write, read it back. The log row comes first because
// Procore only sees the service account, so no log means no change.
async function applyErpChange(env, token, sql, user, { projectId, type, reason }, change) {
  const def = ERP_TYPES[type];
  const { id, action } = change;
  const wanted = action === "lock" ? change.originId : "";
  const fail = (error) => ({ id, ok: false, error });

  let current;
  try {
    current = await procoreFetch(env, token, def.show(projectId, id));
  } catch (e) {
    return fail(e.status === 404 ? "Procore can't find this record." : e.message.slice(0, 300));
  }
  const old = originOf(current);
  if (action === "unlock" && !old && current.synced !== true) return fail("It's already unlocked.");
  if (action === "lock" && old) return fail(`It's already linked to ${old}. Unlock it first to change the ID.`);

  // The lines to write: on unlock, every line with an ID, saved below so a re-lock can restore them; on lock,
  // what past unlocks saved for lines still on the record and still blank.
  let lines = {};
  if (def.linePath) {
    if (action === "unlock") {
      lines = lineIdsOf(current);
    } else {
      try {
        const past = await pastLineIds(sql, projectId, type, id);
        const blank = (current.line_items || []).filter((l) => !l.origin_id).map((l) => String(l.id));
        lines = Object.fromEntries(Object.entries(past).filter(([lineId]) => blank.includes(lineId)));
      } catch (e) {
        console.error("erp_link_log read failed:", e);
        return fail("Nothing was changed: the saved line IDs couldn't be read. Try again in a minute.");
      }
    }
    if (Object.keys(lines).length > ERP_MAX_LINES) return fail(`Nothing was changed: this has more than ${ERP_MAX_LINES} linked lines, which is more than one request can do.`);
  }

  const number = def.row(current).number;
  const savedLines = action === "unlock" && Object.keys(lines).length ? JSON.stringify(lines) : null;
  let logId;
  try {
    const [row] = await sql`
      insert into erp_link_log (username, display_name, project_id, record_type, record_id, record_number, action, old_origin_id, new_origin_id, reason, old_lines)
      values (${user.username}, ${user.displayName || null}, ${projectId}, ${type}, ${id}, ${number == null ? null : String(number)}, ${action}, ${old}, ${wanted}, ${reason}, ${savedLines}::jsonb)
      returning id`;
    logId = row.id;
  } catch (e) {
    console.error("erp_link_log write failed:", e);
    return fail("Nothing was changed: this couldn't be logged. Try again in a minute.");
  }
  const finish = (status, detail) =>
    sql`update erp_link_log set status = ${status}, detail = ${detail}, finished_at = now() where id = ${logId}`
      .catch((e) => console.error("erp_link_log update failed:", e));

  const writeHeader = () => procoreFetch(env, token, def.patch(projectId, id, change.parentId), { method: "PATCH", body: def.body(projectId, wanted, id) });
  const writeLines = async () => {
    for (const [lineId, value] of Object.entries(lines)) {
      await procoreFetch(env, token, def.linePath(projectId, id, lineId), { method: "PATCH", body: { line_item: { origin_id: action === "lock" ? value : "" } } });
    }
  };
  try {
    if (action === "lock") {
      await writeHeader();
      await writeLines();
    } else {
      // Lines first: if one fails the record stays locked, and Unlock can simply be run again.
      await writeLines();
      if (old || !def.linePath) await writeHeader();
    }
  } catch (e) {
    await finish("failed", e.message.slice(0, 500));
    return fail(`Procore refused this: ${e.message.slice(0, 200)}`);
  }
  let after;
  try {
    after = await procoreFetch(env, token, def.show(projectId, id));
  } catch (e) {
    await finish("unverified", e.message.slice(0, 500));
    return fail("The change was sent, but it couldn't be confirmed. Check this record.");
  }
  if (originOf(after) !== wanted) {
    const detail = `Procore answered OK, but the record shows "${originOf(after)}".`;
    await finish("failed", detail);
    return fail(detail);
  }
  // Where Procore reports the real lock, that has to match too. Blank origin_id with synced still on is the
  // half-unlocked state a plain PATCH left behind on 2026-11-06.
  if (typeof after.synced === "boolean" && after.synced !== (action === "lock")) {
    const detail = `The ID saved, but Procore still shows this as ${after.synced ? "locked" : "unlocked"}.`;
    await finish("failed", detail);
    return fail(detail);
  }
  if (action === "lock") {
    const nowOn = lineIdsOf(after);
    const missed = Object.entries(lines).filter(([lineId, value]) => nowOn[lineId] !== value).length;
    if (missed) {
      const detail = `It's locked, but ${missed} line ID(s) didn't save.`;
      await finish("failed", detail);
      return fail(detail);
    }
  }
  await finish("done", null);
  return { id, ok: true, originId: wanted };
}

// POST /erp-links { project_id, type, reason, changes: [{ id, parent_id?, action: 'lock'|'unlock', origin_id? }] }
// The whole request is checked before anything is written, so a bad row can't leave a half-done batch.
async function handleErpLinkChange(request, env, sql, user) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_request", detail: "The request couldn't be read." }, 400);
  }
  const projectId = procoreIdParam(body?.project_id);
  const type = body?.type;
  const reason = String(body?.reason || "").trim().slice(0, 300);
  if (!projectId || !Object.hasOwn(ERP_TYPES, type || "")) return json({ error: "bad_request", detail: "A project and a record type are both needed." }, 400);
  if (reason.length < 3) return json({ error: "bad_request", detail: "Say why you're making this change." }, 400);
  const raw = Array.isArray(body?.changes) ? body.changes : [];
  const maxChanges = ERP_TYPES[type].maxChanges ?? ERP_MAX_CHANGES;
  if (!raw.length || raw.length > maxChanges) return json({ error: "bad_request", detail: `Send 1 to ${maxChanges} changes at a time.` }, 400);

  const changes = [];
  for (const c of raw) {
    const id = procoreIdParam(c?.id);
    const parentId = procoreIdParam(c?.parent_id);
    const originId = String(c?.origin_id ?? "").trim();
    if (!id || !["lock", "unlock"].includes(c?.action)) return json({ error: "bad_request", detail: "One of the changes isn't valid." }, 400);
    if (ERP_TYPES[type].needsParent && !parentId) return json({ error: "bad_request", detail: "An owner invoice needs its contract." }, 400);
    if (c.action === "lock" && !ERP_ID_RE.test(originId)) return json({ error: "bad_id", detail: `"${originId.slice(0, 40)}" doesn't look like a NetSuite ID.` }, 400);
    changes.push({ id, parentId, action: c.action, originId });
  }

  let token;
  try {
    token = await getProcoreToken(env);
    await ensureErpLinkLog(sql);
  } catch (e) {
    console.error("erp link setup failed:", e);
    return json({ error: "setup_failed", detail: "Nothing was changed. Try again in a minute." }, 503);
  }
  const results = [];
  for (const change of changes) {
    results.push(await applyErpChange(env, token, sql, user, { projectId, type, reason }, change));
  }
  return json({ results });
}

async function fetchProcoreProjects(env, token) {
  const projects = [];
  let page = 1;
  const perPage = 100;
  while (page <= 20) {
    const batch = await procoreFetch(
      env, token,
      `/rest/v1.0/projects?company_id=${env.PROCORE_COMPANY_ID}&page=${page}&per_page=${perPage}`
    );
    if (!Array.isArray(batch)) break;
    projects.push(...batch);
    if (batch.length < perPage) break;
    page++;
  }
  return projects;
}

// Every Einbau company user — same endpoint resolveEmployeeId searches, just
// unfiltered + paginated. Powers the "+ New expense" employee picker; fetched
// live each time that form opens rather than cached (low call frequency, and
// staying current on new hires matters more here than for the 6h projects_cache).
async function fetchProcoreCompanyUsers(env, token) {
  const users = [];
  let page = 1;
  const perPage = 100;
  while (page <= 20) {
    const batch = await procoreFetch(
      env, token,
      `/rest/v1.0/companies/${env.PROCORE_COMPANY_ID}/users?page=${page}&per_page=${perPage}`
    );
    if (!Array.isArray(batch)) break;
    users.push(...batch);
    if (batch.length < perPage) break;
    page++;
  }
  return users
    .map((u) => ({ id: u.id, name: u.name || `${u.first_name || ""} ${u.last_name || ""}`.trim() }))
    .filter((u) => u.id && u.name)
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function refreshProjectsCache(env, sql) {
  const token = await getProcoreToken(env);
  const projects = await fetchProcoreProjects(env, token);
  const rows = projects.map((p) => ({
    procore_id: p.id,
    project_number: p.project_number || null,
    name: p.name || null,
    stage: p.project_stage?.name || p.stage || null,
    active: Boolean(p.active),
    region: p.project_region?.name || null,
    province: (p.state_code || "").toUpperCase() || null,
  }));
  await sql.transaction([
    sql`delete from projects_cache`,
    ...rows.map(
      (r) => sql`
        insert into projects_cache (procore_id, project_number, name, stage, active, region, province, refreshed_at)
        values (${r.procore_id}, ${r.project_number}, ${r.name}, ${r.stage}, ${r.active}, ${r.region}, ${r.province}, now())`
    ),
  ]);
  return rows.length;
}

async function projectForSubmission(sub, sql) {
  if (sub.project_procore_id) {
    const [p] = await sql`select * from projects_cache where procore_id = ${sub.project_procore_id} limit 1`;
    if (p) return p;
  }
  if (sub.project_number) {
    const [p] = await sql`select * from projects_cache where project_number = ${sub.project_number} limit 1`;
    return p || null;
  }
  return null;
}

const normalizeName = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

// Resolve the Procore user the Direct Cost should be tagged with. Deliberately
// searches by the EMPLOYEE NAME AS READ OFF THE FORM, never by the email's
// From address — an employee's report forwarded by someone else (a PM relaying
// a report on their behalf) has a From address that names the forwarder, not
// the employee, and matching on it silently tags the wrong person. Better to
// tag nobody than tag the wrong one, so this only returns an id when the match
// is unambiguous.
// A Direct Cost that already holds this expense's invoice number on the same vendor and date and is
// OURS to resume: it has no lines, or only lines tagged with this expense's [EXP:...] token. Looks through
// the project's Direct Costs (rare path: only after a "invoice_number already exists" refusal).
async function findOwnDirectCost(env, token, sub, headerItem) {
  for (let page = 1; page <= 20; page++) {
    const rows = await procoreFetch(env, token, `/rest/v1.0/projects/${sub.project_procore_id}/direct_costs?per_page=100&page=${page}`).catch(() => []);
    if (!Array.isArray(rows) || !rows.length) return null;
    const hit = rows.find((r) =>
      String(r.invoice_number || "") === String(headerItem.invoice_number) &&
      String(r.vendor?.id || r.vendor_id || "") === String(headerItem.vendor_id) &&
      String(r.direct_cost_date || "").slice(0, 10) === String(headerItem.direct_cost_date).slice(0, 10));
    if (hit) {
      const lines = await listDirectCostLines(env, token, sub.project_procore_id, hit.id).catch(() => null);
      if (!lines) return null; // can't tell what is on it: don't adopt
      const ours = lines.every((l) => String(l.description || "").includes(dedupToken(sub)));
      return ours ? { id: hit.id, line_items: lines } : null;
    }
    if (rows.length < 100) return null;
  }
  return null;
}

async function resolveEmployeeId(env, token, employeeName, pickedId = null) {
  if (!employeeName) return { id: null, reason: "No employee name on the form to search Procore with." };

  // The employee was picked from the Procore company-user list (or is a HELM-linked person): use that
  // id, after checking Procore still has that user under this name. If the name on the expense was edited
  // since, or the lookup fails, fall back to the name search below.
  if (pickedId && Number.isFinite(Number(pickedId))) {
    const user = await procoreFetch(env, token, `/rest/v1.0/companies/${env.PROCORE_COMPANY_ID}/users/${Number(pickedId)}`).catch(() => null);
    const pickedName = user && (user.name || `${user.first_name || ""} ${user.last_name || ""}`);
    if (pickedName && normalizeName(pickedName) === normalizeName(employeeName)) return { id: Number(pickedId), reason: null };
  }

  const results = await procoreFetch(
    env, token,
    `/rest/v1.0/companies/${env.PROCORE_COMPANY_ID}/users?filters[search]=${encodeURIComponent(employeeName)}`
  ).catch(() => []);
  const list = Array.isArray(results) ? results : [];
  if (!list.length) return { id: null, reason: `No Procore user found matching "${employeeName}".` };

  const target = normalizeName(employeeName);
  const nameOf = (u) => u.name || `${u.first_name || ""} ${u.last_name || ""}`;
  const exact = list.filter((u) => normalizeName(nameOf(u)) === target);
  if (exact.length === 1) return { id: exact[0].id, reason: null };
  if (list.length === 1) return { id: list[0].id, reason: null };
  return { id: null, reason: `"${employeeName}" matched ${list.length} Procore users — too ambiguous to tag automatically.` };
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

// Einbau's Expense ID is DDMMYY-JJJJJ-EEEE. Prefer the form's own value (from
// Claude); fall back to a subject/body scan.
function extractExpenseId(body) {
  for (const k of ["expense_id", "invoice_number", "expenseId"]) {
    if (body[k] && String(body[k]).trim()) return String(body[k]).trim();
  }
  const hay = `${body.subject || ""}\n${stripHtml(body.body || "").slice(0, 500)}`;
  const m =
    hay.match(/\b\d{6}-[A-Za-z0-9]{2,}-[A-Za-z0-9]{2,}\b/) ||
    hay.match(/\b(?:EXP|INV)[-_ ]?(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{3,}\b/i);
  return m ? m[0].trim() : null;
}

function base64ToBytes(b64) {
  const clean = String(b64).replace(/^data:[^,]+,/, "").replace(/\s/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000; // avoid a call-stack blowup on String.fromCharCode(...bigArray)
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// Outlook embeds signature logos / "sent from" graphics as ordinary attachments,
// and every reply in a thread re-embeds the whole thread's images again — left
// unfiltered they pile up (worse with every back-and-forth) and can crowd real
// receipts out of MAX_RECEIPTS. `isInline`/`contentId` is the reliable signal
// Outlook actually provides, but PA has to be told to pass it through in its
// Select step; until/unless that happens, fall back to how these things look:
// Outlook's own auto-generated inline-image name, or just small.
function isDecorativeAttachment(att) {
  if (att.isInline) return true;
  if (!/^image\//i.test(att.contentType || "")) return false; // only ever filters images — never the form PDF etc.
  const sizeBytes = Math.floor((att.base64.length * 3) / 4);
  const name = att.name.toLowerCase();
  const isPng = /png/i.test(att.contentType);
  if (/^image\d{2,5}(\.\w+)?$/i.test(name) && sizeBytes < 150 * 1024) return true; // Outlook's own naming for pasted graphics
  if (sizeBytes < 8 * 1024) return true; // nowhere near a phone photo
  if (isPng && sizeBytes < 100 * 1024) return true; // receipts are ~always JPEG; small PNGs are logos
  return false;
}

function normalizeAttachments(body) {
  const list = body.attachments || body.attachment || [];
  const arr = Array.isArray(list) ? list : [list];
  return arr
    .filter(Boolean)
    .map((a, i) => ({
      name: (a.name || a.fileName || `attachment-${i}`).replace(/[^\w.\- ]+/g, "_"),
      contentType: a.contentType || a.contentBytesType || "application/octet-stream",
      base64: a.contentBytes || a.content || a.$content || a.data || "",
      isInline: a.isInline === true || a.IsInline === true || Boolean(a.contentId || a.ContentId || a.contentID),
    }))
    .filter((a) => a.base64)
    .filter((a) => !isDecorativeAttachment(a));
}

function money(v) {
  if (v === null || v === undefined || v === "") return null;
  const cleaned = String(v).replace(/[^0-9.\-]/g, "");
  if (!/\d/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function sumTaxLines(taxLines) {
  if (!Array.isArray(taxLines)) return 0;
  return Math.round(taxLines.reduce((s, t) => s + (Number(t.amount) || 0), 0) * 100) / 100;
}

function historyEvent(type, text, extra = {}) {
  return { at: new Date().toISOString(), type, text, ...extra };
}

const round2 = (n) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// matching + net derivation (pure — unit-tested)
// ---------------------------------------------------------------------------

// lines: [{ row_index, category, is_flat_claim, gross_amount, description, line_date }]
// receipts: [{ id, idx, vendor, gross, receipt_date, subtotal, tax_json }]
// claudeMatches: [{ row, receipt_index, confidence }]
// returns Map(row_index -> { receipt_id, method, confidence, flag })
function matchLinesToReceipts(lines, receipts, claudeMatches = []) {
  const result = new Map();
  const taken = new Set();
  const eligible = lines.filter((l) => !l.is_flat_claim);

  const days = (a, b) => (a && b ? Math.abs((new Date(a) - new Date(b)) / 86400000) : Infinity);
  const vendorHit = (vendor, desc) => {
    if (!vendor || !desc) return false;
    const d = String(desc).toLowerCase();
    return String(vendor).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3).some((t) => d.includes(t));
  };
  const amountExact = (a, b) => a != null && b != null && Math.abs(Number(a) - Number(b)) <= 0.01;
  const claudeSuggests = (row, ridx) =>
    claudeMatches.some((m) => Number(m.row) === Number(row) && m.receipt_index != null && Number(m.receipt_index) === Number(ridx));

  const cands = [];
  for (const l of eligible) {
    for (const r of receipts) {
      if (!amountExact(l.gross_amount, r.gross)) continue;
      const vh = vendorHit(r.vendor, l.description);
      const dc = days(l.line_date, r.receipt_date) <= 3;
      const cs = claudeSuggests(l.row_index, r.idx);
      cands.push({ line: l, receipt: r, corroborated: vh || dc || cs, score: 10 + (vh ? 3 : 0) + (dc ? 2 : 0) + (cs ? 1 : 0) });
    }
  }
  cands.sort((a, b) => b.score - a.score);

  // pass 1 — corroborated, greedy 1:1
  for (const c of cands) {
    if (!c.corroborated) continue;
    if (result.has(c.line.row_index) || taken.has(c.receipt.id)) continue;
    result.set(c.line.row_index, { receipt_id: c.receipt.id, method: "auto", confidence: Math.min(1, c.score / 15), flag: null });
    taken.add(c.receipt.id);
  }

  // pass 2 — amount only
  for (const l of eligible) {
    if (result.has(l.row_index)) continue;
    const amtMatches = receipts.filter((r) => !taken.has(r.id) && amountExact(l.gross_amount, r.gross));
    if (amtMatches.length === 1) {
      result.set(l.row_index, {
        receipt_id: amtMatches[0].id, method: "auto", confidence: 0.4,
        flag: { code: "low_confidence_match", severity: "medium", detail: "Matched on amount alone — confirm the receipt is right." },
      });
      taken.add(amtMatches[0].id);
    } else if (amtMatches.length > 1) {
      result.set(l.row_index, {
        receipt_id: null, method: "none", confidence: null,
        flag: { code: "ambiguous_match", severity: "high", detail: `${amtMatches.length} receipts share this amount — match it by hand.` },
      });
    }
  }
  return result;
}

// receipt: a receipts row (tax_json) OR a claude receipt object (tax_lines). Either.
// `shared` = this receipt is also matched to at least one other line (someone
// photographed several receipts in one shot and it backs more than one row).
// In that case the receipt's single parsed gross/subtotal/tax is a COMBINED
// total across lines — applying it to this line too would double-count it.
// Fall back to the province rate on THIS line's own claimed amount instead.
// The same applies when the line's amount differs from the receipt's (a misread
// total that was corrected on the line, or only part of the receipt claimed).
const amountsDiffer = (a, b) => money(a) !== null && money(b) !== null && Math.abs(money(a) - money(b)) > 0.02;
function deriveLineNet(line, receipt, province, { shared = false } = {}) {
  if (line.is_flat_claim) {
    const g = money(line.gross_amount);
    return { net: g, tax: g == null ? null : 0, tax_source: "none" };
  }
  if (!receipt) {
    // Receipt waived by an override user: nothing to read tax off, so estimate
    // from the claimed gross at the province rate (flagged tax_estimated).
    if (line.receipt_override_by) {
      const g = money(line.gross_amount);
      const r = province ? fallbackTaxRate(province, line.category) : null;
      if (g != null && r != null) {
        const net = round2(g / (1 + r / 100));
        return { net, tax: round2(g - net), tax_source: "fallback_table" };
      }
    }
    return { net: null, tax: null, tax_source: "none" };
  }

  const taxLines = receipt.tax_json || receipt.tax_lines;
  const taxRead = sumTaxLines(taxLines);
  const ownAmount = shared || amountsDiffer(line.gross_amount, receipt.gross);
  const rGross = ownAmount ? money(line.gross_amount) : money(receipt.gross) ?? money(line.gross_amount);
  const rSub = ownAmount ? null : money(receipt.subtotal);

  if (!ownAmount && Array.isArray(taxLines) && taxLines.length > 0 && taxRead > 0) {
    const net = rSub != null ? rSub : rGross != null ? round2(rGross - taxRead) : null;
    return { net, tax: taxRead, tax_source: "read" };
  }
  const fallbackRate = province ? fallbackTaxRate(province, line.category) : null;
  if (rGross != null && fallbackRate != null) {
    const rate = fallbackRate / 100;
    const net = round2(rGross / (1 + rate));
    return { net, tax: round2(rGross - net), tax_source: "fallback_table" };
  }
  return { net: null, tax: null, tax_source: "none" };
}

// ---------------------------------------------------------------------------
// flags
// ---------------------------------------------------------------------------

function computeFormFlags(sub, project, receipts, lines) {
  const flags = [];
  const add = (code, severity, detail) => flags.push({ code, severity, detail });

  if (!sub.project_number) add("project_missing", "high", "No project number on the form.");
  else if (!project) add("project_invalid", "high", `Project "${sub.project_number}" isn't in the projects cache.`);
  // Advisory only — you can still post to a wrapped-up project, it's just worth a glance.
  else if (project.active === false) add("project_inactive", "medium", `Project not active in Procore (stage "${project.stage || "?"}").`);
  else if (INACTIVE_STAGES.has(project.stage)) add("project_inactive", "medium", `Project stage is "${project.stage}".`);

  if (!lines || lines.length === 0) add("form_parse_failed", "high", "No expense lines — build them by hand.");

  const realReceipts = (receipts || []).filter((r) => r.kind === "receipt");
  const used = new Set((lines || []).map((l) => l.receipt_id).filter(Boolean));
  const orphans = realReceipts.filter((r) => !used.has(r.id));
  if (orphans.length) add("receipt_orphan", "medium", `${orphans.length} receipt(s) not matched to any line.`);
  if (realReceipts.length > MAX_RECEIPTS) add("too_many_receipts", "medium", `${realReceipts.length} receipts — over the ${MAX_RECEIPTS} the parser handles cleanly.`);

  return flags;
}

function computeLineFlags(line, receipt, formProvince, project, { shared = false } = {}) {
  const flags = [];
  const add = (code, severity, detail) => flags.push({ code, severity, detail });
  const flat = line.is_flat_claim;

  if (!flat && !line.receipt_id) {
    if (line.receipt_override_by) {
      add("receipt_override", "medium", `Posting without a receipt — waived by ${line.receipt_override_by}.`);
      if (line.tax_source === "fallback_table") {
        add("tax_estimated", "medium", "Net is a province-rate estimate — there's no receipt to read tax off.");
      }
    } else {
      add("receipt_unmatched", "high", "No receipt matched to this line.");
    }
  }
  if (!flat && line.receipt_id) {
    if (shared) {
      add("receipt_shared", "low", line.tax_source === "manual"
        ? "This photo also backs another line — net was entered by hand for this one."
        : "This photo also backs another line — net is a province-rate estimate, not read off it directly.");
    }
    if (line.tax_source === "fallback_table") {
      add("tax_estimated", "high", shared
        ? "Net is a province-rate estimate — can't isolate this line's tax from a receipt shared with another line."
        : amountsDiffer(line.gross_amount, receipt?.gross)
          ? "Net is a province-rate estimate — this line's amount differs from the receipt's."
          : "Net is a province-rate estimate — the receipt didn't itemize tax.");
    }
    if (line.tax_source === "none") add("tax_unknown", "high", "Receipt matched but no tax figure could be read.");
  }

  if (receipt) {
    // A shared receipt's total is the combined total of everything in the photo
    // by design — comparing it to any one line's own amount is meaningless, so
    // skip that check when shared (the net-vs-gross-vs-tax self-consistency
    // check below still applies — it's about THIS line's own numbers).
    const lg = money(line.gross_amount), rg = money(receipt.gross);
    if (!shared && lg !== null && rg !== null && Math.abs(lg - rg) > 0.02)
      add("amount_mismatch", "medium", `Form line ${lg} vs receipt total ${rg}.`);
    const ln = money(line.net_amount), lt = money(line.tax_amount);
    if (lg !== null && ln !== null && lt !== null && Math.abs(ln + lt - lg) > 0.02)
      add("net_tax_mismatch", "low", `net ${ln} + tax ${lt} != gross ${lg}.`);
    const conf = receipt.confidence; // still meaningful when shared — a blurry photo is blurry either way
    if (conf != null && Number(conf) < LOW_CONFIDENCE_THRESHOLD)
      add("low_confidence", "medium", `Receipt read confidence ${conf}.`);
  }

  if (SITE_TIED_CATEGORIES.has(line.category) && project && formProvince && project.province &&
      String(formProvince).toUpperCase() !== String(project.province).toUpperCase())
    add("geo_mismatch", "medium", `${line.category} on a ${project.province} project, form says ${formProvince}.`);

  return flags;
}

// ---------------------------------------------------------------------------
// /intake
// ---------------------------------------------------------------------------

// Shared by /intake (PA, service key) and /submissions/upload (Einbau ID, the
// app's own drag-and-drop). Stores the attachments, creates a skeleton
// submission, kicks off the (slow) Claude parse in the background via
// ctx.waitUntil, and returns fast — for /intake that's what stops Power
// Automate from timing out at ~2min and retrying the whole thing 7 times; for
// the app it's what lets the UI navigate to the review page immediately.
async function createSubmissionFromAttachments(env, sql, ctx, {
  atts, employeeName = null, employeeProcoreId = null, employeeEmail = null, province = null, projectNumber = null,
  rawEmail = null, expenseIdHint = null, historyText, origin = "email", createdBy = null,
}) {
  // Nobody tells us what each file is: Claude reads them all and says which one is the
  // form (if any) and how many receipts each holds. Until it has answered, the first PDF
  // is shown as the form — a guess that parseSubmission corrects.
  const guessedForm = atts.find((a) => (a.contentType || "").toLowerCase().includes("pdf")) || null;
  const storeAtts = atts.slice(0, MAX_FILES);

  // R2 keys are opaque — a UUID prefix, unrelated to the Expense ID (which we may
  // not know yet). Sequential puts keep the subrequest peak low.
  const keyPrefix = crypto.randomUUID();
  const stored = [];
  for (const a of storeAtts) {
    const key = `${keyPrefix}/${a.name}`;
    await env.RECEIPTS.put(key, base64ToBytes(a.base64), { httpMetadata: { contentType: a.contentType } });
    stored.push({ key, kind: a === guessedForm ? "form" : "receipt", contentType: a.contentType, base64: a.base64 });
  }

  const expenseId = expenseIdHint || `pending-${keyPrefix}`;
  let project = null;
  if (projectNumber) {
    const [p] = await sql`select * from projects_cache where project_number = ${projectNumber} limit 1`;
    project = p || null;
  }

  const history = [historyEvent("intake", historyText)];
  const [sub] = await sql`
    insert into submissions
      (expense_id, employee_name, employee_procore_id, employee_email, province, project_number, project_procore_id, project_name, project_stage,
       status, flags, raw_email, history, submitted_at, origin, created_by)
    values
      (${expenseId}, ${employeeName}, ${employeeProcoreId}, ${employeeEmail}, ${(province || "").toUpperCase().slice(0, 2) || null},
       ${projectNumber}, ${project?.procore_id || null}, ${project?.name || null}, ${project?.stage || null},
       ${origin === "email" ? "needs_review" : "draft"}, ${JSON.stringify([{ code: "parsing", severity: "low", detail: "Reading the form and receipts — refresh in a minute." }])}::jsonb,
       ${rawEmail}, ${JSON.stringify(history)}::jsonb, now(), ${origin}, ${createdBy})
    returning *`;

  await sql.transaction(
    stored.map((s) => sql`insert into receipts (submission_id, r2_key, kind) values (${sub.id}, ${s.key}, ${s.kind})`)
  );

  // The slow part. Email intake (Power Automate has no browser to drive it) parses in the
  // background, which Cloudflare cuts off after ~30 s. An app upload leaves the submission
  // "parsing" and the review page calls POST /submissions/:id/parse, which has no such cap
  // and reports progress.
  if (origin === "email") {
    ctx.waitUntil(
      parseSubmission(env, sql, sub.id, { files: stored.map((s) => ({ key: s.key, contentType: s.contentType, base64: s.base64 })) })
        .catch((err) => console.error("background parse failed for", sub.id, err && err.message))
    );
  }

  return sub;
}

async function handleIntake(request, env, sql, ctx) {
  const body = await parseBody(request);
  const rawEmail = body.body || null;
  const fromEmail = body.employee_email || body.from || null;

  // Cheap Expense ID (subject/body only — no Claude). Enough for fast dedup.
  const cheapId = extractExpenseId(body);
  if (cheapId) {
    const [existing] = await sql`select * from submissions where expense_id = ${cheapId}`;
    if (existing) {
      const note = stripHtml(rawEmail || "").slice(0, 500);
      const reopened = existing.status === "approved" || existing.status === "rejected";
      const hist = [...(existing.history || []), historyEvent("reply_received", note || "(reply, no readable body)")];
      const fl = reopened
        ? [...(existing.flags || []), { code: "reply_on_closed", severity: "high", detail: `Reply on an already-${existing.status} form.` }]
        : existing.flags;
      const [u] = await sql`
        update submissions set history = ${JSON.stringify(hist)}::jsonb, flags = ${JSON.stringify(fl)}::jsonb,
          status = 'needs_review', updated_at = now()
        where id = ${existing.id} returning id, expense_id, status`;
      return json({ merged: true, submission: u }, 200);
    }
  }

  const atts = normalizeAttachments(body);
  if (atts.length === 0) return json({ error: "no_attachments", detail: "No form or receipts on the email." }, 422);

  const sub = await createSubmissionFromAttachments(env, sql, ctx, {
    atts,
    employeeName: body.employee_name || null,
    employeeEmail: fromEmail, // who sent it — shown to reviewers for context, never used for any permission check
    province: body.province,
    projectNumber: (body.project_number && String(body.project_number).trim()) || null,
    rawEmail,
    expenseIdHint: cheapId,
    historyText: `Received from ${fromEmail || "(unknown)"}.`,
  });

  return json({ created: true, submission: { id: sub.id, expense_id: sub.expense_id, status: sub.status, parsing: true } }, 201);
}

// POST /submissions/upload (Einbau ID) — upload the form + receipts straight
// from the app instead of emailing them in. Same background-parse pipeline as
// /intake; the response comes back as soon as the files are stored, so the UI
// can navigate straight to the review page while Claude reads it.
//
// A submitter-level caller (isReviewer false) is submitting their OWN
// expense with no PDF form — origin/created_by/employee_name are forced
// rather than taken from the body, so they can't claim someone else's name
// or spoof a reviewer-style "upload" row.
// A whole positive integer from a request or from HELM (ids can arrive as numbers or strings), else null.
function positiveInt(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function handleUpload(request, env, sql, ctx, auth) {
  const body = await parseBody(request);
  const atts = normalizeAttachments(body);
  if (atts.length === 0) return json({ error: "no_attachments", detail: "No files were uploaded." }, 422);

  const isPmSubmission = auth.isPmSubmitter && !auth.isReviewer;
  // Anyone submitting through the portal must say who the expense is for at
  // creation (a submitter is forced to themselves below). Payment only ever
  // goes to the named employee, so mislabelling can't pay the submitter.
  if (!isPmSubmission && !(body.employee_name || "").toString().trim()) {
    return json({ error: "employee_required", detail: "Say which employee this expense is for." }, 400);
  }
  const sub = await createSubmissionFromAttachments(env, sql, ctx, {
    atts,
    employeeName: isPmSubmission
      ? (auth.user.displayName || auth.user.username)
      : (body.employee_name || "").toString().trim() || null,
    // the Procore user picked in the employee dropdown, or (a submitter expensing for themselves) the one
    // HELM links to them; Approve re-checks it against the name before using it
    employeeProcoreId: positiveInt(isPmSubmission ? auth.user.fields?.procoreUser?.id : body.employee_procore_id),
    projectNumber: (body.project_number && String(body.project_number).trim()) || null,
    historyText: isPmSubmission
      ? `Submitted by ${auth.user.username} for their own reimbursement.`
      : `Uploaded by ${auth.user.username} in the app.`,
    origin: isPmSubmission ? "pm_direct" : "upload",
    createdBy: auth.user.username,
  });

  return json({ created: true, submission: { id: sub.id, expense_id: sub.expense_id, status: "needs_review", parsing: true } }, 201);
}

// Background: the Claude call, matching, line inserts, receipt enrichment, flags.
// `files`: every stored file of the submission — [{ key (R2), contentType, base64 }] — in
// a stable order. Claude decides which is the form and how many receipts each holds.
async function parseSubmission(env, sql, submissionId, { files }) {
  // Live progress for the review page: the transient "parsing" flag carries the phase and
  // batch counts plus a timestamp that a heartbeat keeps fresh, so the page can show what
  // it is working through and tell a stalled parse from a slow one. Writes only while the
  // flag still exists, so a late heartbeat can never overwrite the final flags.
  const startedAt = new Date().toISOString();
  let progress = { phase: "reading", done: 0, total: Math.max(1, Math.ceil(files.length / FILE_BATCH)) };
  const writeProgress = async () => {
    const detail = progress.phase === "saving"
      ? "Saving the lines and matching receipts…"
      : `Reading ${files.length} file${files.length === 1 ? "" : "s"} with Claude — ${progress.done} of ${progress.total} batch${progress.total === 1 ? "" : "es"} done`;
    const flag = { code: "parsing", severity: "low", detail, running: true, files: files.length, ...progress, started_at: startedAt, updated_at: new Date().toISOString() };
    await sql`update submissions set flags = ${JSON.stringify([flag])}::jsonb, updated_at = now()
      where id = ${submissionId} and flags @> '[{"code":"parsing"}]'::jsonb`;
  };
  await writeProgress().catch(() => {});
  const heartbeat = setInterval(() => { writeProgress().catch(() => {}); }, 15000);

  let claude = null, claudeError = null;
  try {
    claude = await readAttachments(env, files, (p) => { progress = { ...progress, ...p }; return writeProgress(); });
  } catch (e) {
    claudeError = e.message;
  } finally {
    clearInterval(heartbeat);
  }
  progress = { ...progress, phase: "saving" };
  await writeProgress().catch(() => {});
  const form = (claude && claude.form) || {};
  const claudeReceipts = claude && Array.isArray(claude.receipts) ? claude.receipts : [];
  const claudeMatches = claude && Array.isArray(claude.matches) ? claude.matches : [];

  const [sub] = await sql`select * from submissions where id = ${submissionId}`;
  if (!sub) return;

  // Fill in the Expense ID if the form gave us a real one and we were on a placeholder.
  let expenseId = sub.expense_id;
  const formId = form.expense_id && String(form.expense_id).trim();
  if (formId && sub.expense_id.startsWith("pending-") && formId !== sub.expense_id) {
    try {
      await sql`update submissions set expense_id = ${formId} where id = ${submissionId}`;
      expenseId = formId;
    } catch {
      // Someone else already holds this Expense ID — almost always the same
      // invoice arriving twice (e.g. uploaded directly in the app AND emailed
      // in). Flagged AND blocked from Approve below — a human has to look at
      // both and reject/delete whichever one shouldn't post.
      const [dupe] = await sql`select id, status from submissions where expense_id = ${formId}`;
      const detail = dupe
        ? `Form's Expense ID "${formId}" is already on submission ${dupe.id} (status: ${dupe.status}). Approve is blocked until this is resolved — reject or delete whichever one shouldn't post.`
        : `Form's Expense ID "${formId}" is already used by another submission.`;
      await sql`update submissions set flags = coalesce(flags, '[]'::jsonb) || ${JSON.stringify([{ code: "duplicate_expense_id", severity: "high", detail }])}::jsonb where id = ${submissionId}`;
    }
  }

  // Resolve project (prefer the form's number over any the email body carried).
  const projectNumber = (formId && form.project_number && String(form.project_number).trim()) || sub.project_number || null;
  let project = null;
  if (projectNumber) {
    const [p] = await sql`select * from projects_cache where project_number = ${projectNumber} limit 1`;
    project = p || null;
  }
  const province = ((form.province || sub.province || "") + "").toUpperCase().slice(0, 2) || null;
  const employeeName = form.employee_name || sub.employee_name || null;
  const dateAuthorized = /^\d{4}-\d{2}-\d{2}$/.test(form.date_authorized || "") ? form.date_authorized : sub.date_authorized || null;
  await sql`
    update submissions set employee_name = ${employeeName}, province = ${province}, project_number = ${projectNumber},
      date_authorized = ${dateAuthorized},
      form_employee_name = ${(form.employee_name && String(form.employee_name).trim()) || null},
      project_procore_id = ${project?.procore_id || null}, project_name = ${project?.name || null}, project_stage = ${project?.stage || null},
      updated_at = now()
    where id = ${submissionId}`;

  // One receipt record per receipt Claude found (several can share a stored file — a photo
  // of five stubs is five records), and the form file marked as the form. If Claude failed
  // we leave the records as they were.
  let enriched = [];
  if (!claudeError) {
    const stored = await sql`select * from receipts where submission_id = ${submissionId} order by created_at asc, id asc`;
    const rowByKey = new Map();
    for (const r of stored) {
      if (rowByKey.has(r.r2_key)) await sql`delete from receipts where id = ${r.id}`; // a re-parse starts the per-receipt records afresh
      else rowByKey.set(r.r2_key, r);
    }
    const formKey = claude.form && Number.isInteger(Number(claude.form.file)) ? files[Number(claude.form.file)]?.key : null;
    for (const [key, row] of rowByKey) {
      const kind = key === formKey ? "form" : "receipt";
      await sql`update receipts set kind = ${kind}, vendor = null, receipt_date = null, subtotal = null, tax_json = null, gross = null, confidence = null, note = case when note = ${GENERATED_FORM_NOTE} then note else null end, page_start = null, page_end = null where id = ${row.id}`;
      row.kind = kind;
      row.used = false;
    }
    for (let i = 0; i < claudeReceipts.length; i++) {
      const c = claudeReceipts[i] || {};
      const key = files[Number(c.file)]?.key;
      const base = key && rowByKey.get(key);
      if (!base || base.kind === "form") continue; // a receipt "found" in the form file or a file that doesn't exist: ignore
      const vals = {
        vendor: c.vendor || null, date: /^\d{4}-\d{2}-\d{2}$/.test(c.date) && c.date <= torontoDate() ? c.date : null, subtotal: money(c.subtotal), gross: money(c.gross),
        tax: c.tax_lines ? JSON.stringify(c.tax_lines) : null, currency: c.currency || "CAD",
        conf: Number.isFinite(Number(c.confidence)) ? Number(c.confidence) : null, note: c.label ? String(c.label).slice(0, 200) : null,
        ...pageRange(c.pages),
      };
      let id = base.id;
      if (!base.used) {
        base.used = true;
        await sql`update receipts set vendor = ${vals.vendor}, receipt_date = ${vals.date}, subtotal = ${vals.subtotal}, tax_json = ${vals.tax}::jsonb,
          gross = ${vals.gross}, currency = ${vals.currency}, confidence = ${vals.conf}, note = ${vals.note},
          page_start = ${vals.ps}, page_end = ${vals.pe} where id = ${id}`;
      } else {
        const [ins] = await sql`insert into receipts (submission_id, r2_key, kind, vendor, receipt_date, subtotal, tax_json, gross, currency, confidence, note, page_start, page_end)
          values (${submissionId}, ${base.r2_key}, 'receipt', ${vals.vendor}, ${vals.date}, ${vals.subtotal}, ${vals.tax}::jsonb, ${vals.gross}, ${vals.currency}, ${vals.conf}, ${vals.note}, ${vals.ps}, ${vals.pe})
          returning id`;
        id = ins.id;
      }
      enriched.push({ id, idx: i, vendor: vals.vendor, gross: vals.gross, receipt_date: vals.date, subtotal: vals.subtotal, tax_json: c.tax_lines || null, description: c.description, category: c.category });
    }
  }
  const receiptRows = await sql`select * from receipts where submission_id = ${submissionId} order by (kind = 'form') desc, created_at asc`;

  // Lines → match → net → insert. The form's rows if there is a form with rows; otherwise
  // one line per receipt (a web upload of just invoices, a photo of parking stubs, ...).
  let formLines = Array.isArray(form.line_items) ? form.line_items : [];
  let matchHints = claudeMatches;
  let synthesized = false;
  if (!formLines.length && enriched.length) {
    synthesized = true;
    formLines = enriched.map((r, i) => ({
      row: i + 1, date: r.receipt_date, description: r.description || r.vendor || "Receipt", category: r.category, gross: r.gross,
    }));
    matchHints = enriched.map((r, i) => ({ row: i + 1, receipt_index: r.idx, confidence: 0.95 }));
  }
  const lines = formLines.map((li, i) => {
    const category = normalizeCategory(li.category);
    return {
      row_index: Number.isFinite(Number(li.row)) ? Number(li.row) : i + 1,
      line_date: li.date || null,
      description: (li.description || "").toString().slice(0, 500),
      category,
      is_flat_claim: NO_RECEIPT_CATEGORIES.has(category),
      gross_amount: money(li.gross),
    };
  });
  // Lines built straight from receipts are matched 1:1 by construction — no amount needed.
  const matches = synthesized
    ? new Map(enriched.map((r, i) => [i + 1, { receipt_id: r.id, method: "auto", confidence: 0.95, flag: null }]))
    : matchLinesToReceipts(lines, enriched, matchHints);
  const lineInserts = lines.map((l) => {
    const mm = matches.get(l.row_index) || null;
    const receiptId = mm?.receipt_id || null;
    const receiptRow = receiptId ? enriched.find((r) => r.id === receiptId) : null;
    const d = deriveLineNet(l, receiptRow, province);
    const lf = computeLineFlags({ ...l, receipt_id: receiptId, net_amount: d.net, tax_amount: d.tax, tax_source: d.tax_source }, receiptRow, province, project);
    if (mm?.flag) lf.unshift(mm.flag);
    return sql`
      insert into line_items
        (submission_id, row_index, line_date, description, category, is_flat_claim, gross_amount, tax_amount, net_amount, tax_source,
         receipt_id, match_method, match_confidence, cost_code, tax_code, flags, employee_name, project_number, project_procore_id)
      values
        (${submissionId}, ${l.row_index}, ${l.line_date}, ${l.description}, ${l.category}, ${l.is_flat_claim}, ${l.gross_amount}, ${d.tax}, ${d.net}, ${d.tax_source},
         ${receiptId}, ${mm?.method || "none"}, ${mm?.confidence ?? null}, ${""}, ${""}, ${JSON.stringify(lf)}::jsonb, ${employeeName}, ${projectNumber}, ${project?.procore_id || null})`;
  });
  if (lineInserts.length) await sql.transaction(lineInserts);

  // Recompute form flags from scratch (drops the transient `parsing` flag).
  const linesMini = lines.map((l) => ({ receipt_id: matches.get(l.row_index)?.receipt_id || null }));
  const [freshSub] = await sql`select * from submissions where id = ${submissionId}`;
  const formFlags = computeFormFlags(freshSub, project, receiptRows.map((r) => ({ id: r.id, kind: r.kind })), linesMini);
  if (claudeError) formFlags.unshift({ code: "parse_failed", severity: "high", detail: `Automatic parsing failed: ${claudeError}. Build the lines by hand.` });
  const dupFlag = (freshSub.flags || []).find((f) => f.code === "duplicate_expense_id");
  if (dupFlag) formFlags.unshift(dupFlag);
  await sql`update submissions set flags = ${JSON.stringify(formFlags)}::jsonb, updated_at = now() where id = ${submissionId}`;
}

// ---------------------------------------------------------------------------
// review-queue routes
// ---------------------------------------------------------------------------

const SUB_SUMMARY = `
  s.id, s.expense_id, s.employee_name, s.employee_email, s.province,
  s.project_number, s.project_name, s.project_stage, s.status, s.flags,
  s.origin, s.created_by, s.approver, s.submitted_for_review_at, s.resubmitted_at,
  s.reviewed_by, s.reviewed_at, s.procore_direct_cost_id, s.submitted_at, s.created_at, s.updated_at`;

// `ownerFilter`: a username to scope the list to (submitter-level callers
// see only their own rows), or null for full access.
// What the list can be sorted by. The values are SQL, never taken from the request: the request only picks a key.
const LIST_SORTS = {
  date: "coalesce(s.reviewed_at, s.created_at)", // approved date for approved ones, otherwise when it was created
  employee: "lower(s.employee_name)",
  project: "s.project_number",
  amount: "coalesce(li.net_total, 0)",
  expense: "s.expense_id",
};

// "50%" in a search box must mean 50 followed by a percent sign, not "50 and anything".
function likePattern(text) {
  const t = String(text || "").trim().slice(0, 80);
  return t ? "%" + t.replace(/([%_\\])/g, "\\$1") + "%" : null;
}

// GET /submissions?status=&mine=1&q=&project=&employee=&from=&to=&sort=&dir=
//   q        keywords (each word must match somewhere): expense id, employee, project number/name, Procore Direct
//            Cost id, who created/approved it, any line's description, any receipt's vendor
//   project  part of a project number or name      employee  part of the employee's name
//   from/to  YYYY-MM-DD, against the approved date (or created date if not approved), Toronto time
//   sort     date | employee | project | amount | expense      dir  asc | desc
async function handleList(url, sql, viewer, me = null) {
  const sp = url.searchParams;
  const params = [];
  const add = (v) => { params.push(v); return "$" + params.length; };
  const where = [];

  if (sp.get("status")) where.push(`s.status = ${add(sp.get("status"))}`);
  if (viewer) {
    // a general user: what they created, or what is about them (see viewerIdentity)
    const u = add(viewer.username);
    const names = add(viewer.names);
    const pid = add(viewer.procoreId);
    const squash = (col) => `lower(regexp_replace(trim(coalesce(${col}, '')), '\\s+', ' ', 'g'))`;
    where.push(`(lower(s.created_by) = ${u}
      or ${squash("s.employee_name")} = any(${names}::text[])
      or ${squash("s.form_employee_name")} = any(${names}::text[])
      or (${pid}::bigint is not null and s.employee_procore_id = ${pid}::bigint))`);
  }
  where.push(`(s.status <> 'draft' or lower(s.created_by) = ${add(String(me || "").toLowerCase())})`);
  if (sp.get("mine") === "1") {
    const who = add(String(me || "").toLowerCase());
    where.push(`(s.approver is null or lower(s.approver) = ${who})`);
  }

  const words = String(sp.get("q") || "").trim().split(/\s+/).filter(Boolean).slice(0, 5);
  for (const w of words) {
    const p = add(likePattern(w));
    where.push(`(s.expense_id ilike ${p} or s.employee_name ilike ${p} or s.project_number ilike ${p} or s.project_name ilike ${p}
      or s.procore_direct_cost_id ilike ${p} or s.created_by ilike ${p} or s.reviewed_by ilike ${p}
      or exists (select 1 from line_items x where x.submission_id = s.id and x.description ilike ${p})
      or exists (select 1 from receipts r where r.submission_id = s.id and r.vendor ilike ${p}))`);
  }
  const project = likePattern(sp.get("project"));
  if (project) { const p = add(project); where.push(`(s.project_number ilike ${p} or s.project_name ilike ${p})`); }
  const employee = likePattern(sp.get("employee"));
  if (employee) where.push(`s.employee_name ilike ${add(employee)}`);

  const day = "(coalesce(s.reviewed_at, s.created_at) at time zone 'America/Toronto')::date";
  const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || "");
  if (isDate(sp.get("from"))) where.push(`${day} >= ${add(sp.get("from"))}::date`);
  if (isDate(sp.get("to"))) where.push(`${day} <= ${add(sp.get("to"))}::date`);

  const sortKey = Object.hasOwn(LIST_SORTS, sp.get("sort")) ? sp.get("sort") : null;
  const dir = sp.get("dir") === "asc" ? "asc" : "desc";
  const order = sortKey
    ? `${LIST_SORTS[sortKey]} ${dir} nulls last, s.created_at desc`
    : `${LIST_SORTS.date} desc`; // newest first, as before

  // v1 of the Neon driver only takes tagged templates; a built-up query with $1 placeholders goes through sql.query
  const rows = await sql.query(
    `select ${SUB_SUMMARY},
            (select count(*)::int from submissions x where x.created_by = s.created_by and x.created_at <= s.created_at) as creator_seq,
            coalesce(li.n, 0) as line_count, coalesce(li.net_total, 0) as net_total,
            coalesce(li.flag_count, 0) as line_flag_count
     from submissions s
     left join (
       select submission_id, count(*) n, sum(net_amount) net_total, sum(jsonb_array_length(flags)) flag_count
       from line_items group by submission_id
     ) li on li.submission_id = s.id
     where ${where.join(" and ")}
     order by ${order} limit 500`,
    params
  );
  return json({ submissions: rows, truncated: rows.length === 500 });
}

// GET /export?from=YYYY-MM-DD&to=YYYY-MM-DD&status=approved (Einbau ID,
// reviewer-only). One row per expense line, for a payroll run or a period
// report. Filtered by reviewed_at (when it was approved -- when it actually
// became payable), not the expense's own date. `has_form` flags the rows a
// payroll run can no longer spot by "a PDF form exists in Procore" now that
// pm_direct submissions skip the PDF entirely -- first-pass shape, expected
// to be adjusted once this runs against a real payroll cycle.
async function handleExport(url, sql) {
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (!from || !to) return json({ error: "range_required", detail: "Pass ?from=YYYY-MM-DD&to=YYYY-MM-DD." }, 400);
  const status = url.searchParams.get("status") || "approved";

  const rows = await sql`
    select
      s.expense_id, s.origin, s.employee_name, s.project_number, s.project_name,
      l.category, l.line_date, l.net_amount, l.description, l.receipt_override_by,
      exists (select 1 from receipts r where r.submission_id = s.id and r.kind = 'form') as has_form,
      s.procore_direct_cost_id, s.reviewed_by, s.reviewed_at
    from line_items l
    join submissions s on s.id = l.submission_id
    where s.status = ${status}
      and s.reviewed_at >= ${from}::date and s.reviewed_at < (${to}::date + interval '1 day')
    order by s.reviewed_at asc, s.expense_id asc, l.row_index asc nulls last`;

  const header = [
    "expense_id", "origin", "employee_name", "project_number", "project_name",
    "category", "line_date", "net_amount", "description", "receipt_override_by", "has_form",
    "procore_direct_cost_id", "reviewed_by", "reviewed_at",
  ];
  const csvEscape = (v) => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csvLines = [header.join(",")];
  for (const r of rows) {
    csvLines.push(header.map((h) => csvEscape(h === "has_form" ? (r[h] ? "yes" : "no") : r[h])).join(","));
  }

  return new Response(csvLines.join("\r\n"), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="tally-export-${from}-to-${to}.csv"`,
      ...corsHeaders(),
    },
  });
}

async function handleDetail(id, sql, user) {
  const [sub] = await sql`
    select s.*, (select count(*)::int from submissions x where x.created_by = s.created_by and x.created_at <= s.created_at) as creator_seq
    from submissions s where s.id = ${id}`;
  if (!sub) return json({ error: "not_found" }, 404);
  const line_items = await sql`select * from line_items where submission_id = ${id} order by row_index asc nulls last, created_at asc`;
  const receipts = await sql`
    select id, submission_id, r2_key, kind, vendor, receipt_date, subtotal, tax_json, gross, currency, confidence, note, page_start, page_end, created_at
    from receipts where submission_id = ${id} order by (kind = 'form') desc, created_at asc, id asc`;
  return json({ submission: sub, line_items, receipts, self_approval: selfApprovalReason(user, sub) });
}

// Reviewer corrections to the form header — Claude misread the Expense ID, the
// employee, or the project number.
async function handleSubmissionPatch(subId, request, sql, user, submitterOnly = false) {
  const body = await parseBody(request).catch(() => ({}));
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  if (!sub) return json({ error: "not_found" }, 404);

  // A submitter can't re-point their expense at someone else or rewrite its
  // Expense ID — payment goes to the named employee, so who it's for is fixed.
  if (submitterOnly) { delete body.employee_name; delete body.expense_id; }
  const nextName = body.employee_name !== undefined ? ((body.employee_name || "").toString().slice(0, 200) || null) : sub.employee_name;
  let nextExpenseId = sub.expense_id;
  if (body.expense_id !== undefined) {
    nextExpenseId = (body.expense_id || "").toString().trim();
    if (!nextExpenseId) return json({ error: "expense_id_required" }, 400);
  }
  const reResolve = body.project_number !== undefined;
  const nextProjNum = reResolve ? ((body.project_number || "").toString().trim() || null) : sub.project_number;
  let proj = { procore_id: sub.project_procore_id, name: sub.project_name, stage: sub.project_stage };
  if (reResolve) {
    proj = { procore_id: null, name: null, stage: null };
    if (nextProjNum) {
      const [p] = await sql`select * from projects_cache where project_number = ${nextProjNum} limit 1`;
      if (p) proj = { procore_id: p.procore_id, name: p.name, stage: p.stage };
    }
  }

  let row;
  try {
    [row] = await sql`
      update submissions set
        expense_id = ${nextExpenseId}, employee_name = ${nextName}, project_number = ${nextProjNum},
        project_procore_id = ${proj.procore_id}, project_name = ${proj.name}, project_stage = ${proj.stage},
        updated_at = now()
      where id = ${subId} returning *`;
  } catch (e) {
    if (/unique|duplicate/i.test(e.message)) {
      return json({ error: "expense_id_taken", detail: "Another submission already has that Expense ID." }, 409);
    }
    throw e;
  }
  // A cost code is a line in ONE project's budget, so moving the expense to another project clears them.
  const moved = reResolve && String(proj.procore_id ?? "") !== String(sub.project_procore_id ?? "");
  if (reResolve) {
    await sql`update line_items set project_number = ${nextProjNum}, project_procore_id = ${proj.procore_id}, updated_at = now() where submission_id = ${subId}`;
  }
  if (moved) await sql`update line_items set cost_code = '' where submission_id = ${subId}`;
  await bumpForm(sql, subId, historyEvent("submission_edited", `${user.username} edited the form header${moved ? " and changed the project, so the cost codes were cleared" : ""}`));
  const form_flags = await recomputeFormFlags(sql, subId);
  return json({ submission: row, form_flags });
}

async function handleReceipt(id, url, env, sql) {
  const key = url.searchParams.get("key");
  if (!key) return json({ error: "key_required" }, 400);
  const [r] = await sql`select r2_key from receipts where submission_id = ${id} and r2_key = ${key} limit 1`;
  if (!r) return json({ error: "key_not_on_submission" }, 403);
  const obj = await env.RECEIPTS.get(key);
  if (!obj) return json({ error: "object_missing" }, 404);
  return new Response(obj.body, {
    headers: {
      "Content-Type": obj.httpMetadata?.contentType || "application/octet-stream",
      "Cache-Control": "private, max-age=300",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

// The project's BUDGETED cost codes for the review UI's per-line pickers (only codes Procore will let a cost be
// charged to), plus the default for each category when that default is itself budgeted.
async function handleCostCodes(id, env, sql) {
  const [sub] = await sql`select * from submissions where id = ${id}`;
  if (!sub) return json({ error: "not_found" }, 404);
  if (!sub.project_procore_id) return json({ error: "no_project", detail: "Form isn't linked to a Procore project." }, 422);

  const token = await getProcoreToken(env);
  let codes = [];
  try {
    codes = await listProjectWbsCodes(env, token, procoreFetch, sub.project_procore_id, { fresh: true }); // a code just added to the budget shows up on the next open
  } catch (e) {
    return json({ error: "procore_lookup_failed", detail: e.message }, 502);
  }
  const norm = (s) => String(s || "").replace(/\s/g, "").toLowerCase();
  const defaults = {};
  for (const [cat, flat] of Object.entries(CATEGORY_TO_WBS_CODE)) {
    if (!flat) { defaults[cat] = { flat_code: null, wbs_code_id: null }; continue; }
    const hit = codes.find((c) => norm(c.code) === norm(flat)); // exact and budgeted only, never "closest"
    defaults[cat] = { flat_code: flat, wbs_code_id: hit?.id || null };
  }

  let taxCodes = [];
  try {
    taxCodes = JSON.parse(env.PROCORE_TAX_CODES || "[]");
  } catch {
    taxCodes = [];
  }
  const project = await projectForSubmission(sub, sql);
  const province = (sub.province || project?.province || "").toUpperCase().slice(0, 2) || null;
  const defaultTaxCodeId = taxCodeIdForProvince(env, province);

  return json({ codes, defaults, tax_codes: taxCodes, default_tax_code_id: defaultTaxCodeId });
}

// ---------------------------------------------------------------------------
// line CRUD + matching
// ---------------------------------------------------------------------------

async function recomputeFormFlags(sql, submissionId) {
  const [sub] = await sql`select * from submissions where id = ${submissionId}`;
  if (!sub) return [];
  const lines = await sql`select id, receipt_id, category, is_flat_claim from line_items where submission_id = ${submissionId}`;
  const receipts = await sql`select id, kind from receipts where submission_id = ${submissionId}`;
  const project = await projectForSubmission(sub, sql);
  // preserve any parse-failure flag that isn't recomputable
  const keep = (sub.flags || []).filter((f) => f.code === "claude_failed");
  const flags = [...keep, ...computeFormFlags(sub, project, receipts, lines)];
  await sql`update submissions set flags = ${JSON.stringify(flags)}::jsonb, updated_at = now() where id = ${submissionId}`;
  return flags;
}

// Recompute net/tax/flags for every line currently pointing at `receiptId`,
// given its CURRENT sharing membership. Call this after any match/unmatch/
// delete that could change how many lines a receipt backs — a line matched
// while it was the receipt's only user needs to drop back to an estimate the
// moment a second line claims the same photo, and vice versa when un-shared.
// A line the reviewer set by hand (tax_source = 'manual') is left alone —
// a sibling joining/leaving the shared receipt must not silently overwrite
// a number someone typed in on purpose.
async function resyncLinesForReceipt(sql, subId, receiptId, province, project) {
  if (!receiptId) return;
  const [receipt] = await sql`select * from receipts where id = ${receiptId}`;
  if (!receipt) return;
  const siblings = await sql`select * from line_items where submission_id = ${subId} and receipt_id = ${receiptId}`;
  const shared = siblings.length > 1;
  for (const l of siblings) {
    if (l.tax_source === "manual") {
      const lf = computeLineFlags(l, receipt, province, project, { shared });
      await sql`update line_items set flags = ${JSON.stringify(lf)}::jsonb, updated_at = now() where id = ${l.id}`;
      continue;
    }
    const d = deriveLineNet(l, receipt, province, { shared });
    const lf = computeLineFlags({ ...l, net_amount: d.net, tax_amount: d.tax, tax_source: d.tax_source }, receipt, province, project, { shared });
    await sql`
      update line_items set net_amount = ${d.net}, tax_amount = ${d.tax}, tax_source = ${d.tax_source},
        flags = ${JSON.stringify(lf)}::jsonb, updated_at = now()
      where id = ${l.id}`;
  }
}

// Adds a history entry. It does NOT change the status: it used to flip any open expense to needs_review on every
// edit, which silently turned drafts into queue items and un-sent-back revision requests.
async function bumpForm(sql, submissionId, event) {
  await sql`
    update submissions
    set history = coalesce(history, '[]'::jsonb) || ${JSON.stringify([event])}::jsonb,
        updated_at = now()
    where id = ${submissionId}`;
}

async function handleLineAdd(subId, request, sql, user) {
  const body = await parseBody(request).catch(() => ({}));
  const category = normalizeCategory(body.category);
  if (!CATEGORIES.has(category)) return json({ error: "bad_category" }, 400);
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  if (!sub) return json({ error: "not_found" }, 404);

  const gross = money(body.gross_amount);
  const isFlat = NO_RECEIPT_CATEGORIES.has(category);
  const line = {
    line_date: body.line_date || null,
    description: (body.description || "").toString().slice(0, 500),
    category, is_flat_claim: isFlat,
    gross_amount: gross,
  };
  const d = deriveLineNet(line, null, sub.province);
  const project = await projectForSubmission(sub, sql);
  const lf = computeLineFlags({ ...line, receipt_id: null, net_amount: d.net, tax_amount: d.tax, tax_source: d.tax_source }, null, sub.province, project);
  const [{ max }] = await sql`select coalesce(max(row_index), 0) as max from line_items where submission_id = ${subId}`;

  const [row] = await sql`
    insert into line_items
      (submission_id, row_index, line_date, description, category, is_flat_claim, gross_amount, tax_amount, net_amount, tax_source,
       match_method, cost_code, tax_code, flags, employee_name, project_number, project_procore_id)
    values
      (${subId}, ${Number(max) + 1}, ${line.line_date}, ${line.description}, ${category}, ${isFlat}, ${gross}, ${d.tax}, ${d.net}, ${d.tax_source},
       'none', ${""}, ${""}, ${JSON.stringify(lf)}::jsonb, ${sub.employee_name}, ${sub.project_number}, ${sub.project_procore_id})
    returning *`;
  await bumpForm(sql, subId, historyEvent("line_added", `${user.username} added a ${category} line`));
  const form_flags = await recomputeFormFlags(sql, subId);
  return json({ line: row, form_flags });
}

async function handleLinePatch(subId, lineId, request, sql, user) {
  const body = await parseBody(request).catch(() => ({}));
  const [line] = await sql`select * from line_items where id = ${lineId} and submission_id = ${subId}`;
  if (!line) return json({ error: "not_found" }, 404);
  const [sub] = await sql`select * from submissions where id = ${subId}`;

  const next = { ...line };
  if (body.line_date !== undefined) next.line_date = body.line_date || null;
  if (body.description !== undefined) next.description = (body.description || "").toString().slice(0, 500);
  if (body.category !== undefined) {
    next.category = normalizeCategory(body.category);
    next.is_flat_claim = NO_RECEIPT_CATEGORIES.has(next.category);
  }
  if (body.gross_amount !== undefined) next.gross_amount = money(body.gross_amount);
  if (body.cost_code !== undefined) next.cost_code = (body.cost_code || "").toString();
  if (body.tax_code !== undefined) next.tax_code = (body.tax_code || "").toString();

  let receipt = null, shared = false;
  if (next.is_flat_claim) {
    next.receipt_id = null;
  } else if (next.receipt_id) {
    [receipt] = await sql`select * from receipts where id = ${next.receipt_id}`;
    const [{ count }] = await sql`select count(*)::int as count from line_items where submission_id = ${subId} and receipt_id = ${next.receipt_id} and id != ${lineId}`;
    shared = count > 0;
  }

  if (body.net_amount !== undefined && money(body.net_amount) !== null) {
    // Typed by hand — mark it 'manual' so a later shared-receipt resync
    // (another line joining/leaving the same receipt) leaves it alone.
    next.net_amount = money(body.net_amount);
    next.tax_source = "manual";
    // the tax is whatever is left of the gross, so net + tax always adds up (a stale tax from an
    // earlier estimate or a foreign-currency receipt used to trip a false "doesn't reconcile" flag)
    if (money(next.gross_amount) !== null) next.tax_amount = round2(money(next.gross_amount) - next.net_amount);
  } else if (!next.is_flat_claim && line.tax_source === "manual" && body.net_amount === undefined) {
    // Editing something else (description, date, cost code...) on a line
    // whose net the reviewer already set by hand — leave that number alone
    // instead of quietly recomputing over it. Clear the net field to opt
    // back into auto. The gross may have changed though, so the tax follows it.
    if (money(next.gross_amount) !== null && money(next.net_amount) !== null) next.tax_amount = round2(money(next.gross_amount) - money(next.net_amount));
  } else {
    const d = deriveLineNet(next, receipt, sub.province, { shared });
    next.net_amount = d.net; next.tax_amount = d.tax; next.tax_source = d.tax_source;
  }

  const project = await projectForSubmission(sub, sql);
  const lf = computeLineFlags(next, receipt, sub.province, project, { shared });
  const [row] = await sql`
    update line_items set
      line_date = ${next.line_date}, description = ${next.description}, category = ${next.category},
      is_flat_claim = ${next.is_flat_claim}, gross_amount = ${next.gross_amount}, tax_amount = ${next.tax_amount},
      net_amount = ${next.net_amount}, tax_source = ${next.tax_source}, receipt_id = ${next.receipt_id},
      cost_code = ${next.cost_code}, tax_code = ${next.tax_code}, flags = ${JSON.stringify(lf)}::jsonb, updated_at = now()
    where id = ${lineId} returning *`;
  // Switching to a flat-claim category frees this line's receipt — resync
  // whoever's left on it in case that un-shares it.
  if (line.receipt_id && next.receipt_id !== line.receipt_id) {
    await resyncLinesForReceipt(sql, subId, line.receipt_id, sub.province, project);
  }
  await bumpForm(sql, subId, historyEvent("line_edited", `${user.username} edited line ${line.row_index}`));
  const form_flags = await recomputeFormFlags(sql, subId);
  return json({ line: row, form_flags });
}

async function handleLineDelete(subId, lineId, sql, user) {
  const [line] = await sql`select * from line_items where id = ${lineId} and submission_id = ${subId}`;
  const rows = await sql`delete from line_items where id = ${lineId} and submission_id = ${subId} returning id`;
  if (!rows.length) return json({ error: "not_found" }, 404);
  if (line?.receipt_id) {
    const [sub] = await sql`select * from submissions where id = ${subId}`;
    const project = await projectForSubmission(sub, sql);
    await resyncLinesForReceipt(sql, subId, line.receipt_id, sub.province, project); // may un-share it
  }
  // Close the gap, so "line 3" keeps meaning the third line.
  await sql`
    update line_items l set row_index = n.n
      from (select id, row_number() over (order by row_index asc nulls last, created_at asc)::int as n
              from line_items where submission_id = ${subId}) n
     where l.id = n.id and l.row_index is distinct from n.n`;
  // What was on the line stays in the history, so the review page can show it greyed out.
  const { line_date, description, category, gross_amount, net_amount, receipt_id } = line || {};
  await bumpForm(sql, subId, historyEvent("line_deleted", `${user.username} deleted line ${line?.row_index ?? "?"}`, {
    by: user.username,
    line: { line_date, description, category, gross_amount, net_amount, receipt_id },
  }));
  const form_flags = await recomputeFormFlags(sql, subId);
  return json({ deleted: true, form_flags });
}

async function handleLineMatch(subId, lineId, request, sql, user) {
  const body = await parseBody(request).catch(() => ({}));
  if (!body.receipt_id) return json({ error: "receipt_id_required" }, 400);
  const [line] = await sql`select * from line_items where id = ${lineId} and submission_id = ${subId}`;
  if (!line) return json({ error: "not_found" }, 404);
  if (line.is_flat_claim) return json({ error: "flat_claim_line", detail: "Mileage / per diem lines don't take a receipt." }, 400);
  const [receipt] = await sql`select * from receipts where id = ${body.receipt_id} and submission_id = ${subId} and kind = 'receipt'`;
  if (!receipt) return json({ error: "receipt_not_found" }, 404);
  const [sub] = await sql`select * from submissions where id = ${subId}`;

  // Someone can photograph several receipts in one shot — a receipt is allowed
  // to back more than one line. When it does, its single combined total can't
  // be trusted as any one line's exact net (see deriveLineNet's `shared` note).
  const [{ count }] = await sql`select count(*)::int as count from line_items where submission_id = ${subId} and receipt_id = ${receipt.id} and id != ${lineId}`;
  const shared = count > 0;

  const d = deriveLineNet({ ...line, receipt_id: receipt.id }, receipt, sub.province, { shared });
  const project = await projectForSubmission(sub, sql);
  const lf = computeLineFlags({ ...line, receipt_id: receipt.id, net_amount: d.net, tax_amount: d.tax, tax_source: d.tax_source }, receipt, sub.province, project, { shared });
  const [row] = await sql`
    update line_items set receipt_id = ${receipt.id}, match_method = 'manual', match_confidence = 1,
      receipt_override_by = null, receipt_override_at = null,
      net_amount = ${d.net}, tax_amount = ${d.tax}, tax_source = ${d.tax_source},
      flags = ${JSON.stringify(lf)}::jsonb, updated_at = now()
    where id = ${lineId} returning *`;
  // Resync everyone else sharing the new receipt (this line joining may newly
  // share it), and whoever was left on the old one (this line leaving may un-share it).
  await resyncLinesForReceipt(sql, subId, receipt.id, sub.province, project);
  if (line.receipt_id && line.receipt_id !== receipt.id) {
    await resyncLinesForReceipt(sql, subId, line.receipt_id, sub.province, project);
  }
  await bumpForm(sql, subId, historyEvent("line_matched", `${user.username} matched line ${line.row_index} to a receipt${shared ? " (shared with another line)" : ""}`));
  const form_flags = await recomputeFormFlags(sql, subId);
  return json({ line: row, form_flags });
}

async function handleLineUnmatch(subId, lineId, sql, user) {
  const [line] = await sql`select * from line_items where id = ${lineId} and submission_id = ${subId}`;
  if (!line) return json({ error: "not_found" }, 404);
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  const project = await projectForSubmission(sub, sql);
  const lf = computeLineFlags({ ...line, receipt_id: null, net_amount: null, tax_amount: null, tax_source: "none" }, null, sub.province, project);
  const [row] = await sql`
    update line_items set receipt_id = null, match_method = 'none', match_confidence = null,
      net_amount = null, tax_amount = null, tax_source = 'none',
      flags = ${JSON.stringify(lf)}::jsonb, updated_at = now()
    where id = ${lineId} returning *`;
  if (line.receipt_id) await resyncLinesForReceipt(sql, subId, line.receipt_id, sub.province, project); // may un-share it
  await bumpForm(sql, subId, historyEvent("line_unmatched", `${user.username} cleared the receipt on line ${line.row_index}`));
  const form_flags = await recomputeFormFlags(sql, subId);
  return json({ line: row, form_flags });
}

// Who may waive the receipt requirement on a line. It is a HELM tool permission, not a
// name list in TALLY: Ben switches "Receipt waiver" (id receipt_override) on per person in
// HELM -> Role Matrix -> Tool permissions, and it reaches us as user.appExtras.TALLY.
// Narrower than "can approve" on purpose (Ben can approve a waived line; only people he
// gives this can waive one), and it also needs the TALLY admin level, so a submitter
// holding the extra can't waive. Fails closed: no level, no appExtras, or a malformed
// one means no waiver.
const RECEIPT_OVERRIDE_EXTRA = "receipt_override";
function canOverrideReceipt(user, level) {
  if (level !== "admin") return false;
  const extras = user && user.appExtras && typeof user.appExtras === "object" ? user.appExtras.TALLY : undefined;
  return Array.isArray(extras) && extras.includes(RECEIPT_OVERRIDE_EXTRA);
}

// POST /submissions/:id/lines/:lineId/receipt-override { override: true|false }
// Waive (or restore) the receipt requirement on one line. With the waiver on,
// the line posts to Procore with no receipt; net is a province-rate estimate off
// the claimed gross (flagged tax_estimated) unless a net was typed by hand.
async function handleReceiptOverride(subId, lineId, request, env, sql, user, level) {
  if (!canOverrideReceipt(user, level)) {
    return json({ error: "forbidden", detail: "Only receipt-override approvers can post a line without a receipt." }, 403);
  }
  const body = await parseBody(request).catch(() => ({}));
  const enable = body.override !== false;

  const [line] = await sql`select * from line_items where id = ${lineId} and submission_id = ${subId}`;
  if (!line) return json({ error: "not_found" }, 404);
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  if (sub.status === "approved" || sub.status === "rejected") {
    return json({ error: "submission_closed", detail: `This submission is already ${sub.status}.` }, 409);
  }
  if (line.is_flat_claim) return json({ error: "flat_claim_line", detail: "Mileage / per diem lines never need a receipt." }, 422);
  if (line.receipt_id) return json({ error: "has_receipt", detail: "This line already has a receipt matched." }, 422);

  const next = { ...line, receipt_override_by: enable ? user.username : null };
  if (line.tax_source !== "manual") {
    const d = deriveLineNet(next, null, sub.province);
    next.net_amount = d.net; next.tax_amount = d.tax; next.tax_source = d.tax_source;
  }
  const project = await projectForSubmission(sub, sql);
  const lf = computeLineFlags(next, null, sub.province, project);
  const [row] = await sql`
    update line_items set
      receipt_override_by = ${next.receipt_override_by},
      receipt_override_at = ${enable ? new Date().toISOString() : null},
      net_amount = ${next.net_amount}, tax_amount = ${next.tax_amount}, tax_source = ${next.tax_source},
      flags = ${JSON.stringify(lf)}::jsonb, updated_at = now()
    where id = ${lineId} returning *`;
  await bumpForm(sql, subId, historyEvent(
    enable ? "receipt_override_on" : "receipt_override_off",
    enable
      ? `${user.username} waived the receipt requirement on line ${line.row_index}`
      : `${user.username} restored the receipt requirement on line ${line.row_index}`
  ));
  const form_flags = await recomputeFormFlags(sql, subId);
  return json({ line: row, form_flags });
}

// ---------------------------------------------------------------------------
// approve / revision / reject
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Submit Expense: pick who approves, then it lands in that person's queue
// ---------------------------------------------------------------------------

// HELM tool permission (Role Matrix -> TALLY extras): who may approve expenses that come in through the
// web portal. Ben switches it on per person; today that is Leela only.
const APPROVE_PORTAL_EXTRA = "approve_portal_expenses";

// The Super Admin, as HELM says: /auth/app/users rows carry isSuperAdmin, and the signed-in user from
// /auth/verify has jobRole "superadmin".
function isSuperAdminUser(u) {
  return !!u && (u.isSuperAdmin === true || u.jobRole === "superadmin");
}

const holdsApprovePortal = (u) => Array.isArray(u?.extras) && u.extras.includes(APPROVE_PORTAL_EXTRA);

// A portal expense starts with a placeholder Expense ID ("pending-<uuid>", which is far too long to be a
// Procore invoice number). Submitting gives it a real one in the Procore form's format; a second form for
// the same person, project and day gets -2, -3... Email expenses already carry the form's own ID.
// The ID Submit will give this expense (or the one it already has). Pure choice, writes nothing, so the payload
// preview can show exactly the invoice number that will be posted.
async function chooseExpenseId(sql, sub) {
  if (sub.origin === "email" || !/^pending-/.test(String(sub.expense_id || ""))) return sub.expense_id;
  const base = expenseIdFor({ date: torontoDate(), projectNumber: sub.project_number, employeeName: sub.employee_name });
  for (let n = 1; n < 50; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    const [clash] = await sql`select 1 as x from submissions where expense_id = ${candidate} and id <> ${sub.id} limit 1`;
    if (!clash) return candidate;
  }
  return sub.expense_id;
}

async function assignExpenseId(sql, sub) {
  const id = await chooseExpenseId(sql, sub);
  if (id !== sub.expense_id) await sql`update submissions set expense_id = ${id}, updated_at = now() where id = ${sub.id}`;
  return id;
}

// (Re)draw TALLY's Employee Expense Form for this expense and store it as THE form. A form somebody attached
// themselves (a real one from Procore) is left alone. Called at Submit, and again at Approve with the
// approver's name and the date filled in under Authorized By / Date Authorized.
// DDMMYY-... -> YYYY-MM-DD (the day the form was made), or null when the id isn't in that style.
function dateFromExpenseId(id) {
  const m = String(id || "").match(/^(\d{2})(\d{2})(\d{2})-/);
  if (!m) return null;
  const [dd, mm, yy] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12 ? `20${m[3]}-${m[2]}-${m[1]}` : null;
}

async function writeExpenseForm(env, sql, sub, lines, { authorizedBy = null, authorizedDate = null, replace = false } = {}) {
  const forms = await sql`select * from receipts where submission_id = ${sub.id} and kind = 'form'`;
  // replace: a reviewer asked for TALLY's form in place of the one that was attached
  if (!replace && forms.some((f) => f.note !== GENERATED_FORM_NOTE)) return { kept: true };
  // The form's date is the day it was made (the same day as its Expense ID), also when it is redrawn at approval.
  const formDate = dateFromExpenseId(sub.expense_id) || (sub.submitted_for_review_at ? torontoDate(new Date(sub.submitted_for_review_at)) : torontoDate());
  let bytes;
  try {
    // The real Einbau form, filled in (the blank lives in R2 at TEMPLATE_KEY)...
    const template = await env.RECEIPTS.get(TEMPLATE_KEY);
    if (!template) throw new Error(`the blank form isn't in R2 at ${TEMPLATE_KEY}`);
    bytes = await buildFormFromTemplate({ templateBytes: new Uint8Array(await template.arrayBuffer()), sub, lines, authorizedBy, authorizedDate, formDate });
  } catch (e) {
    // ...and if that can't be done, a look-alike drawn from scratch rather than no form at all.
    console.error("filling the real form failed, drawing the fallback:", e && e.message);
    bytes = await buildExpenseFormPdf({ sub, lines, authorizedBy, authorizedDate, formDate });
  }
  const key = `${crypto.randomUUID()}/Employee Expense Form - ${sub.expense_id}.pdf`;
  await env.RECEIPTS.put(key, bytes, { httpMetadata: { contentType: "application/pdf" } });
  for (const f of forms) {
    await sql`delete from receipts where id = ${f.id}`;
    // a PDF holding the form AND receipts is still the receipts' file
    const [stillUsed] = await sql`select 1 as x from receipts where submission_id = ${sub.id} and r2_key = ${f.r2_key} limit 1`;
    if (!stillUsed) await env.RECEIPTS.delete(f.r2_key).catch(() => {});
  }
  await sql`insert into receipts (submission_id, r2_key, kind, note) values (${sub.id}, ${key}, 'form', ${GENERATED_FORM_NOTE})`;
  return { generated: true, key };
}

// Receipts on this expense that are already on another (not rejected) expense for the same employee: the
// same vendor, receipt date and total. Submitting the same receipts twice is how a person gets paid twice.
async function findDuplicateReceipts(sql, sub) {
  return sql`
    select s.expense_id, r.vendor, r.receipt_date, r.gross
    from receipts r join submissions s on s.id = r.submission_id
    where s.id <> ${sub.id} and s.status <> 'rejected'
      and lower(coalesce(s.employee_name, '')) = lower(coalesce(${sub.employee_name}, ''))
      and r.kind = 'receipt' and r.vendor is not null and r.gross is not null
      and exists (
        select 1 from receipts m
        where m.submission_id = ${sub.id} and m.kind = 'receipt'
          and lower(m.vendor) = lower(r.vendor) and m.receipt_date is not distinct from r.receipt_date and m.gross = r.gross)
    limit 10`;
}

// Who can approve a portal expense (Ben, 2026-10-21):
//  - anyone holding the "approve portal expenses" permission (Leela today), except the person submitting
//    and the employee the expense is for: nobody approves their own;
//  - when the SUBMITTER holds the permission too (Leela's own expense), the other holders and the super
//    admins can, so Leela's goes to Ben;
//  - super admins never approve their own either.
// Everyone listed must also be a TALLY admin (they need the review screens). The first holder is the
// default, or the current approver when re-sending. `users` is /auth/app/users for TALLY:
// [{ username, displayName, level, extras }]; `caller` is the signed-in user from /auth/verify.
function pickApprovers(users, caller, sub) {
  const me = String(caller?.username || "").toLowerCase();
  const callerHolds = Array.isArray(caller?.appExtras?.TALLY) && caller.appExtras.TALLY.includes(APPROVE_PORTAL_EXTRA);
  const eligible = (Array.isArray(users) ? users : [])
    .filter((u) => u && u.level === "admin" && String(u.username || "").toLowerCase() !== me)
    .filter((u) => !selfApprovalReason({ displayName: u.displayName }, sub));
  const holders = eligible.filter(holdsApprovePortal);
  const supers = eligible.filter((u) => !holdsApprovePortal(u) && isSuperAdminUser(u));
  const picked = callerHolds || holders.length === 0 ? [...holders, ...supers] : holders;
  const rows = picked.map((u) => ({
    username: u.username,
    displayName: u.displayName || u.username,
    canApprovePortal: holdsApprovePortal(u),
    isSuperAdmin: isSuperAdminUser(u),
  }));
  rows.sort((a, b) => (Number(b.canApprovePortal) - Number(a.canApprovePortal)) || a.displayName.localeCompare(b.displayName));
  const current = String(sub?.approver || "").toLowerCase();
  const def = rows.find((r) => r.username.toLowerCase() === current) || rows[0] || null;
  return rows.map((r) => ({ ...r, isDefault: !!def && r.username === def.username }));
}

// May this signed-in user approve a portal expense at all (checked again when they press Approve, in case
// the permission was taken away after it was assigned)?
function canApprovePortalExpense(user) {
  const holds = Array.isArray(user?.appExtras?.TALLY) && user.appExtras.TALLY.includes(APPROVE_PORTAL_EXTRA);
  return holds || isSuperAdminUser(user);
}

// POST /submissions/:id/redraw-form — draw the expense's Employee Expense Form again from its current lines. For an
// expense made before the real-form change (or after its lines were fixed). A form that came in by email, or one
// somebody attached, is only replaced when the reviewer says so ({ replace: true }), and only before the expense is
// approved or rejected. An approved expense keeps its Authorized By / Date Authorized. (The copy already attached to
// a Procore Direct Cost is not touched.)
async function handleRedrawForm(subId, request, env, sql, user) {
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  if (!sub) return json({ error: "not_found" }, 404);
  const body = await parseBody(request).catch(() => ({}));
  const forms = await sql`select note from receipts where submission_id = ${subId} and kind = 'form'`;
  const attached = forms.some((f) => f.note !== GENERATED_FORM_NOTE);
  const replace = attached && body?.replace === true;
  if (attached && !replace) {
    return json({ error: "form_not_ours", detail: "This expense has the form that came with it. Replacing it has to be confirmed." }, 422);
  }
  if (replace && (sub.status === "approved" || sub.status === "rejected")) {
    return json({ error: "form_closed", detail: `This expense is ${sub.status}, so the form that came with it stays.` }, 422);
  }
  const lines = await sql`select * from line_items where submission_id = ${subId} order by row_index asc nulls last, created_at asc`;
  if (!lines.length) return json({ error: "no_lines", detail: "There are no lines to put on the form." }, 422);

  let authorizedBy = null, authorizedDate = null;
  if (sub.status === "approved") {
    authorizedDate = sub.reviewed_at ? torontoDate(new Date(sub.reviewed_at)) : null;
    const who = String(sub.reviewed_by || "");
    authorizedBy = who.split("@")[0].replace(/^./, (c) => c.toUpperCase());
    try {
      const people = await fetchTallyUsers(env, request);
      const hit = people.find((p) => String(p.username || "").toLowerCase() === who.toLowerCase());
      if (hit?.displayName) authorizedBy = hit.displayName;
    } catch {
      // the name is only cosmetic: keep the one made from the username
    }
  }
  try {
    await writeExpenseForm(env, sql, sub, lines, { authorizedBy, authorizedDate, replace });
  } catch (e) {
    return json({ error: "form_failed", detail: `Couldn't redraw the form: ${e.message}` }, 500);
  }
  await bumpForm(sql, subId, historyEvent("form_redrawn", replace
    ? `${user.username} replaced the attached Employee Expense Form with TALLY's`
    : `${user.username} redrew the Employee Expense Form`));
  return json({ ok: true });
}

async function fetchTallyUsers(env, request) {
  const header = request.headers.get("Authorization") || "";
  const res = await env.AUTH_WORKER.fetch("https://auth.ben-a90.workers.dev/auth/app/users", {
    method: "POST",
    headers: { Authorization: header, "Content-Type": "application/json", "X-Einbau-App": "TALLY" },
    body: JSON.stringify({ app: "TALLY" }),
  });
  if (!res.ok) throw new Error(`auth-worker /auth/app/users answered HTTP ${res.status}`);
  const data = await res.json();
  return Array.isArray(data.users) ? data.users : [];
}

// GET /submissions/:id/approvers -> { approvers: [{ username, displayName, hasWaiver, isDefault }] }
async function handleApprovers(subId, request, env, sql, user) {
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  if (!sub) return json({ error: "not_found" }, 404);
  try {
    return json({ approvers: pickApprovers(await fetchTallyUsers(env, request), user, sub), current: sub.approver || null });
  } catch (e) {
    return json({ error: "approvers_unavailable", detail: `Couldn't load the approver list: ${e.message}` }, 502);
  }
}

// POST /submissions/:id/submit { approver } — the creator (or an admin) sends a draft, a sent-back
// expense, or an already-submitted one (reassign) to the chosen approver's queue. Same completeness
// rules as Approve, so what lands in the queue is ready to approve.
async function handleSubmitForReview(subId, request, env, sql, user, isReviewer) {
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  if (!sub) return json({ error: "not_found" }, 404);
  if (!["draft", "needs_revision", "needs_review"].includes(sub.status)) {
    return json({ error: "wrong_status", detail: `This expense is ${sub.status} — it can't be submitted.` }, 409);
  }
  const isOwner = String(sub.created_by || "").toLowerCase() === String(user.username || "").toLowerCase();
  if (!isOwner && !isReviewer) return json({ error: "forbidden", detail: "Only the person who created this expense, or an admin, can submit it." }, 403);

  const body = await parseBody(request).catch(() => ({}));
  const wanted = String(body.approver || "").trim().toLowerCase();
  if (!wanted) return json({ error: "approver_required", detail: "Choose who will approve this expense." }, 400);

  let eligible;
  try {
    eligible = pickApprovers(await fetchTallyUsers(env, request), user, sub);
  } catch (e) {
    return json({ error: "approvers_unavailable", detail: `Couldn't check the approver list: ${e.message}` }, 502);
  }
  const chosen = eligible.find((r) => r.username.toLowerCase() === wanted);
  if (!chosen) return json({ error: "not_an_approver", detail: "That person can't approve this expense (they aren't a TALLY approver, or the expense is theirs)." }, 422);

  // Sent back for a revision: the creator says what they changed (or why it stands), and that reply goes to the
  // approver with the expense.
  const isResubmit = sub.status === "needs_revision";
  const reply = String(body.reply || "").trim().slice(0, 4000);
  if (isResubmit && !reply) {
    return json({ error: "reply_required", detail: "Tell the approver what you changed, or why it's fine as it is. They'll see your reply when they open it." }, 400);
  }

  if ((sub.flags || []).some((f) => f.code === "parsing")) return json({ error: "still_parsing", detail: "Claude is still reading the files. Wait for it to finish." }, 409);
  const dupFlag = (sub.flags || []).find((f) => f.code === "duplicate_expense_id");
  if (dupFlag) return json({ error: "duplicate_expense_id", detail: dupFlag.detail }, 409);
  if (!sub.project_procore_id) return json({ error: "no_project", detail: "Pick the project before submitting." }, 422);
  const lines = await sql`select * from line_items where submission_id = ${subId} order by row_index asc nulls last, created_at asc`;
  if (!lines.length) return json({ error: "no_lines", detail: "There are no expense lines to submit." }, 422);
  const incomplete = lines.filter((l) => {
    const net = money(l.net_amount);
    return !(l.is_flat_claim || l.receipt_id || l.receipt_override_by) || net === null || net <= 0;
  });
  if (incomplete.length) {
    return json({ error: "lines_incomplete", detail: `${incomplete.length} line(s) still need a receipt and/or a net amount.`, lines: incomplete.map((l) => ({ row: l.row_index, description: l.description })) }, 422);
  }

  // Not the same receipts twice (unless the person confirms they really are separate).
  if (body.allow_duplicates !== true) {
    const dupes = await findDuplicateReceipts(sql, sub);
    if (dupes.length) {
      return json({
        error: "duplicate_receipts",
        detail: "These receipts look like ones already submitted: " +
          dupes.map((d) => `${d.vendor} ${money(d.gross) !== null ? "$" + Number(d.gross).toFixed(2) : ""} (${isoDate(d.receipt_date) || "no date"}) is on ${d.expense_id}`).join("; ") + ".",
        matches: dupes,
      }, 409);
    }
  }

  // Every expense carries the Employee Expense Form: TALLY draws it from the lines and gives the expense its
  // real Expense ID (the Procore invoice number). Without the form it isn't submitted.
  if (sub.origin !== "email") {
    try {
      const expenseId = await assignExpenseId(sql, sub);
      await writeExpenseForm(env, sql, { ...sub, expense_id: expenseId }, lines);
    } catch (e) {
      return json({ error: "form_failed", detail: `Couldn't build the Employee Expense Form: ${e.message}` }, 500);
    }
  }

  // The cost codes must be ones Procore will accept (budgeted on this project), so a bad one is caught here, not
  // by Procore's refusal at Approve.
  try {
    const projectCodes = await listProjectWbsCodes(env, await getProcoreToken(env), procoreFetch, sub.project_procore_id, { fresh: true });
    const bad = [];
    for (const l of lines) {
      try {
        resolveWbsFromCodes(projectCodes, sub.project_procore_id, l.category, l.cost_code || null);
      } catch (e) {
        bad.push(`line ${l.row_index}: ${e.message}`);
      }
    }
    if (bad.length) {
      return json({ error: "cost_code_unresolved", detail: `Some lines have a cost code this project can't be charged to. ${bad.join(" ")}` }, 422);
    }
  } catch (e) {
    return json({ error: "cost_codes_unavailable", detail: `Couldn't check the cost codes against the project's budget: ${e.message}. Try again in a minute.` }, 502);
  }

  const verb = sub.status === "needs_review" ? "reassigned to" : sub.status === "needs_revision" ? "resubmitted to" : "submitted to";
  await sql`update submissions set status = 'needs_review', approver = ${chosen.username}, submitted_for_review_at = now(),
    resubmitted_at = case when ${isResubmit} then now() else resubmitted_at end, updated_at = now() where id = ${subId}`;
  if (isResubmit) {
    const who = user.displayName || user.username;
    await bumpForm(sql, subId, historyEvent("revision_reply", `${who} replied: ${reply}`, { by: user.username, name: who, message: reply }));
  }
  await bumpForm(sql, subId, historyEvent("submitted", `${user.username} ${verb} ${chosen.displayName} for approval`));
  const [fresh] = await sql`select * from submissions where id = ${subId}`;
  return json({ submission: fresh, approver: chosen });
}

async function handleApprove(subId, url, request, env, sql, user, isPmApprover) {
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  if (!sub) return json({ error: "not_found" }, 404);
  if (sub.status === "approved") return json({ error: "already_approved", procore_direct_cost_id: sub.procore_direct_cost_id }, 409);
  if (!sub.project_procore_id) return json({ error: "no_project", detail: "Form isn't linked to a Procore project." }, 422);

  const lines = await sql`select * from line_items where submission_id = ${subId} order by row_index asc nulls last, created_at asc`;
  if (!lines.length) return json({ error: "no_lines", detail: "This form has no expense lines." }, 422);

  const dryRun = url.searchParams.get("dryRun") === "1";
  await parseBody(request).catch(() => ({})); // tolerate an empty body

  // Same invoice already holds this Expense ID on another submission (see
  // parseSubmission) — most likely the same expense arrived twice (uploaded
  // in the app AND emailed in, or a duplicate email). Preview is still fine
  // so the reviewer can compare, but the real write is blocked until a human
  // rejects/deletes whichever submission shouldn't post.
  const dupFlag = (sub.flags || []).find((f) => f.code === "duplicate_expense_id");
  if (dupFlag && !dryRun) {
    return json({ error: "duplicate_expense_id", detail: dupFlag.detail }, 409);
  }

  // Nobody approves their own expense, admins (Ben included) too — see
  // selfApprovalReason. Preview is fine; the real write is what's blocked.
  const selfReason = selfApprovalReason(user, sub);
  if (selfReason && !dryRun) {
    return json({ error: "self_approval", detail: `You can't approve this one — ${selfReason}. Another admin has to.` }, 409);
  }

  // A draft has not been submitted yet, and a submitted one is for its chosen approver to approve.
  if (!dryRun && sub.status === "draft") {
    return json({ error: "not_submitted", detail: "This expense is still a draft — submit it first." }, 409);
  }
  if (!dryRun && sub.status === "needs_revision") {
    return json({ error: "sent_back", detail: "This expense was sent back for a revision. It can be approved once its creator re-submits it." }, 409);
  }
  if (!dryRun && sub.approver && !canApprovePortalExpense(user)) {
    return json({ error: "not_portal_approver", detail: "You no longer have the permission to approve portal expenses." }, 403);
  }
  if (!dryRun && sub.approver && String(sub.approver).toLowerCase() !== String(user.username || "").toLowerCase()) {
    return json({ error: "not_assigned", detail: `This expense is assigned to ${sub.approver}. They approve it, or it can be reassigned.` }, 409);
  }

  // A PM's own submission (no PDF form) needs an admin's sign-off before it can
  // become a real Procore Direct Cost — same write, just gated to approvers.
  // Preview still works for anyone who can see the row.
  if (sub.origin === "pm_direct" && !dryRun && !isPmApprover) {
    return json({ error: "pm_approval_required", detail: "This is a PM-submitted expense — it needs an admin's approval before it can post to Procore." }, 409);
  }

  const incomplete = lines.filter((l) => {
    const net = money(l.net_amount);
    const hasReceipt = l.is_flat_claim || l.receipt_id || l.receipt_override_by;
    return !hasReceipt || net === null || net <= 0;
  });
  if (incomplete.length) {
    return json({
      error: "lines_incomplete",
      detail: `${incomplete.length} line(s) still need a receipt and/or a net amount.`,
      lines: incomplete.map((l) => ({ row: l.row_index, description: l.description })),
    }, 422);
  }

  const token = await getProcoreToken(env);

  const employeeResolution = await resolveEmployeeId(env, token, sub.employee_name, sub.employee_procore_id);
  const employeeId = employeeResolution.id;

  // Tax code: whatever the reviewer picked per-line, else the form's own
  // province, falling back to the project's cached province (Ben: "match the
  // form, or project as well").
  const project = await projectForSubmission(sub, sql);
  const taxProvince = (sub.province || project?.province || "").toUpperCase().slice(0, 2) || null;
  const taxCodeId = taxCodeIdForProvince(env, taxProvince);
  const linesMissingTax = lines.filter((l) => !(l.tax_code || taxCodeId));
  const taxCodeReason = !linesMissingTax.length
    ? null
    : taxProvince
      ? `No Procore tax code configured for province "${taxProvince}" (PROCORE_TAX_CODE_IDS) and ${linesMissingTax.length} line(s) have no manual override.`
      : `No province on the form or its project, and ${linesMissingTax.length} line(s) have no manual tax code override.`;

  const resolved = [];
  let projectCodes;
  try {
    projectCodes = await listProjectWbsCodes(env, token, procoreFetch, sub.project_procore_id, { fresh: true }); // once, not per line; fresh so a just-added budget code counts
  } catch (e) {
    return json({ error: "cost_code_unresolved", detail: `Couldn't read the project's cost codes: ${e.message}` }, 502);
  }
  for (const l of lines) {
    try {
      const wbs = resolveWbsFromCodes(projectCodes, sub.project_procore_id, l.category, l.cost_code || null);
      resolved.push({ line: l, wbs });
    } catch (e) {
      return json({ error: "cost_code_unresolved", detail: `Line ${l.row_index} (${l.category}): ${e.message}` }, 422);
    }
  }

  // Date Authorized (from the form) if we have one; otherwise the earliest
  // expense date on the form; today only as a last resort.
  const headerDate = isoDate(sub.date_authorized) || lines.map((l) => isoDate(l.line_date)).filter(Boolean).sort()[0] || new Date().toISOString().slice(0, 10);
  // A draft still carries its placeholder id; the preview shows the Expense ID Submit is about to give it.
  const postedId = dryRun && sub.status === "draft" ? await chooseExpenseId(sql, sub) : sub.expense_id;
  let header;
  try {
    header = buildDirectCostHeader({ ...sub, expense_id: postedId, header_date: headerDate }, { employeeId, env });
  } catch (e) {
    return json({ error: "vendor_not_configured", detail: e.message }, 500);
  }
  const lineItems = resolved.map(({ line, wbs }) => buildDirectCostLineItem(line, wbs, postedId, line.tax_code || taxCodeId));

  if (dryRun) {
    return json({
      dryRun: true, direct_cost_verified: DIRECTCOST_VERIFIED, employeeId, employeeIdReason: employeeResolution.reason,
      taxCodeId, taxCodeReason, header,
      line_items: lineItems.map((li, i) => ({ ...li, wbs_code_id: resolved[i].wbs, row: resolved[i].line.row_index })),
    });
  }
  if (!DIRECTCOST_VERIFIED) {
    return json({
      error: "directcost_not_reconciled",
      detail: "Direct Cost write not yet smoke-tested against live Procore (DIRECTCOST_VERIFIED). Use ?dryRun=1.",
      header, line_items: lineItems,
    }, 501);
  }

  // Posting is safe to repeat. The Direct Cost's id is saved the moment the header exists, so if a line
  // fails (or the request dies) the next Approve resumes on the same Direct Cost instead of creating a
  // second one or colliding with the first ("invoice_number ... already exists").
  let dcId = sub.procore_direct_cost_id ? String(sub.procore_direct_cost_id) : "";
  let headerResult = null;
  if (!dcId) {
    try {
      headerResult = await procoreFetch(env, token, header.path, { method: "POST", body: header.data });
      dcId = String(headerResult.id || headerResult.item?.id || "");
      if (!dcId) throw new Error(`Direct Cost header POST returned no id: ${JSON.stringify(headerResult).slice(0, 300)}`);
    } catch (e) {
      // Procore already has a Direct Cost with this vendor + invoice number + date: most likely an earlier
      // attempt of THIS expense that created the header and then stopped. Adopt it if it is ours.
      if (!(e.status === 422 && /invoice_number/i.test(JSON.stringify(e.body || "")))) throw e;
      const found = await findOwnDirectCost(env, token, sub, header.data.item);
      if (!found) {
        return json({ error: "duplicate_in_procore", detail: `Procore already has a Direct Cost with invoice number ${sub.expense_id} on this vendor and date, and it isn't a half-finished copy of this expense. Open it in Procore and delete it (or approve this one by hand).` }, 409);
      }
      dcId = String(found.id);
    }
    await sql`update submissions set procore_direct_cost_id = ${dcId}, updated_at = now() where id = ${subId}`;
  }

  let haveLines;
  try {
    haveLines = await listDirectCostLines(env, token, sub.project_procore_id, dcId);
  } catch (e) {
    // Without knowing what is already on it, posting could duplicate lines. Stop instead.
    return json({ error: "line_post_failed", direct_cost_id: dcId, detail: `Couldn't read the lines already on Direct Cost ${dcId}: ${e.message}. Press Approve again in a minute.` }, 502);
  }
  const toPost = missingLineItems(haveLines, lineItems);
  const posted = [];
  for (const li of toPost) {
    try {
      posted.push(await procoreFetch(env, token, li.pathTemplate.replace("{dc_id}", dcId), { method: "POST", body: li.data }));
    } catch (e) {
      return json({
        error: "line_post_failed", direct_cost_id: dcId,
        detail: `The Direct Cost (${dcId}) was created in Procore but a line couldn't be added: ${e.message}. Nothing is lost: fix the cause and press Approve again and it carries on from the same Direct Cost.`,
      }, 502);
    }
  }

  // Attach the form + every receipt so the Direct Cost carries its backup, not
  // just a description. Best-effort: a failure here doesn't undo the (already
  // correctly created) financial record — it's flagged instead so it can be
  // attached by hand if needed.
  // The form TALLY drew gets the approver's name and today's date before it goes to Procore.
  try {
    await writeExpenseForm(env, sql, sub, lines, { authorizedBy: user.displayName || user.username, authorizedDate: torontoDate() });
  } catch (e) {
    console.error("couldn't redraw the authorized form:", e && e.message);
  }
  const receiptRows = await sql`select * from receipts where submission_id = ${subId} order by (kind = 'form') desc, created_at asc`;
  const attachResults = await attachSubmissionFiles(env, token, sub.project_procore_id, dcId, receiptRows);
  const attachFailures = attachResults.filter((a) => !a.ok);

  const hist = [
    ...(sub.history || []),
    historyEvent("approved", `Approved by ${user.username}; Procore Direct Cost ${dcId} with ${lineItems.length} line item(s).`),
  ];
  if (attachFailures.length) {
    hist.push(historyEvent(
      "attachments_failed",
      `${attachFailures.length}/${receiptRows.length} file(s) didn't attach to the Direct Cost — attach by hand in Procore. ` +
      `First error (${attachFailures[0].key.split("/").pop()}): ${attachFailures[0].error}`
    ));
  }
  if (!employeeId && employeeResolution.reason) {
    hist.push(historyEvent("employee_not_tagged", employeeResolution.reason));
  }
  if (!taxCodeId && taxCodeReason) {
    hist.push(historyEvent("tax_code_unmapped", taxCodeReason));
  }

  // Keep whatever advisory flags the form already had (e.g. tax_estimated) —
  // approving doesn't erase that history — just add anything that happened at approve time.
  const flags = [...(sub.flags || [])];
  if (attachFailures.length) {
    flags.push({
      code: "attachments_failed", severity: "medium",
      detail: `${attachFailures.length} of ${receiptRows.length} file(s) didn't attach to the Procore Direct Cost — attach them by hand. First error: ${attachFailures[0].error}`,
    });
  }
  if (!employeeId && employeeResolution.reason) {
    flags.push({ code: "employee_not_tagged", severity: "low", detail: employeeResolution.reason });
  }
  if (!taxCodeId && taxCodeReason) {
    flags.push({ code: "tax_code_unmapped", severity: "low", detail: taxCodeReason });
  }

  const [row] = await sql`
    update submissions set status = 'approved', procore_direct_cost_id = ${dcId}, flags = ${JSON.stringify(flags)}::jsonb,
      reviewed_by = ${user.username}, reviewed_at = now(), history = ${JSON.stringify(hist)}::jsonb, updated_at = now()
    where id = ${subId} returning id, status, procore_direct_cost_id, flags`;
  return json({ approved: true, submission: row, procore: { header: headerResult, line_items: posted, attachments: attachResults } });
}

// Retry attaching the stored form + receipts to an already-created Direct
// Cost — for when the approve-time upload failed (attachments_failed flag)
// and whatever caused it has since been fixed or was just transient.
async function handleRetryAttachments(subId, env, sql, user) {
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  if (!sub) return json({ error: "not_found" }, 404);
  if (!sub.procore_direct_cost_id) return json({ error: "not_approved", detail: "This form hasn't been approved yet — nothing to attach to." }, 422);

  const token = await getProcoreToken(env);
  const receiptRows = await sql`select * from receipts where submission_id = ${subId} order by (kind = 'form') desc, created_at asc`;

  const attachResults = await attachSubmissionFiles(env, token, sub.project_procore_id, sub.procore_direct_cost_id, receiptRows);
  const attachFailures = attachResults.filter((a) => !a.ok);

  const hist = [
    ...(sub.history || []),
    historyEvent(
      "attachments_retried",
      attachFailures.length
        ? `${user.username} retried attachments: ${attachFailures.length}/${receiptRows.length} still failed. First error (${attachFailures[0].key.split("/").pop()}): ${attachFailures[0].error}`
        : `${user.username} retried attachments: all ${receiptRows.length} attached successfully.`
    ),
  ];

  // Drop the old attachments_failed flag either way — either it's fixed, or
  // this retry's own failure (visible in history above) replaces it.
  const flags = (sub.flags || []).filter((f) => f.code !== "attachments_failed");
  if (attachFailures.length) {
    flags.push({
      code: "attachments_failed", severity: "medium",
      detail: `${attachFailures.length} of ${receiptRows.length} file(s) still didn't attach — attach them by hand. First error: ${attachFailures[0].error}`,
    });
  }

  const [row] = await sql`
    update submissions set flags = ${JSON.stringify(flags)}::jsonb, history = ${JSON.stringify(hist)}::jsonb, updated_at = now()
    where id = ${subId} returning id, status, flags`;
  return json({ submission: row, attachments: attachResults });
}

// POST /submissions/:id/request-revision { note } — for expenses submitted in the TALLY portal only. The note goes
// back to the person who made the expense as a message they see in TALLY (a pop-up when they open it), and is kept
// in the expense's history together with who sent it. Emailed expenses go back by email, outside this button.
async function handleRequestRevision(subId, request, sql, user) {
  const body = await parseBody(request).catch(() => ({}));
  const note = String(body.note || "").trim().slice(0, 4000);
  if (!note) return json({ error: "note_required", detail: "Say what needs to change." }, 400);
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  if (!sub) return json({ error: "not_found" }, 404);
  if (sub.origin === "email") {
    return json({ error: "email_expense", detail: "This expense came in by email, so a revision goes back by email too. This button is for expenses submitted in the TALLY portal." }, 422);
  }
  if (sub.status !== "needs_review") {
    return json({ error: "wrong_status", detail: `This expense is ${sub.status}; a revision can only be requested while it is waiting for review.` }, 409);
  }
  if (sub.approver && String(sub.approver).toLowerCase() !== String(user.username || "").toLowerCase()) {
    return json({ error: "not_assigned", detail: `This expense is assigned to ${sub.approver}, so they ask for the revision.` }, 409);
  }

  const name = user.displayName || user.username;
  const hist = [...(sub.history || []), historyEvent("revision_requested", `${name} asked for a revision: ${note}`, { by: user.username, name, message: note })];
  const [row] = await sql`
    update submissions set status = 'needs_revision', revision_note = ${note},
      reviewed_by = ${user.username}, reviewed_at = now(), history = ${JSON.stringify(hist)}::jsonb, updated_at = now()
    where id = ${subId} returning id, status, expense_id, created_by`;
  return json({ submission: row });
}

async function handleReject(subId, request, sql, user) {
  const body = await parseBody(request).catch(() => ({}));
  const reason = (body.reason || "").trim();
  if (!reason) return json({ error: "reason_required" }, 400);
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  if (!sub) return json({ error: "not_found" }, 404);

  const hist = [...(sub.history || []), historyEvent("rejected", `${user.username}: ${reason}`)];
  const [row] = await sql`
    update submissions set status = 'rejected', revision_note = ${reason},
      reviewed_by = ${user.username}, reviewed_at = now(), history = ${JSON.stringify(hist)}::jsonb, updated_at = now()
    where id = ${subId} returning id, status`;
  return json({ rejected: true, submission: row });
}

// Re-run the parse on a submission whose attachments are already in R2 (Claude
// failed the first time — API credits, a transient error, whatever). Reads the
// stored files back, clears the (empty/partial) line_items so nothing duplicates,
// and reruns the same extraction + matching against the SAME row. Synchronous —
// this is a manual retry from the UI, not PA, so there's no 2-minute deadline to
// dodge; the caller just waits for the result.
// One entry per stored FILE (several receipt records can share a file); Claude re-decides
// what each file is, so none of the old form/receipt split is carried over.
async function loadStoredFiles(env, sql, subId) {
  const receiptRows = await sql`select * from receipts where submission_id = ${subId} order by created_at asc, id asc`;
  if (!receiptRows.length) return { error: json({ error: "no_attachments", detail: "Nothing stored to re-parse." }, 422) };
  const files = [];
  const seen = new Set();
  for (const r of receiptRows) {
    if (seen.has(r.r2_key)) continue;
    seen.add(r.r2_key);
    const obj = await env.RECEIPTS.get(r.r2_key);
    if (!obj) continue;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    files.push({
      key: r.r2_key,
      contentType: obj.httpMetadata?.contentType || (r.kind === "form" ? "application/pdf" : "image/jpeg"),
      base64: bytesToBase64(bytes),
    });
  }
  if (files.length === 0) {
    return { error: json({ error: "attachments_missing", detail: "Stored files couldn't be read back from R2." }, 502) };
  }
  return { files };
}

// POST /submissions/:id/parse — runs the first (or a stalled) parse INSIDE this request. The
// review page calls it right after an upload and shows live progress; unlike the background
// task an email intake uses (cut off after ~30 s), a request has no such cap, so a big
// bundle can take as long as it needs. Only acts on a submission that is still "parsing": a
// finished parse is left alone, one that reported progress in the last 2 minutes is
// already running, and one that has gone quiet is treated as stalled and restarted.
const PARSE_STALL_MS = 120000;
async function handleParsePending(subId, env, sql, user) {
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  if (!sub) return json({ error: "not_found" }, 404);
  const flag = (sub.flags || []).find((f) => f.code === "parsing");
  if (!flag) return json({ started: false, reason: "not_parsing", submission: sub });
  if (flag.running && Date.now() - Date.parse(flag.updated_at || 0) < PARSE_STALL_MS) {
    return json({ started: false, reason: "already_running", submission: sub });
  }

  // Claim it. If two callers race, only the one whose update still matches the flags as they were read wins
  // (compared as jsonb — timestamps would lose precision round-tripping through JS).
  const claimed = await sql`
    update submissions
       set flags = ${JSON.stringify([{ code: "parsing", severity: "low", detail: "Starting…", running: true, phase: "reading", done: 0, total: 1, started_at: new Date().toISOString(), updated_at: new Date().toISOString() }])}::jsonb,
           updated_at = now()
     where id = ${subId} and flags = ${JSON.stringify(sub.flags)}::jsonb
     returning id`;
  if (!claimed.length) return json({ started: false, reason: "already_running", submission: sub });

  const loaded = await loadStoredFiles(env, sql, subId);
  if (loaded.error) return loaded.error;
  await parseSubmission(env, sql, subId, { files: loaded.files });

  const [freshSub] = await sql`select * from submissions where id = ${subId}`;
  const line_items = await sql`select * from line_items where submission_id = ${subId} order by row_index asc nulls last, created_at asc`;
  return json({ started: true, submission: freshSub, line_items });
}

async function handleReparse(subId, env, sql, user) {
  const [sub] = await sql`select * from submissions where id = ${subId}`;
  if (!sub) return json({ error: "not_found" }, 404);

  const loaded = await loadStoredFiles(env, sql, subId);
  if (loaded.error) return loaded.error;
  const files = loaded.files;

  await sql`delete from line_items where submission_id = ${subId}`;
  await sql`update submissions set flags = ${JSON.stringify([{ code: "parsing", severity: "low", detail: "Re-parsing…" }])}::jsonb, updated_at = now() where id = ${subId}`;
  await bumpForm(sql, subId, historyEvent("reparse", `${user.username} triggered a re-parse`));

  await parseSubmission(env, sql, subId, { files });

  const [freshSub] = await sql`select * from submissions where id = ${subId}`;
  const line_items = await sql`select * from line_items where submission_id = ${subId} order by row_index asc nulls last, created_at asc`;
  return json({ submission: freshSub, line_items });
}

// Remove a single attachment (not the whole submission) — someone photographed
// a personal item by mistake, a duplicate shot, etc. Unmatches it from any
// line(s) it backed first (and resyncs whoever else shared it), then deletes
// the R2 object and the row. The form document can't be removed this way —
// only kind='receipt'.
async function handleReceiptDelete(subId, receiptId, env, sql, user) {
  const [receipt] = await sql`select * from receipts where id = ${receiptId} and submission_id = ${subId}`;
  if (!receipt) return json({ error: "not_found" }, 404);
  if (receipt.kind !== "receipt") return json({ error: "cannot_delete_form", detail: "The form document can't be removed here." }, 400);

  const [sub] = await sql`select * from submissions where id = ${subId}`;
  const project = await projectForSubmission(sub, sql);

  const affected = await sql`select * from line_items where submission_id = ${subId} and receipt_id = ${receiptId}`;
  for (const l of affected) {
    const lf = computeLineFlags({ ...l, receipt_id: null, net_amount: null, tax_amount: null, tax_source: "none" }, null, sub.province, project);
    await sql`
      update line_items set receipt_id = null, match_method = 'none', match_confidence = null,
        net_amount = null, tax_amount = null, tax_source = 'none', flags = ${JSON.stringify(lf)}::jsonb, updated_at = now()
      where id = ${l.id}`;
  }

  await sql`delete from receipts where id = ${receiptId}`;
  // several receipt records can share one stored file (a photo of five stubs) — only drop the file with the last of them
  const [stillUsed] = await sql`select 1 as x from receipts where submission_id = ${subId} and r2_key = ${receipt.r2_key} limit 1`;
  if (!stillUsed) await env.RECEIPTS.delete(receipt.r2_key).catch(() => {});

  await bumpForm(sql, subId, historyEvent(
    "receipt_deleted",
    `${user.username} removed an attachment${affected.length ? ` (unmatched from ${affected.length} line${affected.length > 1 ? "s" : ""})` : ""}`
  ));
  const form_flags = await recomputeFormFlags(sql, subId);
  const line_items = await sql`select * from line_items where submission_id = ${subId} order by row_index asc nulls last, created_at asc`;
  return json({ deleted: true, form_flags, line_items });
}

// Hard delete — the row, its lines/receipts (cascade), and the R2 objects. For
// spam / garbage / a test you want to recycle. Reject keeps the record; this
// removes it and frees the Expense ID.
async function handleSubmissionDelete(subId, env, sql, user) {
  const receipts = await sql`select r2_key from receipts where submission_id = ${subId}`;
  await Promise.all(receipts.map((r) => env.RECEIPTS.delete(r.r2_key).catch(() => {})));
  const rows = await sql`delete from submissions where id = ${subId} returning expense_id`;
  if (!rows.length) return json({ error: "not_found" }, 404);
  console.log(`submission ${subId} (${rows[0].expense_id}) hard-deleted by ${user.username}`);
  return json({ deleted: true, expense_id: rows[0].expense_id });
}

// ---------------------------------------------------------------------------
// router
// ---------------------------------------------------------------------------

const isUuid = (s) => /^[0-9a-f-]{36}$/i.test(s || "");

// Refused requests are reported to auth-worker (HELM's Security tab) so the ones TALLY turns away itself
// (no token, a wrong intake key, a 403 on a level) are visible too. Fire-and-forget via waitUntil: it never
// delays or fails the response. At most one event per ip+outcome+route per minute per isolate, carrying a
// count of the ones held back. Never sends tokens, keys, bodies or query strings.
const refusalSeen = new Map(); // "ip|outcome|route" -> { at, held }
function refusalCount(key, now = Date.now()) {
  const e = refusalSeen.get(key);
  if (!e || now - e.at >= 60000) {
    const n = (e ? e.held : 0) + 1;
    refusalSeen.set(key, { at: now, held: 0 });
    if (refusalSeen.size > 500) for (const [k, v] of refusalSeen) if (now - v.at >= 60000) refusalSeen.delete(k);
    return n;
  }
  e.held += 1;
  return 0;
}

function refusalOutcome(status, hasBearer, hint) {
  if (hint) return hint;
  if (status === 429) return "rate_limited";
  if (status === 403) return "forbidden";
  return hasBearer ? "bad_session" : "no_token";
}

function reportRefusal(request, env, ctx, res, sec) {
  if (!env.AUTH_SERVICE_KEY || request.method === "OPTIONS") return;
  if (![401, 403, 429].includes(res.status)) return;
  const url = new URL(request.url);
  const hasBearer = /^Bearer\s+\S/.test(request.headers.get("Authorization") || "");
  const outcome = refusalOutcome(res.status, hasBearer, sec.outcome);
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const count = refusalCount(`${ip}|${outcome}|${url.pathname}`);
  if (!count) return;
  const cf = request.cf || {};
  const event = {
    outcome, route: url.pathname, method: request.method, ip, count,
    username: sec.username || undefined,
    country: cf.country, city: cf.city, org: cf.asOrganization,
    ua: (request.headers.get("User-Agent") || "").slice(0, 200),
    detail: String(sec.reason || `HTTP ${res.status}`).slice(0, 120),
  };
  ctx.waitUntil(
    env.AUTH_WORKER.fetch("https://auth.ben-a90.workers.dev/auth/security/report", {
      method: "POST",
      headers: { "X-Auth-Service-Key": env.AUTH_SERVICE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ events: [event] }),
    }).catch(() => {})
  );
}

async function routeRequest(request, env, ctx, sec) {
    if (request.method === "OPTIONS") return new Response(null, { headers: corsHeaders() });

    const url = new URL(request.url);
    const sql = sqlFor(env);
    const parts = url.pathname.split("/").filter(Boolean);

    try {
      // /intake — service key only
      if (url.pathname === "/intake" && request.method === "POST") {
        if (!isServiceCaller(request, env)) {
          sec.outcome = request.headers.get("X-Tally-Service-Key") ? "bad_service_key" : "no_token";
          return json({ error: "unauthorized" }, 401);
        }
        return await handleIntake(request, env, sql, ctx);
      }

      // everything else needs an Einbau ID session
      const auth = await requireLogin(request, env);
      sec.username = auth.user?.username || auth.username || null;
      sec.reason = auth.ok ? null : auth.reason;
      if (!auth.ok) {
        return auth.status === 403
          ? json({ error: "forbidden", detail: auth.reason, reason: auth.reason }, 403)
          : json({ error: "unauthorized", reason: auth.reason }, 401);
      }
      const refresh = auth.refreshedToken ? { "X-Refreshed-Token": auth.refreshedToken } : {};
      const withRefresh = (res) => {
        for (const [k, v] of Object.entries(refresh)) res.headers.set(k, v);
        return res;
      };

      if (url.pathname === "/me" && request.method === "GET") {
        return withRefresh(json({
          username: auth.user.username,
          displayName: auth.user.displayName,
          isReviewer: auth.isReviewer,
          isPmSubmitter: auth.isPmSubmitter,
          isPmApprover: auth.isPmApprover,
          canOverrideReceipt: canOverrideReceipt(auth.user, auth.level),
        }));
      }

      if (url.pathname === "/projects" && request.method === "GET") {
        const allRows = await sql`
          select procore_id, project_number, name, stage, active, region, province, refreshed_at
          from projects_cache
          where active = true and stage is distinct from 'On Hold' and stage is distinct from 'Completed and Invoiced'
          order by project_number desc`;
        return withRefresh(json({ projects: allRows.filter(isPickableProject) }));
      }

      if (url.pathname === "/export" && request.method === "GET") {
        if (!auth.isReviewer) return json({ error: "forbidden" }, 403);
        return await handleExport(url, sql);
      }

      if (url.pathname === "/company-users" && request.method === "GET") {
        const token = await getProcoreToken(env);
        try {
          const users = await fetchProcoreCompanyUsers(env, token);
          return withRefresh(json({ users }));
        } catch (e) {
          return withRefresh(json({ error: "procore_lookup_failed", detail: e.message }, 502));
        }
      }

      // No role split among reviewers for now — any TALLY admin has full
      // control, ops routes included. Submitter-level callers never reach
      // these — admin/probe tooling stays reviewer-only.
      if (url.pathname === "/admin/refresh-projects" && request.method === "POST") {
        if (!auth.isReviewer) return json({ error: "forbidden" }, 403);
        return withRefresh(json({ refreshed: await refreshProjectsCache(env, sql) }));
      }

      if (url.pathname === "/admin/procore-probe" && request.method === "GET") {
        if (!auth.isReviewer) return json({ error: "forbidden" }, 403);
        const path = url.searchParams.get("path");
        if (!path || !path.startsWith("/rest/")) return json({ error: "bad_path", detail: "pass ?path=/rest/..." }, 400);
        const token = await getProcoreToken(env);
        try {
          const b = await procoreFetch(env, token, path);
          return json({ path, ok: true, count: Array.isArray(b) ? b.length : undefined, preview: JSON.stringify(b).slice(0, 4000) });
        } catch (e) {
          return json({ path, ok: false, status: e.status || null, error: e.message.slice(0, 500) });
        }
      }

      if (parts[0] === "erp-links" && parts.length === 1) {
        if (!canManageErpLinks(auth.user)) {
          return json({ error: "forbidden", detail: "You don't have permission to change ERP links. Ask an admin to switch it on in HELM." }, 403);
        }
        if (request.method === "GET") return withRefresh(await handleErpLinkList(url, env, sql));
        if (request.method === "POST") return withRefresh(await handleErpLinkChange(request, env, sql, auth.user));
      }

      if (parts[0] === "direct-cost-panel") {
        if (!canAttachToDirectCost(auth.user, auth.level)) {
          return json({ error: "forbidden", detail: "You don't have permission to add files to Direct Costs. Ask an admin to switch it on in HELM." }, 403);
        }
        if (parts.length === 1 && request.method === "GET") return withRefresh(await handleDirectCostPanelRead(url, env));
        if (parts.length === 2 && parts[1] === "attach" && request.method === "POST") {
          return withRefresh(await handleDirectCostPanelAttach(request, env, sql, auth.user));
        }
      }

      if (parts[0] === "submissions") {
        const pmScoped = auth.isPmSubmitter && !auth.isReviewer;

        if (parts.length === 1 && request.method === "GET") {
          return withRefresh(await handleList(url, sql, pmScoped ? viewerIdentity(auth.user) : null, auth.user.username));
        }
        if (parts[1] === "upload" && parts.length === 2 && request.method === "POST") {
          return withRefresh(await handleUpload(request, env, sql, ctx, auth));
        }

        if (parts.length >= 2 && isUuid(parts[1])) {
          const subId = parts[1];
          const seg = parts[2];

          // Submitter-level callers only ever get to their own rows —
          // everything past this point (view, edit, approve-attempt, delete,
          // line CRUD, receipts) is scoped by this one check.
          if (pmScoped) {
            const [owned] = await sql`select created_by, status, employee_name, form_employee_name, employee_procore_id from submissions where id = ${subId}`;
            if (!owned) return json({ error: "not_found" }, 404);
            const isCreator = (owned.created_by || "").toLowerCase() === auth.user.username.toLowerCase();
            if (!isCreator && !(request.method === "GET" && isAboutViewer(viewerIdentity(auth.user), owned))) {
              return json({ error: "forbidden", reason: "Not your submission." }, 403);
            }
            const denial = submitterDenial(request.method, seg === "approve" && url.searchParams.get("dryRun") === "1" ? "approve-preview" : seg, owned.status);
            if (denial) return json({ error: denial.error, detail: denial.detail }, denial.status);
          }

          if (!seg && request.method === "GET") return withRefresh(await handleDetail(subId, sql, auth.user));
          if (!seg && request.method === "PATCH") return withRefresh(await handleSubmissionPatch(subId, request, sql, auth.user, pmScoped));
          if (!seg && request.method === "DELETE") return withRefresh(await handleSubmissionDelete(subId, env, sql, auth.user));
          if (seg === "redraw-form" && request.method === "POST") return withRefresh(await handleRedrawForm(subId, request, env, sql, auth.user));
          if (seg === "approvers" && request.method === "GET") return await handleApprovers(subId, request, env, sql, auth.user);
          if (seg === "submit" && request.method === "POST") return withRefresh(await handleSubmitForReview(subId, request, env, sql, auth.user, auth.isReviewer));
          if (seg === "reparse" && request.method === "POST") return withRefresh(await handleReparse(subId, env, sql, auth.user));
          if (seg === "parse" && request.method === "POST") return withRefresh(await handleParsePending(subId, env, sql, auth.user));
          if (seg === "retry-attachments" && request.method === "POST") return withRefresh(await handleRetryAttachments(subId, env, sql, auth.user));
          if (seg === "receipt" && request.method === "GET") return await handleReceipt(subId, url, env, sql);
          if (seg === "receipts") {
            const receiptId = parts[3];
            if (receiptId && isUuid(receiptId) && !parts[4] && request.method === "DELETE") {
              return withRefresh(await handleReceiptDelete(subId, receiptId, env, sql, auth.user));
            }
          }
          if (seg === "cost-codes" && request.method === "GET") return withRefresh(await handleCostCodes(subId, env, sql));
          if (seg === "approve" && request.method === "POST") return withRefresh(await handleApprove(subId, url, request, env, sql, auth.user, auth.isPmApprover));
          if (seg === "request-revision" && request.method === "POST") return withRefresh(await handleRequestRevision(subId, request, sql, auth.user));
          if (seg === "reject" && request.method === "POST") return withRefresh(await handleReject(subId, request, sql, auth.user));

          if (seg === "lines") {
            const lineId = parts[3];
            if (!lineId && request.method === "POST") return withRefresh(await handleLineAdd(subId, request, sql, auth.user));
            if (lineId && isUuid(lineId)) {
              const act = parts[4];
              if (!act && request.method === "PATCH") return withRefresh(await handleLinePatch(subId, lineId, request, sql, auth.user));
              if (!act && request.method === "DELETE") return withRefresh(await handleLineDelete(subId, lineId, sql, auth.user));
              if (act === "match" && request.method === "POST") return withRefresh(await handleLineMatch(subId, lineId, request, sql, auth.user));
              if (act === "unmatch" && request.method === "POST") return withRefresh(await handleLineUnmatch(subId, lineId, sql, auth.user));
              if (act === "receipt-override" && request.method === "POST") return withRefresh(await handleReceiptOverride(subId, lineId, request, env, sql, auth.user, auth.level));
            }
          }
        }
      }

      return json({ error: "not_found" }, 404);
    } catch (e) {
      console.log("tally-worker error:", e.message, e.stack);
      return json({ error: "internal_error", detail: e.message }, 500);
    }
}

export default {
  async fetch(request, env, ctx) {
    const sec = {};
    const res = await routeRequest(request, env, ctx, sec);
    try {
      reportRefusal(request, env, ctx, res, sec);
    } catch {
      // reporting must never affect the response
    }
    return res;
  },

  async scheduled(event, env, ctx) {
    const sql = sqlFor(env);
    ctx.waitUntil(
      refreshProjectsCache(env, sql)
        .then((n) => console.log(`projects_cache refreshed: ${n} projects`))
        .catch((err) => console.error("projects_cache refresh failed:", err))
    );
  },
};

// Exported for unit tests.
export const _test = {
  canAttachToDirectCost,
  compareAttachments,
  directCostSummary,
  cleanFilename,
  handleDirectCostPanelAttach,
  canManageErpLinks,
  handleErpLinkChange,
  handleErpLinkList,
  ERP_TYPES,
  dateFromExpenseId,
  handleSubmissionPatch,
  handleRedrawForm,
  viewerIdentity,
  isAboutViewer,
  handleRequestRevision,
  bumpForm,
  historyEvent,
  chooseExpenseId,
  handleList,
  likePattern,
  attachSubmissionFiles,
  compareCodes,
  budgetedCodes,
  visitorHeaders,
  refusalCount,
  refusalOutcome,
  isoDate,
  procoreFetch,
  resolveWbsFromCodes,
  readAttachments,
  pageRange,
  pickApprovers,
  expenseIdFor,
  buildExpenseFormPdf,
  buildFormFromTemplate,
  mdy,
  torontoDate,
  positiveInt,
  resolveEmployeeId,
  missingLineItems,
  canApprovePortalExpense,
  isPickableProject,
  extractExpenseId,
  normalizeCategory,
  salvageByFieldBoundaries,
  parseBody,
  matchLinesToReceipts,
  deriveLineNet,
  computeLineFlags,
  computeFormFlags,
  sumTaxLines,
  money,
  normalizeAttachments,
  FALLBACK_TAX_RATES,
  NO_RECEIPT_CATEGORIES,
  resolveTier,
  selfApprovalReason,
  canOverrideReceipt,
  submitterDenial,
};
