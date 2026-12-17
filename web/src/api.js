import { getStoredToken, storeToken, clearToken } from "./auth.js";

const API_BASE = import.meta.env.DEV
  ? "/api"
  : import.meta.env.VITE_TALLY_API || "";

class UnauthorizedError extends Error {
  constructor(reason) {
    super(reason || "unauthorized");
    this.unauthorized = true;
  }
}

async function request(path, { method = "GET", body, headers } = {}) {
  const token = getStoredToken();
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const refreshed = res.headers.get("X-Refreshed-Token");
  if (refreshed) storeToken(refreshed);

  if (res.status === 401) {
    clearToken();
    const data = await res.json().catch(() => ({}));
    throw new UnauthorizedError(data.reason);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.detail || data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  // mine = only what is assigned to me or unassigned (a reviewer's default queue)
  // filters: { q, project, employee, from, to, sort: "date:desc" } — all applied by the worker
  listSubmissions: (status, { mine = false, filters = {} } = {}) => {
    const q = [];
    if (status) q.push(`status=${encodeURIComponent(status)}`);
    if (mine) q.push("mine=1");
    for (const k of ["q", "project", "employee", "from", "to"]) if (filters[k]) q.push(`${k}=${encodeURIComponent(filters[k])}`);
    if (filters.sort) {
      const [key, dir] = filters.sort.split(":");
      q.push(`sort=${encodeURIComponent(key)}`, `dir=${encodeURIComponent(dir || "desc")}`);
    }
    return request(`/submissions${q.length ? `?${q.join("&")}` : ""}`);
  },
  getSubmission: (id) => request(`/submissions/${id}`), // { submission, line_items, receipts }
  patchSubmission: (id, fields) => request(`/submissions/${id}`, { method: "PATCH", body: fields }),
  deleteSubmission: (id) => request(`/submissions/${id}`, { method: "DELETE" }),
  deleteReceipt: (id, receiptId) => request(`/submissions/${id}/receipts/${receiptId}`, { method: "DELETE" }),
  reparseSubmission: (id) => request(`/submissions/${id}/reparse`, { method: "POST", body: {} }),
  // first / stalled parse, run inside the request (no 30 s background cap) — see worker handleParsePending
  parsePending: (id) => request(`/submissions/${id}/parse`, { method: "POST", body: {} }),
  uploadSubmission: (fields) => request(`/submissions/upload`, { method: "POST", body: fields }),
  retryAttachments: (id) => request(`/submissions/${id}/retry-attachments`, { method: "POST", body: {} }),
  getCostCodes: (id) => request(`/submissions/${id}/cost-codes`), // { codes, defaults }

  addLine: (id, fields) => request(`/submissions/${id}/lines`, { method: "POST", body: fields }),
  patchLine: (id, lineId, fields) => request(`/submissions/${id}/lines/${lineId}`, { method: "PATCH", body: fields }),
  deleteLine: (id, lineId) => request(`/submissions/${id}/lines/${lineId}`, { method: "DELETE" }),
  matchLine: (id, lineId, receiptId) =>
    request(`/submissions/${id}/lines/${lineId}/match`, { method: "POST", body: { receipt_id: receiptId } }),
  unmatchLine: (id, lineId) => request(`/submissions/${id}/lines/${lineId}/unmatch`, { method: "POST", body: {} }),
  receiptOverride: (id, lineId, override) =>
    request(`/submissions/${id}/lines/${lineId}/receipt-override`, { method: "POST", body: { override } }),

  approve: (id, { dryRun = false } = {}) =>
    request(`/submissions/${id}/approve${dryRun ? "?dryRun=1" : ""}`, { method: "POST", body: {} }),
  redrawForm: (id, { replace = false } = {}) => request(`/submissions/${id}/redraw-form`, { method: "POST", body: replace ? { replace: true } : {} }),
  listApprovers: (id) => request(`/submissions/${id}/approvers`), // { approvers: [{ username, displayName, hasWaiver, isDefault }] }
  submitExpense: (id, approver, { allowDuplicates = false, reply } = {}) =>
    request(`/submissions/${id}/submit`, { method: "POST", body: { approver, allow_duplicates: allowDuplicates || undefined, reply: reply || undefined } }),
  requestRevision: (id, note) => request(`/submissions/${id}/request-revision`, { method: "POST", body: { note } }),
  reject: (id, reason) => request(`/submissions/${id}/reject`, { method: "POST", body: { reason } }),
  listProjects: () => request("/projects"),
  listCompanyUsers: () => request("/company-users"), // { users: [{id, name}] }
  getMe: () => request("/me"), // { username, displayName, isReviewer, isPmSubmitter, isPmApprover }
  receiptUrl: (id, key) => `${API_BASE}/submissions/${id}/receipt?key=${encodeURIComponent(key)}`,
};

// Receipt images live in a private R2 bucket behind an authed route — fetch as a
// blob and hand the caller an object URL + its type, never an R2 URL.
export async function fetchReceiptObjectUrl(id, key) {
  const token = getStoredToken();
  const res = await fetch(api.receiptUrl(id, key), {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`Couldn't load attachment (HTTP ${res.status}).`);
  const blob = await res.blob();
  return { url: URL.createObjectURL(blob), type: blob.type || "" };
}

// The export route returns a CSV file, not JSON — fetch as a blob (same authed
// pattern as receipts) and trigger a browser download rather than navigating,
// since the route needs the bearer token a plain <a href> can't send.
export async function downloadExportCsv(from, to) {
  const token = getStoredToken();
  const res = await fetch(`${API_BASE}/export?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.detail || data.error || `HTTP ${res.status}`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `tally-export-${from}-to-${to}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export { UnauthorizedError };
