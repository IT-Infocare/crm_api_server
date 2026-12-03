// Small input validators shared by routes.

const FOLLOW_UP_TYPES = ['visit', 'call'];

/** Parse an ISO-8601 date/time. Returns ISO string, or null when invalid. */
function parseTimestamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  if (typeof value === 'string' && !/^\d{4}-\d{2}-\d{2}/.test(value.trim())) return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Validate lead follow-up / created_at fields present in `payload`.
 * Returns { error } or { values } containing only the fields that were supplied.
 * next_follow_up_at / next_follow_up_type may be null to clear them.
 */
function validateLeadSchedule(payload) {
  const values = {};
  if (payload.created_at !== undefined && payload.created_at !== null && payload.created_at !== '') {
    const t = parseTimestamp(payload.created_at);
    if (!t) return { error: 'created_at must be a valid ISO-8601 date-time' };
    values.created_at = t;
  }
  if (payload.next_follow_up_at !== undefined) {
    if (payload.next_follow_up_at === null || payload.next_follow_up_at === '') {
      values.next_follow_up_at = null;
    } else {
      const t = parseTimestamp(payload.next_follow_up_at);
      if (!t) return { error: 'next_follow_up_at must be a valid ISO-8601 date-time' };
      values.next_follow_up_at = t;
    }
  }
  if (payload.next_follow_up_type !== undefined) {
    if (payload.next_follow_up_type === null || payload.next_follow_up_type === '') {
      values.next_follow_up_type = null;
    } else {
      const v = String(payload.next_follow_up_type).trim().toLowerCase();
      if (!FOLLOW_UP_TYPES.includes(v)) return { error: "next_follow_up_type must be 'visit' or 'call'" };
      values.next_follow_up_type = v;
    }
  }
  return { values };
}

module.exports = { FOLLOW_UP_TYPES, parseTimestamp, validateLeadSchedule };
