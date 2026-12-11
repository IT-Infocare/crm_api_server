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
  const raw = String(branch).trim();
  const k = branchKey(raw);
  if (BRANCH_GROUPS[k]) {
    return BRANCH_GROUPS[k].includes(raw) ? [...BRANCH_GROUPS[k]] : [...BRANCH_GROUPS[k], raw];
  }
  return [raw];
}

const sameBranch = (a, b) => !!branchKey(a) && branchKey(a) === branchKey(b);

module.exports = { BRANCH_GROUPS, branchKey, branchFilterValues, sameBranch };
