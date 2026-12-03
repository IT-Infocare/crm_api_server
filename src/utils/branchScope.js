// Branch comparison tolerant of the many spellings stored in leads.branch.
const GROUPS = {
  dubai: ['dxb', 'dubai', 'infocare system dubai', 'dubai hq office', 'infocare dxb'],
  rak: ['rak', 'ras al khaimah', 'infocare rak'],
  sharjah: ['shj', 'sharjah', 'infocare systems sharjah', 'fzc', 'infocare systems fzc', 'infocare fzc'],
  kerala: ['ker', 'kerala', 'infocare back office — kerala'],
  iraq: ['irq', 'iraq', 'infocare system iraq'],
};
function key(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return '';
  for (const [k, list] of Object.entries(GROUPS)) {
    if (list.includes(n) || n.includes(k)) return k;
  }
  return n;
}
const sameBranch = (a, b) => !!key(a) && key(a) === key(b);
module.exports = { sameBranch };
