// Branch comparison and filter values tolerant of the many spellings stored in leads/customers.
const BRANCH_GROUPS = {
  dubai: [
    'DXB', 'Dubai', 'InfoCare DXB', 'INFOCARE DXB', 'InfoCare System Dubai', 'Dubai HQ Office',
    'Infocare Surveillance Systems LLC — Dubai', 'Infocare Surveillance Systems LLC Dubai',
  ],
  rak: [
    'RAK', 'Ras Al Khaimah', 'Ras Al-Khaimah', 'InfoCare RAK', 'INFOCARE RAK',
    'Infocare Surveillance Systems LLC — RAK',
  ],
  sharjah: [
    'SHJ', 'Sharjah', 'INFOCARE SHJ', 'InfoCare Systems Sharjah',
    'FZC', 'InfoCare FZC', 'INFOCARE FZC', 'Infocare Systems FZC',
  ],
  kerala: [
    'KER', 'Kerala', 'Kochi', 'INFOCARE KER', 'InfoCare Kerala', 'Infocare Back Office — Kerala',
  ],
  iraq: [
    'IRQ', 'Iraq', 'Baghdad', 'INFOCARE IRQ', 'InfoCare Iraq', 'InfoCare System Iraq',
  ],
};

const LOWER_GROUPS = Object.fromEntries(
  Object.entries(BRANCH_GROUPS).map(([k, list]) => [k, list.map((s) => s.toLowerCase())])
);

function splitBranches(branch) {
  if (!branch) return [];
  return String(branch)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s.toLowerCase() !== 'all');
}

function branchKey(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return '';
  for (const [k, list] of Object.entries(LOWER_GROUPS)) {
    if (list.includes(n) || n.includes(k)) return k;
  }
  if (n.includes('dxb')) return 'dubai';
  if (n.includes('rak') || n.includes('khaimah')) return 'rak';
  if (n.includes('shj') || n.includes('fzc')) return 'sharjah';
  if (n.includes('ker') || n.includes('kochi')) return 'kerala';
  if (n.includes('irq') || n.includes('baghdad')) return 'iraq';
  return n;
}

/** Returns all known DB string spellings for a branch (or comma-separated branches), or null for "All"/empty. */
function branchFilterValues(branch) {
  if (!branch || String(branch).trim().toLowerCase() === 'all') return null;
  const parts = splitBranches(branch);
  if (parts.length === 0) return null;
  const out = new Set();
  for (const raw of parts) {
    const k = branchKey(raw);
    if (BRANCH_GROUPS[k]) {
      for (const v of BRANCH_GROUPS[k]) out.add(v);
    }
    out.add(raw);
  }
  if (parts.length > 1) {
    // Also match legacy rows that previously stored the raw comma-separated string.
    out.add(String(branch).trim());
  }
  return [...out];
}

/** True when any single branch in `a` matches any single branch in `b`. */
function sameBranch(a, b) {
  const keysA = splitBranches(a).map(branchKey).filter(Boolean);
  const keysB = splitBranches(b).map(branchKey).filter(Boolean);
  if (keysA.length === 0 || keysB.length === 0) return false;
  return keysA.some((k) => keysB.includes(k));
}

/**
 * For a branch_sales user writing a record (POST/PUT):
 * - If they selected a valid single branch from their assigned branches, keep that single branch.
 * - Otherwise default to their first assigned single branch (never a comma-separated list).
 */
function resolveScopedWriteBranch(userBranch, requestedBranch) {
  const allowed = splitBranches(userBranch);
  if (allowed.length === 0) return '';
  const requestedParts = splitBranches(requestedBranch);
  if (requestedParts.length === 1) {
    const candidate = requestedParts[0];
    if (allowed.some((b) => sameBranch(b, candidate))) {
      return candidate;
    }
  }
  return allowed[0];
}

/**
 * For a branch_sales user reading a list (GET):
 * - If they requested a specific single branch within their assigned branches, keep that filter.
 * - Otherwise scope to all of their assigned branches.
 */
function resolveScopedReadBranch(userBranch, requestedBranch) {
  const allowed = splitBranches(userBranch);
  if (allowed.length === 0) return '';
  const requestedParts = splitBranches(requestedBranch);
  if (requestedParts.length === 1) {
    const candidate = requestedParts[0];
    if (allowed.some((b) => sameBranch(b, candidate))) {
      return candidate;
    }
  }
  return allowed.join(', ');
}

/**
 * Ensures a record's displayed branch is always a single branch name (never a
 * comma-separated user branch list). Prefers `branch_id` lookup when `branchText`
 * contains commas or is empty.
 */
function cleanDisplayBranch(branchText, branchId, branches = []) {
  const raw = String(branchText || '').trim();
  const parts = splitBranches(raw);
  if (parts.length === 1) return parts[0];

  if (branchId && Array.isArray(branches) && branches.length > 0) {
    const byId = branches.find((b) => b.id === branchId);
    if (byId) {
      return String(byId.short_name || byId.name || byId.code || '').trim() || (parts[0] || '');
    }
  }
  return parts[0] || raw || 'Dubai';
}

module.exports = {
  BRANCH_GROUPS,
  splitBranches,
  branchKey,
  branchFilterValues,
  sameBranch,
  resolveScopedWriteBranch,
  resolveScopedReadBranch,
  cleanDisplayBranch,
};
