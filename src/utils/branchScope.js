// Branch comparison and filter values tolerant of the many spellings stored in leads/customers.
const BRANCH_GROUPS = {
  dubai: [
    'DXB', 'Dubai', 'InfoCare System Dubai', 'Dubai HQ Office',
    'Infocare Surveillance Systems LLC — Dubai', 'Infocare Surveillance Systems LLC Dubai', 'INFOCARE DXB',
  ],
  rak: [
    'RAK', 'Ras Al Khaimah', 'Ras Al-Khaimah',
    'Infocare Surveillance Systems LLC — RAK', 'INFOCARE RAK',
  ],
  sharjah: [
    'SHJ', 'Sharjah', 'InfoCare Systems Sharjah',
    'FZC', 'Infocare Systems FZC', 'INFOCARE FZC',
  ],
  kerala: [
    'KER', 'Kerala', 'Kochi', 'Infocare Back Office — Kerala',
  ],
  iraq: [
    'IRQ', 'Iraq', 'Baghdad', 'InfoCare System Iraq',
  ],
};

const LOWER_GROUPS = Object.fromEntries(
  Object.entries(BRANCH_GROUPS).map(([k, list]) => [k, list.map((s) => s.toLowerCase())])
);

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

/** Returns all known DB string spellings for a branch query, or null for "All"/empty. */
function branchFilterValues(branch) {
  if (!branch || String(branch).trim().toLowerCase() === 'all') return null;
  const k = branchKey(branch);
  if (BRANCH_GROUPS[k]) return BRANCH_GROUPS[k];
  return [String(branch).trim()];
}

const sameBranch = (a, b) => !!branchKey(a) && branchKey(a) === branchKey(b);

module.exports = { BRANCH_GROUPS, branchKey, branchFilterValues, sameBranch };
